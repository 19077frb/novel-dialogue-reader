import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as books from '../src/api/books'
import * as jobs from '../src/api/jobs'
import type { TaskQueueItemOut } from '../src/api/types'
import { ReaderTaskNotices } from '../src/components/ReaderTaskNotices'
import { observeJournal, writeJournal } from '../src/processing/journal'
import { watchReaderActivity } from '../src/processing/readerActivity'
import { announceExportResult, announceJob, trackOperation, type TaskNotice } from '../src/processing/taskActivity'
import { jobFixture } from './fixtures'

const chapter = { id: 'c2', ordinal: 1, title: '河岸', start_cp: 2, end_cp: 20, dialogue_processed: false }
const detail = '不应出现在提示中的技术详情'
const notice = () => screen.queryByTestId('reader-task-notice')
const advance = async (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
const mount = () => render(<ReaderTaskNotices bookId="b1" chapters={[chapter]} />)
const queue = () => vi.mocked(jobs.fetchTaskQueue)
const remote = (patch: Partial<TaskQueueItemOut> = {}): TaskQueueItemOut => ({
  ...jobFixture({ state: 'RUNNING' }), progress: {}, book_title: '小镇', chapter_title: chapter.title,
  windows_done: 0, chapter_id: chapter.id, ...patch,
})
let stop: (() => void) | undefined
beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(jobs, 'fetchTaskQueue').mockResolvedValue({ items: [] })
  vi.spyOn(books, 'fetchJob').mockResolvedValue(jobFixture({}))
})
afterEach(() => {
  stop?.()
  cleanup()
  localStorage.clear()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

function single(ordinal: number, submitted = true) {
  return { windowId: 'w' + ordinal, input: { idempotencyKey: 'k' + ordinal }, ordinal: String(ordinal), submitted }
}
const work = { bookId: 'b1', chapterId: chapter.id, running: true, windowCount: 7, mode: 'process' }

it('keeps the original chapter name and ordered volume path even for chapters sharing a position', () => {
  const title = '第一章 · 河岸'
  const chapters = ['c1', 'c2'].map((id, ordinal) => ({
    ...chapter, id, ordinal, title: '很长的卷名 · ' + title, filter_title: title,
  }))
  const toc = [
    { id: 'volume-1', title: '甲', chapter_id: 'c1' },
    { id: 'volume-2', title: '乙', chapter_id: 'c2' },
    { id: 'volume-2/volume-1', title: '丙', parent_id: 'volume-2', chapter_id: 'c2' },
  ]
  const view = render(<ReaderTaskNotices bookId="b1" chapters={chapters} volumeToc={toc} />)
  act(() => writeJournal('single:b1', { ...work, tasks: [single(3)] }))
  expect(notice()).toHaveTextContent('单章 · 卷序2.1 · 第一章 · 河岸')
  expect(notice()).toHaveTextContent('窗口 3/7')
  expect(notice()).not.toHaveTextContent('很长的卷名')
  view.rerender(<ReaderTaskNotices bookId="b1" chapters={chapters} />)
  expect(notice()).toHaveTextContent(chapters[1].title)
})

it('retains the selected single-window numbers, prioritizes a brief failure and never replays old results', async () => {
  writeJournal('single:b1', { ...work, running: false, tasks: [{ ...single(1), job: jobFixture({ state: 'FAILED' }) }] })
  const { unmount } = mount()
  expect(notice()).toBeNull()
  const tasks = [single(1, false), single(3), single(5), single(7)]
  act(() => writeJournal('single:b1', { ...work, tasks }))
  expect(notice()).toHaveTextContent('单章 · 2 · 河岸')
  expect(notice()).toHaveTextContent('窗口 3/7 · 开始处理')
  await advance(2000)
  act(() => writeJournal('single:b1', { ...work, tasks: [...tasks.slice(0, 3), { ...single(7), error: detail }] }))
  await advance(1000)
  expect(notice()).toHaveTextContent('窗口 7/7 · 失败')
  expect(notice()).not.toHaveTextContent(detail)
  await advance(4000)
  expect(notice()).toHaveTextContent('窗口 5/7 · 开始处理')
  await advance(3000)
  expect(notice()).toBeNull()
  unmount()
  expect(queue().mock.calls[0][2]?.aborted).toBe(true)
  expect(books.fetchJob).not.toHaveBeenCalled()
})

it('shows every window once when the entire chapter finishes before the first notice fades', async () => {
  mount()
  const tasks = Array.from({ length: work.windowCount }, (_, i) => single(i + 1))
  const finished = tasks.map(task => ({ ...task, job: jobFixture({ id: 'job-' + task.ordinal }) }))
  act(() => {
    writeJournal('single:b1', { ...work, tasks })
    writeJournal('single:b1', { ...work, running: false, tasks: finished })
  })
  for (const task of tasks) {
    expect(notice()).toHaveTextContent(`窗口 ${task.ordinal}/7 · 已完成`)
    await advance(3000)
  }
  expect(notice()).toBeNull()
})

function batch(revision: number, roster: string, dialogue: string, expandable = true) {
  return {
    execution: { bookId: 'b1', expandable, requested: [chapter],
      plans: [{ chapter, totalWindows: 6, estimate: { window_count: 1, windows: [{ window_id: 'w4', ordinal: 4 }] } }] },
    snapshot: { running: true, startedAt: 5, revision, tasks: [
      { id: 'r', type: 'roster', chapterId: chapter.id, state: roster },
      { id: 'd', type: 'dialogue', chapterId: chapter.id, state: dialogue, windowId: 'w4', jobId: 'j1' },
    ] },
  }
}

it('separates automatic roster confirmation from recognition, ignores stale writes and shows each real retry', async () => {
  const events: TaskNotice[] = []
  writeJournal('batch:b1', batch(1, 'queued', 'queued'))
  stop = watchReaderActivity(task => events.push(task))
  writeJournal('batch:b1', batch(2, 'running', 'queued'))
  await trackOperation({ kind: 'CONFIRM', bookId: 'b1', chapterId: chapter.id }, async () => true)
  writeJournal('batch:b1', batch(3, 'completed', 'running'))
  writeJournal('batch:b1', batch(4, 'completed', 'failed'))
  writeJournal('batch:b1', batch(3, 'completed', 'running'))
  writeJournal('batch:b1', batch(5, 'completed', 'running'))
  expect(events.map(event => [event.kind, event.state])).toEqual([
    ['CHARACTER_ROSTER', 'running'], ['CONFIRM', 'running'], ['CONFIRM', 'completed'],
    ['INFERENCE', 'running'], ['INFERENCE', 'failed'], ['INFERENCE', 'running'],
  ])
  expect(events.every(item => item.source === '自动' && item.chapterNumber === 2)).toBe(true)
  expect(events[3]).toMatchObject({ windowNumber: 4, windowCount: 6 })
})

it('deduplicates an active batch seen by two tabs and the server without reviving reused work', async () => {
  queue().mockResolvedValue({ items: [remote()] })
  writeJournal('batch:b1', batch(1, 'completed', 'running', false))
  mount()
  await advance(0)
  expect(notice()).toHaveTextContent('批量 · 2 · 河岸')
  expect(notice()).toHaveTextContent('窗口 4/6 · 开始处理')
  act(() => window.dispatchEvent(new StorageEvent('storage', {
    key: 'ndr:tasks:v1:batch:b1', newValue: JSON.stringify(batch(2, 'completed', 'cancelled', false)),
  })))
  expect(notice()).toHaveTextContent('窗口 4/6 · 已停止')
  await advance(3000)
  expect(notice()).toBeNull()
  expect(books.fetchJob).not.toHaveBeenCalled()
})

it('checks paged active jobs only and verifies an independent terminal state after an interrupted read', async () => {
  const job = remote({ kind: 'RECHECK' })
  queue().mockResolvedValueOnce({ items: [], next_cursor: 'more' }).mockResolvedValueOnce({ items: [job] })
    .mockResolvedValueOnce({ items: [job] }).mockRejectedValueOnce(new Error(detail))
  vi.mocked(books.fetchJob).mockResolvedValue(jobFixture({ kind: 'RECHECK', state: 'NEEDS_RECONCILIATION', last_error: detail }))
  mount()
  await advance(0)
  expect(notice()).toHaveTextContent('局部复核 · 开始处理')
  expect(queue().mock.calls[1][1]).toBe('more')
  await advance(5000)
  expect(notice()).toBeNull()
  expect(books.fetchJob).not.toHaveBeenCalled()
  await advance(10000)
  expect(notice()).toHaveTextContent('河岸')
  expect(notice()).toHaveTextContent('局部复核 · 结果未知')
  expect(notice()).not.toHaveTextContent(detail)
  expect(queue().mock.calls.every(([activeOnly]) => activeOnly)).toBe(true)
})

it('can observe short standalone tasks and keeps the original error and storage semantics', async () => {
  const events: TaskNotice[] = []
  stop = watchReaderActivity(item => events.push(item))
  await advance(0)
  announceJob('j1')
  await advance(0)
  expect(events[0]).toMatchObject({ kind: 'INFERENCE', state: 'completed' })
  const reason = new Error(detail)
  await expect(trackOperation({ kind: 'EXPORT' }, () => Promise.reject(reason))).rejects.toBe(reason)
  expect(events.slice(1).map(item => item.state)).toEqual(['running', 'failed'])
  const remove = observeJournal(() => { throw reason })
  try {
    writeJournal('admissions', [{ id: 'm', payload: { type: 'merge' }, phase: 'running', jobId: 'm1' }])
    expect(events.at(-1)).toMatchObject({ kind: 'CHARACTER_MERGE', state: 'running' })
    expect(JSON.stringify(events)).not.toContain(detail)
  } finally { remove() }
})

it('keeps the original window for a retry and uses the target quote chapter for a scene-only recheck', async () => {
  writeJournal('single:b1', { ...work, running: false, tasks: [{ ...single(5), job: jobFixture({ state: 'FAILED' }) }] })
  mount()
  await advance(0)
  act(() => announceJob('j1'))
  await advance(0)
  expect(notice()).toHaveTextContent('窗口 5/7 · 已完成')
  vi.mocked(books.fetchJob).mockResolvedValue(jobFixture({ id: 'j2', kind: 'RECHECK', range: { start_cp: 6 } }))
  act(() => announceJob('j2', chapter.id))
  await advance(3000)
  expect(notice()).toHaveTextContent('河岸')
  expect(notice()).toHaveTextContent('局部复核 · 已完成')
})

it('drops stale notices while hidden and reads only work still in flight when visible again', async () => {
  const hidden = vi.spyOn(document, 'hidden', 'get')
  const visibility = (value: boolean) => act(() => {
    hidden.mockReturnValue(value)
    document.dispatchEvent(new Event('visibilitychange'))
  })
  mount()
  act(() => writeJournal('single:b1', { ...work, tasks: [single(3), single(5)] }))
  expect(notice()).toHaveTextContent('窗口 3/7')
  visibility(true)
  expect(notice()).toBeNull()
  expect(queue().mock.calls[0][2]?.aborted).toBe(true)
  writeJournal('single:b1', { ...work, tasks: [{ ...single(3), job: jobFixture({}) }, single(5)] })
  visibility(false)
  expect(notice()).toHaveTextContent('窗口 5/7')
  await advance(3000)
  expect(notice()).toBeNull()
})

it('limits failed queue reads and never invents a terminal result', async () => {
  queue().mockResolvedValueOnce({ items: [remote()] }).mockRejectedValue(new Error(detail))
  mount()
  await advance(0)
  expect(notice()).toHaveTextContent('开始处理')
  await advance(60000)
  expect(queue()).toHaveBeenCalledTimes(4)
  expect(notice()).toBeNull()
  expect(books.fetchJob).not.toHaveBeenCalled()
})

it('keeps export pending until the existing dialog supplies a result, with no extra artifact polling', async () => {
  const events: TaskNotice[] = []
  stop = watchReaderActivity(item => events.push(item))
  const result = { state: 'RUNNING', id: 'a1' }
  await expect(trackOperation({ kind: 'EXPORT', bookId: 'b1' }, async () => result, item => item.state)).resolves.toBe(result)
  announceExportResult('b1', result.id, 'RUNNING')
  announceExportResult('b1', result.id, 'COMPLETED')
  expect(events.map(event => event.state)).toEqual(['running', 'completed'])
  expect(books.fetchJob).not.toHaveBeenCalled()
})
