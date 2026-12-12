import { beforeEach, expect, it, vi } from 'vitest'
import * as books from '../src/api/books'
import * as jobs from '../src/api/jobs'
import * as batch from '../src/components/BatchProcessor'
import { autoMessage, notifyManualChapterStatus, resetAutomaticProcessing, scheduleAutomaticProcessing, stopAutomaticProcessing } from '../src/processing/autoProcessing'
import { getProcessingPreferences } from '../src/processing/preferences'
import { updateGeneralSettings } from '../src/settings/preferences'

vi.mock('../src/api/books', () => ({ fetchChapters: vi.fn(), fetchProcessingStatus: vi.fn() }))
vi.mock('../src/api/jobs', async importOriginal => ({ ...await importOriginal<typeof import('../src/api/jobs')>(), estimateRange: vi.fn() }))
vi.mock('../src/components/BatchProcessor', () => ({ automaticChapterFilter: vi.fn(), automaticAllowance: vi.fn(), refreshAutomaticAllowance: vi.fn(), appendAutomaticProcessing: vi.fn(), canAppendAutomaticProcessing: vi.fn(), hasBatchWork: vi.fn(), hasUnresolvedChapterResult: vi.fn(), isBatchRunning: vi.fn(), stopAutomaticBatches: vi.fn(), runBatchProcessing: vi.fn() }))
const chapters = [0, 1, 2, 3].map(index => ({ id: `c${index}`, ordinal: index, title: `第${index}章`, start_cp: index * 100, end_cp: index * 100 + 100, dialogue_processed: index === 0 }))
const preferences = { ...getProcessingPreferences(), profileId: 'p1', concurrency: 2, tokenLimit: null }
beforeEach(() => {
  localStorage.clear()
  vi.resetAllMocks()
  for (const id of ['b1', 'b2', 'b3']) resetAutomaticProcessing(id)
  vi.mocked(books.fetchProcessingStatus).mockResolvedValue({ active_jobs: 0 })
  vi.mocked(books.fetchChapters).mockResolvedValue(chapters)
  vi.mocked(jobs.estimateRange).mockResolvedValue({ total_tokens: 100, windows: [] } as never)
  vi.mocked(batch.runBatchProcessing).mockImplementation(async input => { input.onPoolReady?.(); input.onUsage?.(25); input.onFinished?.() })
})

it('filters automatic estimates and dispatch, and readmits skipped chapters when the filter is disabled', async () => {
  updateGeneralSettings({ chapterFilterEnabled: true, chapterFilterTerms: ['第1章'] })
  await scheduleAutomaticProcessing('b1', 'v1', 'c1', 0, preferences)
  expect(autoMessage('b1')).toContain('自动跳过处理 1 章')
  expect(jobs.estimateRange).not.toHaveBeenCalled()
  expect(batch.runBatchProcessing).not.toHaveBeenCalled()
  updateGeneralSettings({ chapterFilterEnabled: false })
  await scheduleAutomaticProcessing('b1', 'v1', 'c1', 0, preferences)
  expect(batch.runBatchProcessing).toHaveBeenCalledWith(expect.objectContaining({ plans: [expect.objectContaining({ chapter: chapters[1] })] }))
})

it('keeps the running automatic pool filter when saved settings change', async () => {
  vi.mocked(batch.automaticChapterFilter).mockReturnValue({ chapterFilterEnabled: true, chapterFilterMode: 'contains', chapterFilterTerms: ['第1章'] })
  vi.mocked(batch.canAppendAutomaticProcessing).mockReturnValue(true)
  vi.mocked(batch.appendAutomaticProcessing).mockReturnValue(1)
  await scheduleAutomaticProcessing('b1', 'v1', 'c1', 1, preferences)
  expect(jobs.estimateRange).toHaveBeenCalledTimes(1)
  expect(batch.appendAutomaticProcessing).toHaveBeenCalledWith('b1', 'v1', [expect.objectContaining({ chapter: chapters[2] })])
  expect(batch.runBatchProcessing).not.toHaveBeenCalled()
})

