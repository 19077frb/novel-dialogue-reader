import type { JobDetailOut } from '../api/types'

export type NoticeKind = JobDetailOut['kind'] | 'CONFIRM' | 'VOLUMES' | 'PREVIEW' | 'BATCH' | 'SINGLE' | 'AUTO'
export type NoticePhase = 'running' | 'completed' | 'failed' | 'stopping' | 'stopped' | 'paused' | 'unknown' | 'partial' | 'budget'
export interface TaskNotice {
  key: string
  kind: NoticeKind
  state: NoticePhase
  bookId?: string | null
  chapterId?: string | null
  chapterTitle?: string | null
  chapterNumber?: number
  source?: '自动' | '批量' | '单章'
  windowNumber?: number
  windowCount?: number
}

export function noticePhase(state: JobDetailOut['state']): NoticePhase | null {
  switch (state) {
    case 'QUEUED': return null
    case 'RUNNING': return 'running'
    case 'COMPLETED': return 'completed'
    case 'FAILED': return 'failed'
    case 'PAUSING': return 'stopping'
    case 'PAUSED': return 'paused'
    case 'PARTIAL': return 'partial'
    case 'BUDGET_EXHAUSTED': return 'budget'
    case 'NEEDS_RECONCILIATION': return 'unknown'
  }
}

// Confirmation and file operations can begin and end between two queue reads.
// Only publish identifiers and the short state, never request or error data.
const operations = ['CONFIRM', 'IMPORT', 'EXPORT', 'VOLUMES', 'RECOMPUTE'] as const
type Operation = Pick<TaskNotice, 'bookId' | 'chapterId'> & { kind: typeof operations[number] }
const shortKinds = [...operations, 'AUTO', 'CHARACTER_ROSTER', 'RECHECK'] as const
type Signal = (Pick<TaskNotice, 'key' | 'bookId' | 'chapterId' | 'state'> & { kind: typeof shortKinds[number] })
  | { jobId: string; chapterId?: string | null }
const pending = new Map<string, Signal>()
const subscribers = new Set<(signal: Signal) => void>()
const channelName = 'ndr:task-activity:v1'

let channel: BroadcastChannel | undefined

function deliver(signal: Signal) {
  for (const receive of subscribers) {
    try { receive(signal) } catch { /* A notice cannot fail a task. */ }
  }
}

function broadcast(signal: Signal) {
  deliver(signal)
  try {
    const sender = channel ?? new BroadcastChannel(channelName)
    sender.postMessage(signal)
    if (!channel) sender.close()
  } catch { /* Same-tab notices are available without cross-tab messaging. */ }
}

export function watchTaskSignals(receive: (signal: Signal) => void) {
  subscribers.add(receive)
  pending.forEach(receive)
  try {
    channel ??= new BroadcastChannel(channelName)
    channel.onmessage = ({ data }: MessageEvent<Signal>) => {
      if (!data || typeof data !== 'object') return
      if (data.chapterId != null && typeof data.chapterId !== 'string') return
      if ('jobId' in data) {
        if (typeof data.jobId === 'string' && /^[\w-]+$/.test(data.jobId)) deliver({ jobId: data.jobId, chapterId: data.chapterId })
      } else if (typeof data.key === 'string' && shortKinds.includes(data.kind)
        && (data.bookId == null || typeof data.bookId === 'string')
        && ['running', 'completed', 'failed', 'unknown', 'budget', 'stopped'].includes(data.state)) {
        // Do not render any extra fields received from another tab.
        const { key, state, kind, bookId, chapterId } = data
        deliver({ key, state, kind, bookId, chapterId })
      }
    }
  } catch { /* Optional in embedded browsers. */ }
  return () => {
    subscribers.delete(receive)
    if (!subscribers.size) { channel?.close(); channel = undefined }
  }
}

export function announceJob(jobId: string, chapterId?: string | null) {
  broadcast({ jobId, chapterId })
}

export function announceSubmissionFailure(kind: 'CHARACTER_ROSTER' | 'RECHECK', chapterId?: string | null, bookId?: string) {
  broadcast({ key: operationKey(), kind, chapterId, bookId, state: 'failed' })
}

let sequence = 0
function operationKey() { return `operation:${performance.timeOrigin}:${++sequence}` }

export function announceAutomatic(bookId: string, state: 'failed' | 'budget' | 'stopped', chapterId?: string) {
  broadcast({ kind: 'AUTO', key: operationKey(), bookId, chapterId, state })
}

export function announceExportResult(bookId: string, id: string, state: string) {
  if (state !== 'COMPLETED' && state !== 'FAILED') return
  broadcast({ key: `artifact:${id}`, bookId, kind: 'EXPORT', state: state === 'COMPLETED' ? 'completed' : 'failed' })
}

export async function trackOperation<T>(task: Operation, run: () => Promise<T>, status?: (value: T) => string): Promise<T> {
  const key = operationKey()
  const start = { ...task, key, state: 'running' as const }
  pending.set(key, start)
  broadcast(start)
  try {
    const result = await run()
    const state = status?.(result) ?? 'COMPLETED'
    // The existing export dialog owns any follow-up reads for a pending artifact.
    if (state === 'RUNNING' || state === 'QUEUED' || state === 'PENDING') return result
    broadcast({ ...task, key, state: state === 'COMPLETED' ? 'completed' : state === 'FAILED' ? 'failed' : 'unknown' })
    return result
  } catch (reason) {
    broadcast({ ...task, key, state: 'failed' })
    throw reason
  } finally {
    pending.delete(key)
  }
}
