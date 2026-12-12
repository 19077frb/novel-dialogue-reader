import { render, screen, cleanup, act, fireEvent, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as books from '../src/api/books'
import * as characters from '../src/api/characters'
import * as jobs from '../src/api/jobs'
import { ApiError } from '../src/api/client'
import { getAdmissions } from '../src/processing/admissionStore'
import type { BatchExecution } from '../src/processing/batchTypes'
import { enqueueWork } from '../src/processing/workQueue'
import { readBatchHistory } from '../src/processing/batchHistory'
import {
  appendAutomaticProcessing, canAppendAutomaticProcessing, cancelChapterProcessing,
  clearBatchProgress, hasBatchWork, requestBatchStop, restoreBatchProcessing, retryBatchTask,
  retryChapterProcessing, runBatchProcessing, synchronizeManualChapterStatus,
} from '../src/processing/batchWorkflow'
import { BatchRetryControls } from '../src/components/BatchRetryControls'
import { useBatchProgress } from '../src/processing/batchProgress'
import { getProcessingPreferences, updateProcessingPreferences } from '../src/processing/preferences'
import { updateGeneralSettings } from '../src/settings/preferences'
import { readJournal, writeJournal } from '../src/processing/journal'
import { clearServiceBlock, getServiceBlock } from '../src/processing/serviceGate'
import { waitForJobCompletion } from '../src/processing/jobCompletion'
import type { ChapterOut, EstimateOut, JobDetailOut } from '../src/api/types'

vi.mock('../src/api/books', () => ({ fetchJob: vi.fn(), completeChapterProcessing: vi.fn(), fetchBook: vi.fn(), fetchChapters: vi.fn(), fetchProcessingStatus: vi.fn(), setChapterProcessingStatus: vi.fn() }))
vi.mock('../src/api/characters', () => ({ analyzeCharacterRoster: vi.fn(), confirmCharacterRoster: vi.fn(), fetchCharacterRoster: vi.fn() }))
vi.mock('../src/api/jobs', async importOriginal => ({ ...await importOriginal<typeof import('../src/api/jobs')>(), fetchJobRecovery: vi.fn(), reconcileJob: vi.fn(), resumeJob: vi.fn(), preflightDialogue: vi.fn(), fetchRecentJobs: vi.fn(), pauseJob: vi.fn(), createJob: vi.fn(), estimateRange: vi.fn(), freshIdempotencyKey: vi.fn(() => crypto.randomUUID()) }))
vi.mock('../src/processing/jobCompletion', async importOriginal => ({ ...await importOriginal<typeof import('../src/processing/jobCompletion')>(), waitForJobCompletion: vi.fn(async job => job) }))

const chapter = { id: 'c1', title: '第一章', ordinal: 0, start_cp: 0, end_cp: 100, dialogue_processed: false } as ChapterOut
const estimate = { book_version_id: 'v1', windows: [
  { window_id: 'w1', ordinal: 1, target_count: 1, estimated_tokens: 10 },
  { window_id: 'w2', ordinal: 2, target_count: 1, estimated_tokens: 10 },
] } as unknown as EstimateOut
const receipts = new Map<string, JobDetailOut>()
const job = (state: 'COMPLETED' | 'FAILED' | 'NEEDS_RECONCILIATION') => {
  const receipt = { id: crypto.randomUUID(), state, usage: { input_tokens: 7, output_tokens: 3 }, unknown_usage_runs: 0, last_error: state === 'FAILED' ? '模拟失败' : null } as unknown as JobDetailOut
  receipts.set(receipt.id, receipt)
  return receipt
}
const roster = { status: 'CONFIRMED', version: 1, candidates: [{ canonical_name: '女生', temp_ref: 'p1', aliases: [] }] }
const usage = vi.fn()
function Snapshot() { return <pre data-testid="snapshot">{JSON.stringify(useBatchProgress('b1'))}</pre> }
function readSnapshot() { return JSON.parse(screen.getByTestId('snapshot').textContent!) }
async function start() {
  await runBatchProcessing({ bookId: 'b1', bookVersionId: 'v1', requested: [chapter], plans: [{ chapter, estimate }],
    preferences: { ...getProcessingPreferences(), profileId: 'p1', concurrency: 1, tokenLimit: 1000 }, onUsage: usage })
}
beforeEach(() => {
  localStorage.clear()
  vi.resetAllMocks(); clearBatchProgress('b1')
  receipts.clear()
  vi.mocked(jobs.freshIdempotencyKey).mockImplementation(() => crypto.randomUUID())
  vi.mocked(books.fetchJob).mockImplementation(async id => receipts.get(id)!)
  vi.mocked(jobs.fetchRecentJobs).mockResolvedValue([])
  vi.mocked(jobs.preflightDialogue).mockResolvedValue(undefined)
  vi.mocked(waitForJobCompletion).mockImplementation(async job => job)
  vi.mocked(books.fetchBook).mockResolvedValue({ active_version_id: 'v1' } as never)
  vi.mocked(books.fetchChapters).mockResolvedValue([chapter])
  vi.mocked(books.fetchProcessingStatus).mockResolvedValue({ active_jobs: 0 })
  vi.mocked(characters.fetchCharacterRoster).mockResolvedValue(roster as never)
  vi.mocked(characters.analyzeCharacterRoster).mockImplementation(async () => job('COMPLETED'))
  vi.mocked(characters.confirmCharacterRoster).mockResolvedValue(roster as never)
  vi.mocked(jobs.createJob).mockImplementation(async input => job(input.selectedWindowIds?.[0] === 'w1' ? 'FAILED' : 'COMPLETED'))
  vi.mocked(jobs.estimateRange).mockResolvedValue({ ...estimate, windows: estimate.windows!.map(window => ({ ...window, processing_status: window.window_id === 'w2' ? 'completed' : 'failed' })) })
})
afterEach(() => { cleanup(); clearBatchProgress('b1') })

it.each([0, 1])('keeps explicit retry and usage safeguards after unusable output (%i unknown)', async unknown => {
  const paused = { ...job('FAILED'), state: 'PAUSED' as const, unknown_usage_runs: unknown,
    progress: { stage: 'output_rejected' }, last_error: '模型返回的内容无法安全使用' }
  receipts.set(paused.id, paused)
  vi.mocked(jobs.createJob).mockResolvedValueOnce(paused)
  await start()
  render(<Snapshot />)
  const task = readSnapshot().tasks.find((item: { id: string }) => item.id === 'dialogue:c1:w1')
  expect(task.retryable).toBe(unknown === 0)
  expect(task.error).toContain('模型返回的内容无法安全使用')
  if (unknown) expect(task.error).toContain('无法可靠执行 Token 上限')
  expect(jobs.createJob).toHaveBeenCalledTimes(unknown ? 1 : 2)
})

it('does not recount old failed receipts across consecutive window retries', async () => {
  vi.mocked(jobs.createJob).mockImplementation(async () => job('FAILED'))
  await start()
  render(<Snapshot />)
  const failed = readSnapshot().tasks.filter((task: { type: string }) => task.type === 'dialogue')
  vi.mocked(jobs.estimateRange).mockResolvedValue({ ...estimate, windows: estimate.windows!.map(window => ({ ...window, processing_status: 'failed' })) })
  vi.mocked(jobs.createJob).mockImplementation(async () => job('COMPLETED'))
  await act(async () => { await retryBatchTask('b1', failed[0].id) })
  await act(async () => { await retryBatchTask('b1', failed[1].id) })
  expect(readJournal<{ totalSpent: number }>('batch:b1')!.totalSpent).toBe(50)
})

it.each(['before', 'after'])('rejects a range replacement %s a queue retry click without sending model requests', async replacementTime => {
  await start()
  const saved = readJournal<{ execution: { queueId?: string }; snapshot: { startedAt: number } }>('batch:b1')!
  const oldRangeId = `legacy:batch:b1:${saved.snapshot.startedAt}`
  vi.mocked(jobs.createJob).mockClear()
  vi.mocked(characters.analyzeCharacterRoster).mockClear()
  const pending = replacementTime === 'after' ? retryBatchTask('b1', 'dialogue:c1:w1', false, oldRangeId) : null
  saved.execution.queueId = 'replacement-range'
  saved.snapshot.startedAt += 1
  writeJournal('batch:b1', saved)
  await expect(pending ?? retryBatchTask('b1', 'dialogue:c1:w1', false, oldRangeId)).rejects.toThrow('处理范围已更新')
  expect(jobs.createJob).not.toHaveBeenCalled()
  expect(characters.analyzeCharacterRoster).not.toHaveBeenCalled()
})

it('keeps the original budget when retrying a legacy range through its queue identity', async () => {
  await start()
  const saved = readJournal<{ snapshot: { startedAt: number }; totalSpent: number }>('batch:b1')!
  const oldRangeId = `legacy:batch:b1:${saved.snapshot.startedAt}`
  vi.mocked(jobs.createJob).mockImplementation(async () => job('COMPLETED'))
  await retryBatchTask('b1', 'dialogue:c1:w1', false, oldRangeId)
  expect(readJournal<{ totalSpent: number }>('batch:b1')!.totalSpent).toBe(saved.totalSpent + 10)
  expect(jobs.createJob).toHaveBeenLastCalledWith(expect.objectContaining({ profileId: 'p1', selectedWindowIds: ['w1'] }))
})

function uncertainJob(type: 'dialogue' | 'roster', unknown = 1) {
  const receipt = job('NEEDS_RECONCILIATION')
  Object.assign(receipt, {
    calls: 1, book_id: 'b1', book_version_id: 'v1', unknown_usage_runs: unknown,
    kind: type === 'roster' ? 'CHARACTER_ROSTER' : 'INFERENCE',
    range: { chapter_id: 'c1', selected_window_ids: type === 'roster' ? undefined : ['w1'] },
  })
  vi.mocked(jobs.fetchJobRecovery).mockResolvedValue({
    actions: [{ action: 'reconcile_retry', paid: true }],
  } as never)
  if (type === 'roster') vi.mocked(characters.analyzeCharacterRoster).mockResolvedValueOnce(receipt)
  else vi.mocked(jobs.createJob).mockResolvedValueOnce(receipt)
  return receipt
}

function startAutomatic() {
  return runBatchProcessing({ bookId: 'b1', bookVersionId: 'v1', requested: [chapter],
    plans: [{ chapter, estimate }], expandable: true,
    preferences: { ...getProcessingPreferences(), profileId: 'p1', concurrency: 1, tokenLimit: null } })
}

it.each(['roster', 'dialogue'] as const)('an explicit %s retry reconciles the original once and counts only new usage', async type => {
  const original = uncertainJob(type)
  await startAutomatic()
  expect(jobs.reconcileJob).not.toHaveBeenCalled()
  const before = readJournal<{ totalSpent: number }>('batch:b1')!.totalSpent
  vi.mocked(jobs.reconcileJob).mockImplementation(async id => {
    receipts.set(id, { ...original, state: 'COMPLETED', calls: 2, usage: { total_tokens: 25 } })
    return {}
  })
  vi.mocked(jobs.createJob).mockImplementation(async () => job('COMPLETED'))
  vi.mocked(jobs.estimateRange).mockResolvedValue(estimate)
  if (type === 'roster') {
    render(<BatchRetryControls bookId="b1" taskId="roster:c1" chapterRetry />)
    expect(screen.getByText(/可能重复计费/)).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: /重试「第一章」/ }))
    await waitFor(() => expect(books.completeChapterProcessing).toHaveBeenCalledTimes(1))
  } else {
    await retryChapterProcessing('b1', 'c1')
  }
  expect(vi.mocked(jobs.reconcileJob).mock.calls).toEqual([[original.id, 'retry', 1]])
  expect(characters.analyzeCharacterRoster).toHaveBeenCalledTimes(1)
  expect(vi.mocked(jobs.createJob).mock.calls.map(([input]) => input.selectedWindowIds)).toEqual([['w1'], ['w2']])
  expect(readJournal<{ totalSpent: number }>('batch:b1')!.totalSpent).toBe(before + 15 + (type === 'roster' ? 20 : 10))
})

