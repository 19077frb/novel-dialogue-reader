import { beforeEach, expect, it, vi } from 'vitest'
import type { SingleWorkflow } from '../src/processing/singleWorkflow'
import type { JobDetailOut } from '../src/api/types'

const api = vi.hoisted(() => ({ fetchBook: vi.fn(), fetchJob: vi.fn(), fetchChapters: vi.fn(), completeChapterProcessing: vi.fn(),
  createJob: vi.fn(), fetchRecentJobs: vi.fn(), fetchRoster: vi.fn(), analyzeRoster: vi.fn(), confirmRoster: vi.fn(), pauseJob: vi.fn(), waitJob: vi.fn() }))
vi.mock('../src/api/books', () => ({ ...api, fetchProcessingStatus: vi.fn(), setChapterProcessingStatus: vi.fn() }))
vi.mock('../src/api/jobs', async original => ({ ...await original<typeof import('../src/api/jobs')>(),
  ...api, estimateRange: vi.fn(), freshIdempotencyKey: () => crypto.randomUUID() }))
vi.mock('../src/api/characters', () => ({ fetchCharacterRoster: api.fetchRoster,
  analyzeCharacterRoster: api.analyzeRoster, confirmCharacterRoster: api.confirmRoster }))
vi.mock(import('../src/processing/jobCompletion'), async original => ({
  ...await original(),
  waitForJobCompletion: api.waitJob,
}))
const completed = (id: string, tokens = 10): JobDetailOut => ({ id, kind: 'INFERENCE', state: 'COMPLETED',
  usage: { total_tokens: tokens }, unknown_usage_runs: 0, remaining_windows: 0, windows_total: 0,
  calls: 1, cached_windows: 0, created_at: '2026-10-02T00:00:00Z', updated_at: '2026-10-02T00:00:01Z' })
beforeEach(() => {
  vi.resetModules(); vi.resetAllMocks(); localStorage.clear()
  api.fetchBook.mockResolvedValue({ active_version_id: 'v1' })
  api.fetchChapters.mockResolvedValue([])
  api.waitJob.mockImplementation(async (job, update) => { update(job); return job })
  api.fetchJob.mockImplementation(async id => completed(id))
  api.fetchRecentJobs.mockResolvedValue([])
  api.createJob.mockImplementation(async input => {
    expect(Object.values(localStorage).some(raw => raw.includes(input.idempotencyKey))).toBe(true)
    return completed(`new:${input.selectedWindowIds?.[0]}`)
  })
  api.fetchRoster.mockResolvedValue({ status: 'CONFIRMED', candidates: [{ temp_ref: 'p1', canonical_name: '悠太', aliases: [] }], version: 1 })
})
function single(): SingleWorkflow {
  const input = { bookId: 'b1', bookVersionId: 'v1', mode: 'process' as const, range: { chapterId: 'c1', startCp: 0, endCp: 100 },
    profileId: 'p1', readingMode: 'reread' as const, visibleHorizonCp: null, budget: { maxInputTokens: 100, maxOutputTokens: 100, maxRecheckRounds: 0 }, runNow: true }
  return { bookId: 'b1', versionId: 'v1', chapterId: 'c1', startCp: 0, endCp: 100, mode: 'process', concurrency: 1,
    running: true, error: null, completeChapter: true,
    tasks: [
      { windowId: 'w1', ordinal: '1', input: { ...input, selectedWindowIds: ['w1'], idempotencyKey: 'old-key' }, job: completed('old'), error: null },
      { windowId: 'w2', ordinal: '2', input: { ...input, selectedWindowIds: ['w2'], idempotencyKey: 'next-key' }, job: null, error: null },
    ] }
}

