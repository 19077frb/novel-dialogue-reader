import { fetchJob } from '../api/books'
import { fetchJobRecovery, fetchRecentJobs } from '../api/jobs'
import type { JobDetailOut } from '../api/types'
import type { BatchRuntime, BatchTaskProgress, RetryActions } from './batchTypes'
import { mapWithConcurrency } from './concurrency'
import { outputRejected } from './jobCompletion'
import { checkJobScope, dispatchBlock, recoveryHint, unknownUsageRuns } from './retrySafety'
import { jobServiceErrorCode, ServiceBlockedError } from './serviceGate'

export class BatchAbortError extends Error {}

export function canRetryJob(job: JobDetailOut, tokenLimit: number | null): boolean {
  if (recoveryHint(job) || (tokenLimit !== null && unknownUsageRuns(job) > 0)) return false
  return job.state === 'FAILED' || outputRejected(job)
}

export function batchJobError(job: JobDetailOut, fallback: string): Error {
  const hint = dispatchBlock(job)
  if (hint) return new BatchAbortError(hint)
  const message = job.last_error || fallback
  const serviceBlocked = Boolean(jobServiceErrorCode(job))
  return serviceBlocked ? new BatchAbortError(`${message}；批量已停止继续派发，请先解决模型服务问题，再重试未完成任务。`) : new Error(message)
}

export function isBatchAbortError(reason: unknown): reason is BatchAbortError {
  return reason instanceof BatchAbortError || reason instanceof ServiceBlockedError
}

export function pendingReview(job: JobDetailOut, windowId: string | null) {
  return job.state === 'NEEDS_RECONCILIATION' && !!windowId
    && job.windows?.some(window => window.state === 'COMPLETED' && (window.window_id === windowId
      || (job.range?.answer_batch_version || job.checkpoint?.answer_splits)
        && window.window_id === job.progress?.window_id))
}

/** Only a verified, single target can be resumed from a batch button. */
function matchesRetryTarget(job: JobDetailOut, task: BatchTaskProgress) {
  if (!Number.isInteger(job.calls) || job.range?.chapter_id !== task.chapterId) return false
  if (task.type === 'roster') return job.kind === 'CHARACTER_ROSTER'
  const ids = job.range.selected_window_ids
  return job.kind === 'INFERENCE' && Array.isArray(ids) && ids.length === 1 && ids[0] === task.windowId
}

export async function inspectRetryRequests(saved: BatchRuntime, tasks: BatchTaskProgress[], selectedId?: string) {
  const { bookId } = saved.execution
  const actions: RetryActions = new Map()
  const results = await mapWithConcurrency(tasks, 4, async task => {
    const request = saved.requests[task.id]
    const jobId = task.jobId ?? request?.jobId
    if (!jobId && !request?.input.idempotencyKey) return { task, job: undefined, verified: false }
    const job = jobId ? await fetchJob(jobId) : (await fetchRecentJobs({ bookId,
      versionId: saved.execution.bookVersionId, idempotencyKey: request!.input.idempotencyKey, limit: 1 }))[0]
    if (job) checkJobScope(job, bookId, saved.execution.bookVersionId)
    let hint = job && recoveryHint(job)
    const resumeDialogue = job?.kind === 'INFERENCE' && job.range?.output_protocol === 'expression-production-1'
      && ['PAUSED', 'PARTIAL'].includes(job.state)
    if (resumeDialogue) hint ??= '重试时会继续原任务，已保存的批次会保留，可能再次计费。'
    if (job && (hint || job.kind === 'CHARACTER_ROSTER' && ['FAILED', 'PAUSED', 'PARTIAL'].includes(job.state) && !outputRejected(job))) {
      const selected = !selectedId || selectedId === task.id
      const matches = request && request.type === task.type && (!request.jobId || request.jobId === job.id)
        && job.book_id === bookId && job.book_version_id === saved.execution.bookVersionId && matchesRetryTarget(job, task)
      if (matches || job.kind === 'CHARACTER_ROSTER') {
        const { actions: options } = await fetchJobRecovery(job.id)
        const option = options?.find(item => item.action === 'resume')
          ?? options?.find(item => item.action === 'reconcile_retry')
        if (option) {
          if (option.action === 'resume' && !option.paid) hint = '重试时会先恢复原任务已返回的结果。'
          if (selected && matches) {
            actions.set(task.id, { jobId: job.id, calls: job.calls,
              action: option.action === 'resume' ? 'resume' : 'retry', paid: option.paid })
          }
        } else if (job.checkpoint?.superseded_by) {
          hint = '本章已有新的人物任务，请查看新任务。'
        }
      }
      if (selected && (job.state === 'NEEDS_RECONCILIATION' || resumeDialogue) && !matches) {
        hint = '原任务范围不明确，请在任务详情核对章节和窗口。'
      }
    }
    return { task, job, verified: true, hint }
  })
  return { actions, results }
}
