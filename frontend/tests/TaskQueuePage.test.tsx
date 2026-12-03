import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, expect, it, vi } from 'vitest'
import TaskQueuePage from '../src/pages/TaskQueuePage'
import { fetchTaskQueue, fetchRecentJobs } from '../src/api/jobs'
import { renderWithProviders } from './helpers'
import { writeJournal } from '../src/processing/journal'
import { saveBatchHistory } from '../src/processing/batchHistory'
import { getServiceBlock, observeServiceJob } from '../src/processing/serviceGate'
import { fetchProfiles } from '../src/api/profiles'
import * as batch from '../src/components/BatchProcessor'

vi.mock('../src/api/jobs', () => ({ fetchTaskQueue: vi.fn(), fetchRecentJobs: vi.fn() }))
vi.mock('../src/api/profiles', () => ({ fetchProfiles: vi.fn(), profileKeys: { profiles: () => ['model-profiles'] } }))
vi.mock('../src/components/JobPanel', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/components/JobPanel')>(),
  JOB_KIND_LABELS: { INFERENCE: '对白归属', CHARACTER_ROSTER: '人物识别' },
  JOB_STATE_LABELS: { RUNNING: '处理中', QUEUED: '排队中', COMPLETED: '已完成', NEEDS_RECONCILIATION: '待核对' },
  JobPanel: ({ jobId }: { jobId: string }) => <p>详情 {jobId}</p>,
}))
beforeEach(() => { localStorage.clear(); vi.clearAllMocks() })

it('仅显式 jobId 入口自动打开详情且只定位一次，普通进入保留页头', async () => {
  vi.mocked(fetchTaskQueue).mockResolvedValue({ items: [], next_cursor: null })
  const descriptor = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView')
  const scroll = vi.fn()
  Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: scroll })
  try {
    const ordinary = renderWithProviders(<TaskQueuePage />, '/tasks')
    await waitFor(() => expect(fetchTaskQueue).toHaveBeenCalled())
    expect(scroll).not.toHaveBeenCalled()
    ordinary.unmount()
    renderWithProviders(<TaskQueuePage />, '/tasks?jobId=linked-job')
    expect(screen.getByText('详情 linked-job')).toBeVisible()
    expect(scroll).toHaveBeenCalledTimes(1)
    expect(scroll.mock.contexts[0]).toHaveFocus()
  } finally {
    if (descriptor) Object.defineProperty(Element.prototype, 'scrollIntoView', descriptor)
    else Reflect.deleteProperty(Element.prototype, 'scrollIntoView')
  }
})

it.each([true, false])('keeps current batch retry reachable in the queue with an admission record (%s)', async hasAdmission => {
  vi.mocked(fetchTaskQueue).mockResolvedValue({ items: [], next_cursor: null })
  const retry = vi.spyOn(batch, 'BatchRetryControls').mockImplementation(({ expectedRangeId }) => <button>重试 {expectedRangeId}</button>)
  try {
    if (hasAdmission) writeJournal('admissions', [{ ...oldAdmission(), phase: 'failed' }])
    writeJournal('batch:b1', { execution: { bookId: 'b1', bookVersionId: 'v1', queueId: 'old-range' }, snapshot: {
      startedAt: 100, running: false, tasks: [{ id: 'dialogue:c1:w1', type: 'dialogue', chapterId: 'c1', chapterTitle: '第一章',
        windowId: 'w1', windowLabel: '窗口 1', state: 'failed', error: '处理失败' }] } })
    renderWithProviders(<TaskQueuePage />)
    await userEvent.click(screen.getByLabelText('显示已结束任务'))
    await userEvent.click(screen.getByRole('button', { name: '展开范围内任务' }))
    const rangeId = hasAdmission ? 'old-range' : 'legacy:batch:b1:100'
    expect(screen.getByRole('button', { name: `重试 ${rangeId}` })).toBeVisible()
    expect(retry).toHaveBeenCalledWith(expect.objectContaining({ bookId: 'b1', taskId: 'dialogue:c1:w1', expectedRangeId: rangeId }), expect.anything())
  } finally { retry.mockRestore() }
})

