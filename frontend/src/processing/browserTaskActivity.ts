import type { QueueAdmission } from './admissionStore'
import type { ChapterPlan, SavedBatch } from './batchTypes'
import type { SingleWorkflow } from './singleWorkflow'
import { observeJournal, readJournal } from './journal'
import { noticePhase, type TaskNotice } from './taskActivity'

type Reader = (notice: TaskNotice) => void
const PREFIX = 'ndr:tasks:v1:'

function batchWindow(plan: ChapterPlan | undefined, windowId: string | null) {
  const window = windowId && plan?.estimate.windows?.find(item => String(item.window_id) === windowId)
  return {
    windowNumber: window ? Number(window.ordinal) : undefined,
    windowCount: plan?.totalWindows ?? plan?.estimate.window_count,
  }
}

function singleWindow(work: SingleWorkflow, task: SingleWorkflow['tasks'][number]) {
  return {
    chapterId: work.chapterId, chapterTitle: work.chapterTitle, chapterNumber: work.chapterNumber,
    windowNumber: task.windowId === 'range' ? undefined : Number(task.ordinal), windowCount: work.windowCount,
  }
}

/** A retry from task details can reuse a window without reopening the original queue. */
export function savedWindow(bookId: string, jobId: string) {
  try {
    const single = readJournal<SingleWorkflow>(`single:${bookId}`)
    const window = single?.tasks.find(item => item.job?.id === jobId)
    if (single && window) return singleWindow(single, window)
    const batch = readJournal<SavedBatch>(`batch:${bookId}`)
    const task = batch?.snapshot.tasks.find(item => item.jobId === jobId || batch.requests[item.id]?.jobId === jobId)
    if (task) {
      const plan = batch?.execution.plans.find(item => item.chapter.id === task.chapterId)
      return { chapterId: task.chapterId, chapterTitle: task.chapterTitle, ...batchWindow(plan, task.windowId) }
    }
  } catch { /* Missing metadata never prevents a job-level notification. */ }
}