it('persists a stop received before POST acknowledgement and does not dispatch later windows', async () => {
  const { runSingleWorkflow, stopSingleWorkflow } = await import('../src/processing/singleWorkflow')
  const work = single()
  work.tasks[0].job = null
  let acknowledge!: (job: JobDetailOut) => void
  api.createJob.mockImplementationOnce(() => new Promise(resolve => { acknowledge = resolve }))
  api.pauseJob.mockResolvedValue({ ...completed('accepted'), state: 'PAUSED' })
  const execution = runSingleWorkflow(work)
  const ended = expect(execution).rejects.toThrow('安全停止')
  await vi.waitUntil(() => api.createJob.mock.calls.length === 1)
  await stopSingleWorkflow('b1')
  expect(JSON.parse(localStorage.getItem('ndr:tasks:v1:single:b1')!).stopRequested).toBe(true)
  acknowledge({ ...completed('accepted'), state: 'QUEUED' })
  await ended
  expect(api.pauseJob).toHaveBeenCalledWith('accepted')
  expect(api.createJob).toHaveBeenCalledTimes(1)
  expect(api.completeChapterProcessing).not.toHaveBeenCalled()
})

it('restores stopped single ranges by reads only without posting pending windows', async () => {
  const { runSingleWorkflow } = await import('../src/processing/singleWorkflow')
  const work = { ...single(), stopRequested: true }
  await expect(runSingleWorkflow(work)).rejects.toThrow('安全停止')
  expect(api.createJob).not.toHaveBeenCalled()
  expect(api.fetchRecentJobs).toHaveBeenCalledWith(expect.objectContaining({ idempotencyKey: 'next-key' }))
})
it('ignores missing-book records without reading details, creating jobs or removing old records', async () => {
  localStorage.setItem('ndr:tasks:v1:single:other-library', 'invalid legacy data')
  localStorage.setItem('ndr:tasks:v1:batch:deleted-book', 'invalid legacy data')
  const { restoreSavedSingles } = await import('../src/processing/singleWorkflow')
  const { restoreSavedBatches } = await import('../src/components/BatchProcessor')
  restoreSavedSingles(new Set(['b1']))
  restoreSavedBatches(new Set(['b1']))
  expect(api.fetchBook).not.toHaveBeenCalled()
  expect(api.fetchJob).not.toHaveBeenCalled()
  expect(api.createJob).not.toHaveBeenCalled()
  expect(localStorage.getItem('ndr:tasks:v1:single:other-library')).toBe('invalid legacy data')
  expect(localStorage.getItem('ndr:tasks:v1:batch:deleted-book')).toBe('invalid legacy data')
})
it('restores single in-flight IDs, dispatches only pending windows with saved keys and marks completion', async () => {
  const { runSingleWorkflow } = await import('../src/processing/singleWorkflow')
  await runSingleWorkflow(single())
  expect(api.fetchJob).toHaveBeenCalledWith('old')
  expect(api.createJob).toHaveBeenCalledTimes(1)
  expect(api.createJob).toHaveBeenCalledWith(expect.objectContaining({ idempotencyKey: 'next-key' }))
  expect(api.completeChapterProcessing).toHaveBeenCalledWith('b1', 'c1', 'v1')
  expect(JSON.parse(localStorage.getItem('ndr:tasks:v1:single:b1')!).running).toBe(false)
})
it('restores a lost acknowledgement using the original key, never a new paid request key', async () => {
  const work = single(); work.tasks[0].job = null
  localStorage.setItem('ndr:tasks:v1:single:b1', JSON.stringify(work))
  const { restoreSavedSingles } = await import('../src/processing/singleWorkflow')
  restoreSavedSingles(new Set(['b1']))
  await vi.waitFor(() => expect(JSON.parse(localStorage.getItem('ndr:tasks:v1:single:b1')!).running).toBe(false))
  expect(api.createJob.mock.calls.map(([input]) => input.idempotencyKey)).toEqual(['old-key', 'next-key'])
})
it('does not dispatch old single jobs after a book version change', async () => {
  api.fetchBook.mockResolvedValue({ active_version_id: 'v2' })
  const { runSingleWorkflow } = await import('../src/processing/singleWorkflow')
  await expect(runSingleWorkflow(single())).rejects.toThrow('版本已改变')
  expect(api.createJob).not.toHaveBeenCalled()
})
async function seedBatch(stopRequested = false) {
  const { getProcessingPreferences } = await import('../src/processing/preferences')
  const chapter = { id: 'c1', ordinal: 0, title: '第一章', start_cp: 0, end_cp: 100, dialogue_processed: false }
  const estimate = { book_id: 'b1', book_version_id: 'v1', window_count: 2, target_count: 2,
    input_tokens: 14, output_tokens: 6, total_tokens: 20, windows: [
    { window_id: 'w1', ordinal: 1, target_count: 1, estimated_tokens: 10 },
    { window_id: 'w2', ordinal: 2, target_count: 1, estimated_tokens: 10 },
  ] }
  const record = { schema: 1, execution: { bookId: 'b1', bookVersionId: 'v1', requested: [chapter], plans: [{ chapter, estimate }],
    preferences: { ...getProcessingPreferences(), profileId: 'p1', concurrency: 1, tokenLimit: null as number | null } },
    snapshot: { running: true, startedAt: 1, finishedAt: null, stopRequested, message: '', revision: 1,
      chapterStates: { c1: { state: 'dialogue', completedWindows: 0, totalWindows: 2, error: null } },
      annotationRevisions: {}, catalogRevision: 0,
      tasks: [{ id: 'roster:c1', type: 'roster', chapterId: 'c1', state: 'completed', jobId: 'r', error: null },
        ...['w1', 'w2'].map((id, i) => ({ id: `dialogue:c1:${id}`, type: 'dialogue', chapterId: 'c1', windowId: id,
          state: i === 0 ? 'running' : 'queued', error: null }))] },
    requests: { 'roster:c1': { type: 'roster', jobId: 'r', input: { idempotencyKey: 'roster-key' } },
      'dialogue:c1:w1': { type: 'dialogue', jobId: 'old', input: { ...single().tasks[0].input, idempotencyKey: 'old-key' } } },
    accounted: ['r'], spent: 20, totalSpent: 30, unknownRuns: 0 }
  localStorage.setItem('ndr:tasks:v1:batch:b1', JSON.stringify(record))
  return record
}
it('restores a batch, keeps cumulative usage and does not repeat roster or acknowledged windows', async () => {
  await seedBatch()
  const { restoreBatchProcessing } = await import('../src/components/BatchProcessor')
  await restoreBatchProcessing('b1')
  expect(api.analyzeRoster).not.toHaveBeenCalled()
  expect(api.confirmRoster).not.toHaveBeenCalled()
  expect(api.createJob).toHaveBeenCalledTimes(1)
  expect(api.createJob).toHaveBeenCalledWith(expect.objectContaining({ selectedWindowIds: ['w2'] }))
  const saved = JSON.parse(localStorage.getItem('ndr:tasks:v1:batch:b1')!)
  expect(saved.spent).toBe(40); expect(saved.totalSpent).toBe(50)
  expect(saved.snapshot.running).toBe(false)
})

