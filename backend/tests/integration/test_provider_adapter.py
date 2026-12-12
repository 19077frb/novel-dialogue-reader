"""集成测试：真实 HTTP 适配器（MockTransport）与连接测试端点。

- 用 ``httpx.MockTransport`` 模拟 401/429/超时/500/坏 JSON/错 schema，验证错误映射与“绝不假成功”。
- 连接测试端点用显式启用的 FakeProvider（不发网络请求），并检查推理尝试记录与未知用量不被写成 0。
"""

from __future__ import annotations

import asyncio
import json

import httpx
import pytest
from fastapi.testclient import TestClient
from sqlalchemy import select

from fixtures.database import session_scope
from ndr.config import Settings
from ndr.domain.enums import CredentialMode, ErrorCode, InferenceRunState  # noqa: F401
from ndr.llm.adapters import ChatCompletionsAdapter
from ndr.llm.adapters.anthropic_messages import AnthropicMessagesAdapter
from ndr.llm.errors import KIND_TO_CODE, ProviderError, ProviderErrorKind
from ndr.llm.prompts.connection import ECHO_OBJECT
from ndr.storage.models import InferenceRun
from ndr.storage.run_archive import decode_archive, encode_archive
from ndr.storage.transactions import transaction

VALID_BODY = {
    "choices": [{"message": {"content": json.dumps(ECHO_OBJECT, ensure_ascii=False)}}],
    "usage": {"prompt_tokens": 12, "completion_tokens": 8, "total_tokens": 20},
}


def _adapter(handler, *, api_key: str | None = "sk-test-key") -> ChatCompletionsAdapter:
    client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    return ChatCompletionsAdapter(
        base_url="https://api.example.com/v1",
        model="example-model",
        api_key=api_key,
        client=client,
        timeout_seconds=1.0,
    )


def _run(coro):
    return asyncio.run(coro)


@pytest.mark.parametrize("content", ['{"labels":[]}', '{"labels":', ''])
def test_generate_receipt_keeps_raw_response_on_success_or_parse_failure_without_public_leak(content):
    secret = "private-credential"
    body = {"model": "returned-model", "choices": [{"finish_reason": "stop", "message": {
        "content": content, "reasoning_content": "private reasoning " + secret}}],
        "usage": {"prompt_tokens": 10, "completion_tokens": 20, "total_tokens": 30}}
    def handler(request):
        return httpx.Response(200, json=body)
    adapter = _adapter(handler, api_key=secret)
    request = {"messages": [{"role": "user", "content": "original fixture"}]}
    try:
        result = _run(adapter.generate_labels(request))
        receipt = result.receipt
        assert "reasoning_content" not in json.dumps(result)
    except ProviderError as exc:
        receipt = exc.receipt
        assert "private reasoning " not in json.dumps(exc.as_dict) or not content
        assert "receipt" not in exc.as_dict
    assert receipt["request"]["messages"] == request["messages"]
    assert receipt["response"]["model"] == "returned-model"
    assert receipt["response"]["choices"][0]["message"]["content"] == content
    assert secret not in json.dumps(receipt)


def test_http_failure_receipt_keeps_body_but_public_error_remains_bounded():
    def handler(request):
        return httpx.Response(429, text="limited private-credential " + "x" * 1000)
    with pytest.raises(ProviderError) as caught:
        _run(_adapter(handler, api_key="private-credential").generate_labels({"messages": [{"role": "user", "content": "test"}]}))
    assert len(caught.value.receipt["response"]["body"]) > 1000
    assert len(caught.value.details["body"]) <= 200
    assert "private-credential" not in json.dumps(caught.value.details)


def test_timeout_receipt_has_actual_request_but_no_invented_response_or_usage():
    def handler(request):
        raise httpx.ReadTimeout("isolated timeout", request=request)

    with pytest.raises(ProviderError) as caught:
        _run(_adapter(handler).generate_labels({"messages": [{"role": "user", "content": "test"}]}))
    assert caught.value.kind is ProviderErrorKind.TIMEOUT
    assert caught.value.receipt["request"]["model"] == "example-model"
    assert caught.value.receipt["response"] is None
    assert "usage" not in caught.value.details