it('selects the current and next N chapters, skips completed and attempted chapters, carries usage', async () => {
  await scheduleAutomaticProcessing('b1', 'v1', 'c0', 2, preferences)
  expect(batch.runBatchProcessing).toHaveBeenCalledWith(expect.objectContaining({ plans: [
    expect.objectContaining({ chapter: chapters[1] }), expect.objectContaining({ chapter: chapters[2] }),
  ] }))
  await scheduleAutomaticProcessing('b1', 'v1', 'c1', 2, preferences)
  expect(batch.runBatchProcessing).toHaveBeenLastCalledWith(expect.objectContaining({ initialSpent: 25, plans: [expect.objectContaining({ chapter: chapters[3] })] }))
  await scheduleAutomaticProcessing('b1', 'v1', 'c1', 2, preferences)
  expect(batch.runBatchProcessing).toHaveBeenCalledTimes(2)
})

it('starts a new version with its own allowance after a previous version was blocked', async () => {
  const capped = { ...preferences, tokenLimit: 20 }
  await scheduleAutomaticProcessing('b1', 'v1', 'c1', 0, capped)
  await scheduleAutomaticProcessing('b1', 'v1', 'c2', 0, capped)
  expect(autoMessage('b1')).toContain('额度已用完')
  await scheduleAutomaticProcessing('b1', 'v2', 'c1', 0, capped)
  expect(batch.runBatchProcessing).toHaveBeenCalledTimes(2)
  expect(batch.runBatchProcessing).toHaveBeenLastCalledWith(expect.objectContaining({ bookVersionId: 'v2', initialSpent: 0 }))
})

it('plans automatic work with the frozen shared dialogue strategy', async () => {
  await scheduleAutomaticProcessing('b1', 'v1', 'c1', 0, { ...preferences, dialogueStrategy: 'complete-review', maxRecheckRounds: 1,
    rosterRepairEnabled: true, maxRosterRepairs: 2, maxFormatRetries: 3 })
  expect(jobs.estimateRange).toHaveBeenCalledWith('b1', expect.objectContaining({ range: expect.objectContaining({ dialogueStrategy: 'complete-review' }) }))
  expect(batch.runBatchProcessing).toHaveBeenCalledWith(expect.objectContaining({ preferences: expect.objectContaining({ dialogueStrategy: 'complete-review', maxRecheckRounds: 1,
    rosterRepairEnabled: true, maxRosterRepairs: 2, maxFormatRetries: 3 }) }))
})

it('explains zero feedback rounds without any reads or paid work, and continues after correction', async () => {
  const selected = { ...preferences, dialogueStrategy: 'complete-blocks-isolated-feedback-review' as const, maxRecheckRounds: 0 }
  await scheduleAutomaticProcessing('b1', 'v1', 'c1', 0, selected)
  expect(autoMessage('b1')).toContain('至少 1')
  expect(books.fetchChapters).not.toHaveBeenCalled()
  expect(batch.runBatchProcessing).not.toHaveBeenCalled()
  await scheduleAutomaticProcessing('b1', 'v1', 'c1', 0, { ...selected, maxRecheckRounds: 1 })
  expect(batch.runBatchProcessing).toHaveBeenCalledTimes(1)
})

it('waits for manual jobs and never overlaps another automatic dispatch', async () => {
  vi.mocked(books.fetchProcessingStatus).mockResolvedValueOnce({ active_jobs: 1 })
  await scheduleAutomaticProcessing('b2', 'v1', 'c1', 1, preferences)
  expect(batch.runBatchProcessing).not.toHaveBeenCalled()
  let release!: () => void
  vi.mocked(batch.runBatchProcessing).mockImplementationOnce(input => new Promise(resolve => { input.onPoolReady?.(); release = resolve }))
  const first = scheduleAutomaticProcessing('b2', 'v1', 'c1', 1, preferences)
  await vi.waitFor(() => expect(batch.runBatchProcessing).toHaveBeenCalledTimes(1))
  await scheduleAutomaticProcessing('b3', 'v1', 'c1', 1, preferences)
  expect(batch.runBatchProcessing).toHaveBeenCalledTimes(1)
  stopAutomaticProcessing()
  release(); await first
  expect(autoMessage('b2')).toContain('停止')
  await scheduleAutomaticProcessing('b2', 'v1', 'c3', 0, preferences)
  expect(batch.runBatchProcessing).toHaveBeenCalledTimes(1)
})