it('retries the original review even if annotations make the whole chapter look complete', async () => {
  const original = uncertainJob('dialogue')
  Object.assign(original, { calls: 2, windows: [{ window_id: 'w1', state: 'COMPLETED' }] })
  await startAutomatic()
  vi.mocked(books.fetchChapters).mockResolvedValue([{ ...chapter, dialogue_processed: true }])
  vi.mocked(jobs.estimateRange).mockResolvedValue({ ...estimate,
    windows: estimate.windows!.map(window => ({ ...window, processing_status: 'completed' })) })
  vi.mocked(jobs.reconcileJob).mockImplementation(async id => {
    receipts.set(id, { ...original, state: 'COMPLETED', calls: 3 })
    return {}
  })
  await retryChapterProcessing('b1', 'c1')
  expect(vi.mocked(jobs.reconcileJob).mock.calls).toEqual([[original.id, 'retry', 2]])
  expect(jobs.createJob).toHaveBeenCalledTimes(1)
  expect(characters.analyzeCharacterRoster).toHaveBeenCalledTimes(1)
})

it('uses a local roster receipt instead of a paid reconciliation when the response was saved', async () => {
  const original = uncertainJob('roster', 0)
  vi.mocked(jobs.fetchJobRecovery).mockResolvedValue({ actions: [{ action: 'resume', paid: false }] } as never)
  vi.mocked(jobs.resumeJob).mockImplementation(async id => {
    receipts.set(id, { ...original, state: 'COMPLETED' })
    return { job_id: id, state: 'QUEUED' } as never
  })
  vi.mocked(jobs.createJob).mockResolvedValue(job('COMPLETED'))
  await startAutomatic()
  await retryChapterProcessing('b1', 'c1')
  expect(vi.mocked(jobs.resumeJob).mock.calls).toEqual([[original.id, 1]])
  expect(jobs.reconcileJob).not.toHaveBeenCalled()
  expect(characters.analyzeCharacterRoster).toHaveBeenCalledTimes(1)
})

it.each([true, false])('resumes the original answer batches after truncation (new plan %s)', async versioned => {
  const original = uncertainJob('dialogue', 0)
  Object.assign(original, {
    state: 'PAUSED', last_error: '输出已被截断', calls: 2,
    progress: { stage: 'output_rejected', output_truncated: versioned || undefined },
    range: { ...original.range, output_protocol: 'expression-production-1',
      answer_batch_version: versioned ? 'full-source-answers-1' : undefined },
  })
  vi.mocked(jobs.fetchJobRecovery).mockResolvedValue({ actions: [{ action: 'resume', paid: true }] } as never)
  vi.mocked(jobs.resumeJob).mockImplementation(async id => {
    receipts.set(id, { ...original, state: 'COMPLETED', calls: 4, usage: { total_tokens: 38 } })
    return { job_id: id, state: 'QUEUED' } as never
  })
  await startAutomatic()
  const before = readJournal<{ totalSpent: number }>('batch:b1')!.totalSpent
  expect(jobs.resumeJob).not.toHaveBeenCalled()
  await retryBatchTask('b1', 'dialogue:c1:w1')
  expect(vi.mocked(jobs.resumeJob).mock.calls).toEqual([[original.id, 2]])
  expect(jobs.createJob).toHaveBeenCalledTimes(1)
  expect(waitForJobCompletion).toHaveBeenLastCalledWith(expect.objectContaining({
    id: original.id, state: 'COMPLETED', calls: 4,
  }), expect.any(Function))
  expect(readJournal<{ totalSpent: number }>('batch:b1')!.totalSpent).toBe(before + 28)
})

it.each(['timeout', 'lost acknowledgement'])('does not persist or replay a retry after %s', async failure => {
  const original = uncertainJob('dialogue')
  await startAutomatic()
  vi.mocked(jobs.reconcileJob).mockImplementation(async id => {
    receipts.set(id, { ...original, calls: 2 })
    if (failure === 'lost acknowledgement') throw new Error('未收到回执')
    return {}
  })
  await retryBatchTask('b1', 'dialogue:c1:w1')
  const saved = readJournal<{ requests: Record<string, { jobId: string }>; snapshot: { running: boolean } }>('batch:b1')!
  expect(saved.requests['dialogue:c1:w1'].jobId).toBe(original.id)
  saved.snapshot.running = true
  writeJournal('batch:b1', saved)
  await restoreBatchProcessing('b1')
  expect(vi.mocked(jobs.reconcileJob).mock.calls).toEqual([[original.id, 'retry', 1]])
  expect(jobs.createJob).toHaveBeenCalledTimes(1)
})

it('does not approve an unknown charge against a finite budget', async () => {
  uncertainJob('roster')
  await start()
  await expect(retryChapterProcessing('b1', 'c1')).rejects.toThrow('用量未知')
  expect(jobs.reconcileJob).not.toHaveBeenCalled()
})

it('stops subsequent automatic chapters on confirmed truncation and retries only the clicked chapter', async () => {
  const second = { ...chapter, id: 'c2', ordinal: 1 }
  const truncated = job('FAILED')
  Object.assign(truncated, { state: 'PAUSED', kind: 'CHARACTER_ROSTER',
    progress: { stage: 'output_rejected', output_truncated: true }, last_error: '模型输出已截断' })
  vi.mocked(characters.analyzeCharacterRoster).mockResolvedValueOnce(truncated)
  await runBatchProcessing({ bookId: 'b1', bookVersionId: 'v1', requested: [chapter, second],
    plans: [chapter, second].map(chapter => ({ chapter, estimate })), expandable: true,
    preferences: { ...getProcessingPreferences(), profileId: 'p1', concurrency: 3, tokenLimit: null } })
  expect(characters.analyzeCharacterRoster).toHaveBeenCalledTimes(1)
  expect(jobs.createJob).not.toHaveBeenCalled()
  expect(readJournal<{ automatic: { blocked: boolean } }>('batch:b1')!.automatic.blocked).toBe(true)
  vi.mocked(characters.fetchCharacterRoster).mockResolvedValueOnce({ status: 'DRAFT', candidates: [] } as never)
  vi.mocked(jobs.createJob).mockResolvedValue(job('COMPLETED'))
  await retryChapterProcessing('b1', 'c1')
  expect(vi.mocked(characters.analyzeCharacterRoster).mock.calls.map(([, chapterId]) => chapterId)).toEqual(['c1', 'c1'])
  expect(jobs.reconcileJob).not.toHaveBeenCalled()
})

it('rechecks a reconciled partial result before chapter retry and repairs only unfinished windows', async () => {
  const uncertain = job('NEEDS_RECONCILIATION')
  vi.mocked(jobs.createJob).mockImplementation(async input => input.selectedWindowIds?.[0] === 'w1' ? uncertain : job('COMPLETED'))
  await start()
  expect(jobs.createJob).toHaveBeenCalledTimes(1)
  receipts.set(uncertain.id, { ...uncertain, state: 'PARTIAL' })
  vi.mocked(jobs.estimateRange).mockResolvedValue(estimate)
  vi.mocked(jobs.createJob).mockImplementation(async () => job('COMPLETED'))
  await expect(retryChapterProcessing('b1', 'c1')).resolves.toBeUndefined()
  expect(books.fetchJob).toHaveBeenCalledWith(uncertain.id)
  expect(vi.mocked(jobs.createJob).mock.calls.map(([input]) => input.selectedWindowIds)).toEqual([['w1'], ['w1'], ['w2']])
  expect(characters.analyzeCharacterRoster).toHaveBeenCalledTimes(1)
})