@pytest.mark.parametrize("adapter_class", [ChatCompletionsAdapter, AnthropicMessagesAdapter])
@pytest.mark.parametrize("error_class", [
    httpx.ReadError, httpx.WriteError, httpx.CloseError, httpx.RemoteProtocolError,
    httpx.LocalProtocolError, httpx.ProxyError, httpx.UnsupportedProtocol,
    httpx.DecodingError, httpx.TransportError, httpx.RequestError,
])
def test_request_interruptions_keep_unknown_receipt_and_are_not_retryable(adapter_class, error_class):
    def handler(request):
        raise error_class("private-credential original fixture", request=request)

    client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    adapter = adapter_class(base_url="https://example.com", model="fixture-model", client=client)
    with pytest.raises(ProviderError) as caught:
        _run(adapter.generate_labels({"messages": [{"role": "user", "content": "test"}]}))
    error = caught.value
    assert error.kind is ProviderErrorKind.UNKNOWN_OUTCOME
    assert error.code is ErrorCode.PROVIDER_TIMEOUT and error.retryable is False
    assert "中断" in error.message and "用量未知" in error.message
    assert error.details["transport_type"] == error_class.__name__
    assert "usage" not in error.details
    assert error.receipt["request"]["model"] == "fixture-model"
    assert error.receipt["response"] is None
    assert "private-credential" not in json.dumps(error.as_dict)


@pytest.mark.parametrize("adapter_class", [ChatCompletionsAdapter, AnthropicMessagesAdapter])
def test_connection_failure_has_distinct_unsent_classification_without_invented_usage(adapter_class):
    def handler(request):
        raise httpx.ConnectError("private-credential", request=request)

    client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    adapter = adapter_class(base_url="https://example.com", model="fixture-model", client=client)
    with pytest.raises(ProviderError) as caught:
        _run(adapter.generate_labels({"messages": [{"role": "user", "content": "test"}]}))
    error = caught.value
    assert error.kind is ProviderErrorKind.CONNECTION_FAILED
    assert error.code is ErrorCode.PROVIDER_CONNECTION_FAILED and error.retryable is True
    assert "尚未发送" in error.message and "usage" not in error.details
    assert error.receipt["response"] is None
    assert "private-credential" not in json.dumps(error.as_dict)


@pytest.mark.parametrize("interrupted", [False, True])
def test_owned_client_cleanup_failure_never_discards_received_result_or_original_error(
    monkeypatch, caplog, interrupted,
):
    class ClosingClient:
        async def post(self, *args, **kwargs):
            if interrupted:
                raise httpx.ReadError("private transport evidence")
            return httpx.Response(200, json=VALID_BODY)

        async def aclose(self):
            raise RuntimeError("private cleanup details")

    monkeypatch.setattr(httpx, "AsyncClient", lambda **kwargs: ClosingClient())
    adapter = ChatCompletionsAdapter(base_url="https://example.com", model="fixture-model")
    if interrupted:
        with pytest.raises(ProviderError) as caught:
            _run(adapter.generate_labels({"messages": [{"role": "user", "content": "test"}]}))
        assert caught.value.kind is ProviderErrorKind.UNKNOWN_OUTCOME
        assert caught.value.receipt["response"] is None
    else:
        result = _run(adapter.generate_labels({"messages": [{"role": "user", "content": "test"}]}))
        assert result["_usage"]["total_tokens"] == 20
        assert result.receipt["response"] == VALID_BODY
    event = next(json.loads(record.message) for record in caplog.records
                 if record.name == "ndr.diagnostics")
    assert event["event"] == "provider_client_close_failed"
    assert event["error_type"] == "RuntimeError"
    assert "private" not in caplog.text


@pytest.mark.parametrize("timeout_class, stage", [
    (httpx.ReadTimeout, "等待模型返回"), (httpx.ConnectTimeout, "连接模型服务"),
    (httpx.WriteTimeout, "发送请求"), (httpx.PoolTimeout, "等待连接"),
])
def test_request_timeout_overrides_shared_client_and_reports_stage(timeout_class, stage):
    seen = []

    def handler(request):
        seen.append(request.extensions["timeout"])
        raise timeout_class("private transport detail", request=request)

    client = httpx.AsyncClient(transport=httpx.MockTransport(handler), timeout=5)
    adapter = ChatCompletionsAdapter(base_url="https://example.com", model="test", client=client,
                                     timeout_seconds=30, params={"timeout_seconds": 600})
    with pytest.raises(ProviderError) as caught:
        _run(adapter.generate_labels({"messages": [{"role": "user", "content": "fixture"}]}))
    assert seen == [{"connect": 600, "read": 600, "write": 600, "pool": 600}]
    assert stage in str(caught.value) and "结果未知" in str(caught.value)
    assert caught.value.details["timeout_type"] == timeout_class.__name__
    assert caught.value.details["elapsed_ms"] >= 0
    assert "private" not in str(caught.value)