it('keeps an archived failed range readable without retrying the replacement range', async () => {
  vi.mocked(fetchTaskQueue).mockResolvedValue({ items: [], next_cursor: null })
  const retry = vi.spyOn(batch, 'BatchRetryControls').mockImplementation(() => <button>错误的重试入口</button>)
  try {
    writeJournal('admissions', [{ ...oldAdmission(), phase: 'failed' }])
    writeJournal('batch:b1', { execution: { queueId: 'replacement-range' }, snapshot: { startedAt: 200, running: false, tasks: [] } })
    saveBatchHistory('old-range', [{ id: 'dialogue:c1:w1', type: 'dialogue', chapterId: 'c1', chapterTitle: '第一章', windowId: 'w1',
      windowLabel: '窗口 1', state: 'failed', error: '旧范围错误' }])
    renderWithProviders(<TaskQueuePage />)
    await userEvent.click(screen.getByLabelText('显示已结束任务'))
    await userEvent.click(within(screen.getByText('旧批次').closest('article')!).getByRole('button', { name: '展开范围内任务' }))
    expect(screen.getByRole('table', { name: '范围内任务' })).toHaveTextContent('旧范围错误')
    expect(retry).not.toHaveBeenCalled()
  } finally { retry.mockRestore() }
})

it('shows persistent service blocks with a configuration name outside hidden task history and clears only on explicit action', async () => {
  vi.mocked(fetchTaskQueue).mockResolvedValue({ items: [], next_cursor: null })
  vi.mocked(fetchProfiles).mockResolvedValue([{ id: 'p1', name: '测试模型配置' }] as never)
  await observeServiceJob('p1', { id: 'failed-job', state: 'FAILED', service_error_code: 'RATE_LIMITED',
    service_error_run_id: 'failed-run' } as never)
  const firstView = renderWithProviders(<TaskQueuePage />)
  expect(await screen.findByText('测试模型配置')).toBeVisible()
  expect(screen.getByRole('checkbox', { name: '显示已结束任务' })).not.toBeChecked()
  firstView.unmount()
  renderWithProviders(<TaskQueuePage />)
  expect(await screen.findByText('测试模型配置')).toBeVisible()
  expect(getServiceBlock('p1')).not.toBeNull()
  await userEvent.click(screen.getByRole('button', { name: '已处理服务问题，继续排队范围' }))
  await waitFor(() => expect(screen.queryByRole('region', { name: '模型服务阻塞' })).not.toBeInTheDocument())
  expect(getServiceBlock('p1')).toBeNull()
})

it('keeps task details and cancellation available when service records contain invalid JSON or URI keys', async () => {
  vi.mocked(fetchTaskQueue).mockResolvedValue({ items: [], next_cursor: null })
  localStorage.setItem('ndr:tasks:v1:service-gate:p1', '{broken')
  localStorage.setItem('ndr:tasks:v1:service-gate:%', '{}')
  writeJournal('admissions', [{ id: 'damaged-range', bookId: 'b1', versionId: 'v1',
    title: '可取消范围', phase: 'queued', error: null, createdAt: 1, keys: ['merge'],
    payload: { type: 'merge', input: { profile_id: 'p1' } } }])
  renderWithProviders(<TaskQueuePage />)
  expect(screen.getByRole('alert')).toHaveTextContent('2 份模型服务阻塞记录无法读取')
  await userEvent.click(screen.getByRole('button', { name: '展开范围内任务' }))
  await userEvent.click(screen.getByRole('button', { name: '查看任务' }))
  expect(screen.getByRole('table', { name: '当前任务' })).toHaveTextContent('自动合并人物')
  await userEvent.click(screen.getByRole('button', { name: '取消范围' }))
  await waitFor(() => expect(screen.queryByRole('button', { name: '取消范围' })).not.toBeInTheDocument())
  expect(screen.getByRole('alert')).toHaveTextContent('阻塞记录无法读取')
})

