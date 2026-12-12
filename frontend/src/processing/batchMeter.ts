import type { JobDetailOut } from '../api/types'
import { BatchAbortError, isBatchAbortError } from './batchRequests'
import type { BatchRuntime, RetryActions } from './batchTypes'
import { accountJob } from './batchUsage'
import { createTaskLimiter, inSharedTaskPool } from './concurrency'
import { outputRejected } from './jobCompletion'
import { unknownUsageRuns } from './retrySafety'

interface BatchControls {
  stopped: () => boolean
  abort: (reason: BatchAbortError) => void
  persist: () => void
  report: (message: string) => void
}

/** Each pool owns its reservations. The journal keeps only settled usage. */
export function createBatchMeter(runtime: BatchRuntime, actions: RetryActions, controls: BatchControls) {
  const { preferences, onUsage, onTokenLimit } = runtime.execution
  // Older journals may omit the optional cumulative cap.
  preferences.tokenLimit ??= null
  const limiter = createTaskLimiter(preferences.concurrency)
  let reserved = 0
  let warnedAtEightyPercent = false

  function usageLabel() {
    const { totalSpent, unknownRuns } = runtime
    return unknownRuns > 0
      ? `本次已知累计 ${totalSpent.toLocaleString()} tokens（另有 ${unknownRuns} 次调用用量未知，未计入）`
      : `本次累计 ${totalSpent.toLocaleString()} tokens`
  }

  function checkBudgetReminder() {
    const { tokenLimit } = preferences
    const { spent } = runtime
    if (tokenLimit === null || warnedAtEightyPercent || spent < Math.ceil(tokenLimit * 0.8)) return
    warnedAtEightyPercent = true
    const answer = window.prompt(
      `本次已使用约 ${spent.toLocaleString()} tokens，达到上限 ${tokenLimit.toLocaleString()} 的 80%。\n\n` +
        '请输入新的 Token 上限并直接继续；如果额度已经刷新，请输入 0，系统会按原上限从 0 重新计算。取消或留空将停止后续处理。',
      String(tokenLimit),
    )
    if (!answer?.trim()) throw new BatchAbortError('已在额度接近上限时停止')
    const nextLimit = Number(answer.trim())
    if (nextLimit === 0) {
      runtime.spent = 0
      onUsage?.(0)
      warnedAtEightyPercent = false
      controls.report('额度已刷新，继续后台处理…')
      return
    }
    if (!Number.isSafeInteger(nextLimit) || nextLimit <= spent + reserved) {
      throw new BatchAbortError(`新额度必须大于已使用及在途预留的 ${(spent + reserved).toLocaleString()} tokens`)
    }
    preferences.tokenLimit = nextLimit
    onTokenLimit?.(String(nextLimit))
    warnedAtEightyPercent = spent >= Math.ceil(nextLimit * 0.8)
    controls.report(`Token 上限已调整为 ${nextLimit.toLocaleString()}，继续后台处理…`)
  }

  function runMetered<T>(
    reserveEstimate: number,
    task: (available: number | null) => Promise<T>,
    shouldSkip: () => boolean = () => false,
    taskId?: string,
  ) {
    return limiter.run(() => inSharedTaskPool(preferences.concurrency, async () => {
      if (shouldSkip()) return
      if (controls.stopped()) throw new Error('批量处理已停止')
      try {
        if (preferences.tokenLimit !== null && runtime.unknownRuns > 0) {
          throw new BatchAbortError('模型用量仍未知，无法可靠执行 Token 上限')
        }
        const retry = taskId ? actions.get(taskId) : undefined
        const request = taskId ? runtime.requests[taskId] : undefined
        const existing = Boolean(request?.jobId && !retry?.paid)
        if (!existing) checkBudgetReminder()
        const { tokenLimit } = preferences
        const available = tokenLimit === null ? null : tokenLimit - runtime.spent - reserved
        if (!existing && available !== null && available <= 0) {
          throw new BatchAbortError('已达到本次 Token 使用上限')
        }
        if (retry?.paid && request && available !== null) {
          const original = 'budget' in request.input ? request.input.budget.maxInputTokens : request.input.maxInputTokens
          if (original == null || original > available) throw new BatchAbortError('剩余额度不足以按原任务上限重试。')
          reserveEstimate = original
        }
        // Only newly billed requests occupy a reservation while pending.
        const reservation = existing || available === null ? 0 : Math.min(Math.max(1, reserveEstimate), available)
        reserved += reservation
        try {
          return await task(available === null ? null : reservation)
        } finally {
          reserved = Math.max(0, reserved - reservation)
        }
      } catch (reason) {
        // Stop before the limiter can pass the slot on to a waiting request.
        if (isBatchAbortError(reason)) controls.abort(reason)
        throw reason
      }
    }))
  }

  function recordUsage(job: JobDetailOut, stage: string) {
    accountJob(runtime, job)
    controls.persist()
    onUsage?.(runtime.spent)
    try {
      if (preferences.tokenLimit !== null && unknownUsageRuns(job) > 0) {
        const detail = outputRejected(job) && job.last_error ? `。${job.last_error}` : ''
        throw new BatchAbortError(`模型没有返回${stage}用量，无法可靠执行 Token 上限，批量处理已停止${detail}`)
      }
      checkBudgetReminder()
    } catch (reason) {
      // The chapter handler needs the original stop reason before it updates its row.
      if (isBatchAbortError(reason)) controls.abort(reason)
      throw reason
    }
  }

  return { runMetered, recordUsage, usageLabel }
}