def test_successful_connection_test_returns_usage_and_latency() -> None:
    seen: dict[str, str | None] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        seen["url"] = str(request.url)
        seen["auth"] = request.headers.get("authorization")
        seen["body"] = request.content.decode("utf-8")
        return httpx.Response(200, json=VALID_BODY)

    result = _run(_adapter(handler).test_connection())

    assert result.ok is True
    assert result.adapter == "chat-completions"
    assert result.latency_ms is not None
    assert result.usage is not None
    assert result.usage["input_tokens"] == 12
    assert result.usage["output_tokens"] == 8
    assert result.usage["total_tokens"] == 20
    assert result.usage["unknown"] is False
    assert seen["url"] == "https://api.example.com/v1/chat/completions"
    assert seen["auth"] == "Bearer sk-test-key"
    # 请求体里包含微型任务与 json_object 声明，但不含密钥
    assert "sk-test-key" not in (seen["body"] or "")
    assert "response_format" in (seen["body"] or "")


@pytest.mark.parametrize(
    ("status", "expected_code"),
    [
        (401, ProviderErrorKind.AUTH),
        (402, ProviderErrorKind.QUOTA_EXHAUSTED),
        (403, ProviderErrorKind.AUTH),
        (404, ProviderErrorKind.MODEL_NOT_FOUND),
        (429, ProviderErrorKind.RATE_LIMITED),
        (500, ProviderErrorKind.UNAVAILABLE),
    ],
)
def test_http_errors_map_to_stable_codes(status: int, expected_code: ProviderErrorKind) -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(status, json={"error": {"message": "boom"}})

    result = _run(_adapter(handler).test_connection())

    assert result.ok is False
    # 对外暴露的是稳定业务错误码（ErrorCode），不是内部 kind
    assert KIND_TO_CODE[expected_code].value in result.detail
    assert result.usage is None  # 失败不伪造用量


def test_quota_error_is_not_a_format_error_or_automatic_retry() -> None:
    calls = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(request)
        return httpx.Response(402, json={"error": {"message": "Insufficient Balance"}})

    result = _run(_adapter(handler).test_connection())
    assert result.ok is False
    assert "PROVIDER_QUOTA_EXHAUSTED" in result.detail
    assert "余额或额度不足" in result.detail
    assert len(calls) == 1
    assert ProviderError(ProviderErrorKind.QUOTA_EXHAUSTED, "empty").retryable is False


def test_timeout_is_mapped_and_not_reported_as_success() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        raise httpx.TimeoutException("too slow", request=request)

    result = _run(_adapter(handler).test_connection())

    assert result.ok is False
    assert ErrorCode.PROVIDER_TIMEOUT.value in result.detail


def test_non_json_and_wrong_schema_are_rejected() -> None:
    def not_json(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, text="<html>oops</html>")

    result = _run(_adapter(not_json).test_connection())
    assert result.ok is False
    assert ErrorCode.INVALID_MODEL_OUTPUT.value in result.detail

    def wrong_schema(request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200,
            json={"choices": [{"message": {"content": '{"schema_version": "9.9", "labels": 3}'}}]},
        )

    result = _run(_adapter(wrong_schema).test_connection())
    assert result.ok is False
    assert result.detail.startswith(ErrorCode.INVALID_MODEL_OUTPUT.value)


def test_connection_accepts_fenced_json_and_leaves_token_room() -> None:
    """真实提供方常把 JSON 包在 ```json 代码块里：解析要接受，且不能再用 64 token 把它截断。"""

    seen: dict[str, str] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        seen["body"] = request.content.decode("utf-8")
        fenced = "```json\n" + json.dumps(ECHO_OBJECT, ensure_ascii=False) + "\n```"
        return httpx.Response(200, json={"choices": [{"message": {"content": fenced}}]})

    result = _run(_adapter(handler).test_connection())

    assert result.ok is True
    assert json.loads(seen["body"])["max_tokens"] >= 128