it('reuses the exact batch window label after reload and receipt updates without fetching details', async () => {
  vi.mocked(fetchTaskQueue).mockResolvedValue({ items: [{ id: 'job-3', kind: 'INFERENCE', state: 'RUNNING',
    book_title: '测试书', chapter_title: '第一章', windows_total: 1, windows_done: 0 }] as never, next_cursor: null })
  writeJournal('admissions', [{ ...oldAdmission(), id: 'range', phase: 'running' }])
  const task = { id: 'dialogue:c1:w3', type: 'dialogue', chapterId: 'c1', chapterTitle: '第一章',
    windowId: 'w3', windowLabel: '窗口 3 · 59 句对白', state: 'running', jobId: null }
  writeJournal('batch:b1', { execution: { queueId: 'range' }, snapshot: { startedAt: 1, running: true, tasks: [task] } })
  const view = renderWithProviders(<TaskQueuePage />)
  const table = await screen.findByRole('table', { name: '后台任务' })
  expect(await within(table).findByText('范围内对白窗口')).toBeVisible()
  writeJournal('batch:b1', { execution: { queueId: 'range' }, snapshot: { startedAt: 1, running: true,
    tasks: [{ ...task, jobId: 'job-3' }] } })
  await within(table).findByText('窗口 3 · 59 句对白', {}, { timeout: 4000 })
  await userEvent.click(screen.getByRole('button', { name: '展开范围内任务' }))
  expect(screen.getByRole('table', { name: '范围内任务' })).toHaveTextContent('窗口 3 · 59 句对白')
  view.unmount()
  renderWithProviders(<TaskQueuePage />)
  expect(await within(screen.getByRole('table', { name: '后台任务' })).findByText('窗口 3 · 59 句对白')).toBeVisible()
  expect(fetchRecentJobs).not.toHaveBeenCalled()
})

it('matches historical batches and single windows by job id, not a reused window id', async () => {
  vi.mocked(fetchTaskQueue).mockResolvedValue({ items: [
    { id: 'old-job', kind: 'INFERENCE', state: 'COMPLETED' },
    { id: 'single-job', kind: 'INFERENCE', state: 'RUNNING' },
    { id: 'unrelated-job', kind: 'INFERENCE', state: 'RUNNING', selected_window_ids: ['w1'] },
  ] as never, next_cursor: null })
  writeJournal('admissions', [oldAdmission(), { ...oldAdmission(), id: 'single-range', bookId: 'b2', phase: 'running',
    payload: { type: 'single', work: { tasks: [{ windowId: 'w1', ordinal: '7', error: null, job: { id: 'single-job', state: 'RUNNING' } }] } } }])
  writeJournal('batch:b1', { execution: { queueId: 'replacement' }, snapshot: { startedAt: 2, running: true,
    tasks: [{ id: 'dialogue:c1:w1', type: 'dialogue', windowId: 'w1', windowLabel: '窗口 99', jobId: 'replacement-job' }] } })
  saveBatchHistory('old-range', [{ id: 'dialogue:c1:w1', type: 'dialogue', chapterId: 'c1', chapterTitle: '第一章',
    windowId: 'w1', windowLabel: '窗口 4 · 31 句对白', state: 'completed', error: null, jobId: 'old-job' }])
  renderWithProviders(<TaskQueuePage />)
  const table = await screen.findByRole('table', { name: '后台任务' })
  expect(await within(table).findByText('窗口 4 · 31 句对白')).toBeVisible()
  expect(within(table).getByText('窗口 7')).toBeVisible()
  expect(within(table).getByText('所选对白窗口')).toBeVisible()
  expect(table).not.toHaveTextContent('窗口 99')
  expect(fetchRecentJobs).not.toHaveBeenCalled()
})

