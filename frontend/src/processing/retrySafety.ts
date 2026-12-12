import type { JobDetailOut } from '../api/types'

/** Only the original job may reconcile an uncertain call or commit a returned result. */
export function recoveryHint(job: JobDetailOut): string | null {
  if (job.state === 'NEEDS_RECONCILIATION') {
    return `原任务结果尚不明确，请先在任务详情核实（${job.id}）。`
  }
  const receipts = job.checkpoint?.dialogue_receipts
  if (['FAILED', 'PAUSED', 'PARTIAL'].includes(job.state) && job.progress?.stage !== 'output_rejected'
    && receipts && typeof receipts === 'object' && Object.keys(receipts).length) {
    return `已有对白返回，请先在任务详情选择“恢复已返回结果并继续”（${job.id}）。`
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