@pytest.mark.parametrize("content", [
    ECHO_OBJECT,
    {"type": "text", "text": json.dumps(ECHO_OBJECT)},
    json.dumps(json.dumps(ECHO_OBJECT)),
    [{"type": "reasoning", "text": '{"labels":["wrong"]}'},
     {"type": "text", "text": '{"schema_version":"1.0",'},
     {"type": "output_text", "text": '"labels":[],}'}],
    [{"text": '{"schema_version":'}, '"1.0","labels":[]}'],
])
def test_chat_uses_only_the_complete_answer_and_preserves_receipt(content):
    calls = []
    body = {**VALID_BODY, "choices": [{"message": {"content": content}}]}

    def handler(request):
        calls.append(request)
        return httpx.Response(200, json=body)

    adapter = _adapter(handler)
    assert _run(adapter.test_connection()).ok
    parsed = _run(adapter.generate_labels({"messages": []}))
    assert parsed["labels"] == [] and parsed["_usage"]["total_tokens"] == 20
    assert parsed.receipt["response"] == body and len(calls) == 2


@pytest.mark.parametrize(("content", "reason"), [
    ([{"type": "thinking", "text": "{}"}], "stop"),
    ({"type": "reasoning", "text": "{}"}, "stop"),
    ([{"text": "{}"}, {"type": "tool_use"}], "stop"),
    ([{"text": "{}"}, {"text": None}], "stop"),
    ("{}", "content_filter"), ("{}", "tool_calls"),
    ('{"labels":[],}', "length"), (json.dumps("{}"), "length"),
    ('{"x":"private-credential"', "stop"),
])
def test_non_answers_and_truncated_repairs_are_not_results(content, reason):
    body = {**VALID_BODY, "choices": [{"message": {"content": content}, "finish_reason": reason}]}
    adapter = _adapter(lambda request: httpx.Response(200, json=body), api_key="private-credential")
    with pytest.raises(ProviderError) as caught:
        _run(adapter.generate_labels({"messages": []}))
    error = caught.value
    assert error.kind is ProviderErrorKind.INVALID_OUTPUT
    assert error.details["finish_reason"] == reason and error.details["usage"]["total_tokens"] == 20
    assert "private-credential" not in json.dumps([error.as_dict, error.receipt])


def test_complete_json_at_limit_is_accepted_without_trusting_model_metadata():
    content = '{"labels":[],"_usage":{},"_retained_format_rows":7,"_reference_repairs":["x"]}'
    body = {**VALID_BODY, "choices": [{"message": {"content": content}, "finish_reason": "length"}]}
    adapter = _adapter(lambda request: httpx.Response(200, json=body))
    result = _run(adapter.generate_labels({"messages": []}))
    assert set(result) == {"labels", "_usage"}
    assert result["_usage"]["total_tokens"] == 20 and result.receipt["response"] == body


@pytest.mark.parametrize("key", ["1", "e"])
@pytest.mark.parametrize("protocol", [ChatCompletionsAdapter, AnthropicMessagesAdapter])
def test_local_credentials_cannot_corrupt_protocol_or_usage(key, protocol):
    body = VALID_BODY if protocol is ChatCompletionsAdapter else {
        "stop_reason": "end_turn", "content": [{"type": "text", "text": json.dumps(ECHO_OBJECT)}],
        "usage": {"input_tokens": 11, "output_tokens": 9},
    }
    client = httpx.AsyncClient(transport=httpx.MockTransport(lambda _: httpx.Response(200, json=body)))
    adapter = protocol(base_url="https://example.invalid", model="fixture", api_key=key, client=client)
    assert _run(adapter.test_connection()).ok
    parsed = _run(adapter.generate_labels({"messages": [{"role": "user", "content": "test"}]}))
    assert parsed["schema_version"] == "1.0" and parsed["_usage"]["total_tokens"] == 20