it('uses meaningful scope labels without inventing ordinals when saved receipts are missing', async () => {
  vi.mocked(fetchTaskQueue).mockResolvedValue({ items: [
    { id: 'roster', kind: 'CHARACTER_ROSTER', state: 'RUNNING' },
    { id: 'local', kind: 'RECHECK', state: 'RUNNING', windows_total: 1 },
    { id: 'merge', kind: 'CHARACTER_MERGE', state: 'RUNNING' },
    { id: 'many', kind: 'INFERENCE', state: 'RUNNING', selected_window_ids: ['internal-a', 'internal-b'], windows_done: 0, windows_total: 2 },
    { id: 'whole', kind: 'INFERENCE', state: 'RUNNING', windows_done: 0, windows_total: 1 },
  ] as never, next_cursor: null })
  renderWithProviders(<TaskQueuePage />)
  const table = await screen.findByRole('table', { name: '后台任务' })
  expect(await within(table).findByText('整章人物识别')).toBeVisible()
  expect(within(table).getByText('局部复核')).toBeVisible()
  expect(within(table).getByText('全书人物')).toBeVisible()
  expect(within(table).getByText('2 个对白窗口')).toBeVisible()
  expect(within(table).getByText('范围内对白窗口')).toBeVisible()
  expect(table).not.toHaveTextContent('0/1')
  expect(table).not.toHaveTextContent('0/2')
  expect(table).not.toHaveTextContent('internal-')
})

it('shows database saving stages in background task rows', async () => {
  vi.mocked(fetchTaskQueue).mockResolvedValue({ items: [
    { id: 'waiting', state: 'RUNNING', kind: 'INFERENCE', book_title: '测试书', chapter_title: '第一章', progress: { stage: 'write_queue_waiting' } },
    { id: 'saving', state: 'RUNNING', kind: 'CHARACTER_ROSTER', book_title: '测试书', chapter_title: '第二章', progress: { stage: 'write_queue_active' } },
  ] as never, next_cursor: null })
  renderWithProviders(<TaskQueuePage />)
  const table = await screen.findByRole('table', { name: '后台任务' })
  expect(await within(table).findByText('等待保存')).toBeVisible()
  expect(within(table).getByText('正在保存')).toBeVisible()
})

function oldAdmission() {
  return { id: 'old-range', bookId: 'b1', versionId: 'v1', title: '旧批次', phase: 'cancelled',
    createdAt: 1, payload: { type: 'batch', work: { plans: [{ chapter: { id: 'c1', title: '第一章' }, estimate: { windows: [] } }] } } }
}

it('finds failed range tasks without losing the overall progress or selected details', async () => {
  vi.mocked(fetchTaskQueue).mockResolvedValue({ items: [], next_cursor: null })
  writeJournal('admissions', [{ ...oldAdmission(), id: 'range', phase: 'running' }])
  const tasks = Array.from({ length: 24 }, (_, i) => ({ id: `dialogue:c1:w${i}`, type: 'dialogue',
    chapterId: 'c1', chapterTitle: '第一章', windowId: `w${i}`, windowLabel: `窗口 ${i + 1}`,
    state: i === 23 ? 'failed' : 'completed', jobId: `job-${i}`, error: i === 23 ? '处理失败' : null }))
  writeJournal('batch:b1', { execution: { queueId: 'range' }, snapshot: { startedAt: 1, running: true, tasks } })
  renderWithProviders(<TaskQueuePage />)
  await userEvent.click(screen.getByRole('button', { name: '展开范围内任务' }))
  await userEvent.selectOptions(screen.getByLabelText('筛选任务状态'), 'failed')
  const table = screen.getByRole('table', { name: '范围内任务' })
  expect(within(table).getAllByRole('button', { name: '查看任务' })).toHaveLength(1)
  expect(table).toHaveTextContent('窗口 24')
  expect(screen.getByText('共 24 项；失败 1 项')).toBeVisible()
  await userEvent.click(within(table).getByRole('button', { name: '查看任务' }))
  expect(screen.getByText('详情 job-23')).toBeVisible()
  writeJournal('batch:b1', { execution: { queueId: 'range' }, snapshot: { startedAt: 1, running: true,
    tasks: tasks.map(task => ({ ...task, state: 'completed', error: null })) } })
  expect(await screen.findByText('没有“失败”状态的任务。', {}, { timeout: 3500 })).toBeVisible()
  expect(screen.getByText('详情 job-23')).toBeVisible()
  expect(screen.getByRole('option', { name: '失败（0）' })).toBeInTheDocument()
  expect(fetchRecentJobs).not.toHaveBeenCalled()
})

