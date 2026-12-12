"""Distinguish unusable model answers from unsaved, replayable receipts."""

import json

from ..domain.enums import JobKind, JobState
from ..json_values import json_object
from ..storage.models import Job

OUTPUT_REJECTED = "output_rejected"


def output_truncated(error: Exception | None) -> bool:
    details = getattr(error, "details", None)
    return isinstance(details, dict) and details.get("finish_reason") == "length"


def pause_for_output(
    job: Job, detail: str, *, error: Exception | None = None, **progress: object,
) -> None:
    if output_truncated(error):
        progress["output_truncated"] = True
        limit = error.details.get("requested_max_tokens")
        limit_hint = f"（本次上限 {limit:,} Token）" if type(limit) is int else ""
        detail = f"模型输出已截断{limit_hint}。请在「模型配置 → 生成参数」核对输出上限后再重试。"
    job.state = JobState.PAUSED
    job.progress_json = json.dumps({"stage": OUTPUT_REJECTED, **progress}, ensure_ascii=False)
    if job.kind is JobKind.CHARACTER_ROSTER:
        next_step = "未更新人物名单，请重新分析本章人物"
    elif job.kind is JobKind.CHARACTER_MERGE:
        next_step = "未合并人物，请在全书人物页重新分析"
    else:
        next_step = "已保留进度，可继续处理剩余窗口"
    if progress.get("output_truncated"):
        job.last_error = f"{detail}{next_step}，可能再次计费。"
    else:
        job.last_error = f"模型返回的内容无法安全使用。{next_step}，可能再次计费。{detail[:1024]}"


def output_rejected(job: Job) -> bool:
    return (job.state is JobState.PAUSED
            and json_object(job.progress_json).get("stage") == OUTPUT_REJECTED)