it('manual unprocessed clears only that chapter admission record, preserving usage and other attempts', async () => {
  await scheduleAutomaticProcessing('b1', 'v1', 'c1', 1, preferences)
  notifyManualChapterStatus('b1', 'v1', 'c1', true)
  notifyManualChapterStatus('b1', 'v1', 'c1', false)
  await scheduleAutomaticProcessing('b1', 'v1', 'c1', 1, preferences)
  expect(batch.runBatchProcessing).toHaveBeenCalledTimes(2)
  expect(batch.runBatchProcessing).toHaveBeenLastCalledWith(expect.objectContaining({ initialSpent: 25,
    plans: [expect.objectContaining({ chapter: chapters[1] })] }))
})

it('rechecks a manual unprocessed chapter after its cancelled in-flight work finally releases admission', async () => {
  let release!: () => void
  vi.mocked(batch.runBatchProcessing).mockImplementationOnce(input => new Promise(resolve => { input.onPoolReady?.(); release = resolve }))
  const first = scheduleAutomaticProcessing('b1', 'v1', 'c1', 0, preferences)
  await vi.waitFor(() => expect(batch.runBatchProcessing).toHaveBeenCalledTimes(1))
  vi.mocked(batch.canAppendAutomaticProcessing).mockReturnValue(true)
  vi.mocked(batch.hasBatchWork).mockReturnValue(true)
  notifyManualChapterStatus('b1', 'v1', 'c1', false)
  vi.mocked(batch.appendAutomaticProcessing).mockReturnValueOnce(0).mockReturnValue(1)
  await scheduleAutomaticProcessing('b1', 'v1', 'c1', 0, preferences)
  await scheduleAutomaticProcessing('b1', 'v1', 'c1', 0, preferences)
  expect(batch.appendAutomaticProcessing).toHaveBeenCalledTimes(2)
  expect(batch.runBatchProcessing).toHaveBeenCalledTimes(1)
  release(); await first
})

it('does not submit stale estimates when the user marks a chapter completed during planning', async () => {
  let finishEstimate!: (value: never) => void
  vi.mocked(jobs.estimateRange).mockImplementationOnce(() => new Promise(resolve => { finishEstimate = resolve }))
  const planning = scheduleAutomaticProcessing('b1', 'v1', 'c1', 0, preferences)
  await vi.waitFor(() => expect(jobs.estimateRange).toHaveBeenCalledTimes(1))
  notifyManualChapterStatus('b1', 'v1', 'c1', true)
  finishEstimate({ total_tokens: 100, windows: [] } as never)
  await planning
  await scheduleAutomaticProcessing('b1', 'v1', 'c1', 0, preferences)
  expect(batch.runBatchProcessing).not.toHaveBeenCalled()
})

it('manual unprocessed never blindly replays a request whose outcome is unclear', async () => {
  vi.mocked(batch.hasUnresolvedChapterResult).mockReturnValue(true)
  notifyManualChapterStatus('b1', 'v1', 'c1', false)
  await scheduleAutomaticProcessing('b1', 'v1', 'c1', 0, preferences)
  expect(batch.runBatchProcessing).not.toHaveBeenCalled()
  expect(autoMessage('b1')).toContain('结果尚不明确')
})

it('blocks at the cumulative limit and does not automatically retry paid failures', async () => {
  const limited = { ...preferences, tokenLimit: 25 }
  await scheduleAutomaticProcessing('b3', 'v1', 'c1', 0, limited)
  await scheduleAutomaticProcessing('b3', 'v1', 'c2', 0, limited)
  expect(batch.runBatchProcessing).toHaveBeenCalledTimes(1)
  expect(autoMessage('b3')).toContain('额度已用完')
  resetAutomaticProcessing('b3')
  vi.mocked(batch.runBatchProcessing).mockImplementationOnce(async input => { input.onError?.('模拟模型失败') })
  await scheduleAutomaticProcessing('b3', 'v1', 'c2', 0, preferences)
  await scheduleAutomaticProcessing('b3', 'v1', 'c2', 0, preferences)
  expect(batch.runBatchProcessing).toHaveBeenCalledTimes(2)
  expect(autoMessage('b3')).toBe('模拟模型失败')
})