it('uses the same detail button for queued and running tasks and follows the queued receipt without querying history', async () => {
  vi.mocked(fetchTaskQueue).mockResolvedValue({ items: [], next_cursor: null })
  const item = { ...oldAdmission(), id: 'range', phase: 'running' }
  const tasks = [
    { id: 'roster:c1', type: 'roster', chapterId: 'c1', chapterTitle: '第一章', windowLabel: '全文', state: 'running', jobId: 'roster-job' },
    { id: 'dialogue:c1:w1', type: 'dialogue', chapterId: 'c1', chapterTitle: '第一章', windowId: 'w1', windowLabel: '窗口 1', state: 'queued' },
  ]
  writeJournal('admissions', [item])
  writeJournal('batch:b1', { execution: { queueId: 'range' }, snapshot: { startedAt: 1, running: true, tasks } })
  renderWithProviders(<TaskQueuePage />)
  await userEvent.click(screen.getByRole('button', { name: '展开范围内任务' }))
  const table = screen.getByRole('table', { name: '范围内任务' })
  expect(within(table).getAllByRole('button', { name: '查看任务' })).toHaveLength(2)
  expect(within(table).queryByText('本章后台任务')).not.toBeInTheDocument()
  await userEvent.click(within(table).getAllByRole('button', { name: '查看任务' })[1])
  expect(screen.getByRole('table', { name: '当前任务' })).toHaveTextContent('排队中对白归属第一章窗口 1')
  expect(screen.getByText(/本任务尚未派发/)).toBeVisible()
  expect(fetchRecentJobs).not.toHaveBeenCalled()
  writeJournal('batch:b1', { execution: { queueId: 'range' }, snapshot: { startedAt: 1, running: true,
    tasks: [tasks[0], { ...tasks[1], state: 'running', jobId: 'dialogue-job' }] } })
  await waitFor(() => expect(screen.getByText('详情 dialogue-job')).toBeVisible(), { timeout: 3500 })
  expect(fetchRecentJobs).not.toHaveBeenCalled()
  await userEvent.click(screen.getByRole('button', { name: '关闭详情' }))
  expect(screen.queryByText('详情 dialogue-job')).not.toBeInTheDocument()
})

it('does not switch an old planned selection to a replacement batch with the same window id', async () => {
  vi.mocked(fetchTaskQueue).mockResolvedValue({ items: [], next_cursor: null })
  const item = { ...oldAdmission(), id: 'old-range', phase: 'running', payload: { type: 'batch', work: { plans: [] } } }
  const task = { id: 'dialogue:c1:w1', type: 'dialogue', chapterId: 'c1', chapterTitle: '第一章', windowId: 'w1', windowLabel: '窗口 1', state: 'queued' }
  writeJournal('admissions', [item])
  writeJournal('batch:b1', { execution: { queueId: 'old-range' }, snapshot: { startedAt: 1, running: true, tasks: [task] } })
  renderWithProviders(<TaskQueuePage />)
  await userEvent.click(screen.getByRole('button', { name: '展开范围内任务' }))
  await userEvent.click(screen.getByRole('button', { name: '查看任务' }))
  writeJournal('batch:b1', { execution: { queueId: 'new-range' }, snapshot: { startedAt: 2, running: true, tasks: [{ ...task, jobId: 'unrelated-job' }] } })
  await screen.findByText(/原任务记录已更新或缺失/, {}, { timeout: 3500 })
  expect(screen.queryByText('详情 unrelated-job')).not.toBeInTheDocument()
  expect(fetchRecentJobs).not.toHaveBeenCalled()
})