it('can retry an explicitly rejected submission after the conflicting job was resolved', async () => {
  vi.mocked(jobs.createJob).mockRejectedValueOnce(new ApiError(409, { code: 'RESOURCE_CONFLICT', message: '该窗口已有任务；结果未知时请先核实原任务' }))
  await start()
  vi.mocked(jobs.createJob).mockResolvedValue(job('COMPLETED'))
  await expect(retryChapterProcessing('b1', 'c1')).resolves.toBeUndefined()
  expect(jobs.fetchRecentJobs).toHaveBeenCalledWith(expect.objectContaining({ bookId: 'b1', idempotencyKey: expect.any(String), limit: 1 }))
  expect(jobs.createJob).toHaveBeenLastCalledWith(expect.objectContaining({ selectedWindowIds: ['w1'] }))
})

it.each([true, false])('only marks a rolled-back database admission directly retryable: %s', async safe => {
  vi.mocked(jobs.createJob).mockRejectedValueOnce(new ApiError(safe ? 503 : 500, {
    code: 'INTERNAL_ERROR', message: '数据库繁忙',
    details: safe ? { task_created: false, safe_to_retry: true } : {},
  }))
  render(<Snapshot />)
  await act(async () => { await start() })
  expect(readSnapshot().tasks.find((task: { id: string }) => task.id === 'dialogue:c1:w1').retryable).toBe(safe)
  if (safe) {
    vi.mocked(jobs.createJob).mockResolvedValue(job('COMPLETED'))
    await act(async () => { await retryChapterProcessing('b1', 'c1') })
    expect(jobs.createJob).toHaveBeenLastCalledWith(expect.objectContaining({ selectedWindowIds: ['w1'] }))
    expect(jobs.fetchRecentJobs).toHaveBeenCalledWith(expect.objectContaining({ idempotencyKey: expect.any(String) }))
  }
})

it('recovers a lost acknowledgement by idempotency key and accounts its known usage once', async () => {
  vi.mocked(jobs.createJob).mockRejectedValueOnce(new Error('响应读取失败'))
  await start()
  vi.mocked(jobs.fetchRecentJobs).mockResolvedValue([job('FAILED')])
  vi.mocked(jobs.createJob).mockImplementation(async () => job('COMPLETED'))
  await retryChapterProcessing('b1', 'c1')
  expect(readJournal<{ totalSpent: number }>('batch:b1')!.totalSpent).toBe(40)
})

it('retries a finished 429 without treating missing usage as an unknown outcome when no token cap is set', async () => {
  const limited = { ...job('FAILED'), unknown_usage_runs: 3, last_error: 'RATE_LIMITED: 429' }
  receipts.set(limited.id, limited)
  vi.mocked(jobs.createJob).mockImplementation(async input => input.selectedWindowIds?.[0] === 'w1' ? limited : job('COMPLETED'))
  await runBatchProcessing({ bookId: 'b1', bookVersionId: 'v1', requested: [chapter], plans: [{ chapter, estimate }],
    preferences: { ...getProcessingPreferences(), profileId: 'p1', concurrency: 1, tokenLimit: null } })
  // The rejected first window stops dispatch; the second window was never sent.
  expect(jobs.createJob).toHaveBeenCalledTimes(1)
  await expect(retryChapterProcessing('b1', 'c1')).rejects.toThrow('模型服务限流')
  const block = getServiceBlock('p1')!
  await clearServiceBlock('p1', block.id)
  vi.mocked(jobs.estimateRange).mockResolvedValue({ ...estimate, windows: estimate.windows!.map(window => ({
    ...window, processing_status: window.window_id === 'w1' ? 'failed' : 'unprocessed',
  })) } as EstimateOut)
  vi.mocked(jobs.createJob).mockResolvedValue(job('COMPLETED'))
  await expect(retryChapterProcessing('b1', 'c1')).resolves.toBeUndefined()
  expect(jobs.createJob).toHaveBeenCalledTimes(3)
  expect(vi.mocked(jobs.createJob).mock.calls.slice(1).map(([input]) => input.selectedWindowIds)).toEqual([['w1'], ['w2']])
})

it('does not resend a receipt that became completed after the browser recorded failure', async () => {
  const uncertain = job('NEEDS_RECONCILIATION')
  vi.mocked(jobs.createJob).mockImplementation(async input => input.selectedWindowIds?.[0] === 'w1' ? uncertain : job('COMPLETED'))
  await start()
  expect(jobs.createJob).toHaveBeenCalledTimes(1)
  receipts.set(uncertain.id, { ...uncertain, state: 'COMPLETED', usage: { total_tokens: 17 } })
  await expect(retryBatchTask('b1', 'dialogue:c1:w1')).resolves.toBeUndefined()
  expect(jobs.createJob).toHaveBeenCalledTimes(1)
  expect(readJournal<{ totalSpent: number }>('batch:b1')?.totalSpent).toBe(27)
})

it.each(['RUNNING', 'NEEDS_RECONCILIATION'] as const)('does not resend an original %s receipt even if the browser marked it retryable', async state => {
  const failed = job('FAILED')
  vi.mocked(jobs.createJob).mockImplementation(async input => input.selectedWindowIds?.[0] === 'w1' ? failed : job('COMPLETED'))
  await start()
  receipts.set(failed.id, { ...failed, state })
  await expect(retryChapterProcessing('b1', 'c1')).rejects.toThrow(state === 'RUNNING' ? '尚未结束' : '不明确')
  expect(jobs.createJob).toHaveBeenCalledTimes(2)
})

it('keeps finite-budget missing-usage protection and distinguishes it from an unknown outcome', async () => {
  const failed = { ...job('FAILED'), unknown_usage_runs: 1, last_error: '429' }
  receipts.set(failed.id, failed)
  vi.mocked(jobs.createJob).mockResolvedValue(failed)
  await start()
  const calls = vi.mocked(jobs.createJob).mock.calls.length
  await expect(retryChapterProcessing('b1', 'c1')).rejects.toThrow('原请求已结束，但用量仍未知')
  expect(jobs.createJob).toHaveBeenCalledTimes(calls)
})

it('does not dispatch or infer success when the read-only status check fails', async () => {
  await start()
  vi.mocked(books.fetchJob).mockRejectedValue(new Error('任务状态读取失败'))
  await expect(retryChapterProcessing('b1', 'c1')).rejects.toThrow('读取失败')
  expect(jobs.createJob).toHaveBeenCalledTimes(2)
})

it('persists completed task receipts for the original range when stopped and replaced', async () => {
  const preferences = { ...getProcessingPreferences(), profileId: 'p1', concurrency: 1 }
  vi.mocked(jobs.createJob).mockResolvedValue(job('COMPLETED'))
  await runBatchProcessing({ bookId: 'b1', bookVersionId: 'v1', queueId: 'old-range', requested: [chapter], plans: [{ chapter, estimate }], preferences })
  const original = readBatchHistory('old-range')!
  expect(original.length).toBeGreaterThan(0)
  expect(original.every(task => task.state === 'completed' && task.jobId)).toBe(true)
  requestBatchStop('b1')
  expect(readBatchHistory('old-range')).toEqual(original)
  vi.mocked(jobs.createJob).mockResolvedValue(job('FAILED'))
  await runBatchProcessing({ bookId: 'b1', bookVersionId: 'v1', queueId: 'new-range', requested: [chapter], plans: [{ chapter, estimate }], preferences })
  expect(readBatchHistory('old-range')).toEqual(original)
  expect(readBatchHistory('new-range')?.some(task => task.state === 'failed')).toBe(true)
})

it('allows a retry while a different book is running and uses free shared slots', async () => {
  const preferences = { ...getProcessingPreferences(), profileId: 'p1', concurrency: 2, tokenLimit: 1000 }
  await runBatchProcessing({ bookId: 'b1', bookVersionId: 'v1', requested: [chapter], plans: [{ chapter, estimate }], preferences })
  let finish!: (job: JobDetailOut) => void
  vi.mocked(jobs.createJob).mockImplementation(async input => input.bookId === 'b2'
    ? new Promise(resolve => { finish = resolve }) : job('COMPLETED'))
  const other = runBatchProcessing({ bookId: 'b2', bookVersionId: 'v1', requested: [chapter],
    plans: [{ chapter, estimate: { ...estimate, windows: estimate.windows!.slice(0, 1) } }], preferences })
  await vi.waitUntil(() => Boolean(finish))
  await expect(retryBatchTask('b1', 'dialogue:c1:w1')).resolves.toBeUndefined()
  finish(job('COMPLETED'))
  await other
  clearBatchProgress('b2')
})