it('restores a lost service classification from the backend and never posts the next batch window', async () => {
  await seedBatch()
  api.fetchJob.mockImplementation(async id => id === 'old' ? { ...completed(id), state: 'FAILED',
    last_error: '本地旧错误没有机器码', service_error_code: 'PROVIDER_QUOTA_EXHAUSTED',
    service_error_run_id: 'recovered-quota-run' } : completed(id))
  const { restoreBatchProcessing } = await import('../src/components/BatchProcessor')
  const { getServiceBlock } = await import('../src/processing/serviceGate')
  await restoreBatchProcessing('b1')
  expect(getServiceBlock('p1')?.code).toBe('PROVIDER_QUOTA_EXHAUSTED')
  expect(api.createJob).not.toHaveBeenCalled()
  const saved = JSON.parse(localStorage.getItem('ndr:tasks:v1:batch:b1')!)
  expect(saved.snapshot.running).toBe(false)
})

it('keeps a completed primary result while a recovered review service failure blocks the next window', async () => {
  await seedBatch()
  api.fetchJob.mockImplementation(async id => id === 'old' ? { ...completed(id),
    service_error_code: 'RATE_LIMITED', service_error_run_id: 'old-review-run',
    checkpoint: { review_stopped: { w1: '复核服务限流，首次有效结果保留' } } } : completed(id))
  const { restoreBatchProcessing } = await import('../src/components/BatchProcessor')
  const { getServiceBlock } = await import('../src/processing/serviceGate')
  await restoreBatchProcessing('b1')
  expect(getServiceBlock('p1')?.code).toBe('RATE_LIMITED')
  expect(api.createJob).not.toHaveBeenCalled()
  const saved = JSON.parse(localStorage.getItem('ndr:tasks:v1:batch:b1')!)
  expect(saved.snapshot.tasks.find((task: { id: string }) => task.id === 'dialogue:c1:w1').state).toBe('completed')
})

