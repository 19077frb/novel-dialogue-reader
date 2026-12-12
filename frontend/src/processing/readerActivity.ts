import { fetchJob } from '../api/books'
import { shouldRetryReadRequest } from '../api/client'
import { fetchTaskQueue } from '../api/jobs'
import type { JobDetailOut, TaskQueueItemOut } from '../api/types'
import { savedWindow, watchBrowserTasks } from './browserTaskActivity'
import { noticePhase, watchTaskSignals, type TaskNotice } from './taskActivity'

interface IndependentJob {
  chapterId?: string | null
  last?: TaskNotice
  failures?: number
}

/** Read-only. Never restore a workflow or submit work from a notification. */
export function watchReaderActivity(show: (notice: TaskNotice) => void) {
  const controller = new AbortController()
  const { signal } = controller
  const managed = new Set<string>()
  const changedDuringRead = new Set<string>()
  const standalone = new Map<string, IndependentJob>()
  let busy = false
  let again = false
  let failures = 0
  let timer: number | undefined

  const local = watchBrowserTasks(show, (id, active) => {
    if (active) managed.add(id)
    else managed.delete(id)
    if (busy) changedDuringRead.add(id)
    standalone.delete(id)
  })

  function update(job: TaskQueueItemOut | JobDetailOut) {
    if (signal.aborted || managed.has(job.id) || changedDuringRead.has(job.id)) return
    const entry = standalone.get(job.id) ?? {}
    const state = noticePhase(job.state)
    if (!state) { standalone.set(job.id, entry); return }
    const previous = entry.last
    const window = previous ?? (job.kind === 'INFERENCE' && job.book_id ? savedWindow(job.book_id, job.id) : undefined)
    const range = 'range' in job ? job.range : undefined
    const chapterId = 'chapter_id' in job ? job.chapter_id : range?.chapter_id
    const notice: TaskNotice = {
      ...window, key: `job:${job.id}`, kind: job.kind, state, bookId: job.book_id,
      chapterId: typeof chapterId === 'string' ? chapterId : entry.chapterId ?? window?.chapterId,
      chapterTitle: 'chapter_title' in job && job.chapter_title || window?.chapterTitle,
    }
    if (state === 'running' || state === 'stopping') standalone.set(job.id, { last: notice })
    else standalone.delete(job.id)
    if (previous?.state !== state) show(notice)
  }

  // Check only active rows. Disappearance is not proof of successful completion.
  async function refresh() {
    window.clearTimeout(timer)
    if (signal.aborted || document.hidden) return
    if (busy) { again = true; return }
    busy = true
    let next: number | undefined
    try {
      const missing = new Set(standalone.keys())
      const cursors = new Set<string>()
      let cursor: string | null | undefined
      do {
        const page = await fetchTaskQueue(true, cursor, signal)
        if (signal.aborted) return
        for (const job of page.items) {
          missing.delete(job.id)
          update(job)
        }
        cursor = page.next_cursor
        if (cursor && cursors.has(cursor)) return
        if (cursor) cursors.add(cursor)
      } while (cursor)
      failures = 0
      for (const id of missing) {
        const entry = standalone.get(id)
        if (!entry || signal.aborted) continue
        try { update(await fetchJob(id, signal)) }
        catch (error) {
          const attempts = entry.failures ?? 0
          if (shouldRetryReadRequest(attempts, error)) entry.failures = attempts + 1
          else standalone.delete(id)
        }
      }
      if (standalone.size) next = 2500
      else if (!window.BroadcastChannel) next = 10000
    } catch (error) {
      if (shouldRetryReadRequest(failures++, error)) next = 10000
    } finally {
      busy = false
      changedDuringRead.clear()
      if (again) next = 0
      again = false
      if (!signal.aborted && !document.hidden && next != null) timer = window.setTimeout(refresh, next)
    }
  }

  const remove = watchTaskSignals(event => {
    if ('jobId' in event) {
      if (managed.has(event.jobId)) return
      if (!standalone.has(event.jobId)) standalone.set(event.jobId, { chapterId: event.chapterId })
      void refresh()
    } else if (event.kind === 'CONFIRM') {
      show({ ...local.confirming(event.bookId, event.chapterId), ...event })
    } else show(event)
  })
  window.addEventListener('focus', refresh)
  void refresh()
  return () => {
    controller.abort()
    window.clearTimeout(timer)
    window.removeEventListener('focus', refresh)
    remove()
    local.close()
  }
}