it.each([1, 2])('admits different windows from the retry buttons into one pool with concurrency %s', async concurrency => {
  vi.mocked(jobs.createJob).mockImplementation(async () => job('FAILED'))
  await runBatchProcessing({ bookId: 'b1', bookVersionId: 'v1', requested: [chapter], plans: [{ chapter, estimate }],
    preferences: { ...getProcessingPreferences(), profileId: 'p1', concurrency, tokenLimit: 1000 }, onUsage: usage })
  vi.mocked(jobs.estimateRange).mockResolvedValue(estimate)
  const finishers: Array<(value: JobDetailOut) => void> = []
  vi.mocked(jobs.createJob).mockImplementation(() => new Promise(resolve => { finishers.push(resolve) }))
  render(<><Snapshot /><BatchRetryControls bookId="b1" /></>)
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: /重试窗口 1/ })) })
  await waitFor(() => expect(finishers).toHaveLength(1))
  expect(screen.getByRole('button', { name: /重试窗口 2/ })).toBeEnabled()
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: /重试窗口 2/ })) })
  await waitFor(() => expect(readSnapshot().tasks.find((task: { id: string }) => task.id === 'dialogue:c1:w2').state)
    .toBe(concurrency === 1 ? 'queued' : 'running'))
  expect(finishers).toHaveLength(concurrency)
  expect(readSnapshot().chapterStates.c1.state).toBe('dialogue')
  expect(readJournal<{ execution: { plans: Array<{ estimate: EstimateOut }> } }>('batch:b1')?.execution.plans[0].estimate.windows).toHaveLength(2)
  expect(books.completeChapterProcessing).not.toHaveBeenCalled()
  await act(async () => { await expect(retryBatchTask('b1', 'dialogue:c1:w1')).rejects.toThrow(/不能直接重试|正在准备/) })
  await act(async () => { finishers[0](job('COMPLETED')) })
  await waitFor(() => expect(finishers).toHaveLength(2))
  expect(books.completeChapterProcessing).not.toHaveBeenCalled()
  expect(readSnapshot().chapterStates.c1.state).toBe('dialogue')
  await act(async () => { finishers[1](job('COMPLETED')) })
  await waitFor(() => expect(hasBatchWork()).toBe(false))
  expect(books.completeChapterProcessing).toHaveBeenCalledTimes(1)
  expect(characters.analyzeCharacterRoster).toHaveBeenCalledTimes(1)
  expect(jobs.createJob).toHaveBeenCalledTimes(4)
  expect(usage).toHaveBeenLastCalledWith(50)
  expect(readSnapshot().tasks.every((task: { state: string }) => task.state === 'completed')).toBe(true)
})

it('dispatches a retry into a free slot while the next chapter roster is still running', async () => {
  const second = { ...chapter, id: 'c2', ordinal: 1 }
  let finishRoster!: (value: JobDetailOut) => void
  vi.mocked(characters.analyzeCharacterRoster).mockResolvedValueOnce(job('COMPLETED'))
    .mockImplementationOnce(() => new Promise(resolve => { finishRoster = resolve }))
  const run = runBatchProcessing({ bookId: 'b1', bookVersionId: 'v1', requested: [chapter, second],
    plans: [{ chapter, estimate }, { chapter: second, estimate }],
    preferences: { ...getProcessingPreferences(), profileId: 'p1', concurrency: 3, tokenLimit: null } })
  await vi.waitFor(() => expect(jobs.createJob).toHaveBeenCalledTimes(2))
  vi.mocked(jobs.createJob).mockResolvedValue(job('COMPLETED'))
  await retryBatchTask('b1', 'dialogue:c1:w1')
  await vi.waitFor(() => expect(jobs.createJob).toHaveBeenCalledTimes(3))
  expect(hasBatchWork()).toBe(true)
  finishRoster(job('COMPLETED')); await run
  expect(characters.analyzeCharacterRoster).toHaveBeenCalledTimes(2)
})

it('accepts simultaneous retry clicks before the first pool has acquired its workflow lock', async () => {
  vi.mocked(jobs.createJob).mockResolvedValue(job('FAILED'))
  await runBatchProcessing({ bookId: 'b1', bookVersionId: 'v1', requested: [chapter], plans: [{ chapter, estimate }],
    preferences: { ...getProcessingPreferences(), profileId: 'p1', concurrency: 2, tokenLimit: null } })
  vi.mocked(jobs.estimateRange).mockResolvedValue(estimate)
  const finishers: Array<(value: JobDetailOut) => void> = []
  vi.mocked(jobs.createJob).mockImplementation(() => new Promise(resolve => { finishers.push(resolve) }))
  const first = retryBatchTask('b1', 'dialogue:c1:w1')
  const second = retryBatchTask('b1', 'dialogue:c1:w2')
  await expect(retryBatchTask('b1', 'dialogue:c1:w1')).rejects.toThrow('正在准备')
  await vi.waitFor(() => expect(finishers).toHaveLength(2))
  finishers.forEach(finish => finish(job('COMPLETED')))
  await Promise.all([first, second])
  expect(characters.analyzeCharacterRoster).toHaveBeenCalledTimes(1)
  expect(jobs.createJob).toHaveBeenCalledTimes(4)
  expect(books.completeChapterProcessing).toHaveBeenCalledTimes(1)
})

it('stopping during admission cancels queued retry preparations without issuing model requests', async () => {
  vi.mocked(jobs.createJob).mockResolvedValue(job('FAILED'))
  await start()
  vi.mocked(jobs.estimateRange).mockResolvedValue(estimate)
  let finishRead!: (value: never) => void
  vi.mocked(books.fetchBook).mockImplementationOnce(() => new Promise(resolve => { finishRead = resolve }))
  const first = retryBatchTask('b1', 'dialogue:c1:w1').catch(error => error)
  const second = retryBatchTask('b1', 'dialogue:c1:w2').catch(error => error)
  await vi.waitFor(() => expect(books.fetchBook).toHaveBeenCalled())
  requestBatchStop('b1')
  finishRead({ active_version_id: 'v1' } as never)
  expect((await first).message).toContain('停止')
  expect((await second).message).toContain('停止')
  expect(jobs.createJob).toHaveBeenCalledTimes(2)
  expect(hasBatchWork()).toBe(false)
  await retryBatchTask('b1', 'dialogue:c1:w1')
  expect(jobs.createJob).toHaveBeenCalledTimes(3)
})

it('drains a concurrent window and preserves its usage when its sibling needs reconciliation', async () => {
  const release = new Map<string, (value: JobDetailOut) => void>()
  vi.mocked(jobs.createJob).mockImplementation(input => new Promise(resolve => {
    release.set(input.selectedWindowIds![0], resolve)
  }))
  const work = runBatchProcessing({ bookId: 'b1', bookVersionId: 'v1', requested: [chapter], plans: [{ chapter, estimate }],
    preferences: { ...getProcessingPreferences(), profileId: 'p1', concurrency: 2, tokenLimit: 1000 } })
  await vi.waitUntil(() => release.size === 2)
  release.get('w1')!(job('NEEDS_RECONCILIATION'))
  await vi.waitUntil(() => readJournal<{ totalSpent: number }>('batch:b1')?.totalSpent === 20)
  const draining = hasBatchWork()
  release.get('w2')!(job('COMPLETED'))
  await work
  expect(draining).toBe(true)
  expect(hasBatchWork()).toBe(false)
  expect(readJournal('batch:b1')).toMatchObject({ totalSpent: 30, snapshot: { running: false,
    tasks: [{ state: 'completed' }, { state: 'failed', retryable: false }, { state: 'completed' }] } })
  expect(books.completeChapterProcessing).not.toHaveBeenCalled()
})

it('keeps a running retry that completed after cancellation and cancels the unsent retry', async () => {
  vi.mocked(jobs.createJob).mockResolvedValue(job('FAILED'))
  await start()
  vi.mocked(jobs.estimateRange).mockResolvedValue(estimate)
  let finish!: (value: JobDetailOut) => void
  vi.mocked(jobs.createJob).mockImplementation(() => new Promise(resolve => { finish = resolve }))
  const run = retryBatchTask('b1', 'dialogue:c1:w1')
  await vi.waitFor(() => expect(jobs.createJob).toHaveBeenCalledTimes(3))
  await retryBatchTask('b1', 'dialogue:c1:w2')
  await cancelChapterProcessing('b1', 'c1')
  finish(job('COMPLETED')); await run
  expect(jobs.createJob).toHaveBeenCalledTimes(3)
  expect(books.completeChapterProcessing).not.toHaveBeenCalled()
  render(<Snapshot />)
  expect(readSnapshot().chapterStates.c1.state).toBe('stopped')
  expect(readSnapshot().tasks.find((task: { id: string }) => task.id === 'dialogue:c1:w1').state).toBe('completed')
  expect(readSnapshot().tasks.find((task: { id: string }) => task.id === 'dialogue:c1:w2').state).toBe('cancelled')
})

it('restores the combined retry plan without dropping unrelated failed windows', async () => {
  const tasks = [{ id: 'roster:c1', type: 'roster', chapterId: 'c1', state: 'completed' },
    ...['w1', 'w2', 'w3'].map(windowId => ({ id: `dialogue:c1:${windowId}`, chapterId: 'c1', windowId,
      type: 'dialogue', state: windowId === 'w3' ? 'failed' : 'queued', retryable: true }))]
  writeJournal('batch:b1', { schema: 1, requests: {}, accounted: [], spent: 30, totalSpent: 30, unknownRuns: 0,
    snapshot: { running: true, startedAt: 1, finishedAt: null, stopRequested: false, message: '', tasks,
      chapterStates: { c1: { state: 'dialogue', totalWindows: 3, completedWindows: 0 } }, annotationRevisions: {}, catalogRevision: 0, revision: 0 },
    execution: { bookId: 'b1', bookVersionId: 'v1', requested: [chapter], plans: [{ chapter, estimate, reuseRoster: true, totalWindows: 3 }],
      preferences: { ...getProcessingPreferences(), profileId: 'p1', concurrency: 2, tokenLimit: 1000 } } })
  vi.mocked(jobs.createJob).mockImplementation(async () => job('COMPLETED'))
  await restoreBatchProcessing('b1')
  expect(characters.analyzeCharacterRoster).not.toHaveBeenCalled()
  expect(jobs.createJob).toHaveBeenCalledTimes(2)
  expect(books.completeChapterProcessing).not.toHaveBeenCalled()
  render(<Snapshot />)
  expect(readSnapshot().tasks.find((task: { id: string }) => task.id === 'dialogue:c1:w3').state).toBe('failed')
  expect(readSnapshot().chapterStates.c1.state).toBe('failed')
  expect(readJournal<{ totalSpent: number }>('batch:b1')?.totalSpent).toBe(50)
})