it.each(['single', 'merge'])('provides the unified detail entry for an undispatched %s range', async type => {
  vi.mocked(fetchTaskQueue).mockResolvedValue({ items: [], next_cursor: null })
  writeJournal('admissions', [{ ...oldAdmission(), phase: 'queued', payload: type === 'single'
    ? { type: 'single', work: { tasks: [{ windowId: 'w1', ordinal: '1', job: null, error: null }] } }
    : { type: 'merge', work: {} } }])
  renderWithProviders(<TaskQueuePage />)
  await userEvent.click(screen.getByRole('button', { name: '展开范围内任务' }))
  await userEvent.click(screen.getByRole('button', { name: '查看任务' }))
  expect(screen.getByText(/本任务尚未派发/)).toBeVisible()
  expect(fetchRecentJobs).not.toHaveBeenCalled()
})

it('shows a waiting batch plan before its execution journal exists without querying chapter history', async () => {
  vi.mocked(fetchTaskQueue).mockResolvedValue({ items: [], next_cursor: null })
  writeJournal('admissions', [{ ...oldAdmission(), phase: 'queued' }])
  renderWithProviders(<TaskQueuePage />)
  await userEvent.click(screen.getByRole('button', { name: '展开范围内任务' }))
  await userEvent.click(screen.getByRole('button', { name: '查看任务' }))
  expect(screen.getByRole('table', { name: '当前任务' })).toHaveTextContent('排队中人物识别第一章整章人物识别')
  expect(screen.getByText(/本任务尚未派发/)).toBeVisible()
  expect(screen.queryByText('本章后台任务')).not.toBeInTheDocument()
  expect(fetchRecentJobs).not.toHaveBeenCalled()
  writeJournal('batch:b1', { execution: { queueId: 'old-range' }, snapshot: { startedAt: 1, running: true,
    tasks: [{ id: 'roster:c1', type: 'roster', chapterId: 'c1', chapterTitle: '第一章', windowLabel: '全文', state: 'running', jobId: 'started-roster' }] } })
  await screen.findByText('详情 started-roster', {}, { timeout: 3500 })
  expect(fetchRecentJobs).not.toHaveBeenCalled()
})

it('pages background tasks and loads the next cursor only after all loaded pages', async () => {
  const rows = Array.from({ length: 21 }, (_, i) => ({ id: `j${i}`, book_title: `作品 ${i}`, chapter_title: '第一章', kind: 'INFERENCE', state: 'COMPLETED' }))
  vi.mocked(fetchTaskQueue).mockImplementation(async (_active, cursor) => ({
    items: cursor ? [{ ...rows[0], id: 'remote', book_title: '下一批作品' }] : rows,
    next_cursor: cursor ? null : 'cursor-2',
  }) as never)
  renderWithProviders(<TaskQueuePage />)
  await screen.findByText('作品 0')
  const nav = screen.getByRole('navigation', { name: '后台任务分页' })
  expect(screen.getAllByRole('button', { name: '查看任务' })).toHaveLength(20)
  await userEvent.click(within(nav).getByRole('button', { name: '下一页' }))
  expect(screen.getByText('作品 20')).toBeVisible()
  expect(fetchTaskQueue).toHaveBeenCalledTimes(1)
  await userEvent.click(screen.getAllByRole('button', { name: '查看任务' })[0])
  expect(screen.getByText('详情 j20')).toBeVisible()
  await userEvent.click(within(nav).getByRole('button', { name: '下一页' }))
  await waitFor(() => expect(screen.getByText('下一批作品')).toBeVisible())
  expect(fetchTaskQueue).toHaveBeenCalledWith(true, 'cursor-2', expect.anything())
  expect(screen.getByText('详情 j20')).toBeVisible()
})

