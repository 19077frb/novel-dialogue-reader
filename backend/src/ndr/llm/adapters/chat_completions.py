"""OpenAI 兼容的 chat-completions 适配器。

- Base URL 是 API 根路径，适配器自行追加 ``/chat/completions``。
- 只用服务端 httpx 客户端；支持本地地址、无 Key 服务与显式超时。
- 上游错误映射为稳定业务错误码，并做**脱敏**（不记录 Authorization、不整段透传响应）。
- 不在这里做重试/预算/落库：那是任务层的职责；本类只负责一次调用。
"""

from __future__ import annotations

import json
import time
from collections.abc import Mapping
from typing import Any

import httpx

from ...context.budget import DEFAULT_ESTIMATOR
from ...context.budget import estimate_tokens as estimate_tokens_with_policy
from ...domain.enums import ErrorCode
from ..adapter import (
    CHAT_COMPLETIONS_COMPATIBLE,
    AdapterCapabilities,
    ConnectionTestResult,
    TokenEstimate,
    UsageRecord,
)
from ..errors import InvalidModelOutput, ProviderError, ProviderErrorKind
from ..model_json import check_json_tree, load_json_object, unique_fields
from ..prompts.connection import CONNECTION_PROMPT_VERSION, build_connection_messages
from ..receipt import ProviderResult
from ..validation import parse_output

DEFAULT_TIMEOUT_SECONDS = 30.0
# 连接测试要把「原样回显的小 JSON」装下：64 会让部分模型（尤其带缩进或代码块时）被截断成坏 JSON。
CONNECTION_TEST_MAX_TOKENS = 256
ERROR_BODY_SNIPPET_CHARS = 200

_SENSITIVE_MARKERS = ("authorization", "api_key", "apikey", "bearer ", "sk-")


def sanitize(text: str, *, limit: int = ERROR_BODY_SNIPPET_CHARS) -> str:
    """脱敏：截断并去掉可能的密钥痕迹。绝不记录请求头。"""

    cleaned = text.replace("\n", " ").strip()
    lowered = cleaned.lower()
    for marker in _SENSITIVE_MARKERS:
        position = lowered.find(marker)
        if position >= 0:
            cleaned = cleaned[:position] + "[已脱敏]"
            lowered = cleaned.lower()
    return cleaned[:limit].encode("utf-8", "backslashreplace").decode("utf-8")[:limit]


def _text_blocks(parts: list[Any]) -> str | None:
    """仅按原顺序组合正文。遇到未知块不能跳过，以免拼出不完整的答案。"""

    chunks = []
    for part in parts:
        if isinstance(part, str):
            chunks.append(part)
            continue
        if not isinstance(part, Mapping):
            return None
        kind = part.get("type")
        if kind in ("thinking", "redacted_thinking", "reasoning", "reasoning_content"):
            continue
        text = part.get("text")
        if kind not in (None, "text", "output_text") or not isinstance(text, str):
            return None
        chunks.append(text)
    return "".join(chunks)


def _status_to_kind(status_code: int) -> ProviderErrorKind:
    if status_code == 402:
        return ProviderErrorKind.QUOTA_EXHAUSTED
    if status_code in (401, 403):
        return ProviderErrorKind.AUTH
    if status_code == 404:
        return ProviderErrorKind.MODEL_NOT_FOUND
    if status_code == 429:
        return ProviderErrorKind.RATE_LIMITED
    if status_code >= 500:
        return ProviderErrorKind.UNAVAILABLE
    return ProviderErrorKind.INVALID_OUTPUT