it('skips filtered chapters even on forced redo, without model calls or completion writes', async () => {
  updateGeneralSettings({ chapterFilterEnabled: true, chapterFilterTerms: ['第一章'] })
  await runBatchProcessing({ bookId: 'b1', bookVersionId: 'v1', requested: [chapter], plans: [{ chapter, estimate }],
    preferences: { ...getProcessingPreferences(), profileId: 'p1' }, forceReprocess: true })
  render(<Snapshot />)
  expect(readSnapshot().chapterStates.c1.state).toBe('skipped')
  expect(readSnapshot().message).toContain('自动跳过处理 1 章')
  expect(readSnapshot().running).toBe(false)
  expect(characters.analyzeCharacterRoster).not.toHaveBeenCalled()
  expect(jobs.createJob).not.toHaveBeenCalled()
  expect(books.completeChapterProcessing).not.toHaveBeenCalled()
  expect(books.setChapterProcessingStatus).not.toHaveBeenCalled()
  expect(readJournal<{ execution: { chapterFilter: unknown } }>('batch:b1')?.execution.chapterFilter).toMatchObject({ chapterFilterEnabled: true, chapterFilterTerms: ['第一章'] })
})

it.each([true, false])('restores the saved filter and treats an old missing filter as disabled (%s)', async frozen => {
  updateGeneralSettings({ chapterFilterEnabled: !frozen, chapterFilterTerms: ['第一章'] })
  writeJournal('batch:b1', { schema: 1, requests: {}, accounted: [], spent: 0, totalSpent: 0, unknownRuns: 0,
    snapshot: { running: true, startedAt: 1, finishedAt: null, stopRequested: false, message: '', tasks: [],
      chapterStates: {}, annotationRevisions: {}, catalogRevision: 0, revision: 0 },
    execution: { bookId: 'b1', bookVersionId: 'v1', requested: [chapter], plans: [{ chapter, estimate }],
      preferences: { ...getProcessingPreferences(), profileId: 'p1', concurrency: 1, tokenLimit: null },
      ...(frozen ? { chapterFilter: { chapterFilterEnabled: true, chapterFilterMode: 'contains', chapterFilterTerms: ['第一章'] } } : {}) } })
  await restoreBatchProcessing('b1')
  expect(characters.analyzeCharacterRoster).toHaveBeenCalledTimes(frozen ? 0 : 1)
  expect(jobs.createJob).toHaveBeenCalledTimes(frozen ? 0 : 2)
})

it('keeps a batch filter frozen when settings change while a chapter is running', async () => {
  updateGeneralSettings({ chapterFilterEnabled: true, chapterFilterTerms: ['彩页'] })
  let finishFirst!: (value: JobDetailOut) => void
  vi.mocked(characters.analyzeCharacterRoster).mockImplementationOnce(() => new Promise(resolve => { finishFirst = resolve }))
  vi.mocked(jobs.createJob).mockResolvedValue(job('COMPLETED'))
  const filtered = { ...chapter, id: 'c2', title: '彩页', ordinal: 1 }
  const run = runBatchProcessing({ bookId: 'b1', bookVersionId: 'v1', requested: [chapter, filtered],
    plans: [{ chapter, estimate }, { chapter: filtered, estimate }],
    preferences: { ...getProcessingPreferences(), profileId: 'p1', concurrency: 2, tokenLimit: null }, expandable: true })
  await vi.waitFor(() => expect(characters.analyzeCharacterRoster).toHaveBeenCalledTimes(1))
  updateGeneralSettings({ chapterFilterEnabled: false })
  expect(appendAutomaticProcessing('b1', 'v1', [{ chapter: filtered, estimate }])).toBe(0)
  finishFirst(job('COMPLETED')); await run
  expect(characters.analyzeCharacterRoster).toHaveBeenCalledTimes(1)
  render(<Snapshot />)
  expect(readSnapshot().message).toContain('按名单自动跳过 1 章')
})

it('readmits a manually cancelled queued chapter into the same pool without duplicate tasks or counts', async () => {
  let finishFirst!: (value: JobDetailOut) => void
  vi.mocked(characters.analyzeCharacterRoster).mockImplementationOnce(() => new Promise(resolve => { finishFirst = resolve }))
  vi.mocked(jobs.createJob).mockResolvedValue(job('COMPLETED'))
  vi.mocked(books.setChapterProcessingStatus).mockImplementation(async (_book, id, _version, processed) => ({
    ...chapter, id, processing_status_override: processed,
  }))
  const second = { ...chapter, id: 'c2', ordinal: 1 }
  const run = runBatchProcessing({ bookId: 'b1', bookVersionId: 'v1', requested: [chapter, second],
    plans: [{ chapter, estimate }, { chapter: second, estimate }],
    preferences: { ...getProcessingPreferences(), profileId: 'p1', concurrency: 2, tokenLimit: null }, expandable: true })
  await vi.waitFor(() => expect(characters.analyzeCharacterRoster).toHaveBeenCalledTimes(1))
  await cancelChapterProcessing('b1', 'c2')
  synchronizeManualChapterStatus('b1', { ...second, dialogue_processed: true, processing_status_override: true })
  synchronizeManualChapterStatus('b1', { ...second, dialogue_processed: false, processing_status_override: false })
  expect(appendAutomaticProcessing('b1', 'v1', [{ chapter: { ...second, processing_status_override: false }, estimate }])).toBe(1)
  expect(appendAutomaticProcessing('b1', 'v1', [{ chapter: second, estimate }])).toBe(0)
  render(<Snapshot />)
  expect(readSnapshot().tasks.filter((task: { chapterId: string }) => task.chapterId === 'c2')).toHaveLength(3)
  expect(readSnapshot().chapterStates.c2.manualStatusCleared).toBe(true)
  finishFirst(job('COMPLETED')); await act(() => run)
  expect(vi.mocked(characters.analyzeCharacterRoster).mock.calls.map(call => call[1])).toEqual(['c1', 'c2'])
  expect(readSnapshot().message).toContain('新处理 2 章')
  expect(readSnapshot().message).not.toContain('已取消')
  expect(readSnapshot().message).not.toContain('跳过已处理')
})

it('waits for a cancelled model request to reach its terminal state before readmitting the chapter', async () => {
  let finishFirst!: (value: JobDetailOut) => void
  let finishSecond!: (value: JobDetailOut) => void
  vi.mocked(characters.analyzeCharacterRoster)
    .mockImplementationOnce(() => new Promise(resolve => { finishFirst = resolve }))
    .mockImplementationOnce(() => new Promise(resolve => { finishSecond = resolve }))
  vi.mocked(jobs.createJob).mockResolvedValue(job('COMPLETED'))
  const second = { ...chapter, id: 'c2', ordinal: 1 }
  const run = runBatchProcessing({ bookId: 'b1', bookVersionId: 'v1', requested: [chapter, second],
    plans: [{ chapter, estimate }, { chapter: second, estimate }],
    preferences: { ...getProcessingPreferences(), profileId: 'p1', concurrency: 2, tokenLimit: null }, expandable: true })
  await vi.waitFor(() => expect(characters.analyzeCharacterRoster).toHaveBeenCalledTimes(1))
  await cancelChapterProcessing('b1', 'c1')
  expect(appendAutomaticProcessing('b1', 'v1', [{ chapter, estimate }])).toBe(0)
  expect(characters.analyzeCharacterRoster).toHaveBeenCalledTimes(1)
  finishFirst(job('COMPLETED'))
  await vi.waitFor(() => expect(characters.analyzeCharacterRoster).toHaveBeenCalledTimes(2))
  expect(appendAutomaticProcessing('b1', 'v1', [{ chapter, estimate }])).toBe(1)
  finishSecond(job('COMPLETED')); await run
  expect(vi.mocked(characters.analyzeCharacterRoster).mock.calls.map(call => call[1])).toEqual(['c1', 'c2', 'c1'])
  expect(jobs.pauseJob).toHaveBeenCalledTimes(1)
})

it('sums people, failed and successful dialogue attempts with input/output-only usage', async () => {
  await start()
  render(<Snapshot />)
  expect(usage).toHaveBeenLastCalledWith(30)
  expect(readSnapshot().message).toContain('本次累计 30 tokens')
})

it('uses the reported total rather than double-counting input and output', async () => {
  vi.mocked(characters.analyzeCharacterRoster).mockResolvedValue({ ...job('COMPLETED'),
    usage: { input_tokens: 7, output_tokens: 3, total_tokens: 12 } })
  await start()
  expect(usage).toHaveBeenLastCalledWith(32)
})