it('drains acknowledged single calls under a service block without submitting untouched windows', async () => {
  const { runSingleWorkflow } = await import('../src/processing/singleWorkflow')
  const { observeServiceJob } = await import('../src/processing/serviceGate')
  await observeServiceJob('p1', { ...completed('other-book'), state: 'FAILED',
    service_error_code: 'RATE_LIMITED', service_error_run_id: 'other-run' })
  await expect(runSingleWorkflow(single())).rejects.toThrow()
  expect(api.fetchJob).toHaveBeenCalledWith('old')
  expect(api.fetchRecentJobs).toHaveBeenCalledWith(expect.objectContaining({ idempotencyKey: 'next-key' }))
  expect(api.createJob).not.toHaveBeenCalled()
  expect(api.completeChapterProcessing).not.toHaveBeenCalled()
})

it('still reconciles an acknowledged single job when the service record is unreadable', async () => {
  localStorage.setItem('ndr:tasks:v1:service-gate:p1', '{broken')
  const work = single()
  work.tasks = [work.tasks[0]]
  work.completeChapter = false
  const { runSingleWorkflow } = await import('../src/processing/singleWorkflow')
  await expect(runSingleWorkflow(work)).resolves.toMatchObject({ id: 'old', state: 'COMPLETED' })
  expect(api.fetchJob).toHaveBeenCalledWith('old')
  expect(api.createJob).not.toHaveBeenCalled()
})

it('finds a lost single acknowledgement with its original key before closing dispatch on a corrupt service record', async () => {
  localStorage.setItem('ndr:tasks:v1:service-gate:p1', '{broken')
  const work = single()
  work.tasks = [{ ...work.tasks[0], job: null }]
  work.completeChapter = false
  api.fetchRecentJobs.mockResolvedValue([completed('lost-ack')])
  const { runSingleWorkflow } = await import('../src/processing/singleWorkflow')
  await expect(runSingleWorkflow(work)).resolves.toMatchObject({ id: 'lost-ack', state: 'COMPLETED' })
  expect(api.fetchRecentJobs).toHaveBeenCalledWith(expect.objectContaining({ idempotencyKey: 'old-key' }))
  expect(api.fetchJob).toHaveBeenCalledWith('lost-ack')
  expect(api.createJob).not.toHaveBeenCalled()
})
it('reconciles stale running rows even when the saved batch has already ended', async () => {
  const saved = await seedBatch()
  saved.snapshot.running = false
  saved.snapshot.tasks = saved.snapshot.tasks.filter(task => task.id !== 'dialogue:c1:w2')
  api.fetchChapters.mockResolvedValue([{ ...saved.execution.requested[0], dialogue_processed: true }])
  localStorage.setItem('ndr:tasks:v1:batch:b1', JSON.stringify(saved))
  const { restoreBatchProcessing } = await import('../src/components/BatchProcessor')
  await restoreBatchProcessing('b1')
  const restored = JSON.parse(localStorage.getItem('ndr:tasks:v1:batch:b1')!)
  expect(restored.snapshot.chapterStates.c1.state).toBe('processed')
  expect(restored.snapshot.tasks.every((task: { state: string }) => task.state === 'completed')).toBe(true)
  expect(restored.snapshot.running).toBe(false)
  expect(api.createJob).not.toHaveBeenCalled()
})
it('clears stale chapter activity when recovery stops on unknown usage', async () => {
  const saved = await seedBatch()
  saved.execution.preferences.tokenLimit = 100
  localStorage.setItem('ndr:tasks:v1:batch:b1', JSON.stringify(saved))
  api.fetchJob.mockResolvedValue({ ...completed('old'), unknown_usage_runs: 1 })
  const { restoreBatchProcessing } = await import('../src/components/BatchProcessor')
  await restoreBatchProcessing('b1')
  const restored = JSON.parse(localStorage.getItem('ndr:tasks:v1:batch:b1')!)
  expect(restored.snapshot.chapterStates.c1.state).toBe('stopped')
  expect(restored.snapshot.tasks.find((task: { id: string }) => task.id === 'dialogue:c1:w1').state).toBe('completed')
  expect(api.createJob).not.toHaveBeenCalled()
})
it('a saved stop prevents any queue dispatch after reload', async () => {
  await seedBatch(true)
  const { restoreBatchProcessing } = await import('../src/components/BatchProcessor')
  await restoreBatchProcessing('b1')
  expect(api.createJob).not.toHaveBeenCalled(); expect(api.analyzeRoster).not.toHaveBeenCalled()
  const saved = JSON.parse(localStorage.getItem('ndr:tasks:v1:batch:b1')!)
  expect(saved.snapshot.running).toBe(false)
})
it('restores a cancelled chapter without stale running tasks or new dispatch', async () => {
  const saved = await seedBatch()
  Object.assign(saved.snapshot.chapterStates.c1, { state: 'stopped', cancelRequested: true })
  localStorage.setItem('ndr:tasks:v1:batch:b1', JSON.stringify(saved))
  const { restoreBatchProcessing } = await import('../src/components/BatchProcessor')
  await restoreBatchProcessing('b1')
  expect(api.createJob).not.toHaveBeenCalled()
  const restored = JSON.parse(localStorage.getItem('ndr:tasks:v1:batch:b1')!)
  expect(restored.snapshot.chapterStates.c1.cancelRequested).toBe(false)
  expect(restored.snapshot.tasks.some((task: { state: string }) => ['queued', 'running'].includes(task.state))).toBe(false)
  expect(restored.snapshot.message).toContain('已取消 1 章')
})
it('recovers a batch acknowledgement through a read-only request-key lookup', async () => {
  const saved = await seedBatch()
  delete (saved.requests['dialogue:c1:w1'] as { jobId?: string }).jobId
  localStorage.setItem('ndr:tasks:v1:batch:b1', JSON.stringify(saved))
  api.fetchRecentJobs.mockResolvedValue([completed('old')])
  const { restoreBatchProcessing } = await import('../src/components/BatchProcessor')
  await restoreBatchProcessing('b1')
  expect(api.fetchRecentJobs).toHaveBeenCalledWith(expect.objectContaining({ idempotencyKey: 'old-key' }))
  expect(api.createJob).toHaveBeenCalledTimes(1)
})