class ChatCompletionsAdapter:
    """一次调用的适配器实现（无内部重试）。"""

    name = "chat-completions"
    protocol = CHAT_COMPLETIONS_COMPATIBLE.protocol
    capabilities: AdapterCapabilities = CHAT_COMPLETIONS_COMPATIBLE
    connection_test_max_tokens = CONNECTION_TEST_MAX_TOKENS

    def __init__(
        self,
        *,
        base_url: str,
        model: str,
        api_key: str | None = None,
        params: Mapping[str, Any] | None = None,
        timeout_seconds: float = DEFAULT_TIMEOUT_SECONDS,
        client: httpx.AsyncClient | None = None,
    ) -> None:
        self.base_url = base_url.rstrip("/")
        self.model = model
        self._api_key = api_key
        params = dict(params or {})
        # 本地参数：per-profile 超时（推理模型/大窗口可能远超默认 30 秒）。不进入请求体。
        local_timeout = params.pop("timeout_seconds", None)
        if (
            isinstance(local_timeout, (int, float))
            and not isinstance(local_timeout, bool)
            and float(local_timeout) > 0
        ):
            timeout_seconds = float(local_timeout)
        self._params = params
        self._timeout = timeout_seconds
        self._client = client
        self.prompt_version = CONNECTION_PROMPT_VERSION

    @property
    def endpoint(self) -> str:
        return f"{self.base_url}/chat/completions"

    def _headers(self) -> dict[str, str]:
        headers = {"Content-Type": "application/json", "Accept": "application/json"}
        if self._api_key:
            headers["Authorization"] = f"Bearer {self._api_key}"
        return headers

    def _payload(
        self,
        messages: list[dict[str, str]],
        *,
        max_tokens: int,
        json_object: bool,
        max_tokens_override: int | None = None,
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {"model": self.model, "messages": messages}
        params = dict(self._params)
        if self.capabilities.supports_max_tokens:
            if isinstance(max_tokens_override, int) and max_tokens_override > 0:
                # 显式覆盖优先于 profile 的 max_tokens（输出被截断时重试会提高上限）
                payload["max_tokens"] = int(max_tokens_override)
                params.pop("max_tokens", None)
            else:
                payload["max_tokens"] = int(params.pop("max_tokens", max_tokens))
        if self.capabilities.supports_temperature and "temperature" in params:
            payload["temperature"] = params.pop("temperature")
        if self.capabilities.supports_json_object and json_object:
            payload["response_format"] = {"type": "json_object"}
        # 其余参数按提供方原样带上（不假设服务支持哪些）
        payload.update(params)
        return payload

    async def _post(self, payload: dict[str, Any]) -> tuple[dict[str, Any], int]:
        client = self._client or httpx.AsyncClient(timeout=self._timeout)
        owns_client = self._client is None
        started = time.perf_counter()
        try:
            response = await client.post(
                self.endpoint, json=payload, headers=self._headers(), timeout=self._timeout,
            )
        except httpx.TimeoutException as exc:
            stage = ("等待模型返回" if isinstance(exc, httpx.ReadTimeout) else
                     "连接模型服务" if isinstance(exc, httpx.ConnectTimeout) else
                     "发送请求" if isinstance(exc, httpx.WriteTimeout) else
                     "等待连接" if isinstance(exc, httpx.PoolTimeout) else "请求")
            raise ProviderError(
                ProviderErrorKind.TIMEOUT,
                f"{stage}超时（{self._timeout} 秒）；结果未知，请先核对原任务。"
                "若模型思考耗时较长，可在模型配置中增加请求超时，用于后续新任务",
                details={"stage": "http_request", "endpoint": self.endpoint,
                         "timeout_type": type(exc).__name__,
                         "timeout_seconds": self._timeout,
                         "elapsed_ms": int((time.perf_counter() - started) * 1000)},
            ) from exc
        except httpx.ConnectError as exc:
            raise ProviderError(
                ProviderErrorKind.CONNECTION_FAILED,
                "未能建立模型服务连接，请求尚未发送；请检查地址与网络后重试",
                details={"stage": "http_request", "endpoint": self.endpoint,
                         "transport_type": type(exc).__name__},
            ) from exc
        except httpx.RequestError as exc:
            # A broken response or partially sent request may already be billed.
            # Only ConnectError above proves that no HTTP request was sent.
            raise ProviderError(
                ProviderErrorKind.UNKNOWN_OUTCOME,
                "模型请求或响应中断，结果与用量未知；请先核对原任务，不要直接重复发送",
                details={"stage": "http_request", "endpoint": self.endpoint,
                         "transport_type": type(exc).__name__},
            ) from exc
        finally:
            if owns_client:
                try:
                    await client.aclose()
                except Exception as exc:
                    # Cleanup must never discard a response or obscure the
                    # original error, otherwise a completed call may be resent.
                    from ...diagnostics import logger

                    logger.warning("provider_client_close_failed type=%s", type(exc).__name__)

        elapsed_ms = int((time.perf_counter() - started) * 1000)
        if response.status_code >= 400:
            kind = _status_to_kind(response.status_code)
            snippet = sanitize(response.text)
            raise ProviderError(
                kind,
                ("模型服务余额或额度不足（402），请检查服务账户或更换模型配置"
                 if kind is ProviderErrorKind.QUOTA_EXHAUSTED else
                 "模型服务限制请求频率（429），请降低并发并稍后重试"
                 if kind is ProviderErrorKind.RATE_LIMITED else
                 f"提供方返回 {response.status_code}"),
                details={"stage": "http_response", "status_code": response.status_code,
                         "body": snippet},
                receipt={"http_status": response.status_code, "body": response.text},
            )
        data = None
        try:
            data = response.json(object_pairs_hook=unique_fields)
            check_json_tree(data)
        except (ValueError, RecursionError, InvalidModelOutput) as exc:
            # 不能将无法归档的响应树带入深拷贝。保留原始响应文本和可独立验证的用量。
            details: dict[str, Any] = {
                "stage": "http_response_json", "status_code": response.status_code,
                "reason_code": "invalid_response_json", "body": sanitize(response.text),
            }
            if isinstance(data, dict):
                usage = data.get("usage")
                try:
                    check_json_tree(usage)
                except ValueError:
                    usage = None
                details["usage"] = self.normalize_usage(usage).as_dict()
                if self._finish_reason_of(data) == "length":
                    details["finish_reason"] = "length"
            raise ProviderError(
                ProviderErrorKind.INVALID_OUTPUT,
                "提供方响应不是有效 JSON，或含冲突字段、无效字符、超限数字或过深嵌套",
                details=details,
                receipt={"http_status": response.status_code, "body": response.text},
            ) from exc
        if not isinstance(data, dict):
            raise ProviderError(ProviderErrorKind.INVALID_OUTPUT, "提供方响应顶层不是对象",
                                details={"stage": "http_response_shape",
                                         "status_code": response.status_code,
                                         "reason_code": "invalid_response_object"},
                                receipt={"http_status": response.status_code, "body": data})
        return data, elapsed_ms

    @staticmethod
    def _finish_reason_of(data: Mapping[str, Any]) -> str | None:
        """提供方的结束原因；`length` 表示输出被 max_tokens 截断。"""

        choices = data.get("choices")
        if isinstance(choices, list) and choices and isinstance(choices[0], Mapping):
            reason = choices[0].get("finish_reason")
            return reason if isinstance(reason, str) and reason else None
        return None

    @staticmethod
    def _response_snippet(data: Mapping[str, Any]) -> str:
        """脱敏后的响应片段：真实提供方出错时，这是唯一能定位问题的线索。"""

        try:
            return sanitize(json.dumps(data, ensure_ascii=False))
        except (TypeError, ValueError):
            return ""

    @classmethod
    def _content_of(cls, data: Mapping[str, Any]) -> str:
        choices = data.get("choices")
        if not isinstance(choices, list) or not choices:
            raise ProviderError(
                ProviderErrorKind.INVALID_OUTPUT, "响应缺少 choices",
                details={"stage": "model_content", "reason_code": "missing_choices",
                         "body": cls._response_snippet(data)},
            )
        first = choices[0]
        if not isinstance(first, Mapping):
            raise ProviderError(
                ProviderErrorKind.INVALID_OUTPUT,
                "choices[0] 结构异常",
                details={"stage": "model_content", "reason_code": "invalid_choice",
                         "body": cls._response_snippet(data)},
            )
        message = first.get("message")
        if not isinstance(message, Mapping):
            raise ProviderError(
                ProviderErrorKind.INVALID_OUTPUT,
                "choices[0].message 缺失",
                details={"stage": "model_content", "reason_code": "missing_message",
                         "body": cls._response_snippet(data)},
            )
        content = message.get("content")
        finish_reason = cls._finish_reason_of(data)
        if (finish_reason in ("tool_calls", "function_call", "content_filter", "refusal")
                or any(message.get(key) for key in ("tool_calls", "function_call", "refusal"))):
            text = None
        elif isinstance(content, dict) and finish_reason != "length":
            if "type" in content:
                text = _text_blocks([content])
            else:
                text = json.dumps(content, ensure_ascii=False)
        elif isinstance(content, list):
            text = _text_blocks(content)
        elif content is None:
            text = ""
        else:
            text = content if isinstance(content, str) else None
        if text is None:
            raise ProviderError(
                ProviderErrorKind.INVALID_OUTPUT, "模型未返回可独立解析的文本答案",
                details={"stage": "model_content", "reason_code": "invalid_response_object",
                         "finish_reason": finish_reason, "body": cls._response_snippet(data)},
            )
        if not text.strip():
            # 空内容的真实原因要写在错误里：finish_reason / reasoning_content 都是常见线索
            reasoning = message.get("reasoning_content")
            details: dict[str, Any] = {
                "stage": "model_content", "reason_code": "empty_content",
                "body": cls._response_snippet(data),
            }
            hint = "模型返回空内容"
            if isinstance(finish_reason, str) and finish_reason:
                details["finish_reason"] = finish_reason
            if isinstance(reasoning, str) and reasoning.strip():
                details["reasoning_chars"] = len(reasoning)
                details["reasoning_snippet"] = sanitize(reasoning, limit=120)
                hint += (
                    "：正文为空，但 reasoning_content 有内容（推理内容占了输出；"
                    "可换非推理模型，或按网关文档关闭思考/提高输出上限）"
                )
            if finish_reason == "length":
                hint += (
                    "；finish_reason=length 表示输出预算被用完（推理模型常把 token 花在思考上），"
                    "请核对本次请求的输出上限与模型/网关支持的上限，"
                    "必要时在「模型配置 → 生成参数」调整 max_tokens 或思考设置；"
                    "本次累计 Token 限额与单次输出上限不是同一项"
                )
            raise ProviderError(ProviderErrorKind.INVALID_OUTPUT, hint, details=details)
        return text

    def _parse_content(self, text: str, data: Mapping[str, Any]) -> dict[str, Any]:
        parsed = load_json_object(text, recover=self._finish_reason_of(data) != "length")
        # 用量、恢复行数等顶层元数据只能来自传输层或本地校验，原文另存于回执。
        return {key: value for key, value in parsed.items() if not key.startswith("_")}

    async def test_connection(self) -> ConnectionTestResult:
        """微型结构化任务：检查鉴权 + 输出可解析（不代表小说效果）。"""

        payload = self._payload(
            build_connection_messages(), max_tokens=self.connection_test_max_tokens,
            json_object=True,
        )
        try:
            data, elapsed_ms = await self._post(payload)
        except ProviderError as exc:
            return ConnectionTestResult(
                ok=False,
                protocol=self.protocol,
                model=self.model,
                detail=f"{exc.code.value}: {exc.message}",
                adapter=self.name,
                usage=exc.details.get("usage"),
            )

        usage = self.normalize_usage(data.get("usage")).as_dict()
        try:
            text = self._content_of(data)
        except ProviderError as exc:
            detail = f"{exc.code.value}: {exc.message}"
            if exc.kind is ProviderErrorKind.INVALID_OUTPUT:
                # 空 content / 结构异常时把响应片段带出来：真实提供方需要看原始返回才能定位
                snippet = self._response_snippet(self._redact(data))
                detail = f"{detail}；响应片段：{snippet or '（空）'}"
            return ConnectionTestResult(
                ok=False,
                protocol=self.protocol,
                model=self.model,
                detail=detail,
                latency_ms=elapsed_ms,
                adapter=self.name,
                usage=usage,
            )

        try:
            parse_output(self._parse_content(text, data))
        except InvalidModelOutput as exc:
            issues = (exc.details or {}).get("issues") or []
            summary = "；".join(
                (".".join(str(part) for part in issue.get("loc", ())) or "root")
                + f": {issue.get('message', '')}"
                for issue in issues[:3]
            )
            finish_reason = self._finish_reason_of(data)
            parts = [f"{ErrorCode.INVALID_MODEL_OUTPUT.value}: {exc.message}"]
            if finish_reason:
                parts.append(f"finish_reason={finish_reason}")
            if summary:
                parts.append(f"问题：{summary}")
            parts.append(f"原始输出片段：{sanitize(self._redact(text)) or '（空）'}")
            return ConnectionTestResult(
                ok=False,
                protocol=self.protocol,
                model=self.model,
                detail=self._redact("；".join(parts)),
                latency_ms=elapsed_ms,
                adapter=self.name,
                usage=usage,
            )
        return ConnectionTestResult(
            ok=True,
            protocol=self.protocol,
            model=self.model,
            detail="连接成功，且返回结构可解析（未评估小说标注效果）。",
            latency_ms=elapsed_ms,
            adapter=self.name,
            usage=usage,
        )

    async def generate_labels(self, payload: Mapping[str, Any]) -> Mapping[str, Any]:
        """按 §4.4 输出契约生成标注；返回**未校验**的原始对象，校验由 validation 负责。"""

        messages = payload.get("messages")
        if not isinstance(messages, list):
            raise ProviderError(ProviderErrorKind.INVALID_OUTPUT, "缺少 messages")
        override = payload.get("max_tokens_override")
        request = self._payload(
            [dict(message) for message in messages],
            max_tokens=int(payload.get("max_tokens", CONNECTION_TEST_MAX_TOKENS)),
            json_object=bool(payload.get("json_object", True)),
            max_tokens_override=override if isinstance(override, int) else None,
        )
        try:
            data, _elapsed = await self._post(request)
        except ProviderError as exc:
            exc.receipt = self._private_receipt(request, getattr(exc, "receipt", None))
            self._redact_diagnostics(exc.details)
            raise
        receipt = self._private_receipt(request, data)
        usage = self.normalize_usage(data.get("usage")).as_dict()
        try:
            text = self._content_of(data)
        except ProviderError as exc:
            exc.receipt = receipt
            self._redact_diagnostics(exc.details)
            # 请求已得到提供方响应时，内容异常也要保留真实 usage，供任务层结算。
            exc.details.setdefault("usage", usage)
            if "max_tokens" in request:
                exc.details.setdefault("requested_max_tokens", request["max_tokens"])
                exc.message += f"；本次请求实际 max_tokens={request['max_tokens']}"
            raise
        try:
            parsed = self._parse_content(text, data)
        except InvalidModelOutput as exc:
            finish_reason = self._finish_reason_of(data)
            message = exc.message
            if finish_reason == "length":
                message += "（输出已被截断，请核对输出上限或思考设置）"
                if "max_tokens" in request:
                    message += f"；本次请求实际 max_tokens={request['max_tokens']}"
            details = {
                "stage": "model_json",
                "reason_code": "invalid_model_json",
                "body": sanitize(self._redact(text)),
                "usage": usage,
                "finish_reason": finish_reason,
                "requested_max_tokens": request.get("max_tokens"),
                **exc.details,
            }
            self._redact_diagnostics(details)
            raise ProviderError(
                ProviderErrorKind.INVALID_OUTPUT, message, details=details, receipt=receipt
            ) from exc
        parsed["_usage"] = usage
        return ProviderResult(parsed, receipt=receipt)

    def _redact(self, value: Any) -> Any:
        """按字符串值脱敏，避免在序列化后替换短凭据破坏 JSON 结构和用量。"""

        if not self._api_key:
            return value
        if isinstance(value, str):
            return value.replace(self._api_key, "[REDACTED]")
        if isinstance(value, dict):
            return {self._redact(key): self._redact(item) for key, item in value.items()}
        if isinstance(value, list):
            return [self._redact(item) for item in value]
        return value

    def _redact_diagnostics(self, details: dict[str, Any]) -> None:
        # 只替换外来文本。保留内部错误分类、截断标记和真实计量，以便调度与恢复。
        for key in ("body", "endpoint", "reasoning_snippet", "stop_reason", "finish_reason"):
            if key == "finish_reason" and details.get(key) == "length":
                continue
            if key in details:
                details[key] = self._redact(details[key])

    def _private_receipt(self, request, response):
        return {"request": self._redact(request), "response": self._redact(response)}

    def estimate_tokens(self, text: str) -> TokenEstimate:
        """保守估算：CJK 约 1 token/字，其它字符约 1 token/4 字符（依据为启发式，置信度低）。"""

        # 与上下文预算共用同一口径（见 context/budget.py），避免两处估算漂移。
        tokens = estimate_tokens_with_policy(text)
        return TokenEstimate(
            tokens=tokens,
            method=DEFAULT_ESTIMATOR.method,
            confidence=DEFAULT_ESTIMATOR.confidence,
        )

    def normalize_usage(self, raw: Mapping[str, Any] | None) -> UsageRecord:
        if not raw:
            # 未知用量：保持 None，绝不写成 0
            return UsageRecord(unknown=True)
        if not isinstance(raw, Mapping):
            return UsageRecord(unknown=True)
        payload = raw.get("usage") if isinstance(raw.get("usage"), Mapping) else raw

        def _pick(*names: str) -> int | None:
            for name in names:
                value = payload.get(name) if isinstance(payload, Mapping) else None
                if isinstance(value, int) and not isinstance(value, bool) and value >= 0:
                    return value
            return None

        input_tokens = _pick("prompt_tokens", "input_tokens")
        output_tokens = _pick("completion_tokens", "output_tokens")
        total_tokens = _pick("total_tokens")
        if total_tokens is None and (input_tokens is not None or output_tokens is not None):
            total_tokens = (input_tokens or 0) + (output_tokens or 0)
        unknown = input_tokens is None and output_tokens is None and total_tokens is None
        return UsageRecord(
            input_tokens=input_tokens,
            output_tokens=output_tokens,
            total_tokens=total_tokens,
            unknown=unknown,
            raw=dict(payload) if isinstance(payload, Mapping) else {},
        )