it('omits window previews and errors from the queue and execution snapshots', async () => {
  const window = { window_id: 'w2', ordinal: 2, target_count: 1, estimated_tokens: 10, processing_status: 'failed' }
  const detailed = { ...window, preview: 'preview text', last_error: 'diagnostics' }
  const work = {
    bookId: 'b1', bookVersionId: 'v1', requested: [chapter],
    plans: [{ chapter, estimate: { ...estimate, windows: [detailed] } }],
    preferences: { ...getProcessingPreferences(), profileId: 'p1' },
  }
  const id = await enqueueWork({ bookId: 'b1', versionId: 'v1', title: '第一章', keys: ['roster:c1', 'dialogue:c1:w2'],
    payload: { type: 'batch', work } })
  const admission = () => getAdmissions().find(item => item.id === id)
  await waitFor(() => expect(admission()?.phase).toBe('completed'))
  const payload = admission()!.payload
  expect(payload.type === 'batch' && payload.work.plans[0].estimate.windows).toEqual([window])
  const saved = readJournal<{ execution: BatchExecution }>('batch:b1')!.execution
  expect(saved.plans[0].estimate.windows).toEqual([window])
  expect(work.plans[0].estimate.windows[0].preview).toBe('preview text')
})

it.each([null, '  '])('stops both windows when the budget reminder is dismissed (%j)', async answer => {
  const prompt = vi.spyOn(window, 'prompt').mockReturnValue(answer)
  try {
    await runBatchProcessing({
      bookId: 'b1', bookVersionId: 'v1', requested: [chapter], initialSpent: 800,
      plans: [{ chapter, estimate, reuseRoster: true }],
      preferences: { ...getProcessingPreferences(), profileId: 'p1', concurrency: 2, tokenLimit: 1000 },
    })
    expect(prompt).toHaveBeenCalledOnce()
    expect(jobs.createJob).not.toHaveBeenCalled()
    expect(readJournal('batch:b1')).toMatchObject({
      spent: 800, totalSpent: 800, requests: {},
      snapshot: { running: false, interrupted: true, message: '已在额度接近上限时停止' },
    })
  } finally { prompt.mockRestore() }
})

it('refreshes allowance without erasing cumulative usage and preserves it for retries', async () => {
  const prompt = vi.spyOn(window, 'prompt').mockReturnValue('0')
  try {
    vi.mocked(characters.analyzeCharacterRoster).mockResolvedValue({ ...job('COMPLETED'), usage: { total_tokens: 8000 } })
    await runBatchProcessing({ bookId: 'b1', bookVersionId: 'v1', requested: [chapter], plans: [{ chapter, estimate }],
      preferences: { ...getProcessingPreferences(), profileId: 'p1', concurrency: 1, tokenLimit: 10000 }, onUsage: usage })
    render(<Snapshot />)
    expect(prompt).toHaveBeenCalledTimes(1)
    expect(usage).toHaveBeenLastCalledWith(20)
    expect(readSnapshot().message).toContain(`本次累计 ${(8020).toLocaleString()} tokens`)
    vi.mocked(jobs.createJob).mockResolvedValue(job('COMPLETED'))
    await act(() => retryBatchTask('b1', 'dialogue:c1:w1'))
    expect(usage).toHaveBeenLastCalledWith(30)
    expect(readSnapshot().message).toContain(`本次累计 ${(8030).toLocaleString()} tokens`)
  } finally { prompt.mockRestore() }
})

it('reports unknown usage separately instead of claiming a complete zero-cost total', async () => {
  vi.mocked(characters.analyzeCharacterRoster).mockResolvedValue({ ...job('COMPLETED'),
    usage: { input_tokens: 0, output_tokens: 0, unknown_runs: 1 }, unknown_usage_runs: 1 })
  await runBatchProcessing({ bookId: 'b1', bookVersionId: 'v1', requested: [chapter], plans: [{ chapter, estimate }],
    preferences: { ...getProcessingPreferences(), profileId: 'p1', concurrency: 1, tokenLimit: null } })
  render(<Snapshot />)
  expect(readSnapshot().message).toContain('本次已知累计 20 tokens')
  expect(readSnapshot().message).toContain('另有 1 次调用用量未知，未计入')
})

it('解除手动未处理保护后才启动新的批次，恢复正常完成状态', async () => {
  const manual = { ...chapter, processing_status_override: false }
  vi.mocked(books.setChapterProcessingStatus).mockResolvedValue({ ...manual, processing_status_override: null })
  vi.mocked(jobs.createJob).mockResolvedValue(job('COMPLETED'))
  await runBatchProcessing({ bookId: 'b1', bookVersionId: 'v1', requested: [manual], plans: [{ chapter: manual, estimate }],
    preferences: { ...getProcessingPreferences(), profileId: 'p1', concurrency: 1, tokenLimit: null } })
  expect(books.setChapterProcessingStatus).toHaveBeenCalledWith('b1', 'c1', 'v1', null)
  expect(vi.mocked(books.setChapterProcessingStatus).mock.invocationCallOrder[0]).toBeLessThan(
    vi.mocked(characters.analyzeCharacterRoster).mock.invocationCallOrder[0])
  render(<Snapshot />)
  expect(readSnapshot().chapterStates.c1.state).toBe('processed')
})

it('records a textless chapter as completed and refreshes its persistent catalog status without dialogue calls', async () => {
  vi.mocked(characters.analyzeCharacterRoster).mockResolvedValue({
    ...job('COMPLETED'), usage: { total_tokens: 0 },
    progress: { skipped_reason: 'no_text', calls: 0 },
  } as JobDetailOut)
  vi.mocked(characters.fetchCharacterRoster).mockResolvedValue({
    status: 'CONFIRMED', version: 1, candidates: [], confirmed_characters: [], pov_character_id: null,
  } as never)
  await start()
  render(<Snapshot />)
  expect(readSnapshot().chapterStates.c1.state).toBe('processed')
  expect(readSnapshot().chapterStates.c1.error).toBeNull()
  expect(readSnapshot().catalogRevision).toBeGreaterThan(0)
  expect(jobs.createJob).not.toHaveBeenCalled()
  expect(characters.confirmCharacterRoster).not.toHaveBeenCalled()
  expect(usage).toHaveBeenLastCalledWith(0)
})

it('retries only the failed window, reuses confirmed people and cumulative allowance, and clears obsolete failures', async () => {
  await start()
  render(<><Snapshot /><BatchRetryControls bookId="b1" /></>)
  expect(screen.getByRole('button', { name: /重试窗口 1/ })).toBeEnabled()
  expect(usage).toHaveBeenLastCalledWith(30)
  vi.mocked(jobs.createJob).mockResolvedValue(job('COMPLETED'))
  await act(() => retryBatchTask('b1', 'dialogue:c1:w1'))
  expect(characters.analyzeCharacterRoster).toHaveBeenCalledTimes(1)
  expect(jobs.createJob).toHaveBeenCalledTimes(3)
  expect(jobs.createJob).toHaveBeenLastCalledWith(expect.objectContaining({ selectedWindowIds: ['w1'], budget: expect.objectContaining({ maxInputTokens: 10 }) }))
  expect(usage).toHaveBeenLastCalledWith(40)
  expect(books.completeChapterProcessing).toHaveBeenCalledWith('b1', 'c1', 'v1')
  expect(readSnapshot().chapterStates.c1.state).toBe('processed')
  expect(readSnapshot().tasks.every((task: { state: string }) => task.state === 'completed')).toBe(true)
})

it('retries failed people first and continues only remaining windows', async () => {
  vi.mocked(characters.analyzeCharacterRoster).mockResolvedValueOnce(job('FAILED'))
  await start()
  expect(jobs.createJob).not.toHaveBeenCalled()
  vi.mocked(jobs.createJob).mockResolvedValue(job('COMPLETED'))
  await retryBatchTask('b1', 'roster:c1')
  expect(characters.analyzeCharacterRoster).toHaveBeenCalledTimes(2)
  expect(jobs.createJob).toHaveBeenCalledTimes(1)
  expect(jobs.createJob).toHaveBeenCalledWith(expect.objectContaining({ selectedWindowIds: ['w1'] }))
})

it('keeps original roster repair settings on failed-task retry after preferences change', async () => {
  updateGeneralSettings({ enableExperimentalFeatures: true })
  updateProcessingPreferences({ rosterRepairEnabled: true, maxRosterRepairs: 2, maxFormatRetries: 3 })
  vi.mocked(characters.analyzeCharacterRoster).mockResolvedValueOnce(job('FAILED'))
  await start()
  updateProcessingPreferences({ rosterRepairEnabled: false, maxRosterRepairs: 0, maxFormatRetries: 0 })
  vi.mocked(jobs.createJob).mockResolvedValue(job('COMPLETED'))
  await retryBatchTask('b1', 'roster:c1')
  expect(characters.analyzeCharacterRoster).toHaveBeenCalledTimes(2)
  for (const [, , input] of vi.mocked(characters.analyzeCharacterRoster).mock.calls) {
    expect(input).toMatchObject({ rosterRepairEnabled: true, maxRosterRepairs: 2, maxFormatRetries: 3 })
  }
})

it('chapter retry fills failed tasks without repeating successful windows or adding unselected windows', async () => {
  await start()
  vi.mocked(jobs.estimateRange).mockResolvedValue({ ...estimate, windows: [
    ...estimate.windows!.map(window => ({ ...window, processing_status: 'failed' })),
    { ...estimate.windows![0], window_id: 'w3', ordinal: 3, processing_status: 'unprocessed' },
  ] } as EstimateOut)
  vi.mocked(jobs.createJob).mockResolvedValue(job('COMPLETED'))
  await retryChapterProcessing('b1', 'c1')
  expect(characters.analyzeCharacterRoster).toHaveBeenCalledTimes(1)
  expect(jobs.createJob).toHaveBeenCalledTimes(3)
  expect(jobs.createJob).toHaveBeenLastCalledWith(expect.objectContaining({ selectedWindowIds: ['w1'] }))
})