it('waits for old provider slots and honours a stop received during restoration', async () => {
  await seedBatch()
  api.fetchJob.mockImplementation(async id => id === 'old' ? { ...completed(id), state: 'RUNNING' } : completed(id))
  let release!: () => void
  api.waitJob.mockImplementation(async (job, update) => {
    if (job.id === 'old') await new Promise<void>(resolve => { release = resolve })
    const done = completed(job.id); update(done); return done
  })
  const { restoreBatchProcessing, requestBatchStop } = await import('../src/components/BatchProcessor')
  const restore = restoreBatchProcessing('b1')
  await vi.waitFor(() => expect(release).toBeDefined())
  expect(api.createJob).not.toHaveBeenCalled()
  requestBatchStop('b1')
  release(); await restore
  expect(api.createJob).not.toHaveBeenCalled()
  expect(JSON.parse(localStorage.getItem('ndr:tasks:v1:batch:b1')!).snapshot.running).toBe(false)
})

it('preserves unknown usage and stops a limited queue instead of dispatching again', async () => {
  const saved = await seedBatch()
  saved.execution.preferences.tokenLimit = 100
  localStorage.setItem('ndr:tasks:v1:batch:b1', JSON.stringify(saved))
  api.fetchJob.mockImplementation(async id => ({ ...completed(id), unknown_usage_runs: id === 'old' ? 1 : 0 }))
  const { restoreBatchProcessing } = await import('../src/components/BatchProcessor')
  await restoreBatchProcessing('b1')
  expect(api.createJob).not.toHaveBeenCalled()
  const restored = JSON.parse(localStorage.getItem('ndr:tasks:v1:batch:b1')!)
  expect(restored.unknownRuns).toBe(1)
  expect(restored.snapshot.message).toContain('用量未知')
})