def test_credential_does_not_change_retry_or_billing_fields():
    body = {**VALID_BODY, "choices": [{"finish_reason": "length", "message": {"content": '{"a":'}}]}
    adapter = _adapter(lambda _: httpx.Response(200, json=body), api_key="e")
    with pytest.raises(ProviderError) as caught:
        _run(adapter.generate_labels({"messages": []}))
    details = caught.value.details
    assert details["finish_reason"] == "length" and details["reason_code"] == "invalid_model_json"
    assert details["usage"]["total_tokens"] == 20


@pytest.mark.parametrize("field", ["model", "reasoning", "diagnostics"])
@pytest.mark.parametrize("invalid", ['"\ud800"', "[" * 500 + "]" * 500, "1e999"])
def test_malformed_text_and_metadata_keep_serializable_error_and_usage(field, invalid):
    # Raw wire bytes also cover invalid UTF-16 surrogate escapes inside JSON strings.
    content = '{"x":' + invalid + '}' if field == "model" else "{}"
    message = {"content": content, "reasoning_content": "bad" if field == "reasoning" else ""}
    body = {**VALID_BODY, "choices": [{"message": message}], "extra": "bad" if field == "diagnostics" else ""}
    wire = json.dumps(body).replace('"bad"', invalid).encode("utf-8", "backslashreplace")
    adapter = _adapter(lambda _: httpx.Response(200, content=wire))
    with pytest.raises(ProviderError) as caught:
        _run(adapter.generate_labels({"messages": []}))
    error = caught.value
    assert error.kind is ProviderErrorKind.INVALID_OUTPUT
    assert error.details["usage"]["total_tokens"] == 20
    saved = decode_archive(encode_archive({"receipt": error.receipt, "error": error.as_dict}))
    assert saved["receipt"]["response"] == error.receipt["response"]


def test_direct_json_body_cannot_hide_conflicting_keys():
    wire = '{"choices":[{"message":{"content":{"labels":null,"labels":[]}}}]}'
    adapter = _adapter(lambda _: httpx.Response(200, text=wire))
    with pytest.raises(ProviderError) as caught:
        _run(adapter.generate_labels({"messages": []}))
    assert caught.value.details["reason_code"] == "invalid_response_json"


def test_profile_timeout_override_is_local_and_effective() -> None:
    """`params.timeout_seconds` 是本地覆盖：既生效，又不会被发进请求体。"""

    seen: dict[str, str] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        seen["body"] = request.content.decode("utf-8")
        return httpx.Response(200, json=VALID_BODY)

    client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    adapter = ChatCompletionsAdapter(
        base_url="https://api.example.com/v1",
        model="example-model",
        api_key="sk-test-key",
        params={"timeout_seconds": 5, "temperature": 0.2},
        client=client,
        timeout_seconds=30.0,
    )

    result = _run(adapter.test_connection())

    assert result.ok is True
    assert adapter._timeout == 5.0  # noqa: SLF001 - 断言本地覆盖确实生效
    body = json.loads(seen["body"])
    assert "timeout_seconds" not in body  # 本地参数不发给提供方
    assert body["temperature"] == 0.2


def test_truncated_model_output_is_reported_with_snippet() -> None:
    """max_tokens 截断会得到不完整 JSON：失败详情必须带原始片段与解析原因，便于定位真实提供方。"""

    truncated = json.dumps(ECHO_OBJECT, ensure_ascii=False)[:35]

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200,
            json={
                "choices": [{"message": {"content": truncated}}],
                "usage": {"prompt_tokens": 132, "completion_tokens": 64, "total_tokens": 196},
            },
        )

    result = _run(_adapter(handler).test_connection())

    assert result.ok is False
    assert result.detail.startswith(ErrorCode.INVALID_MODEL_OUTPUT.value)
    assert "原始输出片段" in result.detail
    assert truncated[:20] in result.detail
    # 真用量照实回报（不因为解析失败就丢掉提供方给的 usage）
    assert result.usage is not None and result.usage["output_tokens"] == 64


def test_empty_message_content_reports_response_snippet() -> None:
    """有的兼容服务把内容放在别的字段：content 为空时要把响应片段带出来。"""

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200,
            json={
                "choices": [{"message": {"content": "", "reasoning_content": "thinking..."}}],
                "usage": {"prompt_tokens": 5, "completion_tokens": 3, "total_tokens": 8},
            },
        )

    result = _run(_adapter(handler).test_connection())

    assert result.ok is False
    assert "响应片段" in result.detail
    assert "reasoning_content" in result.detail