it('preserves other failed tasks when retrying one window and does not claim whole-chapter completion', async () => {
  vi.mocked(jobs.createJob).mockResolvedValue(job('FAILED'))
  await start()
  vi.mocked(jobs.estimateRange).mockResolvedValue(estimate)
  vi.mocked(jobs.createJob).mockResolvedValue(job('COMPLETED'))
  vi.mocked(books.completeChapterProcessing).mockRejectedValue(new ApiError(409, { code: 'RESOURCE_CONFLICT', message: '仍有未处理对白' }))
  await retryBatchTask('b1', 'dialogue:c1:w1')
  render(<Snapshot />)
  expect(readSnapshot().tasks.find((task: { id: string }) => task.id === 'dialogue:c1:w2').state).toBe('failed')
  expect(readSnapshot().chapterStates.c1.state).toBe('failed')
  expect(readSnapshot().message).toContain('还有未完成窗口')
})

it('locks retry planning and refuses unbound requests without a verifiable scope', async () => {
  await start()
  let release!: () => void
  vi.mocked(books.fetchProcessingStatus).mockImplementationOnce(() => new Promise(resolve => { release = () => resolve({ active_jobs: 0 }) }))
  const retry = retryBatchTask('b1', 'dialogue:c1:w1')
  await vi.waitUntil(() => Boolean(release))
  expect(hasBatchWork()).toBe(true)
  await expect(retryBatchTask('b1', 'dialogue:c1:w1')).rejects.toThrow('等待')
  release(); await retry
  clearBatchProgress('b1')
  vi.mocked(jobs.createJob).mockResolvedValue(job('NEEDS_RECONCILIATION'))
  await start()
  await expect(retryBatchTask('b1', 'dialogue:c1:w1')).rejects.toThrow('不明确')
})

it('extends the same pool before old dialogue finishes, deduplicates and sequences appended people', async () => {
  let finishFirstRoster!: (job: JobDetailOut) => void
  let finishOldWindow!: (job: JobDetailOut) => void
  vi.mocked(characters.analyzeCharacterRoster).mockImplementationOnce(() => new Promise(resolve => { finishFirstRoster = resolve }))
  vi.mocked(jobs.createJob).mockImplementation(async input => {
    if (input.selectedWindowIds?.[0] === 'w1') return new Promise(resolve => { finishOldWindow = resolve })
    return job('COMPLETED')
  })
  const run = runBatchProcessing({ bookId: 'b1', bookVersionId: 'v1', requested: [chapter], plans: [{ chapter, estimate }],
    preferences: { ...getProcessingPreferences(), profileId: 'p1', concurrency: 3, tokenLimit: null }, expandable: true })
  await vi.waitFor(() => expect(characters.analyzeCharacterRoster).toHaveBeenCalledTimes(1))
  const extra = [3, 2].map(ordinal => ({ chapter: { ...chapter, id: `c${ordinal}`, ordinal },
    estimate: { ...estimate, windows: [{ ...estimate.windows![0], window_id: `w${ordinal + 1}` }] } }))
  expect(appendAutomaticProcessing('b1', 'v1', [{ ...extra[0], estimate: { ...estimate, policy: { full_source: true } } }])).toBe(0)
  expect(appendAutomaticProcessing('b1', 'v1', extra)).toBe(2)
  expect(appendAutomaticProcessing('b1', 'v1', extra)).toBe(0)
  expect(appendAutomaticProcessing('b1', 'other-version', extra)).toBe(0)
  expect(characters.analyzeCharacterRoster).toHaveBeenCalledTimes(1)
  finishFirstRoster(job('COMPLETED'))
  await vi.waitFor(() => expect(jobs.createJob).toHaveBeenCalledWith(expect.objectContaining({ selectedWindowIds: ['w4'] })))
  expect(vi.mocked(characters.analyzeCharacterRoster).mock.calls.map(call => call[1])).toEqual(['c1', 'c2', 'c3'])
  expect(hasBatchWork()).toBe(true)
  finishOldWindow(job('COMPLETED')); await run
  expect(canAppendAutomaticProcessing('b1', 'v1')).toBe(false)
  expect(books.completeChapterProcessing).toHaveBeenCalledTimes(3)
})

it.each(['complete', 'complete-blocks', 'complete-blocks-isolated', 'complete-blocks-isolated-feedback-review'] as const)('keeps %s block-version frozen when extending an automatic batch', async dialogueStrategy => {
  let finishFirstRoster!: (job: JobDetailOut) => void
  vi.mocked(characters.analyzeCharacterRoster).mockImplementationOnce(() => new Promise(resolve => { finishFirstRoster = resolve }))
  vi.mocked(jobs.createJob).mockResolvedValue(job('COMPLETED'))
  const blocks = dialogueStrategy.startsWith('complete-blocks')
  const auxiliary_protocol = dialogueStrategy.includes('-isolated') ? 'expression-auxiliary-isolation-1' : undefined
  const identity_feedback_protocol = dialogueStrategy.includes('-feedback') ? 'identity-feedback-1' : undefined
  const policy = { full_source: true, ...(blocks ? { dialogue_blocks: true } : {}), ...(auxiliary_protocol ? { auxiliary_protocol } : {}),
    ...(identity_feedback_protocol ? { identity_feedback_protocol, review_protocol: 'expression-evidence-review-1' } : {}) }
  const run = runBatchProcessing({ bookId: 'b1', bookVersionId: 'v1', requested: [chapter], plans: [{ chapter, estimate: { ...estimate, policy } }],
    preferences: { ...getProcessingPreferences(), dialogueStrategy, maxRecheckRounds: 1, profileId: 'p1', concurrency: 2, tokenLimit: null }, expandable: true })
  await vi.waitFor(() => expect(characters.analyzeCharacterRoster).toHaveBeenCalledTimes(1))
  const next = { chapter: { ...chapter, id: 'c2', ordinal: 1 }, estimate: { ...estimate, policy } }
  expect(appendAutomaticProcessing('b1', 'v1', [{ ...next, estimate: { ...estimate, policy: { full_source: true, dialogue_blocks: !blocks } } }])).toBe(0)
  expect(appendAutomaticProcessing('b1', 'v1', [{ ...next, estimate: { ...estimate, policy: { ...policy, auxiliary_protocol: auxiliary_protocol ? undefined : 'expression-auxiliary-isolation-1' } } }])).toBe(0)
  expect(appendAutomaticProcessing('b1', 'v1', [{ ...next, estimate: { ...estimate, policy: { ...policy, identity_feedback_protocol: identity_feedback_protocol ? undefined : 'identity-feedback-1' } } }])).toBe(0)
  expect(appendAutomaticProcessing('b1', 'v1', [next])).toBe(1)
  finishFirstRoster(job('COMPLETED'))
  await run
  expect(books.completeChapterProcessing).toHaveBeenCalledTimes(2)
})

it('blocks a zero-round feedback batch before any roster or dialogue request', async () => {
  await expect(runBatchProcessing({ bookId: 'b1', bookVersionId: 'v1', requested: [chapter], plans: [{ chapter, estimate }],
    preferences: { ...getProcessingPreferences(), profileId: 'p1', dialogueStrategy: 'complete-blocks-isolated-feedback-review', maxRecheckRounds: 0 },
  })).rejects.toThrow('至少 1')
  expect(characters.analyzeCharacterRoster).not.toHaveBeenCalled()
  expect(jobs.createJob).not.toHaveBeenCalled()
})

it('stops admission and dispatch of appended chapters when the user stops the queue', async () => {
  let finishOldWindow!: (job: JobDetailOut) => void
  vi.mocked(jobs.createJob).mockImplementationOnce(() => new Promise(resolve => { finishOldWindow = resolve }))
  const run = runBatchProcessing({ bookId: 'b1', bookVersionId: 'v1', requested: [chapter], plans: [{ chapter, estimate }],
    preferences: { ...getProcessingPreferences(), profileId: 'p1', concurrency: 1, tokenLimit: null }, expandable: true })
  await vi.waitFor(() => expect(jobs.createJob).toHaveBeenCalledTimes(1))
  const extra = [{ chapter: { ...chapter, id: 'c2', ordinal: 1 }, estimate }]
  expect(appendAutomaticProcessing('b1', 'v1', extra)).toBe(1)
  requestBatchStop('b1')
  expect(appendAutomaticProcessing('b1', 'v1', [{ ...extra[0], chapter: { ...chapter, id: 'c3' } }])).toBe(0)
  finishOldWindow(job('COMPLETED')); await run
  expect(characters.analyzeCharacterRoster).toHaveBeenCalledTimes(1)
  expect(jobs.createJob).toHaveBeenCalledTimes(1)
  expect(hasBatchWork()).toBe(false)
})

it('retries all unfinished windows of a chapter while another chapter is still running', async () => {
  const c2 = { ...chapter, id: 'c2', ordinal: 1 }
  let finishOther!: (job: JobDetailOut) => void
  vi.mocked(jobs.createJob).mockImplementation(async input => {
    if (input.range.chapterId === 'c2') return new Promise(resolve => { finishOther = resolve })
    return job('FAILED')
  })
  const run = runBatchProcessing({ bookId: 'b1', bookVersionId: 'v1', requested: [chapter, c2],
    plans: [{ chapter, estimate }, { chapter: c2, estimate: { ...estimate, windows: [estimate.windows![0]] } }],
    preferences: { ...getProcessingPreferences(), profileId: 'p1', concurrency: 3, tokenLimit: null } })
  await vi.waitFor(() => expect(jobs.createJob).toHaveBeenCalledTimes(3))
  vi.mocked(jobs.estimateRange).mockResolvedValue({ ...estimate, windows: estimate.windows!.map(window => ({ ...window, processing_status: 'failed' })) })
  vi.mocked(jobs.createJob).mockResolvedValue(job('COMPLETED'))
  await retryChapterProcessing('b1', 'c1')
  await vi.waitFor(() => expect(jobs.createJob).toHaveBeenCalledTimes(5))
  expect(characters.analyzeCharacterRoster).toHaveBeenCalledTimes(2)
  expect(hasBatchWork()).toBe(true)
  finishOther(job('COMPLETED')); await run
  render(<Snapshot />)
  expect(readSnapshot().chapterStates.c1.state).toBe('processed')
  expect(readSnapshot().chapterStates.c2.state).toBe('processed')
})

