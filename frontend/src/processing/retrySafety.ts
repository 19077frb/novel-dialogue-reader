import type { JobDetailOut } from '../api/types'

/** Only the original job may reconcile an uncertain call or commit a returned result. */
export function recoveryHint(job: JobDetailOut): string | null {
  if (job.state === 'NEEDS_RECONCILIATION') {
    return '原请求结果尚不明确。可直接重试，服务商可能重复计费。'
  }
  const receipts = job.checkpoint?.dialogue_receipts
  if (['FAILED', 'PAUSED', 'PARTIAL'].includes(job.state) && job.progress?.stage !== 'output_rejected'
    && receipts && typeof receipts === 'object' && Object.keys(receipts).length) {
    return `已有对白返回，请先在任务详情选择“恢复已返回结果并继续”（${job.id}）。`
  }
  return null
}

/** Preserve the original failure for an explicit retry, but stop new dispatch. */
export function dispatchBlock(job: JobDetailOut): string | null {
  const hint = recoveryHint(job)
  if (hint) return hint
  if (job.progress?.stage === 'output_rejected'
      && (job.progress.output_truncated === true
        || /finish_reason=length|输出已被截断/.test(job.last_error ?? ''))) {
    return `${job.last_error || '模型输出被截断，请检查单次输出上限。'} 后续任务已停止派发。`
  }
  return null
}

export function checkJobScope(job: JobDetailOut, bookId: string, versionId: string) {
  if ((job.book_id && job.book_id !== bookId) || (job.book_version_id && job.book_version_id !== versionId)) {
    throw new Error('原任务书籍版本不匹配，未重试，请重新读取任务详情。')
  }
}

export function unknownUsageRuns(job: JobDetailOut) {
  const count = job.usage?.unknown_runs
  return Math.max(job.unknown_usage_runs ?? 0, typeof count === 'number' && Number.isFinite(count) ? count : 0)
}
