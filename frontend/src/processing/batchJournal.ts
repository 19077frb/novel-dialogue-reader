import { saveBatchHistory } from './batchHistory'
import type { BatchExecution, BatchProgressSnapshot, BatchRuntime, SavedBatch } from './batchTypes'
import { assertWorkflowOwnership, readJournal, writeJournal } from './journal'

export function readSavedBatch(bookId: string) {
  const saved = readJournal<SavedBatch>(`batch:${bookId}`)
  if (!saved) return null
  const { execution, snapshot } = saved
  if (saved.schema !== 1 || execution?.bookId !== bookId || !execution.bookVersionId || !execution.preferences
    || !Array.isArray(execution.requested) || !Array.isArray(execution.plans)
    || !Array.isArray(snapshot?.tasks) || !snapshot.chapterStates || !Number.isFinite(snapshot.startedAt)
    || !Array.isArray(saved.accounted) || !saved.requests || ![saved.spent, saved.totalSpent, saved.unknownRuns].every(Number.isFinite)
    || Object.values(saved.requests).some(request => !request?.jobId && !request?.input?.idempotencyKey)) {
    throw new Error('保存的批量任务记录不完整，请先核实任务详情，勿重复提交。')
  }
  return saved
}

/** Strip previews and diagnostics before either queue or execution storage. */
export function storedBatchExecution(execution: BatchExecution): BatchExecution {
  const plans = execution.plans.map(plan => {
    const windows = (plan.estimate.windows ?? []).map(window => ({
      window_id: window.window_id,
      ordinal: window.ordinal,
      target_count: window.target_count,
      estimated_tokens: window.estimated_tokens,
      processing_status: window.processing_status,
    }))
    return { ...plan, estimate: { ...plan.estimate, windows } }
  })
  return { ...execution, plans }
}

export function writeSavedBatch(bookId: string, saved?: BatchRuntime, snapshot?: BatchProgressSnapshot) {
  assertWorkflowOwnership(`processing:${bookId}`)
  if (!saved || !snapshot) return
  if (!snapshot.running && saved.execution.expandable && saved.automatic?.versionId === saved.execution.bookVersionId) {
    // A late acknowledgement may be reconciled after the original pool finished.
    const { spent, totalSpent, unknownRuns } = saved
    Object.assign(saved.automatic, { spent, totalSpent, unknownRuns })
  }
  const execution = storedBatchExecution(saved.execution)
  writeJournal(`batch:${bookId}`, { schema: 1, snapshot, execution,
    requests: saved.requests, accounted: [...saved.accounted], partialUsage: saved.partialUsage,
    spent: saved.spent, totalSpent: saved.totalSpent, unknownRuns: saved.unknownRuns, automatic: saved.automatic } satisfies SavedBatch)
  if (execution.queueId) saveBatchHistory(execution.queueId, snapshot.tasks)
}

export function saveAutomaticHistory(runtime: BatchRuntime, snapshot: BatchProgressSnapshot) {
  const { bookVersionId, expandable } = runtime.execution
  const previous = runtime.automatic?.versionId === bookVersionId ? runtime.automatic : undefined
  if (!expandable && !previous) return
  const held = new Set(previous?.held)
  const unresolved = new Set(previous?.unresolved)
  const confirmed = new Set(previous?.confirmed)
  for (const [id, progress] of Object.entries(snapshot.chapterStates)) {
    if (progress.state === 'processed') {
      held.delete(id)
      confirmed.delete(id)
      unresolved.delete(id)
    } else if (expandable && (progress.state === 'stopped' || progress.state === 'failed')) held.add(id)
  }
  for (const task of snapshot.tasks) {
    if (snapshot.chapterStates[task.chapterId]?.state === 'processed') continue
    if ((task.state === 'failed' && !task.retryable) || (task.state === 'cancelled' && task.jobId && task.retryable === false)) {
      unresolved.add(task.chapterId)
    }
    if (task.type === 'roster' && task.state === 'completed') confirmed.add(task.chapterId)
  }
  const history = expandable ? {
    versionId: bookVersionId, spent: runtime.spent, totalSpent: runtime.totalSpent, unknownRuns: runtime.unknownRuns,
    blocked: Boolean(snapshot.interrupted || snapshot.tasks.some(task => task.state === 'failed')
      || Object.values(snapshot.chapterStates).some(chapter => chapter.state === 'failed')),
  } : previous!
  runtime.automatic = { ...history, held: [...held],
    unresolved: unresolved.size ? [...unresolved] : undefined, confirmed: confirmed.size ? [...confirmed] : undefined }
}