it('cancels every running window in one chapter, keeps other chapters running and retains usage', async () => {
  const c2 = { ...chapter, id: 'c2', ordinal: 1 }
  const finishers: Array<() => void> = []
  vi.mocked(jobs.createJob).mockImplementation(async input => ({ ...job('COMPLETED'),
    id: `${input.range.chapterId}:${input.selectedWindowIds![0]}`, state: input.range.chapterId === 'c1' ? 'RUNNING' : 'COMPLETED' }))
  vi.mocked(waitForJobCompletion).mockImplementation(async current => current.state === 'RUNNING'
    ? new Promise(resolve => { finishers.push(() => resolve({ ...current, state: 'COMPLETED' })) }) : current)
  const run = runBatchProcessing({ bookId: 'b1', bookVersionId: 'v1', requested: [chapter, c2],
    plans: [{ chapter, estimate }, { chapter: c2, estimate: { ...estimate, windows: [estimate.windows![0]] } }],
    preferences: { ...getProcessingPreferences(), profileId: 'p1', concurrency: 4, tokenLimit: null }, onUsage: usage })
  await vi.waitFor(() => expect(finishers).toHaveLength(2))
  await cancelChapterProcessing('b1', 'c1')
  expect(jobs.pauseJob).toHaveBeenCalledTimes(2)
  expect(jobs.pauseJob).toHaveBeenCalledWith('c1:w1')
  expect(jobs.pauseJob).toHaveBeenCalledWith('c1:w2')
  await expect(retryChapterProcessing('b1', 'c1')).rejects.toThrow('收尾')
  finishers.forEach(finish => finish()); await run
  expect(books.completeChapterProcessing).not.toHaveBeenCalledWith('b1', 'c1', 'v1')
  expect(books.completeChapterProcessing).toHaveBeenCalledWith('b1', 'c2', 'v1')
  expect(usage).toHaveBeenLastCalledWith(50)
  render(<Snapshot />)
  expect(readSnapshot().chapterStates.c1.state).toBe('stopped')
  expect(readSnapshot().chapterStates.c1.cancelRequested).toBe(false)
  expect(readSnapshot().chapterStates.c2.state).toBe('processed')
})

it('cancels a queued chapter before people are dispatched, without stopping following chapters', async () => {
  let finishFirst!: (job: JobDetailOut) => void
  vi.mocked(characters.analyzeCharacterRoster).mockImplementationOnce(() => new Promise(resolve => { finishFirst = resolve }))
  vi.mocked(jobs.createJob).mockResolvedValue(job('COMPLETED'))
  const extra = [2, 3].map(ordinal => ({ ...chapter, id: `c${ordinal}`, ordinal }))
  const run = runBatchProcessing({ bookId: 'b1', bookVersionId: 'v1', requested: [chapter, ...extra],
    plans: [chapter, ...extra].map(chapter => ({ chapter, estimate })),
    preferences: { ...getProcessingPreferences(), profileId: 'p1', concurrency: 1, tokenLimit: null } })
  await vi.waitFor(() => expect(characters.analyzeCharacterRoster).toHaveBeenCalledTimes(1))
  await cancelChapterProcessing('b1', 'c2')
  finishFirst(job('COMPLETED')); await run
  expect(vi.mocked(characters.analyzeCharacterRoster).mock.calls.map(call => call[1])).toEqual(['c1', 'c3'])
  expect(jobs.pauseJob).not.toHaveBeenCalled()
  expect(jobs.createJob).toHaveBeenCalledTimes(4)
})

it('pauses a late submission and refuses to replay it without its original window identity', async () => {
  let finishSubmission!: (job: JobDetailOut) => void
  vi.mocked(jobs.createJob).mockImplementationOnce(() => new Promise(resolve => { finishSubmission = resolve }))
  const run = runBatchProcessing({ bookId: 'b1', bookVersionId: 'v1', requested: [chapter], plans: [{ chapter, estimate }],
    preferences: { ...getProcessingPreferences(), profileId: 'p1', concurrency: 1, tokenLimit: null } })
  await vi.waitFor(() => expect(jobs.createJob).toHaveBeenCalledTimes(1))
  await cancelChapterProcessing('b1', 'c1')
  expect(jobs.pauseJob).not.toHaveBeenCalled()
  const uncertain = job('NEEDS_RECONCILIATION')
  finishSubmission(uncertain); await run
  expect(jobs.pauseJob).toHaveBeenCalledWith(uncertain.id)
  expect(jobs.createJob).toHaveBeenCalledTimes(1)
  await expect(retryChapterProcessing('b1', 'c1')).rejects.toThrow('不明确')
})

it.each(['FAILED', 'PARTIAL', 'PAUSED'] as const)('directs a %s dialogue receipt back to its original task before retry', async state => {
  const receipt = { ...job('FAILED'), state, checkpoint: { dialogue_receipts: { w1: ['saved'] } } }
  receipts.set(receipt.id, receipt)
  vi.mocked(jobs.createJob).mockResolvedValueOnce(receipt)
  await start()
  vi.mocked(jobs.createJob).mockClear()
  await expect(retryChapterProcessing('b1', 'c1')).rejects.toThrow('恢复已返回结果并继续')
  expect(jobs.createJob).not.toHaveBeenCalled()
})

it('rejects a whole-chapter retry after the original failed window disappears', async () => {
  await start()
  vi.mocked(jobs.estimateRange).mockResolvedValue({ ...estimate, windows: estimate.windows!.slice(1) })
  await expect(retryChapterProcessing('b1', 'c1')).rejects.toThrow('窗口计划已变化')
  expect(books.completeChapterProcessing).not.toHaveBeenCalled()
})

it('reuses the paid roster result if confirmation failed and does not add newly estimated windows', async () => {
  const draft = { ...roster, status: 'DRAFT' }
  vi.mocked(characters.fetchCharacterRoster).mockResolvedValue(draft as never)
  vi.mocked(characters.confirmCharacterRoster).mockRejectedValueOnce(new Error('确认请求中断'))
  await start()
  expect(jobs.createJob).not.toHaveBeenCalled()
  vi.mocked(jobs.estimateRange).mockResolvedValue({ ...estimate, windows: [
    ...estimate.windows!, { ...estimate.windows![0], window_id: 'later' },
  ] })
  vi.mocked(jobs.createJob).mockImplementation(async () => job('COMPLETED'))
  await retryBatchTask('b1', 'roster:c1')
  expect(characters.analyzeCharacterRoster).toHaveBeenCalledTimes(1)
  expect(characters.confirmCharacterRoster).toHaveBeenCalledTimes(2)
  expect(vi.mocked(jobs.createJob).mock.calls.map(([input]) => input.selectedWindowIds)).toEqual([['w1'], ['w2']])
  expect(usage).toHaveBeenLastCalledWith(30)
})

it('preserves retry evidence of another window when relaunching a drained pool', async () => {
  vi.mocked(jobs.createJob).mockImplementation(async () => job('FAILED'))
  await start()
  type Requests = { requests: Record<string, { jobId: string }> }
  const sibling = readJournal<Requests>('batch:b1')!.requests['dialogue:c1:w2']
  vi.mocked(jobs.estimateRange).mockResolvedValue(estimate)
  vi.mocked(jobs.createJob).mockImplementation(async () => job('COMPLETED'))
  await retryBatchTask('b1', 'dialogue:c1:w1')
  expect(readJournal<Requests>('batch:b1')!.requests['dialogue:c1:w2']).toEqual(sibling)
  expect(books.completeChapterProcessing).not.toHaveBeenCalled()
})

it('preserves an unknown submission key until the original request can be ruled out', async () => {
  vi.mocked(jobs.createJob).mockRejectedValueOnce(new Error('未收到响应'))
  await start()
  const original = vi.mocked(jobs.createJob).mock.calls[0][0]
  vi.mocked(jobs.createJob).mockResolvedValue(job('COMPLETED'))
  await retryBatchTask('b1', 'dialogue:c1:w1')
  expect(jobs.createJob).toHaveBeenLastCalledWith(original)
})

it('only finalizes the chapter when automatic retry finds every dialogue window saved', async () => {
  vi.mocked(characters.fetchCharacterRoster).mockRejectedValue(new Error('名单已过期'))
  await runBatchProcessing({ bookId: 'b1', bookVersionId: 'v1', requested: [chapter], expandable: true,
    plans: [{ chapter, estimate: { ...estimate, windows: [] }, completedWindows: 2, totalWindows: 2, reuseRoster: true }],
    preferences: { ...getProcessingPreferences(), profileId: 'p1' } })
  expect(characters.analyzeCharacterRoster).not.toHaveBeenCalled()
  expect(jobs.createJob).not.toHaveBeenCalled()
  expect(books.completeChapterProcessing).toHaveBeenCalledOnce()
})