it('serializes two tab schedulers for the same book', async () => {
  const { withWorkflowLock } = await import('../src/processing/journal')
  const order: string[] = []
  let release!: () => void
  const first = withWorkflowLock('processing:b1', async () => {
    order.push('first'); await new Promise<void>(resolve => { release = resolve }); order.push('finished')
  })
  await vi.waitFor(() => expect(release).toBeDefined())
  const second = withWorkflowLock('processing:b1', async () => { order.push('second') })
  expect(order).toEqual(['first'])
  release(); await Promise.all([first, second])
  expect(order).toEqual(['first', 'finished', 'second'])
})

const batchKey = 'ndr:tasks:v1:batch:b1'
function savedBatch() { return JSON.parse(localStorage.getItem(batchKey)!) }

it('does not lose a stop during the last catalogue read of batch recovery', async () => {
  await seedBatch()
  let release!: () => void
  api.fetchChapters.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve([]) }))
  const { restoreBatchProcessing, requestBatchStop } = await import('../src/components/BatchProcessor')
  const restoring = restoreBatchProcessing('b1')
  await vi.waitUntil(() => Boolean(release))
  requestBatchStop('b1')
  release()
  await restoring
  expect(api.createJob).not.toHaveBeenCalled()
  expect(savedBatch().snapshot.chapterStates.c1.state).toBe('stopped')
  expect(savedBatch().snapshot.tasks.map((task: { state: string }) => task.state)).toEqual(['completed', 'completed', 'cancelled'])
})

it('reconciles received automatic work without resuming when automatic processing is disabled', async () => {
  const saved = await seedBatch()
  Object.assign(saved.execution, { expandable: true })
  localStorage.setItem(batchKey, JSON.stringify(saved))
  const { restoreBatchProcessing } = await import('../src/components/BatchProcessor')
  await restoreBatchProcessing('b1')
  expect(api.fetchJob).toHaveBeenCalledWith('old')
  expect(api.createJob).not.toHaveBeenCalled()
  expect(savedBatch().spent).toBe(30)
  expect(savedBatch().snapshot.running).toBe(false)
})

it('respects a chapter marked complete after the browser went away', async () => {
  const saved = await seedBatch()
  api.fetchChapters.mockResolvedValue([{ ...saved.execution.requested[0], dialogue_processed: true, processing_status_override: true }])
  const { restoreBatchProcessing } = await import('../src/components/BatchProcessor')
  await restoreBatchProcessing('b1')
  expect(api.createJob).not.toHaveBeenCalled()
  expect(api.completeChapterProcessing).not.toHaveBeenCalled()
  expect(savedBatch().snapshot.chapterStates.c1.state).toBe('processed')
})

it('never posts a completed window again when the old request entry is missing', async () => {
  const saved = await seedBatch()
  saved.snapshot.tasks[1].state = 'completed'
  saved.snapshot.chapterStates.c1.completedWindows = 1
  Reflect.deleteProperty(saved.requests, 'dialogue:c1:w1')
  localStorage.setItem(batchKey, JSON.stringify(saved))
  const { restoreBatchProcessing } = await import('../src/components/BatchProcessor')
  await restoreBatchProcessing('b1')
  expect(api.createJob.mock.calls.map(([input]) => input.selectedWindowIds)).toEqual([['w2']])
  expect(api.completeChapterProcessing).toHaveBeenCalledTimes(1)
})

it.each(['single', 'batch'])('drains %s work without dispatching new windows when a previous outcome is unknown', async mode => {
  api.fetchJob.mockResolvedValue({ ...completed('old'), state: 'NEEDS_RECONCILIATION', last_error: '请先核实原请求' })
  if (mode === 'single') {
    const { runSingleWorkflow } = await import('../src/processing/singleWorkflow')
    await expect(runSingleWorkflow(single())).rejects.toThrow('可能重复计费')
  } else {
    await seedBatch()
    const { restoreBatchProcessing } = await import('../src/components/BatchProcessor')
    await restoreBatchProcessing('b1')
    expect(savedBatch().snapshot.tasks[1]).toMatchObject({ state: 'failed', jobId: 'old', retryable: false })
  }
  expect(api.createJob).not.toHaveBeenCalled()
  expect(api.completeChapterProcessing).not.toHaveBeenCalled()
})