it('opens a task directly even when it is absent from the current queue page', async () => {
  vi.mocked(fetchTaskQueue).mockResolvedValue({ items: [], next_cursor: null })
  renderWithProviders(<TaskQueuePage />, '/tasks?jobId=old-job')
  expect(screen.getByText('详情 old-job')).toBeVisible()
})

it('keeps historical completed tasks and details after a new batch replaces the book journal', async () => {
  vi.mocked(fetchTaskQueue).mockResolvedValue({ items: [], next_cursor: null })
  writeJournal('admissions', [oldAdmission()])
  writeJournal('batch:b1', { execution: { queueId: 'new-range' }, snapshot: { tasks: [], running: false } })
  saveBatchHistory('old-range', [
    { id: 'r1', type: 'roster', chapterId: 'c1', chapterTitle: '第一章', windowId: null, windowLabel: '', state: 'completed', error: null, jobId: 'done-job' },
    { id: 'd1', type: 'dialogue', chapterId: 'c1', chapterTitle: '第一章', windowId: 'w1', windowLabel: '窗口 1', state: 'cancelled', error: null, jobId: 'stopped-job' },
  ])
  renderWithProviders(<TaskQueuePage />)
  await userEvent.click(screen.getByLabelText('显示已结束任务'))
  await userEvent.click(within(screen.getByText('旧批次').closest('article')!).getByRole('button', { name: '展开范围内任务' }))
  expect(screen.getByRole('row', { name: /已完成 人物识别 第一章/ })).toBeVisible()
  expect(screen.getByRole('row', { name: /已停止 对白归属 第一章 窗口 1/ })).toBeVisible()
  expect(screen.getByRole('progressbar', { name: '旧批次任务进度' })).toHaveAttribute('value', '2')
  await userEvent.click(screen.getAllByRole('button', { name: '查看任务' })[0])
  expect(screen.getByText('详情 done-job')).toBeVisible()
  expect(fetchRecentJobs).not.toHaveBeenCalled()
})

it('does not invent stopped states for old missing records and reads actual chapter jobs on demand', async () => {
  vi.mocked(fetchTaskQueue).mockResolvedValue({ items: [], next_cursor: null })
  vi.mocked(fetchRecentJobs).mockResolvedValue([{ id: 'orphan-job', state: 'NEEDS_RECONCILIATION', created_at: '2026-10-08T00:00:00Z' }] as never)
  writeJournal('admissions', [oldAdmission()])
  renderWithProviders(<TaskQueuePage />)
  await userEvent.click(screen.getByLabelText('显示已结束任务'))
  await userEvent.click(screen.getByRole('button', { name: '展开范围内任务' }))
  expect(screen.getByRole('row', { name: /状态待核实 人物识别 第一章/ })).toBeVisible()
  expect(screen.getByRole('progressbar', { name: '旧批次任务进度' })).toHaveAttribute('value', '0')
  expect(fetchRecentJobs).not.toHaveBeenCalled()
  await userEvent.click(screen.getByRole('button', { name: '查看任务' }))
  await userEvent.click(screen.getByRole('button', { name: '展开本章后台任务' }))
  await screen.findByText(/待核对/)
  await userEvent.click(within(screen.getByText('任务详情').closest('section')!).getByRole('button', { name: '查看任务' }))
  expect(screen.getByText('详情 orphan-job')).toBeVisible()
  expect(fetchRecentJobs).toHaveBeenCalledWith({ bookId: 'b1', versionId: 'v1', chapterId: 'c1', kind: 'CHARACTER_ROSTER', limit: 200 }, expect.anything())
})