def test_empty_content_with_finish_reason_length_is_actionable() -> None:
    """推理模型把输出预算花在思考上时 content 为空：错误信息要指出 finish_reason 与可行做法。"""

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200,
            json={
                "choices": [
                    {
                        "finish_reason": "length",
                        "message": {"content": "", "reasoning_content": "先想一想要不要回答……"},
                    }
                ],
                "usage": {"prompt_tokens": 900, "completion_tokens": 800, "total_tokens": 1700},
            },
        )

    result = _run(_adapter(handler).test_connection())

    assert result.ok is False
    assert "finish_reason=length" in result.detail
    assert "max_tokens" in result.detail  # 告诉用户去哪里提高输出上限


def test_generate_labels_reports_actual_output_limit_and_preserves_usage() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        assert json.loads(request.content)["max_tokens"] == 128000
        return httpx.Response(
            200,
            json={
                "choices": [
                    {
                        "finish_reason": "length",
                        "message": {"content": "", "reasoning_content": "thinking"},
                    }
                ],
                "usage": {"prompt_tokens": 8130, "completion_tokens": 4096, "total_tokens": 12226},
            },
        )

    with pytest.raises(ProviderError) as caught:
        _run(_adapter(handler).generate_labels({"messages": [], "max_tokens_override": 128000}))
    assert "实际 max_tokens=128000" in caught.value.message
    assert "4000" not in caught.value.message
    assert caught.value.details["requested_max_tokens"] == 128000
    assert caught.value.details["usage"]["total_tokens"] == 12226


def test_generate_labels_empty_content_keeps_response_snippet() -> None:
    """标注链路同样要带原始片段与线索（任务错误信息会展示它）。"""

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200,
            json={
                "choices": [
                    {
                        "finish_reason": "length",
                        "message": {"content": "", "reasoning_content": "x" * 30},
                    }
                ]
            },
        )

    with pytest.raises(ProviderError) as excinfo:
        _run(
            _adapter(handler).generate_labels(
                {"messages": [{"role": "user", "content": "hi"}], "max_tokens": 800}
            )
        )

    error = excinfo.value
    assert error.kind is ProviderErrorKind.INVALID_OUTPUT
    assert "reasoning_content" in error.message
    assert "finish_reason=length" in error.message
    assert error.details["body"]  # 脱敏后的响应片段


def test_truncated_json_reports_finish_reason_and_honours_max_tokens_override() -> None:
    """输出被 max_tokens 截断时：错误里要有 finish_reason，重试用的显式上限要盖过 profile 参数。"""

    seen: dict[str, str] = {}
    truncated = '{"schema_version":"1.0","gap_decisions":[{"gap_id"'

    def handler(request: httpx.Request) -> httpx.Response:
        seen["body"] = request.content.decode("utf-8")
        return httpx.Response(
            200,
            json={
                "choices": [{"finish_reason": "length", "message": {"content": truncated}}],
                "usage": {"prompt_tokens": 100, "completion_tokens": 16000},
            },
        )

    client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    adapter = ChatCompletionsAdapter(
        base_url="https://api.example.com/v1",
        model="example-model",
        api_key="sk-test-key",
        params={"max_tokens": 16000},
        client=client,
        timeout_seconds=30.0,
    )

    with pytest.raises(ProviderError) as excinfo:
        _run(
            adapter.generate_labels(
                {
                    "messages": [{"role": "user", "content": "hi"}],
                    "max_tokens": 800,
                    "max_tokens_override": 64000,
                }
            )
        )

    error = excinfo.value
    assert error.kind is ProviderErrorKind.INVALID_OUTPUT
    assert error.details["finish_reason"] == "length"
    assert "截断" in error.message
    assert error.details["requested_max_tokens"] == 64000 and "重试会自动" not in error.message
    assert error.details["usage"]["output_tokens"] == 16000  # 失败也保留真实用量
    assert json.loads(seen["body"])["max_tokens"] == 64000  # override 优先于 profile 的 16000