it('keeps an acknowledged window and stops the owner without replacing its journal from a spectator', async () => {
  await seedBatch()
  const owner = await import('../src/components/BatchProcessor')
  let release!: () => void
  api.fetchJob.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve(completed('old')) }))
  const restoring = owner.restoreBatchProcessing('b1')
  await vi.waitUntil(() => Boolean(release))
  vi.resetModules()
  const spectator = await import('../src/components/BatchProcessor')
  const beforeStop = localStorage.getItem(batchKey)
  spectator.requestBatchStop('b1')
  expect(localStorage.getItem(batchKey)).toBe(beforeStop)
  release()
  await restoring
  expect(api.createJob).not.toHaveBeenCalled()
  expect(savedBatch().snapshot.tasks[1].state).toBe('completed')
  expect(savedBatch().spent).toBe(30)
})

it('reads late single acknowledgements before filling even a second free slot after reload', async () => {
  const saved = single()
  saved.concurrency = 2
  saved.tasks[0].job = null
  api.fetchRecentJobs.mockImplementation(async input => input.idempotencyKey === 'old-key' ? [completed('found')] : [])
  api.fetchJob.mockResolvedValue({ ...completed('found'), state: 'FAILED', checkpoint: { dialogue_receipts: { w1: ['returned'] } } })
  localStorage.setItem('ndr:tasks:v1:single:b1', JSON.stringify(saved))
  const { runSingleWorkflow } = await import('../src/processing/singleWorkflow')
  await expect(runSingleWorkflow(saved)).rejects.toThrow('恢复已返回结果并继续')
  expect(api.createJob).not.toHaveBeenCalled()
  expect(api.fetchJob).toHaveBeenCalledWith('found')
})

it('keeps a failed automatic attempt and its allowance through repeated reloads until an explicit retry', async () => {
  const saved = await seedBatch()
  Object.assign(saved.execution, { expandable: true })
  saved.snapshot.running = false
  saved.snapshot.tasks[1].state = 'failed'
  saved.snapshot.chapterStates.c1.state = 'failed'
  localStorage.setItem(batchKey, JSON.stringify(saved))
  api.fetchJob.mockResolvedValue({ ...completed('old'), state: 'FAILED' })
  for (let attempt = 0; attempt < 2; attempt++) {
    vi.resetModules()
    const batch = await import('../src/components/BatchProcessor')
    const auto = await import('../src/processing/autoProcessing')
    await batch.restoreBatchProcessing('b1')
    await auto.scheduleAutomaticProcessing('b1', 'v1', 'c1', 0, saved.execution.preferences)
    expect(auto.autoMessage('b1')).toContain('上次自动处理未完成')
    expect(batch.automaticAllowance('b1', 'v1')).toMatchObject({ blocked: true, spent: 30, totalSpent: 40 })
    expect(batch.automaticAllowance('b1', 'v2')).toBeNull()
    expect(api.createJob).not.toHaveBeenCalled()
    if (attempt === 1) {
      auto.resetAutomaticProcessing('b1')
      expect(batch.automaticAllowance('b1', 'v1')).toMatchObject({ blocked: false, spent: 0, totalSpent: 40 })
    }
  }
})

it('reloads the request keys, usage and jobs last written by another tab while waiting for its lock', async () => {
  const saved = await seedBatch()
  const { withWorkflowLock } = await import('../src/processing/journal')
  const { restoreBatchProcessing } = await import('../src/components/BatchProcessor')
  let finish!: () => void
  const owner = withWorkflowLock('processing:b1', () => new Promise<void>(resolve => { finish = resolve }))
  await vi.waitUntil(() => Boolean(finish))
  const waiting = restoreBatchProcessing('b1')
  saved.requests['dialogue:c1:w1'].jobId = 'latest'
  saved.spent = 60
  saved.totalSpent = 90
  saved.snapshot.revision += 1
  localStorage.setItem(batchKey, JSON.stringify(saved))
  api.fetchChapters.mockImplementationOnce(async () => {
    const record = savedBatch()
    expect(record.requests['dialogue:c1:w1'].jobId).toBe('latest')
    expect(record.spent).toBe(70)
    return []
  })
  finish()
  await Promise.all([owner, waiting])
  expect(api.fetchJob).not.toHaveBeenCalledWith('old')
  expect(api.createJob).toHaveBeenCalledTimes(1)
  expect(savedBatch().totalSpent).toBe(110)
})