it('shows cross-book progress and opens selected details without refreshing book data', async () => {
  vi.mocked(fetchTaskQueue).mockResolvedValue({ items: [
    { id: 'j1', book_title: '作品一', chapter_title: '第一章', kind: 'INFERENCE', state: 'RUNNING', windows_total: 3, windows_done: 1, selected_window_ids: ['w-internal-running'] },
    { id: 'j2', book_title: '作品二', chapter_title: '序章', kind: 'CHARACTER_ROSTER', state: 'QUEUED', windows_total: 0, selected_window_ids: ['w-internal-queued'] },
  ], next_cursor: null } as never)
  renderWithProviders(<TaskQueuePage />)
  expect(await screen.findByText('作品一')).toBeVisible()
  expect(screen.getByText('作品二')).toBeVisible()
  expect(screen.getByText('所选对白窗口')).toBeVisible()
  const table = screen.getByRole('table', { name: '后台任务' })
  expect(within(table).queryByText('窗口详情')).not.toBeInTheDocument()
  expect(table).not.toHaveTextContent('w-internal-running')
  expect(table).not.toHaveTextContent('w-internal-queued')
  expect(within(screen.getByRole('row', { name: /排队中 人物识别 作品二/ })).getAllByRole('cell')[4]).toHaveTextContent('整章人物识别')
  expect(table).toHaveClass('ndr-batch-task-table')
  expect(within(table).getAllByRole('columnheader').map(cell => cell.textContent)).toEqual(['状态', '处理类型', '书籍', '章节', '窗口', '原因 / 错误详情', '操作'])
  expect(screen.getByRole('row', { name: /处理中 对白归属/ })).toHaveAttribute('data-task-state', 'running')
  await userEvent.click(screen.getAllByRole('button', { name: '查看任务' })[1])
  expect(screen.getByText('详情 j2')).toBeVisible()
  await userEvent.click(screen.getByLabelText('显示已结束任务'))
  await waitFor(() => expect(fetchTaskQueue).toHaveBeenCalledWith(false, null, expect.anything()))
})

it('shows a concrete queue read error with a retry button', async () => {
  vi.mocked(fetchTaskQueue).mockRejectedValue(new Error('数据库暂时繁忙'))
  renderWithProviders(<TaskQueuePage />)
  expect(await screen.findByRole('alert')).toHaveTextContent('数据库暂时繁忙')
  vi.mocked(fetchTaskQueue).mockResolvedValue({ items: [], next_cursor: null })
  await userEvent.click(screen.getByRole('button', { name: '重新读取' }))
  expect(await screen.findByText('没有排队或运行的后台任务。')).toBeVisible()
})

it('includes automatic pending windows and reports malformed old records without dispatching', async () => {
  vi.mocked(fetchTaskQueue).mockResolvedValue({ items: [], next_cursor: null })
  writeJournal('batch:b1', { execution: { bookId: 'b1', bookVersionId: 'v1', expandable: true, plans: [] },
    snapshot: { startedAt: 1, running: true, tasks: [{ id: 'dialogue:c1:w1', chapterTitle: '第三章', type: 'dialogue', windowLabel: '窗口 1', state: 'queued' }] } })
  localStorage.setItem('ndr:tasks:v1:single:old', 'invalid')
  renderWithProviders(<TaskQueuePage />)
  expect(screen.getByText('自动提前处理')).toBeVisible()
  await userEvent.click(screen.getByRole('button', { name: '展开范围内任务' }))
  expect(screen.getByRole('row', { name: /排队中 对白归属 第三章 窗口 1/ })).toBeVisible()
  expect(screen.getByRole('alert')).toHaveTextContent('旧范围记录无法读取')
})