/** Only transitions of actual work count. A queued or reused window has no start. */
export function watchBrowserTasks(show: Reader, claimJob: (id: string, active: boolean) => void) {
  const running = new Map<string, TaskNotice>()
  const admissionsSeen = new Set<string>()
  const reported = new Set<string>()
  const batches = new Map<string, { startedAt: number; revision: number; running: boolean }>()
  const confirming = new Set<string>()

  function track(task: TaskNotice, queueId?: string) {
    const previous = running.get(task.key)
    if (previous?.state === task.state) return
    if (task.state === 'running' || task.state === 'stopping') {
      running.set(task.key, task)
    } else if (!running.delete(task.key)) return
    if (queueId && !['running', 'completed', 'stopping'].includes(task.state)) reported.add(queueId)
    if (task.kind === 'CHARACTER_ROSTER' && task.state !== 'running' && confirming.delete(task.key)) return
    show(task)
  }

  function batch({ snapshot, execution, requests }: SavedBatch, initial: boolean) {
    const { bookId, requested, plans, queueId, expandable } = execution
    const previous = batches.get(bookId)
    const { startedAt, revision } = snapshot
    if (previous && (previous.startedAt > startedAt || previous.startedAt === startedAt && previous.revision >= revision)) return
    batches.set(bookId, { startedAt, revision, running: snapshot.running })
    if (initial && !snapshot.running) return
    const source = expandable ? '自动' : '批量'
    const byChapter = new Map(requested.map(chapter => [chapter.id, chapter]))
    const byPlan = new Map(plans.map(plan => [plan.chapter.id, plan]))
    for (const task of snapshot.tasks) {
      if (task.state === 'queued') continue
      const key = `batch:${bookId}:${snapshot.startedAt}:${task.id}`
      if (task.state !== 'running' && !running.has(key)) continue
      const jobId = task.jobId ?? requests?.[task.id]?.jobId
      if (jobId) claimJob(jobId, task.state === 'running')
      const chapter = byChapter.get(task.chapterId)
      track({
        key, bookId, chapterId: task.chapterId, chapterTitle: task.chapterTitle,
        chapterNumber: chapter ? chapter.ordinal + 1 : undefined, source,
        kind: task.type === 'roster' ? 'CHARACTER_ROSTER' : 'INFERENCE',
        ...batchWindow(byPlan.get(task.chapterId), task.windowId),
        state: task.state === 'cancelled' ? 'stopped' : task.state,
      }, queueId)
    }
    if (previous?.running && previous.startedAt === startedAt && !snapshot.running && snapshot.interrupted
      && !snapshot.tasks.some(task => task.state === 'failed')) {
      if (queueId) reported.add(queueId)
      show({ key: `batch:${bookId}:${startedAt}`, bookId, kind: expandable ? 'AUTO' : 'BATCH', state: 'stopped' })
    }
  }

  function single(work: SingleWorkflow, initial: boolean) {
    if (initial && !work.running) return
    for (const task of work.tasks) {
      if (!task?.input?.idempotencyKey) continue
      const key = `single:${work.bookId}:${task.input.idempotencyKey}`
      if (!task.submitted && !task.job && !running.has(key)) continue
      const phase = task.job && noticePhase(task.job.state)
      const state = phase && phase !== 'running' ? phase
        : work.stopRequested && !work.running ? 'stopped'
        : task.error && task.job ? 'unknown'
        : task.error || !work.running ? 'failed' : 'running'
      const active = state === 'running' || state === 'stopping'
      if (!active && !running.has(key)) continue
      if (task.job) claimJob(task.job.id, active)
      track({
        key, state, bookId: work.bookId, source: '单章', ...singleWindow(work, task),
        kind: work.mode === 'preview' ? 'PREVIEW' : 'INFERENCE',
      }, work.queueId)
    }
  }

  function admissions(items: QueueAdmission[], initial: boolean) {
    for (const item of items) {
      if (item.payload.type === 'merge' && item.jobId) {
        if (item.phase === 'running' || running.has(item.id)) claimJob(item.jobId, item.phase === 'running')
        if (item.phase !== 'queued') track({
          key: item.id, bookId: item.bookId, kind: 'CHARACTER_MERGE',
          state: item.phase === 'cancelled' ? 'stopped' : item.phase,
        }, item.id)
      }
      if (!initial && item.phase === 'failed' && !reported.has(item.id) && admissionsSeen.has(item.id)) {
        const { type } = item.payload
        show({ key: item.id, bookId: item.bookId, state: 'failed',
          kind: type === 'batch' ? 'BATCH' : type === 'single' ? 'SINGLE' : 'CHARACTER_MERGE' })
      }
      if (item.phase === 'running' || item.phase === 'queued') admissionsSeen.add(item.id)
      else { admissionsSeen.delete(item.id); reported.delete(item.id) }
    }
  }

  const watch = (key: string, value: unknown, initial = false) => {
    if (!value) return
    if (key.startsWith('batch:')) batch(value as SavedBatch, initial)
    else if (key.startsWith('single:')) single(value as SingleWorkflow, initial)
    else if (key === 'admissions') admissions(value as QueueAdmission[], initial)
  }
  const interested = (key: string) => /^(?:batch:|single:|admissions$)/.test(key)
  let keys: string[] = []
  try { keys = Object.keys(localStorage) } catch { /* Storage access can be disabled. */ }
  for (const storageKey of keys) {
    if (!storageKey.startsWith(PREFIX)) continue
    const key = storageKey.slice(PREFIX.length)
    if (!interested(key)) continue
    try { watch(key, readJournal(key), true) } catch { /* Recovery owns damaged records. */ }
  }
  const onStorage = (event: StorageEvent) => {
    if (!event.key?.startsWith(PREFIX) || !event.newValue || event.storageArea && event.storageArea !== localStorage) return
    const key = event.key.slice(PREFIX.length)
    if (!interested(key)) return
    try { watch(key, JSON.parse(event.newValue)) } catch { /* Ignore incomplete updates. */ }
  }
  window.addEventListener('storage', onStorage)
  const remove = observeJournal(watch)
  return {
    confirming(bookId?: string | null, chapterId?: string | null) {
      for (const task of running.values()) {
        if (task.kind === 'CHARACTER_ROSTER' && task.bookId === bookId && task.chapterId === chapterId) {
          confirming.add(task.key)
          return task
        }
      }
    },
    close() {
      remove()
      window.removeEventListener('storage', onStorage)
    },
  }
}