it.each(['{', '{"schema":2}', '{"schema":1,"execution":{"bookId":"b1"}}'])('leaves an unreadable batch intact on startup and new admission (%s)', async raw => {
  const { execution } = await seedBatch()
  localStorage.setItem(batchKey, raw)
  const batch = await import('../src/components/BatchProcessor')
  batch.restoreSavedBatches(new Set(['b1']))
  await expect(batch.runBatchProcessing(execution)).rejects.toThrow('记录')
  expect(localStorage.getItem(batchKey)).toBe(raw)
  expect(api.createJob).not.toHaveBeenCalled()
})

it('does not overwrite an interrupted range while another tab is still restoring it', async () => {
  const { execution } = await seedBatch()
  const before = localStorage.getItem(batchKey)
  const batch = await import('../src/components/BatchProcessor')
  await expect(batch.runBatchProcessing(execution)).rejects.toThrow('核实')
  expect(localStorage.getItem(batchKey)).toBe(before)
  expect(api.createJob).not.toHaveBeenCalled()
})

it('keeps the last automatic allowance when a new manual range starts in a fresh tab', async () => {
  const { execution } = await seedBatch()
  const saved = savedBatch()
  saved.snapshot.running = false
  saved.automatic = { versionId: 'v1', spent: 35, totalSpent: 59, unknownRuns: 0, held: ['other'], blocked: true }
  localStorage.setItem(batchKey, JSON.stringify(saved))
  const batch = await import('../src/components/BatchProcessor')
  await batch.runBatchProcessing({ ...execution, plans: [] })
  expect(savedBatch().automatic).toEqual(saved.automatic)
  expect(batch.automaticAllowance('b1', 'v1')).toEqual(saved.automatic)
})

it('protects a damaged single range from being replaced by a new queue', async () => {
  const raw = '{"bookId":"b1","tasks":[{"submitted":true}]}'
  localStorage.setItem('ndr:tasks:v1:single:b1', raw)
  const { runSingleWorkflow } = await import('../src/processing/singleWorkflow')
  await expect(runSingleWorkflow({ ...single(), queueId: 'other' })).rejects.toThrow('记录')
  expect(localStorage.getItem('ndr:tasks:v1:single:b1')).toBe(raw)
  expect(api.createJob).not.toHaveBeenCalled()
})

it('does not forget an uncertain automatic call after changing manual ranges and resetting the counter', async () => {
  const saved = await seedBatch()
  Object.assign(saved.execution, { expandable: true })
  localStorage.setItem(batchKey, JSON.stringify(saved))
  api.fetchJob.mockResolvedValue({ ...completed('old'), state: 'NEEDS_RECONCILIATION' })
  const batch = await import('../src/components/BatchProcessor')
  await batch.restoreBatchProcessing('b1')
  await batch.runBatchProcessing({ ...saved.execution, expandable: false, requested: [], plans: [] })
  batch.refreshAutomaticAllowance('b1')
  expect(batch.hasUnresolvedChapterResult('b1', 'v1', 'c1')).toBe(true)
  expect(batch.hasUnresolvedChapterResult('b1', 'v2', 'c1')).toBe(false)
  expect(api.createJob).not.toHaveBeenCalled()
})

it('pauses an old queued job if stop arrives after the recovery poll began', async () => {
  await seedBatch()
  const batch = await import('../src/components/BatchProcessor')
  const queued = { ...completed('old'), state: 'QUEUED' }
  api.fetchJob.mockResolvedValue(queued)
  api.pauseJob.mockResolvedValue({ ...queued, state: 'PAUSED' })
  api.waitJob.mockImplementationOnce(async (_, update) => {
    batch.requestBatchStop('b1')
    update(queued)
    update(queued)
    return { ...queued, state: 'PAUSED' }
  })
  await batch.restoreBatchProcessing('b1')
  expect(api.pauseJob).toHaveBeenCalledTimes(1)
  expect(api.pauseJob).toHaveBeenCalledWith('old')
  expect(api.createJob).not.toHaveBeenCalled()
  expect(savedBatch().snapshot.running).toBe(false)
})