def test_generate_labels_returns_parsed_object_and_surfaces_errors() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200,
            json={
                "choices": [
                    {"message": {"content": json.dumps({"schema_version": "1.0", "labels": []})}}
                ],
                "usage": {"prompt_tokens": 3, "completion_tokens": 1},
            },
        )

    parsed = _run(
        _adapter(handler).generate_labels({"messages": [{"role": "user", "content": "x"}]})
    )
    assert parsed["schema_version"] == "1.0"
    assert parsed["_usage"]["total_tokens"] == 4

    def broken(request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200,
            json={
                "choices": [{"message": {"content": "不是 JSON"}}],
                "usage": {"prompt_tokens": 9, "completion_tokens": 3, "total_tokens": 12},
            },
        )

    with pytest.raises(ProviderError) as excinfo:
        _run(_adapter(broken).generate_labels({"messages": [{"role": "user", "content": "x"}]}))
    assert excinfo.value.kind is ProviderErrorKind.INVALID_OUTPUT
    assert excinfo.value.details["usage"]["total_tokens"] == 12


@pytest.mark.parametrize(
    "forged", [None, "fake", {"total_tokens": 0, "unknown": False, "journal_replay": True}]
)
@pytest.mark.parametrize("provided", [True, False])
def test_model_body_cannot_override_transport_usage(forged, provided) -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        body = {
            "choices": [{"message": {"content": json.dumps({"labels": [], "_usage": forged})}}]
        }
        if provided:
            body["usage"] = {"prompt_tokens": 12, "completion_tokens": 8, "total_tokens": 20}
        return httpx.Response(200, json=body)

    parsed = _run(_adapter(handler).generate_labels({"messages": []}))
    assert parsed["labels"] == []
    assert parsed["_usage"]["unknown"] is not provided
    assert parsed["_usage"]["total_tokens"] == (20 if provided else None)
    assert "journal_replay" not in parsed["_usage"]


@pytest.mark.parametrize("invalid", [True, False, -1, "20", 1.5, None])
def test_invalid_provider_counters_remain_unknown(invalid) -> None:
    usage = _adapter(lambda request: httpx.Response(200, json={})).normalize_usage(
        {"prompt_tokens": invalid, "completion_tokens": invalid, "total_tokens": invalid}
    )
    assert usage.unknown is True
    assert usage.total_tokens is None
    assert usage.input_tokens is None
    assert usage.output_tokens is None


@pytest.mark.parametrize("invalid", [[], "20", 20, True])
def test_non_mapping_provider_usage_remains_unknown(invalid) -> None:
    usage = _adapter(lambda request: httpx.Response(200, json={})).normalize_usage(invalid)
    assert usage.unknown is True
    assert usage.total_tokens is None


def test_zero_and_partial_valid_provider_usage_are_preserved() -> None:
    adapter = _adapter(lambda request: httpx.Response(200, json={}))
    zero = adapter.normalize_usage({"total_tokens": 0})
    assert zero.unknown is False
    assert zero.total_tokens == 0
    partial = adapter.normalize_usage({"prompt_tokens": 12, "completion_tokens": -1})
    assert partial.input_tokens == 12
    assert partial.output_tokens is None
    assert partial.total_tokens == 12
    assert partial.unknown is False


def test_error_details_never_contain_the_key() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(401, text="unauthorized: Bearer sk-test-key is invalid")

    with pytest.raises(ProviderError) as excinfo:
        _run(_adapter(handler).generate_labels({"messages": [{"role": "user", "content": "x"}]}))
    error = excinfo.value
    assert error.kind is ProviderErrorKind.AUTH
    assert "sk-test-key" not in json.dumps(error.details, ensure_ascii=False)


# --- 连接测试端点（FakeProvider，不访问网络） ---


def test_connection_endpoint_with_fake_provider_records_run(
    fake_provider_client: TestClient, tmp_path
) -> None:
    created = fake_provider_client.post(
        "/api/model-profiles",
        json={
            "name": "测试提供方",
            "protocol": "fake-provider",
            "base_url": "http://127.0.0.1:1",
            "model": "fake-model",
            "credential_mode": "none",
        },
    )
    assert created.status_code == 201, created.text
    profile_id = created.json()["data"]["id"]

    response = fake_provider_client.post(
        "/api/model-profiles/test", json={"profile_id": profile_id}
    )
    assert response.status_code == 200, response.text
    data = response.json()["data"]

    assert data["ok"] is True
    assert data["adapter"] == "fake-provider"
    assert data["usage_unknown"] is True  # FakeProvider 没有真实 usage
    assert data["run_id"]

    settings = fake_provider_client.app.state.settings
    with session_scope(settings) as factory, transaction(factory) as session:
        run = session.get(InferenceRun, data["run_id"])
        assert run is not None
        assert run.state is InferenceRunState.SUCCEEDED
        assert run.usage_json is None  # 未知用量保持 NULL，不写成 0
        snapshot = json.loads(run.profile_snapshot_json)
        assert snapshot["purpose"] == "connection-test"
        assert "api_key" not in run.profile_snapshot_json