it('appends newly visible chapters while the current pool is still busy without starting another batch', async () => {
  let release!: () => void
  vi.mocked(batch.runBatchProcessing).mockImplementationOnce(input => new Promise(resolve => { input.onPoolReady?.(); release = resolve }))
  const first = scheduleAutomaticProcessing('b1', 'v1', 'c1', 0, preferences)
  await vi.waitFor(() => expect(batch.runBatchProcessing).toHaveBeenCalledTimes(1))
  vi.mocked(batch.canAppendAutomaticProcessing).mockReturnValue(true)
  vi.mocked(batch.hasBatchWork).mockReturnValue(true)
  vi.mocked(batch.appendAutomaticProcessing).mockReturnValue(1)
  vi.mocked(books.fetchProcessingStatus).mockResolvedValue({ active_jobs: 2 })
  await scheduleAutomaticProcessing('b1', 'v1', 'c2', 0, preferences)
  expect(batch.appendAutomaticProcessing).toHaveBeenCalledWith('b1', 'v1', [expect.objectContaining({ chapter: chapters[2] })])
  expect(batch.runBatchProcessing).toHaveBeenCalledTimes(1)
  await scheduleAutomaticProcessing('b1', 'v1', 'c2', 0, preferences)
  expect(batch.appendAutomaticProcessing).toHaveBeenCalledTimes(1)
  release(); await first
})

it('honours a stop while the final admission check is in flight', async () => {
  let release!: () => void
  vi.mocked(books.fetchProcessingStatus).mockResolvedValueOnce({ active_jobs: 0 }).mockImplementationOnce(
    () => new Promise(resolve => { release = () => resolve({ active_jobs: 0 }) }))
  const planning = scheduleAutomaticProcessing('b1', 'v1', 'c1', 0, preferences)
  await vi.waitUntil(() => Boolean(release))
  stopAutomaticProcessing()
  release()
  await planning
  expect(batch.runBatchProcessing).not.toHaveBeenCalled()
  expect(autoMessage('b1')).toContain('停止')
})

it('discards a plan from a previous reader position without marking its chapter attempted', async () => {
  const controller = new AbortController()
  let release!: () => void
  vi.mocked(jobs.estimateRange).mockImplementationOnce(() => new Promise(resolve => {
    release = () => resolve({ total_tokens: 100, windows: [] } as never)
  }))
  const planning = scheduleAutomaticProcessing('b1', 'v1', 'c1', 0, preferences, undefined, controller.signal)
  await vi.waitUntil(() => Boolean(release))
  controller.abort()
  release()
  await planning
  expect(batch.runBatchProcessing).not.toHaveBeenCalled()
  await scheduleAutomaticProcessing('b1', 'v1', 'c1', 0, preferences)
  expect(batch.runBatchProcessing).toHaveBeenCalledTimes(1)
})

it('does not promote a late append estimate into a fresh automatic batch', async () => {
  vi.mocked(batch.canAppendAutomaticProcessing).mockReturnValueOnce(true).mockReturnValue(false)
  await scheduleAutomaticProcessing('b1', 'v1', 'c1', 0, preferences)
  expect(batch.runBatchProcessing).not.toHaveBeenCalled()
})

it('invalidates delayed admission and avoids overwriting a stop with a network error', async () => {
  vi.mocked(batch.runBatchProcessing).mockImplementationOnce(async plan => {
    stopAutomaticProcessing()
    expect(plan.canStart?.()).toBe(false)
    throw new Error('迟到的网络错误')
  })
  await scheduleAutomaticProcessing('b1', 'v1', 'c1', 0, preferences)
  expect(autoMessage('b1')).toContain('已停止')
})

it('reserves only unfinished windows on an automatic retry and reuses confirmed people', async () => {
  vi.mocked(jobs.estimateRange).mockResolvedValue({ total_tokens: 120, windows: [
    { window_id: 'saved', processing_status: 'completed', estimated_tokens: 100 },
    { window_id: 'left', processing_status: 'failed', estimated_tokens: 20 },
  ] } as never)
  await scheduleAutomaticProcessing('b1', 'v1', 'c1', 0, preferences)
  expect(vi.mocked(batch.runBatchProcessing).mock.calls[0][0].plans).toMatchObject([{
    completedWindows: 1, totalWindows: 2, reuseRoster: true,
    estimate: { total_tokens: 20, windows: [{ window_id: 'left' }] },
  }])
})
