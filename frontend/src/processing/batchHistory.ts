/** Display-only receipts; never used to dispatch or retry work. */
import type { BatchProgressSnapshot, BatchTaskProgress } from '../components/BatchProcessor'
import { readJournal, writeJournal, removeJournal } from './journal'

/** Derive the range status from the persisted outcomes after the stop flag clears. */
export function batchPhase(snapshot: BatchProgressSnapshot) {
  if (snapshot.running) return 'running'
  const chapters = Object.values(snapshot.chapterStates ?? {})
  if (snapshot.tasks.some(task => task.state === 'failed') || chapters.some(chapter => chapter.state === 'failed')) return 'failed'
  if (snapshot.stopRequested || snapshot.interrupted || chapters.some(chapter => chapter.state === 'stopped')
    || snapshot.tasks.some(task => task.state === 'cancelled' && snapshot.chapterStates?.[task.chapterId]?.state !== 'processed')) return 'cancelled'
  return 'completed'
}

export function saveBatchHistory(queueId: string, tasks: BatchTaskProgress[]) {
  if (JSON.stringify(readBatchHistory(queueId)) !== JSON.stringify(tasks)) {
    writeJournal(`batch-history:${queueId}`, tasks)
  }
}

export function readBatchHistory(queueId: string) {
  return readJournal<BatchTaskProgress[]>(`batch-history:${queueId}`)
}

export function pruneBatchHistory(retainedIds: Set<string>) {
  for (const key of Object.keys(localStorage)) {
    const prefix = 'ndr:tasks:v1:batch-history:'
    if (key.startsWith(prefix) && !retainedIds.has(key.slice(prefix.length))) {
      removeJournal(key.slice('ndr:tasks:v1:'.length))
    }
  }
}