def test_connection_endpoint_refuses_fake_provider_without_enablement(
    migrated_client: TestClient,
) -> None:
    profile_id = migrated_client.post(
        "/api/model-profiles",
        json={
            "name": "测试提供方",
            "protocol": "fake-provider",
            "base_url": "http://127.0.0.1:1",
            "model": "fake-model",
            "credential_mode": "none",
        },
    ).json()["data"]["id"]

    response = migrated_client.post("/api/model-profiles/test", json={"profile_id": profile_id})
    assert response.status_code == 422
    assert "FakeProvider 未启用" in response.json()["error"]["message"]


def test_connection_endpoint_accepts_draft_and_cleans_up_key(
    fake_provider_client: TestClient,
) -> None:
    response = fake_provider_client.post(
        "/api/model-profiles/test",
        json={
            "draft": {
                "name": "临时草稿",
                "protocol": "fake-provider",
                "base_url": "http://127.0.0.1:1",
                "model": "fake-model",
                "credential_mode": "session",
                "api_key": "sk-draft-secret",
            }
        },
    )
    assert response.status_code == 200, response.text
    assert response.json()["data"]["ok"] is True
    assert "sk-draft-secret" not in response.text

    credentials = fake_provider_client.app.state.credentials
    assert credentials.session.refs() == ()  # 草稿密钥用完即清理
    assert fake_provider_client.get("/api/model-profiles").json()["data"] == []  # 草稿不落库


def test_connection_endpoint_requires_profile_or_draft(fake_provider_client: TestClient) -> None:
    response = fake_provider_client.post("/api/model-profiles/test", json={})
    assert response.status_code == 422

    both = fake_provider_client.post(
        "/api/model-profiles/test",
        json={
            "profile_id": "x",
            "draft": {
                "name": "n",
                "protocol": "fake-provider",
                "base_url": "http://127.0.0.1:1",
                "model": "m",
            },
        },
    )
    assert both.status_code == 422


def test_connection_endpoint_reports_failure_without_fake_success(tmp_path, monkeypatch) -> None:
    """真实适配器连不上时必须是失败：错误码 + 推理尝试 FAILED + usage 为 NULL。"""

    from ndr.app import create_app
    from ndr.storage.migrate import run_migrations

    original_client = httpx.AsyncClient

    def disconnected(request):
        raise httpx.ConnectError("isolated connection failure", request=request)

    monkeypatch.setattr(httpx, "AsyncClient", lambda **kwargs: original_client(
        transport=httpx.MockTransport(disconnected), **kwargs,
    ))

    settings = Settings(
        data_dir=tmp_path / "data",
        credential_backend="session",
        allow_fake_provider=False,
        llm_timeout_seconds=2.0,
    )
    run_migrations(settings)
    app = create_app(settings)
    with TestClient(app) as client:
        created = client.post(
            "/api/model-profiles",
            json={
                "name": "连不上的地址",
                "protocol": "chat-completions-compatible",
                "base_url": "http://127.0.0.1:9/v1",
                "model": "no-such-model",
                "credential_mode": "none",
            },
        ).json()["data"]

        response = client.post("/api/model-profiles/test", json={"profile_id": created["id"]})

    assert response.status_code == 200
    data = response.json()["data"]
    assert data["ok"] is False
    assert data["error_code"] == "PROVIDER_CONNECTION_FAILED"
    assert data["usage"] is None and data["usage_unknown"] is True

    with session_scope(settings) as factory, transaction(factory) as session:
        runs = list(session.execute(select(InferenceRun)).scalars())
        assert len(runs) == 1
        assert runs[0].state is InferenceRunState.FAILED
        assert runs[0].usage_json is None
        assert runs[0].error_code == "PROVIDER_CONNECTION_FAILED"
