/** Read the same snapshot in executors and React without importing the queue runner. */
import type { CharacterAutoMergeIn } from '../api/types'
import type { BatchExecution } from './batchTypes'
import type { SingleWorkflow } from './singleWorkflow'
import { readJournal } from './journal'

type Payload = { type: 'single'; work: SingleWorkflow }
  | { type: 'batch'; work: BatchExecution }
  | { type: 'merge'; input: CharacterAutoMergeIn }
export interface QueueAdmission {
  id: string; bookId: string; versionId: string; title: string; keys: string[]
  phase: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled'
  payload: Payload; error: string | null; jobId?: string; createdAt: number; stopRequested?: boolean
  bookTitle?: string
  waiting?: { reason: string; jobId?: string; title?: string }
}

export const ADMISSIONS_KEY = 'admissions'
let snapshot: QueueAdmission[] = []
let raw: string | null = null
export function getAdmissions(): QueueAdmission[] {
  const next = localStorage.getItem(`ndr:tasks:v1:${ADMISSIONS_KEY}`)
  if (raw !== next) {
    const items = readJournal<QueueAdmission[]>(ADMISSIONS_KEY) ?? []
    if (!Array.isArray(items)) throw new Error('保存的任务队列格式无效，请勿重复启动模型任务。')
    raw = next; snapshot = items
  }
  return snapshot
}
