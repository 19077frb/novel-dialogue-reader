import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { Link } from 'react-router-dom'
import { saveBatchHistory } from '../processing/batchHistory'

import { completeChapterProcessing, fetchBook, fetchChapters, fetchProcessingStatus, setChapterProcessingStatus } from '../api/books'
import { ApiError } from '../api/client'
import { fetchJob } from '../api/books'
import {
  analyzeCharacterRoster,
  confirmCharacterRoster,
  fetchCharacterRoster,
} from '../api/characters'
import { createJob, fetchJobRecovery, reconcileJob, resumeJob, estimateRange, freshIdempotencyKey, pauseJob, fetchRecentJobs, dialogueStrategyDisabledReason, preflightDialogue } from '../api/jobs'
import { outputRejected, TERMINAL_JOB_STATES, waitForJobCompletion } from '../processing/jobCompletion'
import { accountJob } from '../processing/batchUsage'
import type { BatchUsage } from '../processing/batchUsage'
import { checkJobScope, dispatchBlock, recoveryHint, unknownUsageRuns } from '../processing/retrySafety'
import { hasSingleWork } from '../processing/singleWorkflow'
import type { ChapterOut, EstimateOut, JobDetailOut, ModelProfileOut } from '../api/types'
import { createTaskLimiter, mapWithConcurrency, inSharedTaskPool } from '../processing/concurrency'
import { getProcessingPreferences, inferenceOptions, useProcessingPreferences, rosterRepairOptions, estimateRosterTokens, withRosterLimit } from '../processing/preferences'
import type { ProcessingPreferences } from '../processing/preferences'
import { readJournal, writeJournal, removeJournal, withWorkflowLock, assertWorkflowOwnership } from '../processing/journal'
import type { AnalyzeRosterInput } from '../api/characters'
import type { CreateJobInput } from '../api/jobs'
import { FormatRetrySetting } from './FormatRetrySetting'
import { getGeneralSettings, useGeneralSettings } from '../settings/preferences'
import { chapterFilterReason, defaultChapterFilter, normalizeChapterFilter } from '../processing/chapterFilter'
import type { ChapterFilter } from '../processing/chapterFilter'
import { enqueueWork, getAdmissions } from '../processing/workQueue'
import { assertServiceAvailable, jobServiceErrorCode, observeServiceJob, ServiceBlockedError, serviceBlockReason, submitServiceJob, useServiceBlocks } from '../processing/serviceGate'

class BatchAbortError extends Error {}

function canRetryJob(job: JobDetailOut, tokenLimit: number | null): boolean {
  if (recoveryHint(job) || (tokenLimit !== null && unknownUsageRuns(job) > 0)) return false
  return job.state === 'FAILED' || outputRejected(job)
}

function batchJobError(job: JobDetailOut, fallback: string): Error {
  const hint = dispatchBlock(job)
  if (hint) return new BatchAbortError(hint)
  const message = job.last_error || fallback
  const serviceBlocked = Boolean(jobServiceErrorCode(job))
  return serviceBlocked ? new BatchAbortError(`${message}；批量已停止继续派发，请先解决模型服务问题，再重试未完成任务。`) : new Error(message)
}

function isBatchAbortError(reason: unknown): reason is BatchAbortError {
  return reason instanceof BatchAbortError || reason instanceof ServiceBlockedError
}
export type ChapterProcessingState =
  | 'unprocessed'
  | 'queued'
  | 'roster'
  | 'dialogue'
  | 'processed'
  | 'failed'
  | 'stopped'
  | 'skipped'
export interface ChapterProcessingProgress {
  state: ChapterProcessingState
  completedWindows: number
  totalWindows: number
  error: string | null
  cancelRequested?: boolean
  pendingTasks?: number
  reviewPending?: boolean
  // Only a new admission may supersede the previous manual display override.
  manualStatusCleared?: boolean
}
export type BatchTaskState = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled'
export type BatchTaskType = 'roster' | 'dialogue'

export interface BatchTaskProgress {
  id: string
  type: BatchTaskType
  chapterId: string
  chapterTitle: string
  windowId: string | null
  windowLabel: string
  state: BatchTaskState
  error: string | null
  retryable?: boolean
  jobId?: string | null
}

export interface BatchProgressSnapshot {
  startedAt: number
  finishedAt: number | null
  running: boolean
  stopRequested: boolean
  interrupted?: boolean
  message: string
  chapterStates: Record<string, ChapterProcessingProgress>
  annotationRevisions: Record<string, number>
  catalogRevision: number
  tasks: BatchTaskProgress[]
  revision: number
}

const EMPTY_BATCH: BatchProgressSnapshot = {
  startedAt: 0,
  finishedAt: null,
  running: false,
  stopRequested: false,
  message: '',
  chapterStates: {},
  annotationRevisions: {},
  catalogRevision: 0,
  tasks: [],
  revision: 0,
}
const batchSnapshots = new Map<string, BatchProgressSnapshot>()
const batchListeners = new Set<() => void>()
const batchStopRequests = new Set<string>()
const retryPlanning = new Set<string>()
const retryAdmissions = new Map<string, Promise<unknown>>()
const retryStopGenerations = new Map<string, number>()
const chapterRetryStops = new Map<string, number>()
const batchExecutions = new Map<string, BatchRuntime>()
const chapterStopRequests = new Map<string, Set<string>>()
type RetryAction = { jobId: string; calls: number; action: 'retry' | 'resume'; paid: boolean }
type RetryActions = Map<string, RetryAction>

const expandableBatches = new Map<string, {
  versionId: string; automatic: boolean; append: (plans: ChapterPlan[]) => number
  retry: (plan: ChapterPlan, actions: RetryActions) => void; cancel: (chapterId: string) => void
}>()
const restoringBatches = new Set<string>()
const drainingBatches = new Set<string>()

interface AutomaticHistory {
  versionId: string
  spent: number
  totalSpent: number
  unknownRuns: number
  held: string[]
  unresolved?: string[]
  confirmed?: string[]
  blocked: boolean
}

interface BatchRuntime extends BatchUsage {
  execution: BatchExecution
  startedAt: number
  requests: Record<string, { type: 'roster' | 'dialogue'; input: AnalyzeRosterInput | CreateJobInput; jobId?: string }>
  automatic?: AutomaticHistory
}

interface SavedBatch extends Omit<BatchRuntime, 'startedAt' | 'accounted'> {
  schema: 1
  snapshot: BatchProgressSnapshot
  accounted: string[]
}

function readSavedBatch(bookId: string) {
  const saved = readJournal<SavedBatch>(`batch:${bookId}`)
  if (!saved) return null
  const { execution, snapshot } = saved
  if (saved.schema !== 1 || execution?.bookId !== bookId || !execution.bookVersionId || !execution.preferences
    || !Array.isArray(execution.requested) || !Array.isArray(execution.plans)
    || !Array.isArray(snapshot?.tasks) || !snapshot.chapterStates || !Number.isFinite(snapshot.startedAt)
    || !Array.isArray(saved.accounted) || !saved.requests || ![saved.spent, saved.totalSpent, saved.unknownRuns].every(Number.isFinite)
    || Object.values(saved.requests).some(request => !request?.jobId && !request?.input?.idempotencyKey)) {
    throw new Error('保存的批量任务记录不完整，请先核实任务详情，勿重复提交。')
  }
  return saved
}

function persistBatch(bookId: string) {
  assertWorkflowOwnership(`processing:${bookId}`)
  const saved = batchExecutions.get(bookId)
  const snapshot = batchSnapshots.get(bookId)
  if (!saved || !snapshot) return
  if (!snapshot.running && saved.execution.expandable && saved.automatic?.versionId === saved.execution.bookVersionId) {
    // A late acknowledgement may be reconciled after the original pool finished.
    const { spent, totalSpent, unknownRuns } = saved
    Object.assign(saved.automatic, { spent, totalSpent, unknownRuns })
  }
  const execution = { ...saved.execution, plans: saved.execution.plans.map(plan => ({ ...plan,
    estimate: { ...plan.estimate, windows: (plan.estimate.windows ?? []).map(window => ({
      window_id: window.window_id, ordinal: window.ordinal, target_count: window.target_count,
      estimated_tokens: window.estimated_tokens, processing_status: window.processing_status,
    })) } })) }
  writeJournal(`batch:${bookId}`, { schema: 1, snapshot, execution,
    requests: saved.requests, accounted: [...saved.accounted], partialUsage: saved.partialUsage,
    spent: saved.spent, totalSpent: saved.totalSpent, unknownRuns: saved.unknownRuns, automatic: saved.automatic } satisfies SavedBatch)
  if (execution.queueId) saveBatchHistory(execution.queueId, snapshot.tasks)
}

function loadBatch(saved: SavedBatch) {
  const { execution, snapshot, requests, accounted, spent, totalSpent, unknownRuns, partialUsage, automatic } = saved
  const runtime: BatchRuntime = { execution, startedAt: snapshot.startedAt, requests,
    accounted: new Set(accounted), spent, totalSpent, unknownRuns, partialUsage, automatic }
  if (!snapshot.running && !runtime.automatic) saveAutomaticHistory(runtime, snapshot)
  batchExecutions.set(execution.bookId, runtime)
  batchSnapshots.set(execution.bookId, snapshot)
  batchListeners.forEach(listener => listener())
  return runtime
}

function pendingReview(job: JobDetailOut, windowId: string | null) {
  return job.state === 'NEEDS_RECONCILIATION' && !!windowId
    && job.windows?.some(window => window.state === 'COMPLETED' && (window.window_id === windowId
      || (job.range?.answer_batch_version || job.checkpoint?.answer_splits)
        && window.window_id === job.progress?.window_id))
}

async function reconcileBatchRequests(runtime: BatchRuntime, snapshot: BatchProgressSnapshot) {
  const { bookId, bookVersionId, preferences } = runtime.execution
  let blocked: string | null = null
  for (const task of snapshot.tasks) {
    const request = runtime.requests[task.id]
    const id = request?.jobId ?? task.jobId
    if (task.state === 'completed' && (!id || runtime.accounted.has(id))) continue
    if (!id && !request?.input.idempotencyKey) {
      if (task.state === 'running') blocked ??= '未找到在途请求的记录，请先核实任务详情。'
      continue
    }
    let job = id ? await fetchJob(id) : (await fetchRecentJobs({ bookId, versionId: bookVersionId,
      idempotencyKey: request.input.idempotencyKey, limit: 1 }))[0]
    if (!job) continue // A lost POST can only be replayed with its original stored key.
    checkJobScope(job, bookId, bookVersionId)
    if (request) request.jobId = job.id
    if (!TERMINAL_JOB_STATES.has(job.state)) {
      // Drain old provider slots before reconstructing the local concurrency pool.
      updateBatchTask(bookId, task.id, 'running', null, { jobId: job.id })
      const stopping = batchShouldStop(bookId, false) || chapterShouldStop(bookId, task.chapterId)
      if (stopping) await pauseJob(job.id)
      job = await waitForJob(bookId, job, stopping)
    }
    await observeServiceJob(preferences.profileId, job)
    accountJob(runtime, job)
    if (pendingReview(job, task.windowId)) updateChapterProgress(bookId, task.chapterId, { reviewPending: true })
    const hint = dispatchBlock(job)
    blocked ??= hint
    const cancelled = batchShouldStop(bookId, false) || chapterShouldStop(bookId, task.chapterId)
    const state = job.state === 'COMPLETED' ? 'completed' : cancelled && job.state === 'PAUSED' && !hint ? 'cancelled' : 'failed'
    updateBatchTask(bookId, task.id, state, hint ?? job.last_error ?? null,
      { jobId: job.id, retryable: canRetryJob(job, preferences.tokenLimit) })
    if (state === 'completed' && task.type === 'dialogue' && task.state !== 'completed') recordCompletedWindow(bookId, task.chapterId)
  }
  return blocked
}

function finishInterruptedBatch(bookId: string, message: string, failed: boolean) {
  const current = batchSnapshots.get(bookId) ?? EMPTY_BATCH
  publishBatch(bookId, { running: false, stopRequested: false, finishedAt: Date.now(), message, interrupted: true,
    tasks: current.tasks.map(task => task.state === 'running' && failed ? { ...task, state: 'failed', retryable: false,
      error: '任务状态未能核实，请查看任务详情，不要重复启动模型调用。' }
      : ['queued', 'running'].includes(task.state) ? { ...task, state: 'cancelled' } : task),
    chapterStates: Object.fromEntries(Object.entries(current.chapterStates).map(([id, progress]) => [id,
      ['queued', 'roster', 'dialogue'].includes(progress.state) ? { ...progress,
        state: current.tasks.some(task => task.chapterId === id && task.state === 'failed') ? 'failed' : 'stopped',
        pendingTasks: 0, cancelRequested: false, error: message } : progress])),
  })
}

function reconcileCatalogue(runtime: BatchRuntime, chapters: ChapterOut[]) {
  const { bookId, plans, forceReprocess } = runtime.execution
  const current = batchSnapshots.get(bookId)!
  const byId = new Map(chapters.map(chapter => [chapter.id, chapter]))
  const completed = new Set<string>()
  for (const plan of plans) {
    const chapter = byId.get(plan.chapter.id)
    if (!chapter) continue
    plan.chapter = chapter
    if (chapter.processing_status_override === true || (chapter.dialogue_processed && !forceReprocess
      && !current.chapterStates[chapter.id]?.reviewPending)) completed.add(chapter.id)
  }
  const chapterStates = { ...current.chapterStates }
  const failed = new Set(current.tasks.filter(task => task.state === 'failed').map(task => task.chapterId))
  const stopped = new Set<string>()
  for (const [id, progress] of Object.entries(chapterStates)) {
    if (completed.has(id)) {
      chapterStates[id] = { ...progress, state: 'processed', completedWindows: progress.totalWindows,
        pendingTasks: 0, cancelRequested: false, error: null }
    } else if (chapterShouldStop(bookId, id) || progress.state === 'stopped' || !current.running && ['queued', 'roster', 'dialogue'].includes(progress.state)) {
      stopped.add(id)
      chapterStates[id] = { ...progress, state: failed.has(id) ? 'failed' : 'stopped', cancelRequested: false, pendingTasks: 0 }
    }
  }
  publishBatch(bookId, { chapterStates, catalogRevision: current.catalogRevision + (completed.size ? 1 : 0),
    tasks: current.tasks.map(task => (!current.running || stopped.has(task.chapterId) || completed.has(task.chapterId))
      && ['queued', 'running'].includes(task.state) ? { ...task, state: 'cancelled' } : task) })
}

/** Load every part of the journal again under the lock. Observers never persist a stale copy. */
export async function restoreBatchProcessing(bookId: string) {
  if (restoringBatches.has(bookId) || expandableBatches.has(bookId)) return
  const saved = readSavedBatch(bookId)
  if (!saved) return
  restoringBatches.add(bookId)
  batchSnapshots.set(bookId, saved.snapshot)
  batchListeners.forEach(listener => listener())
  try {
    await withWorkflowLock(`processing:${bookId}`, async () => {
      const latest = readSavedBatch(bookId)
      if (!latest) return
      const runtime = loadBatch(latest)
      const { execution } = runtime
      const snapshot = latest.snapshot
      drainingBatches.add(bookId)
      try {
        const book = await fetchBook(bookId)
        if (book.active_version_id !== execution.bookVersionId) throw new Error('书籍版本已改变，未继续旧队列。')
        const disabled = execution.expandable && !execution.retryTaskId && !getGeneralSettings().autoProcessing
        if (snapshot.running && (disabled || snapshot.stopRequested || admissionStopped(execution))) requestBatchStop(bookId)
        const blocked = await reconcileBatchRequests(runtime, snapshot)
        const chapters = await fetchChapters(bookId)
        reconcileCatalogue(runtime, chapters)
        if (!snapshot.running) return
        if (blocked) return finishInterruptedBatch(bookId, blocked, true)
        if (execution.preferences.tokenLimit !== null && runtime.unknownRuns > 0) {
          return finishInterruptedBatch(bookId, '已有调用用量未知，不能可靠继续限额队列，请先检查任务详情。', true)
        }
        if (batchShouldStop(bookId, false) || admissionStopped(execution)) {
          return finishInterruptedBatch(bookId, '批量任务已安全停止，没有派发后续任务。', false)
        }
        await runBatchInternal({ ...execution, restoring: true,
          initialSpent: runtime.spent, initialTotalSpent: runtime.totalSpent, initialUnknownRuns: runtime.unknownRuns })
      } catch (error) {
        finishInterruptedBatch(bookId, `任务恢复失败：${error instanceof Error ? error.message : String(error)}。原任务记录保留，请勿重复提交。`, true)
      } finally {
        drainingBatches.delete(bookId)
        batchStopRequests.delete(bookId)
      }
    })
  } finally { restoringBatches.delete(bookId) }
}

function restoreInBackground(bookId: string) {
  void restoreBatchProcessing(bookId).catch(error => {
    // Keep the original journal intact, including any unacknowledged request keys.
    const message = error instanceof Error ? error.message : '保存的任务记录暂时无法读取，请先核实任务详情。'
    batchSnapshots.set(bookId, { ...EMPTY_BATCH, interrupted: true, message })
    batchListeners.forEach(listener => listener())
  })
}

export function restoreSavedBatches(existingBookIds: ReadonlySet<string>) {
  for (const key of Object.keys(localStorage)) {
    if (!key.startsWith('ndr:tasks:v1:batch:')) continue
    const bookId = key.slice('ndr:tasks:v1:batch:'.length)
    if (existingBookIds.has(bookId)) restoreInBackground(bookId)
  }
}

async function submitBatchRequest(bookId: string, taskId: string, actions: RetryActions, type: 'roster' | 'dialogue', input: AnalyzeRosterInput | CreateJobInput,
  beforeCreate?: () => Promise<void>, assertCanCreate?: () => void): Promise<JobDetailOut> {
  const requests = batchExecutions.get(bookId)!.requests
  const previous = requests[taskId]
  const saved = previous ?? (requests[taskId] = { type, input })
  persistBatch(bookId) // Write before POST, including its stable request key and budget.
  const retry = actions.get(taskId)
  if (retry) {
    // Consume this click before any asynchronous work. A restored tab only
    // sees the original job ID, even if the acknowledgement is lost.
    actions.delete(taskId)
    if (retry.jobId !== saved.jobId) throw new BatchAbortError('原任务已变化，本次未重试。')
    if (beforeCreate && retry.paid) await beforeCreate()
    const submit = async () => {
      assertCanCreate?.()
      if (retry.action === 'resume') await resumeJob(retry.jobId, retry.calls)
      else await reconcileJob(retry.jobId, 'retry', retry.calls)
      return fetchJob(retry.jobId)
    }
    try {
      return await (retry.paid ? submitServiceJob(saved.input.profileId ?? '', submit) : submit())
    } catch (error) {
      // There is no safe way to repeat a lost reconcile POST. Keep the
      // receipt, drain the rest of the pool, and read it on the next click.
      if (isBatchAbortError(error)) throw error
      throw new BatchAbortError(error instanceof Error ? error.message : '未收到重试结果，请检查原任务。')
    }
  }
  if (saved.jobId) return fetchJob(saved.jobId)
  if (type === 'roster' && previous) {
    const existing = (await fetchRecentJobs({ bookId, versionId: saved.input.bookVersionId ?? undefined,
      chapterId: taskId.slice('roster:'.length), kind: 'CHARACTER_ROSTER',
      idempotencyKey: saved.input.idempotencyKey, limit: 1 }))[0]
    if (existing) {
      saved.jobId = existing.id
      persistBatch(bookId)
      return existing
    }
  }
  if (beforeCreate) await beforeCreate()
  if (batchShouldStop(bookId, false)) throw new BatchAbortError('批量处理已停止，未调用模型。')
  const job = await submitServiceJob(saved.input.profileId ?? '', () => {
    assertCanCreate?.()
    return type === 'roster'
      ? analyzeCharacterRoster(bookId, taskId.slice('roster:'.length), saved.input as AnalyzeRosterInput)
      : createJob(saved.input as CreateJobInput)
  })
  saved.jobId = job.id
  persistBatch(bookId)
  await observeServiceJob(saved.input.profileId ?? '', job)
  return job
}

function chapterShouldStop(bookId: string, chapterId: string) {
  return Boolean(chapterStopRequests.get(bookId)?.has(chapterId) || batchSnapshots.get(bookId)?.chapterStates[chapterId]?.cancelRequested)
}

export function hasChapterQueueWork(bookId: string, chapterId: string) {
  return expandableBatches.has(bookId) && (batchSnapshots.get(bookId)?.tasks ?? [])
    .some(task => task.chapterId === chapterId && ['queued', 'running'].includes(task.state))
}

export function isAutomaticBatch(bookId: string, versionId?: string | null) {
  const execution = batchExecutions.get(bookId)?.execution
  return !!execution?.expandable && execution.bookVersionId === versionId
}

export function hasUnresolvedChapterResult(bookId: string, versionId: string, chapterId: string) {
  const runtime = batchExecutions.get(bookId)
  if (runtime?.automatic?.versionId === versionId && runtime.automatic.unresolved?.includes(chapterId)) return true
  return runtime?.execution.bookVersionId === versionId && (batchSnapshots.get(bookId)?.tasks ?? [])
    .some(task => task.chapterId === chapterId && task.state === 'failed' && !task.retryable)
}

export function synchronizeManualChapterStatus(bookId: string, chapter: ChapterOut) {
  const history = batchExecutions.get(bookId)?.automatic
  if (history) history.held = history.held.filter(id => id !== chapter.id)
  updateChapterProgress(bookId, chapter.id, { state: chapter.dialogue_processed ? 'processed' : 'unprocessed',
    manualStatusCleared: false, error: null })
}

function finishChapterCancellation(bookId: string, chapterId: string) {
  if (!chapterShouldStop(bookId, chapterId)) return
  const tasks = batchSnapshots.get(bookId)?.tasks ?? []
  if (tasks.some(task => task.chapterId === chapterId && task.state === 'running')) return
  updateChapterProgress(bookId, chapterId, { state: 'stopped', cancelRequested: false,
    error: '本章任务已取消，已保存的标注保留。' })
}

export async function cancelChapterProcessing(bookId: string, chapterId: string) {
  const retryKey = `${bookId}:${chapterId}`
  chapterRetryStops.set(retryKey, (chapterRetryStops.get(retryKey) ?? 0) + 1)
  const controller = expandableBatches.get(bookId)
  if (!controller && drainingBatches.has(bookId)) {
    const current = batchSnapshots.get(bookId) ?? EMPTY_BATCH
    updateChapterProgress(bookId, chapterId, { cancelRequested: true, state: 'stopped' })
    publishBatch(bookId, { tasks: current.tasks.map(task => task.chapterId === chapterId && task.state === 'queued' ? { ...task, state: 'cancelled' } : task) })
    await Promise.all(current.tasks.filter(task => task.chapterId === chapterId && task.jobId && task.state === 'running').map(task => pauseJob(task.jobId!)))
    return
  }
  if (!controller) throw new Error('本章没有可取消的运行队列，请刷新目录。')
  if (!chapterStopRequests.has(bookId)) chapterStopRequests.set(bookId, new Set())
  chapterStopRequests.get(bookId)!.add(chapterId)
  controller.cancel(chapterId)
  const current = batchSnapshots.get(bookId) ?? EMPTY_BATCH
  const active = current.tasks.filter(task => task.chapterId === chapterId && task.state === 'running')
  publishBatch(bookId, { tasks: current.tasks.map(task => task.chapterId === chapterId && task.state === 'queued'
    ? { ...task, state: 'cancelled' } : task), message: '已取消本章后续任务；其他章节继续处理。' })
  updateChapterProgress(bookId, chapterId, { cancelRequested: active.length > 0, pendingTasks: active.length, state: active.length ? current.chapterStates[chapterId]?.state ?? 'dialogue' : 'stopped',
    error: active.length ? '正在取消本章任务；已发出的请求将完成收尾，仍可能计费。' : '本章任务已取消。' })
  const results = await Promise.allSettled(active.filter(task => task.jobId).map(task => pauseJob(task.jobId!)))
  finishChapterCancellation(bookId, chapterId)
  const failed = results.find(result => result.status === 'rejected')
  if (failed?.status === 'rejected') throw new Error(`暂停请求失败，已阻止本章后续派发，当前请求将继续收尾：${failed.reason instanceof Error ? failed.reason.message : String(failed.reason)}`)
}

export async function retryChapterProcessing(bookId: string, chapterId: string) {
  const snapshot = batchSnapshots.get(bookId)
  const tasks = snapshot?.tasks.filter(task => task.chapterId === chapterId) ?? []
  if (!tasks.length) throw new Error('本章任务记录已清除，请在预览与处理中选择未完成窗口。')
  await retryBatchTask(bookId, tasks[0].id, true)
}

function assertRetryOwner(bookId: string, runtime: BatchRuntime) {
  if (expandableBatches.has(bookId) && runtime === batchExecutions.get(bookId)) return
  const latest = readSavedBatch(bookId)
  if (!latest || latest.snapshot.startedAt !== runtime.startedAt || latest.execution.queueId !== runtime.execution.queueId
    || latest.snapshot.running || latest.snapshot.revision !== batchSnapshots.get(bookId)?.revision || batchExecutions.get(bookId) !== runtime) {
    throw new Error('本书处理范围已更新，请重新查看任务队列后重试。')
  }
}

/** Only a verified, single target can be resumed from a batch button. */
function matchesRetryTarget(job: JobDetailOut, task: BatchTaskProgress) {
  if (!Number.isInteger(job.calls) || job.range?.chapter_id !== task.chapterId) return false
  if (task.type === 'roster') return job.kind === 'CHARACTER_ROSTER'
  const ids = job.range.selected_window_ids
  return job.kind === 'INFERENCE' && Array.isArray(ids) && ids.length === 1 && ids[0] === task.windowId
}

async function refreshChapterRetryState(bookId: string, chapterId: string, selectedId?: string) {
  const saved = batchExecutions.get(bookId)!
  const actions: RetryActions = new Map()
  const tasks = (batchSnapshots.get(bookId)?.tasks ?? []).filter(task => task.chapterId === chapterId && ['failed', 'cancelled'].includes(task.state))
  const results = await mapWithConcurrency(tasks, 4, async task => {
    const request = saved.requests[task.id]
    const jobId = task.jobId ?? request?.jobId
    if (!jobId && !request?.input.idempotencyKey) return { task, job: undefined, verified: false }
    const job = jobId ? await fetchJob(jobId) : (await fetchRecentJobs({ bookId,
      versionId: saved.execution.bookVersionId, idempotencyKey: request!.input.idempotencyKey, limit: 1 }))[0]
    if (job) checkJobScope(job, bookId, saved.execution.bookVersionId)
    let hint = job && recoveryHint(job)
    const resumeDialogue = job?.kind === 'INFERENCE' && job.range?.output_protocol === 'expression-production-1'
      && ['PAUSED', 'PARTIAL'].includes(job.state)
    if (resumeDialogue) hint ??= '重试时会继续原任务，已保存的批次会保留，可能再次计费。'
    if (job && (hint || job.kind === 'CHARACTER_ROSTER' && ['FAILED', 'PAUSED', 'PARTIAL'].includes(job.state) && !outputRejected(job))) {
      const selected = !selectedId || selectedId === task.id
      const matches = request && request.type === task.type && (!request.jobId || request.jobId === job.id)
        && job.book_id === bookId && job.book_version_id === saved.execution.bookVersionId && matchesRetryTarget(job, task)
      if (matches || job.kind === 'CHARACTER_ROSTER') {
        const { actions: options } = await fetchJobRecovery(job.id)
        const option = options?.find(item => item.action === 'resume')
          ?? options?.find(item => item.action === 'reconcile_retry')
        if (option) {
          if (option.action === 'resume' && !option.paid) hint = '重试时会先恢复原任务已返回的结果。'
          if (selected && matches) {
            actions.set(task.id, { jobId: job.id, calls: job.calls,
              action: option.action === 'resume' ? 'resume' : 'retry', paid: option.paid })
          }
        } else if (job.checkpoint?.superseded_by) {
          hint = '本章已有新的人物任务，请查看新任务。'
        }
      }
      if (selected && (job.state === 'NEEDS_RECONCILIATION' || resumeDialogue) && !matches) {
        hint = '原任务范围不明确，请在任务详情核对章节和窗口。'
      }
    }
    return { task, job, verified: true, hint }
  })
  // No mutations until every read succeeds. Never overwrite a concurrent retry/stop.
  const current = batchSnapshots.get(bookId) ?? EMPTY_BATCH
  const updates = new Map(results.map(result => [result.task.id, result]))
  const updated = current.tasks.map(task => {
    const result = updates.get(task.id)
    if (!result?.verified || task !== result.task) return task
    const job = result.job
    // A rejected/lost-ack POST with no matching receipt can be submitted again;
    // backend occupancy still rejects any genuinely overlapping active job.
    if (!job) return { ...task, retryable: true }
    if (result.hint) return { ...task, jobId: job.id, state: 'failed' as const, retryable: false, error: result.hint }
    const outcomeKnown = ['FAILED', 'PARTIAL', 'PAUSED', 'COMPLETED'].includes(job.state)
    const budgetUnknown = saved.execution.preferences.tokenLimit !== null && unknownUsageRuns(job) > 0
    return { ...task, jobId: job.id,
      state: job.state === 'COMPLETED' && task.type === 'dialogue' ? 'completed' as const : 'failed' as const,
      retryable: outcomeKnown && !budgetUnknown,
      error: job.state === 'COMPLETED' && task.type === 'dialogue' ? null
        : !outcomeKnown ? `原任务${job.state === 'NEEDS_RECONCILIATION' ? '结果尚不明确，请先核实' : '尚未结束，请等待收尾'}（${job.id}）。`
        : budgetUnknown ? '原请求已结束，但用量仍未知，无法可靠继续原 Token 上限；请核对额度后在预览与处理中新建任务。'
        : job.last_error ?? task.error }
  })
  // Recover lost acknowledgements without charging the same receipt twice.
  assertRetryOwner(bookId, saved)
  for (const { task, job } of results) {
    if (!job || !current.tasks.includes(task)) continue
    const request = saved.requests[task.id]
    if (request) request.jobId = job.id
    if (TERMINAL_JOB_STATES.has(job.state)) accountJob(saved, job)
  }
  publishBatch(bookId, { tasks: updated })
  for (const { task, job } of results) {
    if (task.type === 'dialogue' && job?.state === 'COMPLETED' && current.tasks.includes(task)) {
      recordCompletedWindow(bookId, chapterId)
    }
  }
  const returnedRosterId = results.find(({ task, job }) => task.type === 'roster' && job?.state === 'COMPLETED')?.job?.id
  const pendingReviews = new Set(results.filter(({ job, task }) => job && pendingReview(job, task.windowId))
    .map(({ task }) => task.windowId))
  return { actions, returnedRosterId, pendingReviews }
}

export function canAppendAutomaticProcessing(bookId: string, versionId: string) {
  return expandableBatches.get(bookId)?.automatic === true && expandableBatches.get(bookId)?.versionId === versionId && !batchShouldStop(bookId, false)
}

export function automaticChapterFilter(bookId: string): ChapterFilter | undefined {
  const execution = batchExecutions.get(bookId)?.execution
  return execution?.expandable && isBatchRunning(bookId) ? execution.chapterFilter ?? defaultChapterFilter() : undefined
}

/** Extend the existing pool, never start a second pool or reset its allowance. */
export function appendAutomaticProcessing(bookId: string, versionId: string, plans: ChapterPlan[]): number {
  if (!canAppendAutomaticProcessing(bookId, versionId)) return 0
  const strategy = batchExecutions.get(bookId)?.execution.preferences.dialogueStrategy ?? 'legacy'
  if (plans.some(plan => Boolean(plan.estimate.policy?.full_source) !== (strategy !== 'legacy')
    || Boolean(plan.estimate.policy?.dialogue_blocks) !== strategy.startsWith('complete-blocks')
    || plan.estimate.policy?.auxiliary_protocol !== (strategy.includes('-isolated') ? 'expression-auxiliary-isolation-1' : undefined)
    || (plan.estimate.policy?.review_protocol === 'expression-evidence-review-1') !== strategy.endsWith('-review')
    || plan.estimate.policy?.identity_feedback_protocol !== (strategy === 'complete-blocks-isolated-feedback-review' ? 'identity-feedback-1' : undefined))) {
    publishBatch(bookId, { message: '当前批次已固定对白策略；新策略将在本批次结束后用于下一批，未追加不匹配的窗口。' })
    return 0
  }
  return expandableBatches.get(bookId)!.append(plans)
}

/** Saved chapter completion supersedes obsolete failures, including manual repairs. */
export function reconcileCompletedChapter(bookId: string, chapterId: string) {
  const current = batchSnapshots.get(bookId) ?? EMPTY_BATCH
  publishBatch(bookId, {
    tasks: current.tasks.map(task => task.chapterId === chapterId ? { ...task, state: 'completed', error: null, retryable: false } : task),
    chapterStates: { ...current.chapterStates, [chapterId]: {
      state: 'processed', completedWindows: current.chapterStates[chapterId]?.totalWindows ?? 0,
      totalWindows: current.chapterStates[chapterId]?.totalWindows ?? 0, error: null, pendingTasks: 0, cancelRequested: false,
    } },
    catalogRevision: current.catalogRevision + 1,
  })
}

export async function retryBatchTask(bookId: string, taskId: string, wholeChapter = false, expectedRangeId?: string) {
  const assertRange = () => {
    const saved = readSavedBatch(bookId)
    if (saved && !saved.snapshot.running && !restoringBatches.has(bookId)
      && !batchExecutions.has(bookId)) loadBatch(saved)
    if (!expectedRangeId) return
    const runtime = batchExecutions.get(bookId)
    if (!saved || (saved.execution.queueId !== expectedRangeId
      && `legacy:batch:${bookId}:${saved.snapshot.startedAt}` !== expectedRangeId)
      || !runtime || (runtime.execution.queueId !== expectedRangeId
        && `legacy:batch:${bookId}:${runtime.startedAt}` !== expectedRangeId)) {
      throw new Error('本书处理范围已更新，请重新查看任务队列后重试。')
    }
  }
  assertRange()
  const task = batchSnapshots.get(bookId)?.tasks.find(item => item.id === taskId)
  if (!task) throw new Error('任务记录已清除，请重新读取。')
  const prefix = `${bookId}:${task.chapterId}:`
  const key = `${prefix}${wholeChapter ? '*' : taskId}`
  if (retryPlanning.has(key) || retryPlanning.has(`${prefix}*`)
    || wholeChapter && [...retryPlanning].some(item => item.startsWith(prefix))) {
    throw new Error('本任务正在准备重试，请等待加入队列。')
  }
  retryPlanning.add(key)
  const stopGeneration = retryStopGenerations.get(bookId) ?? 0
  const chapterStopGeneration = chapterRetryStops.get(`${bookId}:${task.chapterId}`) ?? 0
  // Serialize only admission, never the model execution. The first admission
  // installs the pool synchronously; subsequent clicks reuse it and its budget.
  const admission = (retryAdmissions.get(bookId) ?? Promise.resolve()).catch(() => undefined)
    .then(() => {
      assertRange()
      if ((retryStopGenerations.get(bookId) ?? 0) !== stopGeneration) throw new Error('已停止准备重试，未调用模型。')
      return prepareBatchRetry(bookId, taskId, wholeChapter, stopGeneration, chapterStopGeneration)
    })
  retryAdmissions.set(bookId, admission)
  let admitted: { completion?: Promise<void> }
  try { admitted = await admission } finally {
    retryPlanning.delete(key)
    if (retryAdmissions.get(bookId) === admission) retryAdmissions.delete(bookId)
  }
  await admitted.completion
}

async function prepareBatchRetry(bookId: string, taskId: string, wholeChapter: boolean, stopGeneration: number, chapterStopGeneration: number): Promise<{ completion?: Promise<void> }> {
  let controller = expandableBatches.get(bookId)
  if (restoringBatches.has(bookId) && !controller) throw new Error('正在核实本书的旧任务，请等待恢复完成后再重试。')
  if (batchSnapshots.get(bookId)?.stopRequested) throw new Error('队列正在停止，请等待请求收尾后再重试。')
  const saved = batchExecutions.get(bookId)
  let task = batchSnapshots.get(bookId)?.tasks.find(item => item.id === taskId)
  if (!saved || !task) throw new Error('此任务不能直接重试，请先查看任务详情并确认后台请求已结束。')
  assertServiceAvailable(saved.execution.preferences.profileId)
  const { actions, returnedRosterId, pendingReviews } = await refreshChapterRetryState(bookId, task.chapterId, wholeChapter ? undefined : taskId)
  task = batchSnapshots.get(bookId)?.tasks.find(item => item.id === taskId)
  if (!task) throw new Error('任务记录已清除，请重新读取。')
  const chapterTasksNow = batchSnapshots.get(bookId)?.tasks.filter(item => item.chapterId === task!.chapterId) ?? []
  if (wholeChapter && chapterTasksNow.some(item => ['queued', 'running'].includes(item.state))) throw new Error('请等待本章任务安全收尾后再重试。')
  const blocked = (wholeChapter ? chapterTasksNow : [task]).find(item => item.state === 'failed' && !item.retryable && !actions.has(item.id))
  if (blocked) throw new Error(blocked.error || '此任务不能直接重试，请先查看任务详情并确认后台请求已结束。')
  if (saved.execution.preferences.tokenLimit !== null && saved.unknownRuns && actions.size) {
    throw new Error('原请求用量未知，无法可靠沿用累计额度。请核对费用后在任务详情重试原任务。')
  }
  if (!wholeChapter && task.state === 'completed') return {}
  if (!wholeChapter && task.state !== 'failed') throw new Error('此任务不能直接重试，请先查看任务详情并确认后台请求已结束。')
  if ((chapterRetryStops.get(`${bookId}:${task.chapterId}`) ?? 0) !== chapterStopGeneration) throw new Error('已取消本章重试，未调用模型。')
  if (!wholeChapter && (batchSnapshots.get(bookId)?.tasks ?? []).some(item => item.chapterId === task.chapterId
    && item.type === 'roster' && ['queued', 'running'].includes(item.state))) throw new Error('请等待本章人物识别完成后再重试窗口。')
  try {
    const [book, chapters, status] = await Promise.all([fetchBook(bookId), fetchChapters(bookId), fetchProcessingStatus(bookId)])
    if (status.active_jobs > 0 && !controller) throw new Error('后台仍有任务运行，请等待结束后重试。')
    if (book.active_version_id !== saved.execution.bookVersionId) throw new Error('书籍版本已改变，请重新进入预览与处理。')
    const chapter = chapters.find(item => item.id === task.chapterId)
    if (!chapter) throw new Error('章节已不存在，请重新读取目录。')
    const filterReason = chapterFilterReason(chapter, getGeneralSettings())
    if (filterReason) throw new Error(filterReason)
    const estimate = await estimateRange(bookId, { bookVersionId: saved.execution.bookVersionId,
      range: { chapterId: chapter.id, startCp: chapter.start_cp, endCp: chapter.end_cp, dialogueStrategy: saved.execution.preferences.dialogueStrategy }, readingMode: 'reread',
      budget: { maxInputTokens: null, maxOutputTokens: null, maxRecheckRounds: saved.execution.preferences.maxRecheckRounds,
        maxRechecks: (saved.execution.preferences as ProcessingPreferences & { maxRechecks?: number }).maxRechecks,
        maxFormatRetries: saved.execution.preferences.maxFormatRetries } })
    const windows = estimate.windows ?? []
    if ((retryStopGenerations.get(bookId) ?? 0) !== stopGeneration) throw new Error('已停止准备重试，未调用模型。')
    assertRetryOwner(bookId, saved)
    const forceReprocess = saved.execution.forceReprocess ?? false
    if (chapter.processing_status_override === true || (chapter.dialogue_processed && !forceReprocess && !pendingReviews.size)) {
      reconcileCompletedChapter(bookId, chapter.id)
      saved.execution.onFinished?.(); return {}
    }
    const chapterTasks = batchSnapshots.get(bookId)?.tasks.filter(item => item.chapterId === chapter.id) ?? []
    // Chapter retry repairs the previous task set, not every newly estimated window.
    const repairWindowIds = new Set(chapterTasks.filter(item => item.type === 'dialogue'
      && ['failed', 'cancelled'].includes(item.state)).map(item => item.windowId))
    const repairChapter = wholeChapter || task.type === 'roster'
    const completedIds = new Set(chapterTasks.filter(item => item.type === 'dialogue' && item.state === 'completed')
      .map(item => item.windowId))
    if (!forceReprocess) {
      for (const window of windows) {
        const id = String(window.window_id)
        if (window.processing_status === 'completed' && !pendingReviews.has(id)) completedIds.add(id)
      }
    }
    const selected = windows.filter(window => !completedIds.has(String(window.window_id))
      && (repairChapter ? repairWindowIds.has(String(window.window_id)) : String(window.window_id) === task.windowId))
    const plannedIds = new Set(windows.map(window => String(window.window_id)))
    if (repairChapter ? [...repairWindowIds].some(id => !id || !plannedIds.has(id))
      : task.type === 'dialogue' && (!task.windowId || !plannedIds.has(task.windowId))) {
      throw new Error('窗口计划已变化，请进入单章处理选择未完成窗口。')
    }
    const plan: ChapterPlan = { chapter, returnedRosterId,
      estimate: { ...estimate, windows: selected }, totalWindows: windows.length,
      completedWindows: windows.filter(window => completedIds.has(String(window.window_id))).length,
      reuseRoster: !actions.has(`roster:${chapter.id}`) && Boolean(wholeChapter || task.type === 'dialogue' || returnedRosterId)
        && (await fetchCharacterRoster(bookId, chapter.id, saved.execution.bookVersionId)).status === 'CONFIRMED' }
    if (!wholeChapter && task.type === 'dialogue' && !plan.reuseRoster) throw new Error('请先确认本章人物，再重试对白窗口。')
    // The old pool may have drained during the read-only checks.
    controller = expandableBatches.get(bookId)
    if ((retryStopGenerations.get(bookId) ?? 0) !== stopGeneration) throw new Error('已停止准备重试，未调用模型。')
    if ((chapterRetryStops.get(`${bookId}:${task.chapterId}`) ?? 0) !== chapterStopGeneration) throw new Error('已取消本章重试，未调用模型。')
    assertRetryOwner(bookId, saved)
    const recovered = chapterTasks.filter(item => item.type === 'dialogue' && item.state !== 'completed'
      && !['running', 'queued'].includes(item.state) && completedIds.has(item.windowId))
    if (recovered.length) {
      const current = batchSnapshots.get(bookId)!
      publishBatch(bookId, { tasks: current.tasks.map(item => recovered.includes(item)
        ? { ...item, state: 'completed', error: null, retryable: false } : item) })
    }
    if (controller) {
      if (batchShouldStop(bookId, false)) throw new Error('队列正在停止，请等待收尾。')
      controller.retry(plan, actions)
      return {}
    } else {
      chapterStopRequests.get(bookId)?.delete(chapter.id)
      const latest = batchExecutions.get(bookId) ?? saved
      let ready!: () => void
      const poolReady = new Promise<void>(resolve => { ready = resolve })
      const completion = withWorkflowLock(`processing:${bookId}`, () => {
        if ((retryStopGenerations.get(bookId) ?? 0) !== stopGeneration) throw new Error('已停止准备重试，未调用模型。')
        if ((chapterRetryStops.get(`${bookId}:${task.chapterId}`) ?? 0) !== chapterStopGeneration) throw new Error('已取消本章重试，未调用模型。')
        assertRetryOwner(bookId, latest)
        const reason = dialogueStrategyDisabledReason(latest.execution.preferences.dialogueStrategy, latest.execution.preferences.maxRecheckRounds)
        if (reason) throw new Error(reason)
        return runBatchInternal({ ...latest.execution, requested: [chapter], plans: [plan],
          chapterFilter: normalizeChapterFilter(latest.execution.chapterFilter ?? getGeneralSettings()),
          forceReprocess, initialSpent: latest.spent, initialTotalSpent: latest.totalSpent,
          initialUnknownRuns: latest.unknownRuns, retryTaskId: wholeChapter ? `roster:${chapter.id}` : taskId, onPoolReady: ready }, actions)
      })
      // Wait for cross-tab ownership and pool installation, not model completion.
      await Promise.race([poolReady, completion])
      return { completion }
    }
  } finally {
    if (!controller && !expandableBatches.has(bookId)) batchStopRequests.delete(bookId)
  }
}

export function BatchRetryControls({ bookId, taskId, expectedRangeId, chapterRetry = false }: {
  bookId: string; taskId?: string; expectedRangeId?: string; chapterRetry?: boolean
}) {
  const progress = useBatchProgress(bookId)
  const serviceBlocks = useServiceBlocks()
  const serviceBlock = serviceBlocks.find(block => block.profileId === batchExecutions.get(bookId)?.execution.preferences.profileId)
  const [busy, setBusy] = useState<Record<string, boolean>>({})
  const [error, setError] = useState<string | null>(null)
  const tasks = progress.tasks.filter(task => (!taskId || task.id === taskId)
    && (task.state === 'failed' || taskId && task.state === 'cancelled' && !progress.running
      && progress.chapterStates?.[task.chapterId]?.state !== 'processed'))
  if (!tasks.length) return null
  return <div className="ndr-form-actions">
    {tasks.map(task => <button key={task.id} type="button" disabled={busy[task.id] || progress.stopRequested || Boolean(serviceBlock)}
      title={busy[task.id] ? '本窗口正在准备重试，请等待加入队列。' : progress.stopRequested ? '队列正在停止，请等待请求收尾后再重试。' : serviceBlock ? serviceBlockReason(serviceBlock) : task.state === 'cancelled'
        ? '仅补做本章原范围内失败或已停止的任务，保留已完成窗口，可能产生模型费用。'
        : '优先恢复已有结果。原请求结果未知时会直接重发，可能重复计费。'}
      onClick={() => { setBusy(current => ({ ...current, [task.id]: true })); setError(null); void retryBatchTask(bookId, task.id, chapterRetry || task.state === 'cancelled', expectedRangeId)
        .catch(reason => setError(reason instanceof Error ? reason.message : '重试失败'))
        .finally(() => setBusy(current => ({ ...current, [task.id]: false }))) }}>
      {busy[task.id] ? '准备重试…' : chapterRetry ? `重试「${task.chapterTitle}」未完成任务`
        : task.state === 'cancelled' ? '补做本章未完成任务（可能计费）' : `重试${task.type === 'roster' ? '人物识别' : task.windowLabel}`}{!taskId && `（${task.chapterTitle}）`}
    </button>)}
    {error && <p className="status-error" role="alert">{error}</p>}
    {serviceBlock && <p className="hint">{serviceBlockReason(serviceBlock)} <Link className="ndr-button" to="/tasks">前往任务队列</Link></p>}
    <p className="hint">点击重试会复用已完成的结果。原请求结果未知时会直接重发，可能重复计费。</p>
  </div>
}

function publishBatch(bookId: string, update: Partial<BatchProgressSnapshot>) {
  const current = batchSnapshots.get(bookId) ?? EMPTY_BATCH
  const next = { ...current, ...update, revision: current.revision + 1 }
  const runtime = batchExecutions.get(bookId)
  if (runtime && current.running && !next.running) saveAutomaticHistory(runtime, next)
  batchSnapshots.set(bookId, next)
  persistBatch(bookId)
  batchListeners.forEach((listener) => listener())
}

function updateBatchTask(
  bookId: string,
  taskId: string,
  state: BatchTaskState,
  error: string | null = null,
  details: Pick<BatchTaskProgress, 'jobId' | 'retryable'> = {},
) {
  const current = batchSnapshots.get(bookId) ?? EMPTY_BATCH
  const tasks = current.tasks.map((task) => task.id === taskId ? { ...task, state, error, ...(state === 'running' ? { jobId: null } : {}), ...details } : task)
  const chapterId = tasks.find(task => task.id === taskId)?.chapterId
  publishBatch(bookId, {
    tasks,
    ...(chapterId && current.chapterStates[chapterId] ? { chapterStates: { ...current.chapterStates,
      [chapterId]: { ...current.chapterStates[chapterId], pendingTasks: tasks.filter(task => task.chapterId === chapterId && ['queued', 'running'].includes(task.state)).length },
    } } : {}),
  })
}

function updateChapterProgress(
  bookId: string,
  chapterId: string,
  update: Partial<ChapterProcessingProgress>,
) {
  const current = batchSnapshots.get(bookId) ?? EMPTY_BATCH
  const previous = current.chapterStates[chapterId] ?? {
    state: 'unprocessed' as const,
    completedWindows: 0,
    totalWindows: 0,
    error: null,
  }
  publishBatch(bookId, {
    chapterStates: {
      ...current.chapterStates,
      [chapterId]: { ...previous, ...update },
    },
  })
}

function recordCompletedWindow(bookId: string, chapterId: string) {
  const current = batchSnapshots.get(bookId) ?? EMPTY_BATCH
  const previous = current.chapterStates[chapterId]
  if (!previous) return
  publishBatch(bookId, {
    chapterStates: {
      ...current.chapterStates,
      [chapterId]: {
        ...previous,
        completedWindows: Math.min(previous.totalWindows, previous.completedWindows + 1),
      },
    },
    annotationRevisions: {
      ...current.annotationRevisions,
      [chapterId]: (current.annotationRevisions[chapterId] ?? 0) + 1,
    },
  })
}

function admissionStopped(execution: BatchExecution) {
  return Boolean(execution.queueId && !execution.retryTaskId
    && getAdmissions().find(item => item.id === execution.queueId)?.stopRequested)
}

interface BatchStop {
  startedAt: number
  versionId: string
  queueId?: string
}

function batchShouldStop(bookId: string, localStop: boolean): boolean {
  if (localStop || batchStopRequests.has(bookId)) return true
  const runtime = batchExecutions.get(bookId)
  if (!runtime) return false
  const stop = readJournal<BatchStop>(`batch-stop:${bookId}`)
  return Boolean(stop && stop.startedAt === runtime.startedAt && stop.versionId === runtime.execution.bookVersionId
    && stop.queueId === runtime.execution.queueId)
}

export function isBatchRunning(bookId: string): boolean {
  return batchSnapshots.get(bookId)?.running ?? false
}

export function hasBatchWork(): boolean {
  return restoringBatches.size > 0 || getAdmissions().some(item => ['queued', 'running'].includes(item.phase)) || hasSingleWork() || retryPlanning.size > 0 || [...batchSnapshots.values()].some(batch => batch.running)
}

export function clearBatchProgress(bookId: string) {
  batchSnapshots.delete(bookId)
  batchStopRequests.delete(bookId)
  batchExecutions.delete(bookId)
  chapterStopRequests.delete(bookId)
  removeJournal(`batch-stop:${bookId}`)
  removeJournal(`batch:${bookId}`)
  batchListeners.forEach((listener) => listener())
}

export function requestBatchStop(bookId: string) {
  retryStopGenerations.set(bookId, (retryStopGenerations.get(bookId) ?? 0) + 1)
  const saved = readSavedBatch(bookId)
  if (saved?.snapshot.running) {
    // A second tab can request a stop without replacing the owner's request keys or usage.
    writeJournal(`batch-stop:${bookId}`, { versionId: saved.execution.bookVersionId, queueId: saved.execution.queueId,
      startedAt: saved.snapshot.startedAt } satisfies BatchStop)
  }
  if (!expandableBatches.has(bookId) && !drainingBatches.has(bookId)) return
  batchStopRequests.add(bookId)
  const current = batchSnapshots.get(bookId) ?? EMPTY_BATCH
  publishBatch(bookId, {
    stopRequested: true,
    message: '正在停止：新任务派发已关闭，等待在途请求收尾…',
    tasks: current.tasks.map((task) => task.state === 'queued'
      ? { ...task, state: 'cancelled', error: null }
      : task),
    chapterStates: Object.fromEntries(Object.entries(current.chapterStates).map(([chapterId, progress]) => [
      chapterId,
      { ...progress, pendingTasks: current.tasks.filter(task => task.chapterId === chapterId && task.state === 'running').length,
        ...(progress.state === 'queued' ? { state: 'stopped' as const } : {}) },
    ])),
  })
}

export function useBatchProgress(bookId: string | undefined): BatchProgressSnapshot {
  useEffect(() => { if (bookId && !batchSnapshots.has(bookId)) restoreInBackground(bookId) }, [bookId])
  return useSyncExternalStore(
    subscribeBatch,
    () => (bookId ? batchSnapshots.get(bookId) ?? EMPTY_BATCH : EMPTY_BATCH),
  )
}

const BATCH_JOURNAL_PREFIX = 'ndr:tasks:v1:batch:'

/** Observe another tab; never copy its execution state or acquire its lock. */
function receiveBatchSnapshot(key: string, raw: string | null) {
  const bookId = key.slice(BATCH_JOURNAL_PREFIX.length)
  if (!bookId) return
  if (raw === null) {
    batchSnapshots.delete(bookId)
  } else {
    try {
      const saved = JSON.parse(raw) as SavedBatch
      const next = saved.snapshot
      if (saved.schema !== 1 || saved.execution?.bookId !== bookId || !next
        || !Number.isFinite(next.startedAt) || !Number.isFinite(next.revision)
        || !next.chapterStates || !next.annotationRevisions || !Array.isArray(next.tasks)) return
      const current = batchSnapshots.get(bookId)
      if (current && (next.startedAt < current.startedAt
        || next.startedAt === current.startedAt && next.revision <= current.revision)) return
      batchSnapshots.set(bookId, next)
    } catch { return } // Do not dispatch work from damaged foreign records.
  }
  if (!expandableBatches.has(bookId) && !drainingBatches.has(bookId)) batchExecutions.delete(bookId)
  batchListeners.forEach(listener => listener())
}

function receiveBatchStorage(event: StorageEvent) {
  if (event.storageArea && event.storageArea !== localStorage) return
  if (event.key?.startsWith(BATCH_JOURNAL_PREFIX)) receiveBatchSnapshot(event.key, event.newValue)
}

function subscribeBatch(listener: () => void) {
  if (batchListeners.size === 0) {
    window.addEventListener('storage', receiveBatchStorage)
    // Catch up after a period with no mounted progress consumers.
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith(BATCH_JOURNAL_PREFIX)) receiveBatchSnapshot(key, localStorage.getItem(key))
    }
  }
  batchListeners.add(listener)
  return () => {
    batchListeners.delete(listener)
    if (batchListeners.size === 0) window.removeEventListener('storage', receiveBatchStorage)
  }
}

export function useBatchChapterProgress(bookId: string | undefined) {
  return useSyncExternalStore(
    subscribeBatch,
    () => (bookId ? batchSnapshots.get(bookId)?.chapterStates ?? EMPTY_BATCH.chapterStates : EMPTY_BATCH.chapterStates),
  )
}

export function useBatchAnnotationRevisions(bookId: string | undefined) {
  return useSyncExternalStore(
    subscribeBatch,
    () => (bookId ? batchSnapshots.get(bookId)?.annotationRevisions ?? EMPTY_BATCH.annotationRevisions : EMPTY_BATCH.annotationRevisions),
  )
}

export function useBatchCatalogRevision(bookId: string | undefined) {
  return useSyncExternalStore(
    subscribeBatch,
    () => (bookId ? batchSnapshots.get(bookId)?.catalogRevision ?? 0 : 0),
  )
}

export function useBatchMessage(bookId: string | undefined) {
  return useSyncExternalStore(
    subscribeBatch,
    () => (bookId ? batchSnapshots.get(bookId)?.message ?? '' : ''),
  )
}

function positiveIntegerOrNull(value: string): number | null {
  if (value.trim() === '') return null
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : null
}

function nonNegativeInteger(value: string): number {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? Math.max(0, Math.floor(parsed)) : 0
}

async function waitForJob(bookId: string, job: JobDetailOut, pausing = false): Promise<JobDetailOut> {
  // A queued job left by a previous process has no worker to finish it on stop.
  let pause: Promise<unknown> | undefined
  try {
    return await waitForJobCompletion(job, current => {
      if (pausing || current.state !== 'QUEUED' || !batchShouldStop(bookId, false)) return
      pausing = true
      pause = pauseJob(current.id).catch(error => {
        publishBatch(bookId, { message: `排队任务暂停失败，请在任务详情核实：${error instanceof Error ? error.message : String(error)}` })
      })
    })
  } finally { await pause }
}

async function waitForChapterJob(bookId: string, plan: ChapterPlan, taskId: string, submitted: Promise<JobDetailOut>) {
  const job = await submitted
  publishBatch(bookId, { tasks: (batchSnapshots.get(bookId)?.tasks ?? []).map(task => task.id === taskId ? { ...task, jobId: job.id } : task) })
  const pausing = plan.cancelled || chapterShouldStop(bookId, plan.chapter.id)
  if (pausing) {
    try { await pauseJob(job.id) } catch (reason) {
      updateChapterProgress(bookId, plan.chapter.id, { error: `暂停请求失败，当前请求将继续收尾：${reason instanceof Error ? reason.message : String(reason)}` })
    }
  }
  const result = await waitForJob(bookId, job, pausing)
  await observeServiceJob(batchExecutions.get(bookId)?.execution.preferences.profileId ?? '', result)
  return result
}

export interface ChapterPlan {
  chapter: ChapterOut
  estimate: EstimateOut
  completedWindows?: number
  totalWindows?: number
  reuseRoster?: boolean
  returnedRosterId?: string
  cancelled?: boolean
}

interface BatchProcessorProps {
  bookId: string
  bookVersionId: string | null | undefined
  chapters: ChapterOut[]
  profiles: ModelProfileOut[]
  onFinished: () => void
  initialChapterId?: string | null
}

export interface BatchExecution {
  queueId?: string
  chapterFilter?: ChapterFilter
  restoring?: boolean
  bookId: string
  bookVersionId: string
  requested: ChapterOut[]
  plans: ChapterPlan[]
  preferences: ProcessingPreferences
  forceReprocess?: boolean
  initialSpent?: number
  initialTotalSpent?: number
  initialUnknownRuns?: number
  onUsage?: (spent: number) => void
  onProgress?: (message: string) => void
  onError?: (message: string | null) => void
  onTokenLimit?: (value: string) => void
  onFinished?: () => void
  retryTaskId?: string
  expandable?: boolean
  canStart?: () => boolean
  onPoolReady?: () => void
}

/** Shared sequenced roster/window pipeline for manual batches and reader look-ahead. */
export async function runBatchProcessing(execution: BatchExecution) {
  const reason = dialogueStrategyDisabledReason(execution.preferences.dialogueStrategy, execution.preferences.maxRecheckRounds)
  if (reason) throw new Error(reason)
  const chapterFilter = normalizeChapterFilter(execution.chapterFilter ?? getGeneralSettings())
  const batchKey = `ndr:tasks:v1:batch:${execution.bookId}`
  const beforeLock = execution.canStart && localStorage.getItem(batchKey)
  return withWorkflowLock(`processing:${execution.bookId}`, async () => {
    if (admissionStopped(execution)) return
    if ((execution.queueId || execution.canStart) && (await fetchBook(execution.bookId)).active_version_id !== execution.bookVersionId) {
      throw new Error('书籍版本已改变，未派发旧范围。')
    }
    if (admissionStopped(execution) || execution.canStart && beforeLock !== localStorage.getItem(batchKey)) return
    const latest = readSavedBatch(execution.bookId)
    if (latest?.snapshot.running) throw new Error('旧批量任务尚未结束，请先在任务队列核实进度。')
    if (latest) loadBatch(latest)
    if (execution.canStart && !execution.canStart()) return
    return runBatchInternal({ ...execution, chapterFilter })
  })
}

function saveAutomaticHistory(runtime: BatchRuntime, snapshot: BatchProgressSnapshot) {
  const { bookVersionId, expandable } = runtime.execution
  const previous = runtime.automatic?.versionId === bookVersionId ? runtime.automatic : undefined
  if (!expandable && !previous) return
  const held = new Set(previous?.held)
  const unresolved = new Set(previous?.unresolved)
  const confirmed = new Set(previous?.confirmed)
  for (const [id, progress] of Object.entries(snapshot.chapterStates)) {
    if (progress.state === 'processed') {
      held.delete(id)
      confirmed.delete(id)
      unresolved.delete(id)
    } else if (expandable && (progress.state === 'stopped' || progress.state === 'failed')) held.add(id)
  }
  for (const task of snapshot.tasks) {
    if (snapshot.chapterStates[task.chapterId]?.state === 'processed') continue
    if ((task.state === 'failed' && !task.retryable) || (task.state === 'cancelled' && task.jobId && task.retryable === false)) {
      unresolved.add(task.chapterId)
    }
    if (task.type === 'roster' && task.state === 'completed') confirmed.add(task.chapterId)
  }
  const history = expandable ? {
    versionId: bookVersionId, spent: runtime.spent, totalSpent: runtime.totalSpent, unknownRuns: runtime.unknownRuns,
    blocked: Boolean(snapshot.interrupted || snapshot.tasks.some(task => task.state === 'failed')
      || Object.values(snapshot.chapterStates).some(chapter => chapter.state === 'failed')),
  } : previous!
  runtime.automatic = { ...history, held: [...held],
    unresolved: unresolved.size ? [...unresolved] : undefined, confirmed: confirmed.size ? [...confirmed] : undefined }
}

export function automaticAllowance(bookId: string, versionId: string) {
  const saved = batchExecutions.get(bookId) ?? readSavedBatch(bookId)
  const history = saved?.automatic
  return history?.versionId === versionId ? history : null
}

export function refreshAutomaticAllowance(bookId: string) {
  if (restoringBatches.has(bookId) || isBatchRunning(bookId)) return false
  const latest = readSavedBatch(bookId)
  if (!latest) return true
  if (latest.snapshot.running) return false
  const runtime = loadBatch(latest)
  if (runtime.execution.expandable) runtime.spent = 0
  if (runtime.automatic) runtime.automatic = { ...runtime.automatic, spent: 0, held: [], blocked: false }
  publishBatch(bookId, {})
  return true
}

export function stopAutomaticBatches() {
  for (const [bookId, snapshot] of batchSnapshots) {
    if (!snapshot.running) continue
    const execution = readSavedBatch(bookId)?.execution
    if (execution?.expandable && !execution.retryTaskId) requestBatchStop(bookId)
  }
}

async function runBatchInternal({ bookId, bookVersionId, requested, plans, preferences,
  queueId,
  forceReprocess = false, initialSpent = 0, initialTotalSpent = initialSpent, initialUnknownRuns = 0,
  onUsage, onProgress = () => undefined,
  onError = () => undefined, onTokenLimit = () => undefined, onFinished = () => undefined, retryTaskId,
  expandable = false, restoring = false, chapterFilter = defaultChapterFilter(), onPoolReady = () => undefined }: BatchExecution,
  actions: RetryActions = new Map()) {
  if (isBatchRunning(bookId) && !restoring) throw new Error('本书已有批量任务运行，请先等待或停止。')
  const restoredSnapshot = restoring ? batchSnapshots.get(bookId) : undefined
  const previous = batchExecutions.get(bookId)
  const retained = restoring || retryTaskId ? previous : undefined
  if (!restoring) removeJournal(`batch-stop:${bookId}`)
  const { profileId, concurrency, maxRecheckRounds, maxFormatRetries } = preferences
  if (!profileId) throw new Error('请选择模型配置。')
  const options = inferenceOptions(preferences)
  requested = [...requested]
  plans = [...plans]
  const execution: BatchExecution = { queueId, bookId, bookVersionId, requested, plans, preferences: { ...preferences },
    forceReprocess, onUsage, onProgress, onError, onTokenLimit, onFinished, retryTaskId, expandable, chapterFilter }
  const savedExecution: BatchRuntime = { execution, startedAt: restoredSnapshot?.startedAt ?? Date.now(),
    spent: initialSpent, totalSpent: initialTotalSpent, unknownRuns: initialUnknownRuns, requests: retained?.requests ?? {},
    accounted: retained?.accounted ?? new Set(), partialUsage: retained?.partialUsage, automatic: previous?.automatic }
  // New keys only for confirmed, terminal attempts selected for this retry.
  // Lost acknowledgements and other failed windows keep their original requests.
  const prepareRequests = (plan: ChapterPlan) => {
    const ids = (plan.estimate.windows ?? []).map(window => `dialogue:${plan.chapter.id}:${String(window.window_id)}`)
    if (!plan.reuseRoster && !plan.returnedRosterId) ids.push(`roster:${plan.chapter.id}`)
    for (const id of ids) {
      if (!actions.has(id) && savedExecution.requests[id]?.jobId) delete savedExecution.requests[id]
    }
  }
  if (retryTaskId && !restoring) plans.forEach(prepareRequests)
  batchExecutions.set(bookId, savedExecution)
  const tokenLimitText = preferences.tokenLimit === null ? '' : String(preferences.tokenLimit)
  const setProgress = onProgress
  const setError = onError
  const setTokenLimitText = onTokenLimit
  const stopRef = { current: false }
    const selectedPlans: ChapterPlan[] = plans.filter(({ chapter }) => !chapterFilterReason(chapter, chapterFilter)
      && restoredSnapshot?.chapterStates[chapter.id]?.state !== 'processed'
      && (forceReprocess || !chapter.dialogue_processed || retryTaskId && !restoring)).map(plan => ({ ...plan,
      cancelled: plan.cancelled || Boolean(restoredSnapshot?.stopRequested) || restoredSnapshot?.chapterStates[plan.chapter.id]?.state === 'stopped' || restoredSnapshot?.chapterStates[plan.chapter.id]?.cancelRequested }))
    selectedPlans.forEach(plan => chapterStopRequests.get(bookId)?.delete(plan.chapter.id))
    let tokenLimit = positiveIntegerOrNull(tokenLimitText)
    let spent = initialSpent
    let totalSpent = initialTotalSpent
    let unknownRuns = initialUnknownRuns
    const synchronizeUsage = () => {
      spent = savedExecution.spent
      totalSpent = savedExecution.totalSpent
      unknownRuns = savedExecution.unknownRuns
    }
    const usageLabel = () => {
      synchronizeUsage()
      return unknownRuns > 0
        ? `本次已知累计 ${totalSpent.toLocaleString()} tokens（另有 ${unknownRuns} 次调用用量未知，未计入）`
        : `本次累计 ${totalSpent.toLocaleString()} tokens`
    }
    let reserved = 0
    let warnedAtEightyPercent = false
    let warningOpen = false
    const limiter = createTaskLimiter(concurrency)
    const pendingWork: Promise<void>[] = []
    const directRetryPlans: ChapterPlan[] = []
    const inFlight = new Set<Promise<void>>()
    let wakeQueue: (() => void) | null = null
    let abortReason: BatchAbortError | null = null
    let nextRosterIndex = 0
    const trackWork = (promise: Promise<void>) => {
      pendingWork.push(promise)
      inFlight.add(promise)
      void promise.then(() => {
        inFlight.delete(promise); wakeQueue?.()
      }, reason => {
        inFlight.delete(promise)
        if (isBatchAbortError(reason)) { stopRef.current = true; abortReason ??= reason }
        wakeQueue?.()
      })
      return promise
    }
    const failedChapterIds = new Set<string>()
    const completingChapters = new Set<string>()
    const skippedEmptyChapterIds = new Set<string>()
    const cancelledChapterIds = new Set<string>(selectedPlans.filter(plan => plan.cancelled).map(plan => plan.chapter.id))
    stopRef.current = false
    if (restoredSnapshot?.stopRequested) batchStopRequests.add(bookId)
    else batchStopRequests.delete(bookId)
    setError(null)
    const planTasks = ({ chapter, estimate, reuseRoster }: ChapterPlan): BatchTaskProgress[] => {
      const chapterTitle = chapter.title || `第 ${chapter.ordinal + 1} 章`
      return [
        {
          id: `roster:${chapter.id}`,
          type: 'roster' as const,
          chapterId: chapter.id,
          chapterTitle,
          windowId: null,
          windowLabel: '整章人物识别',
          state: reuseRoster ? 'completed' as const : 'queued' as const,
          error: null,
        },
        ...(estimate.windows ?? []).map((window) => ({
          id: `dialogue:${chapter.id}:${String(window.window_id)}`,
          type: 'dialogue' as const,
          chapterId: chapter.id,
          chapterTitle,
          windowId: String(window.window_id),
          windowLabel: `窗口 ${String(window.ordinal)} · ${String(window.target_count)} 句对白`,
          state: 'queued' as const,
          error: null,
        })),
      ]
    }
    const tasks = selectedPlans.flatMap(planTasks)
    publishBatch(bookId, {
      running: true,
      startedAt: savedExecution.startedAt,
      finishedAt: null,
      stopRequested: restoredSnapshot?.stopRequested ?? false,
      interrupted: false,
      message: '准备批量处理…',
      tasks: restoredSnapshot ? [...restoredSnapshot.tasks.filter(old => !tasks.some(task => task.id === old.id)),
        ...tasks.map(task => restoredSnapshot.tasks.find(old => old.id === task.id) ?? task)] : retryTaskId ? [...(batchSnapshots.get(bookId)?.tasks ?? []).filter(old => !tasks.some(task => task.id === old.id)), ...tasks] : tasks,
      chapterStates: { ...(restoredSnapshot?.chapterStates ?? (retryTaskId ? batchSnapshots.get(bookId)?.chapterStates : {})), ...Object.fromEntries(requested.map((chapter) => {
        const plan = selectedPlans.find((item) => item.chapter.id === chapter.id)
        return [chapter.id, {
          state: plan ? 'queued' : chapterFilterReason(chapter, chapterFilter) ? 'skipped' : chapter.dialogue_processed ? 'processed' : 'unprocessed',
          completedWindows: restoredSnapshot?.chapterStates[chapter.id]?.completedWindows ?? plan?.completedWindows ?? 0,
          totalWindows: plan?.totalWindows ?? plan?.estimate.windows?.length ?? 0,
          pendingTasks: plan ? (plan.estimate.windows?.length ?? 0) + (plan.reuseRoster ? 0 : 1) : 0,
          error: chapterFilterReason(chapter, chapterFilter),
          manualStatusCleared: true,
          ...restoredSnapshot?.chapterStates[chapter.id],
        } satisfies ChapterProcessingProgress]
      })) },
    })

    expandableBatches.set(bookId, { versionId: bookVersionId, automatic: expandable && !retryTaskId,
      cancel: chapterId => {
        [...selectedPlans, ...directRetryPlans].filter(plan => plan.chapter.id === chapterId).forEach(plan => { plan.cancelled = true })
        cancelledChapterIds.add(chapterId)
        failedChapterIds.delete(chapterId)
        wakeQueue?.()
      },
      retry: (plan, additional) => {
        additional.forEach((action, id) => actions.set(id, action))
        prepareRequests(plan)
        chapterStopRequests.get(bookId)?.delete(plan.chapter.id)
        failedChapterIds.delete(plan.chapter.id)
        cancelledChapterIds.delete(plan.chapter.id)
        skippedEmptyChapterIds.delete(plan.chapter.id)
        plan.cancelled = false
        if (plan.reuseRoster) directRetryPlans.push(plan)
        else selectedPlans.push(plan)
        const oldPlan = plans.findIndex(old => old.chapter.id === plan.chapter.id)
        if (oldPlan >= 0) {
          const windows = [...(plans[oldPlan].estimate.windows ?? []).filter(old =>
            !(plan.estimate.windows ?? []).some(window => String(window.window_id) === String(old.window_id))), ...(plan.estimate.windows ?? [])]
          plans[oldPlan] = { ...plan, estimate: { ...plan.estimate, windows } }
        }
        else plans.push(plan)
        if (!requested.some(chapter => chapter.id === plan.chapter.id)) requested.push(plan.chapter)
        const tail = selectedPlans.splice(nextRosterIndex).sort((a, b) => a.chapter.ordinal - b.chapter.ordinal)
        selectedPlans.push(...tail)
        const current = batchSnapshots.get(bookId) ?? EMPTY_BATCH
        const tasks = planTasks(plan)
        const mergedTasks = [...current.tasks.filter(task => !tasks.some(replacement => replacement.id === task.id)), ...tasks]
        publishBatch(bookId, {
          tasks: mergedTasks,
          chapterStates: { ...current.chapterStates, [plan.chapter.id]: { state: mergedTasks.some(task => task.chapterId === plan.chapter.id && task.state === 'running')
            ? current.chapterStates[plan.chapter.id]?.state === 'roster' ? 'roster' : 'dialogue' : 'queued',
            completedWindows: Math.max(current.chapterStates[plan.chapter.id]?.completedWindows ?? 0, plan.completedWindows ?? 0), totalWindows: plan.totalWindows ?? plan.estimate.windows?.length ?? 0,
            error: null, cancelRequested: false, manualStatusCleared: true, pendingTasks: mergedTasks.filter(task => task.chapterId === plan.chapter.id && ['queued', 'running'].includes(task.state)).length } }, message: '已将未完成任务加入重试队列，其他任务继续处理。',
        })
        if (plan.reuseRoster) trackWork(scheduleDialogue(plan, requested.findIndex(chapter => chapter.id === plan.chapter.id)))
        wakeQueue?.()
      }, append: additions => {
      if (batchShouldStop(bookId, stopRef.current)) return 0
      const current = batchSnapshots.get(bookId) ?? EMPTY_BATCH
      const runningChapters = new Set(current.tasks.filter(task => task.state === 'running'
        || task.state === 'failed' && !task.retryable).map(task => task.chapterId))
      const seen = new Set(selectedPlans.filter(plan => !plan.cancelled || runningChapters.has(plan.chapter.id)).map(plan => plan.chapter.id))
      const fresh = additions.filter(plan => {
        if (chapterFilterReason(plan.chapter, chapterFilter) || plan.chapter.dialogue_processed || seen.has(plan.chapter.id)) return false
        seen.add(plan.chapter.id)
        return true
      })
      if (!fresh.length) return 0
      for (const plan of fresh) {
        prepareRequests(plan)
        chapterStopRequests.get(bookId)?.delete(plan.chapter.id)
        cancelledChapterIds.delete(plan.chapter.id)
        failedChapterIds.delete(plan.chapter.id)
        skippedEmptyChapterIds.delete(plan.chapter.id)
      }
      selectedPlans.push(...fresh)
      // Never reorder a roster already dispatched; sort only the not-yet-started tail.
      const tail = selectedPlans.splice(nextRosterIndex).sort((a, b) => a.chapter.ordinal - b.chapter.ordinal)
      selectedPlans.push(...tail)
      requested.push(...fresh.map(plan => plan.chapter).filter(chapter => !requested.some(old => old.id === chapter.id)))
      plans.push(...fresh)
      const estimated = fresh.reduce((total, plan) => total + plan.estimate.total_tokens
        + estimateRosterTokens(plan.chapter.end_cp - plan.chapter.start_cp, preferences), 0)
      const message = `已加入 ${fresh.length} 章，预计约 ${estimated.toLocaleString()} Tokens；有空闲位置时继续处理。`
      publishBatch(bookId, {
        tasks: [...current.tasks.filter(task => !fresh.some(plan => plan.chapter.id === task.chapterId)), ...fresh.flatMap(planTasks)],
        chapterStates: { ...current.chapterStates, ...Object.fromEntries(fresh.map(({ chapter, estimate, completedWindows, totalWindows, reuseRoster }) => [chapter.id, {
          state: 'queued' as const, completedWindows: completedWindows ?? 0, totalWindows: totalWindows ?? estimate.windows?.length ?? 0,
          pendingTasks: (estimate.windows?.length ?? 0) + (reuseRoster ? 0 : 1), error: null, cancelRequested: false, manualStatusCleared: true,
        }])) }, message,
      })
      setProgress(message)
      wakeQueue?.()
      return fresh.length
    } })
    onPoolReady()

    const checkBudgetReminder = () => {
      synchronizeUsage()
      if (tokenLimit === null || warnedAtEightyPercent || warningOpen || spent < Math.ceil(tokenLimit * 0.8)) return
      warnedAtEightyPercent = true
      warningOpen = true
      const answer = window.prompt(
        `本次已使用约 ${spent.toLocaleString()} tokens，达到上限 ${tokenLimit.toLocaleString()} 的 80%。\n\n` +
          '请输入新的 Token 上限并直接继续；如果额度已经刷新，请输入 0，系统会按原上限从 0 重新计算。取消则安全停止。',
        String(tokenLimit),
      )
      warningOpen = false
      if (answer === null) throw new BatchAbortError('已在额度接近上限时停止')
      const nextLimit = Number(answer.trim())
      if (nextLimit === 0) {
        spent = 0
        savedExecution.spent = 0
        onUsage?.(0)
        warnedAtEightyPercent = false
        publishBatch(bookId, { message: '额度已刷新，继续后台处理…' })
        return
      }
      if (!Number.isSafeInteger(nextLimit) || nextLimit <= spent + reserved) {
        throw new BatchAbortError(`新额度必须大于已使用及在途预留的 ${(spent + reserved).toLocaleString()} tokens`)
      }
      tokenLimit = Math.floor(nextLimit)
      execution.preferences.tokenLimit = tokenLimit
      setTokenLimitText(String(tokenLimit))
      warnedAtEightyPercent = spent >= Math.ceil(tokenLimit * 0.8)
      publishBatch(bookId, { message: `Token 上限已调整为 ${tokenLimit.toLocaleString()}，继续后台处理…` })
    }

    const runMetered = <T,>(reserveEstimate: number, task: (available: number | null) => Promise<T>, shouldSkip: () => boolean = () => false, taskId?: string) =>
      limiter.run(() => inSharedTaskPool(preferences.concurrency, async () => {
        if (shouldSkip()) return
        if (batchShouldStop(bookId, stopRef.current)) throw new Error('批量处理已停止')
        synchronizeUsage()
        if (tokenLimit !== null && unknownRuns > 0) throw new BatchAbortError('模型用量仍未知，无法可靠执行 Token 上限')
        const retry = taskId ? actions.get(taskId) : undefined
        const request = taskId ? savedExecution.requests[taskId] : undefined
        const existing = Boolean(request?.jobId && !retry?.paid)
        if (!existing) checkBudgetReminder()
        const available = tokenLimit === null ? null : tokenLimit - spent - reserved
        if (!existing && available !== null && available <= 0) {
          throw new BatchAbortError('已达到本次 Token 使用上限')
        }
        if (retry?.paid && request && available !== null) {
          const original = 'budget' in request.input ? request.input.budget.maxInputTokens : request.input.maxInputTokens
          if (original == null || original > available) throw new BatchAbortError('剩余额度不足以按原任务上限重试。')
          reserveEstimate = original
        }
        // 用启动前的本地估算预留额度；所有在途任务的预留之和不会超过
        // 当前批次剩余额度，完成后再按提供方返回的实测用量结算。
        const reservation = existing ? 0 : available === null
          ? 0
          : Math.min(Math.max(1, reserveEstimate), available)
        if (!existing) reserved += reservation
        try {
          return await task(available === null ? null : reservation)
        } catch (reason) {
          if (isBatchAbortError(reason)) { stopRef.current = true; abortReason ??= reason }
          throw reason
        } finally {
          reserved = Math.max(0, reserved - reservation)
        }
      })).catch(reason => {
        // Budget checks can reject before a reservation is made.
        if (isBatchAbortError(reason)) { stopRef.current = true; abortReason ??= reason }
        throw reason
      })

    const recordUsage = (job: JobDetailOut, stage: string) => {
      accountJob(savedExecution, job)
      synchronizeUsage()
      const jobUnknown = unknownUsageRuns(job)
      persistBatch(bookId)
      onUsage?.(spent)
      if (tokenLimit !== null && jobUnknown > 0) {
        stopRef.current = true
        const detail = outputRejected(job) && job.last_error ? `。${job.last_error}` : ''
        throw new BatchAbortError(`模型没有返回${stage}用量，无法可靠执行 Token 上限，批量处理已停止${detail}`)
      }
      try { checkBudgetReminder() } catch (reason) {
        if (isBatchAbortError(reason)) { stopRef.current = true; abortReason ??= reason }
        throw reason
      }
    }

    const markChapterTaskFailure = (
      chapterId: string,
      taskId: string,
      state: BatchTaskState,
      error: string | null,
    ) => {
      updateBatchTask(bookId, taskId, state, error)
      if (state !== 'failed') return
      failedChapterIds.add(chapterId)
      updateChapterProgress(bookId, chapterId, { state: 'failed', error })
      if (!taskId.startsWith('roster:')) return
      const current = batchSnapshots.get(bookId) ?? EMPTY_BATCH
      publishBatch(bookId, {
        tasks: current.tasks.map((task) => task.chapterId === chapterId && task.state === 'queued'
          ? { ...task, state: 'cancelled' as const, error: null }
          : task),
      })
      updateChapterProgress(bookId, chapterId, { pendingTasks: 0 })
    }

    const scheduleRoster = async (plan: ChapterPlan, index: number) => {
      if (plan.cancelled || batchShouldStop(bookId, stopRef.current)) return
      const taskId = `roster:${plan.chapter.id}`
      const prior = restoredSnapshot?.tasks.find(task => task.id === taskId)
      if (prior?.state === 'failed' || prior?.state === 'cancelled') {
        markChapterTaskFailure(plan.chapter.id, taskId, 'failed', prior.error ?? '上次人物识别未完成，请先查看任务详情。')
        return
      }
      if (plan.chapter.processing_status_override != null) {
        plan.chapter = await setChapterProcessingStatus(bookId, plan.chapter.id, bookVersionId, null)
        const current = batchSnapshots.get(bookId) ?? EMPTY_BATCH
        publishBatch(bookId, { catalogRevision: current.catalogRevision + 1 })
      }
      const { chapter } = plan
      if (plan.cancelled) return
      if (expandable && plan.totalWindows && plan.completedWindows === plan.totalWindows && !plan.estimate.windows?.length) return
      if (prior?.state === 'completed') {
        const existing = await fetchCharacterRoster(bookId, chapter.id, bookVersionId)
        if (existing.status === 'CONFIRMED') return
        if (!savedExecution.requests[taskId]?.jobId) throw new BatchAbortError('未能核实已保存的人物结果，请先确认本章人物。')
      }
      if (plan.reuseRoster) return fetchCharacterRoster(bookId, chapter.id, bookVersionId).then(roster => {
        if (plan.cancelled) return
        if (roster.status !== 'CONFIRMED') throw new Error('请先确认本章人物，再重试对白窗口。')
        updateChapterProgress(bookId, chapter.id, { state: 'dialogue', error: null })
      })
      const prefix = `${index + 1}/${selectedPlans.length} ${chapter.title || `第 ${chapter.ordinal + 1} 章`}`
      return runMetered(estimateRosterTokens(chapter.end_cp - chapter.start_cp, preferences), async (available) => {
        if (plan.cancelled) return
        updateChapterProgress(bookId, chapter.id, { state: 'roster', error: null })
        publishBatch(bookId, { message: `${prefix}：正在识别人物…` })
        setProgress(`${prefix}：正在识别人物…`)
        updateBatchTask(bookId, taskId, 'running')
        let retryable = false
        try {
          const rosterJob = await waitForChapterJob(bookId, plan, taskId,
            plan.returnedRosterId ? fetchJob(plan.returnedRosterId) : submitBatchRequest(bookId, taskId, actions, 'roster', {
              ...rosterRepairOptions(preferences),
              bookVersionId,
              profileId,
              inferenceOptions: options,
              maxInputTokens: available,
              idempotencyKey: freshIdempotencyKey('batch-roster', `${bookId}:${chapter.id}:${profileId}`),
              allowOverwriteManual: getGeneralSettings().allowOverwriteManualCharacters,
            }, async () => {
              const selectedWindowIds = (plan.estimate.windows ?? []).map(window => String(window.window_id))
              if (selectedWindowIds.length) await preflightDialogue({
                bookId, bookVersionId,
                range: { chapterId: chapter.id, startCp: chapter.start_cp, endCp: chapter.end_cp,
                  dialogueStrategy: preferences.dialogueStrategy },
                selectedWindowIds, readingMode: 'reread', visibleHorizonCp: null,
              })
            }, () => {
              if (plan.cancelled) throw new BatchAbortError('本章处理已停止，未调用模型。')
              if (batchShouldStop(bookId, stopRef.current)) throw new BatchAbortError('批量处理已停止，未调用模型。')
            }),
          )
          retryable = canRetryJob(rosterJob, tokenLimit) || (rosterJob.state === 'COMPLETED'
            && !(tokenLimit !== null && unknownUsageRuns(rosterJob) > 0))
          recordUsage(rosterJob, '人物识别')
          if (plan.cancelled) {
            if (rosterJob.state === 'NEEDS_RECONCILIATION') throw new Error(rosterJob.last_error || '请求结果不明确，请先查看任务详情。')
            updateBatchTask(bookId, taskId, rosterJob.state === 'COMPLETED' ? 'completed' : 'cancelled')
            finishChapterCancellation(bookId, chapter.id)
            return
          }
          if (rosterJob.state !== 'COMPLETED') throw batchJobError(rosterJob, `${prefix}的人物识别未完成`)
          const roster = await fetchCharacterRoster(bookId, chapter.id, bookVersionId)
          const version = rosterJob.checkpoint?.roster_version
          if (roster.status !== 'CONFIRMED' && typeof version === 'number' && version !== roster.version) {
            throw new Error('人物名单已变更，请先检查并确认本章人物。')
          }
          const accepted = (roster.candidates ?? []).filter((candidate) => Boolean(candidate.canonical_name))
          if (accepted.length === 0) {
            skippedEmptyChapterIds.add(chapter.id)
            updateBatchTask(bookId, taskId, 'completed')
            const noText = rosterJob.progress?.skipped_reason === 'no_text'
            updateChapterProgress(bookId, chapter.id, {
              state: noText ? 'processed' : 'stopped',
              error: noText ? null : '未识别到人物，已跳过本章对白处理', pendingTasks: 0,
            })
            const current = batchSnapshots.get(bookId) ?? EMPTY_BATCH
            publishBatch(bookId, {
              message: `${prefix}：${noText ? '没有正文文字，已完成（未调用模型）' : '未识别到人物，跳过本章'}，继续下一章`,
              catalogRevision: current.catalogRevision + (noText ? 1 : 0),
              tasks: current.tasks.map((task) => task.chapterId === chapter.id && task.state === 'queued'
                ? { ...task, state: 'cancelled' as const, error: null }
                : task),
            })
            return
          }
          const pov = accepted.find((candidate) => candidate.pov_candidate) ?? accepted[0]
          if ((!restoring && !plan.returnedRosterId) || roster.status !== 'CONFIRMED') await confirmCharacterRoster(bookId, chapter.id, {
            bookVersionId,
            confirmationMode: 'automatic',
            candidates: accepted.map((candidate) => ({
              temp_ref: candidate.temp_ref,
              accepted: true,
              character_id: candidate.character_id,
              canonical_name: candidate.canonical_name,
              aliases: candidate.aliases,
              description: candidate.description,
            })),
            povTempRef: pov.temp_ref,
            expectedVersion: roster.version,
          })
          if (plan.cancelled) {
            updateBatchTask(bookId, taskId, 'cancelled'); finishChapterCancellation(bookId, chapter.id); return
          }
          updateBatchTask(bookId, taskId, 'completed')
          updateChapterProgress(bookId, chapter.id, { state: 'dialogue', error: null })
          publishBatch(bookId, { message: `${prefix}：人物已确认，正在并发处理对白窗口…` })
        } catch (reason) {
          if (plan.cancelled && !isBatchAbortError(reason)) {
            updateBatchTask(bookId, taskId, 'failed', reason instanceof Error ? reason.message : '请求结果不明确')
            publishBatch(bookId, { tasks: (batchSnapshots.get(bookId)?.tasks ?? []).map(task => task.id === taskId ? { ...task, retryable } : task) })
            finishChapterCancellation(bookId, chapter.id); return
          }
          const message = reason instanceof Error ? reason.message : '人物识别失败'
          const stopped = batchShouldStop(bookId, stopRef.current)
          markChapterTaskFailure(chapter.id, taskId, stopped ? 'cancelled' : 'failed', message)
          publishBatch(bookId, { tasks: (batchSnapshots.get(bookId)?.tasks ?? []).map(task => task.id === taskId ? { ...task, retryable } : task) })
          if (stopped) throw new BatchAbortError('批量处理已停止')
          if (isBatchAbortError(reason)) throw reason
        }
      }, () => Boolean(plan.cancelled), taskId)
    }

    const scheduleDialogue = (plan: ChapterPlan, index: number) => {
      const { chapter, estimate } = plan
      const prefix = `${index + 1}/${selectedPlans.length} ${chapter.title || `第 ${chapter.ordinal + 1} 章`}`
      let chapterFailed = false
      const jobs = (estimate.windows ?? []).map((window) => {
        const windowId = String(window.window_id)
        const taskId = `dialogue:${chapter.id}:${windowId}`
        const previous = restoredSnapshot?.tasks.find(task => task.id === taskId)
        if (previous && previous.state !== 'queued' && previous.state !== 'running') return Promise.resolve()
        return runMetered(Number(window.estimated_tokens) || 1, async (available) => {
          if (plan.cancelled) return
          updateBatchTask(bookId, taskId, 'running')
          updateChapterProgress(bookId, chapter.id, { state: 'dialogue', error: null })
          let retryable = false
          try {
            const dialogueJob = await waitForChapterJob(bookId, plan, taskId,
              submitBatchRequest(bookId, taskId, actions, 'dialogue', {
                bookId,
                mode: 'process',
                bookVersionId,
                range: { chapterId: chapter.id, startCp: chapter.start_cp, endCp: chapter.end_cp, dialogueStrategy: preferences.dialogueStrategy },
                selectedWindowIds: [windowId],
                forceReprocess,
                profileId,
                inferenceOptions: options,
                readingMode: 'reread',
                visibleHorizonCp: null,
                budget: { maxInputTokens: available, maxOutputTokens: available, maxRecheckRounds, maxFormatRetries,
                  maxRechecks: (preferences as ProcessingPreferences & { maxRechecks?: number }).maxRechecks },
                idempotencyKey: freshIdempotencyKey(
                  'batch-dialogue-window',
                  `${bookId}:${chapter.id}:${windowId}:${profileId}:${maxRecheckRounds}`,
                ),
              }, undefined, () => {
                if (plan.cancelled || batchShouldStop(bookId, stopRef.current)) throw new BatchAbortError('处理已停止，未调用模型。')
              }),
            )
            if (pendingReview(dialogueJob, windowId)) updateChapterProgress(bookId, chapter.id, { reviewPending: true })
            retryable = canRetryJob(dialogueJob, tokenLimit)
            recordUsage(dialogueJob, '对白处理')
            if (plan.cancelled) {
              if (dialogueJob.state === 'NEEDS_RECONCILIATION') throw new Error(dialogueJob.last_error || '请求结果不明确，请先查看任务详情。')
              updateBatchTask(bookId, taskId, dialogueJob.state === 'COMPLETED' ? 'completed' : 'cancelled')
              if (dialogueJob.state === 'COMPLETED') recordCompletedWindow(bookId, chapter.id)
              finishChapterCancellation(bookId, chapter.id)
              return
            }
            if (dialogueJob.state !== 'COMPLETED') throw batchJobError(dialogueJob, `${prefix}的窗口未完成`)
            updateBatchTask(bookId, taskId, 'completed')
            recordCompletedWindow(bookId, chapter.id)
          } catch (reason) {
            if (reason instanceof ApiError && reason.status === 503 && reason.code === 'INTERNAL_ERROR'
              && reason.details.task_created === false && reason.details.safe_to_retry === true) retryable = true
            if (plan.cancelled && !isBatchAbortError(reason)) {
              updateBatchTask(bookId, taskId, 'failed', reason instanceof Error ? reason.message : '请求结果不明确')
              publishBatch(bookId, { tasks: (batchSnapshots.get(bookId)?.tasks ?? []).map(task => task.id === taskId ? { ...task, retryable } : task) })
              finishChapterCancellation(bookId, chapter.id); return
            }
            const message = reason instanceof Error ? reason.message : '对白窗口处理失败'
            const stopped = batchShouldStop(bookId, stopRef.current)
            markChapterTaskFailure(chapter.id, taskId, stopped ? 'cancelled' : 'failed', message)
            publishBatch(bookId, { tasks: (batchSnapshots.get(bookId)?.tasks ?? []).map(task => task.id === taskId ? { ...task, retryable } : task) })
            chapterFailed = true
            if (stopped) throw new BatchAbortError('批量处理已停止')
            if (isBatchAbortError(reason)) throw reason
          }
        }, () => Boolean(plan.cancelled), taskId)
      })
      // Keep the book lock and metering state until every submitted sibling settles.
      return Promise.allSettled(jobs).then(async outcomes => {
        const failed = outcomes.find(outcome => outcome.status === 'rejected')
        if (failed) throw failed.reason
        if (plan.cancelled || chapterFailed) return
        const remaining = (batchSnapshots.get(bookId)?.tasks ?? []).filter(task => task.chapterId === chapter.id && task.state !== 'completed')
        if (remaining.length) {
          if (remaining.some(task => task.state === 'failed')) failedChapterIds.add(chapter.id)
          const pending = remaining.some(task => ['queued', 'running'].includes(task.state))
          updateChapterProgress(bookId, chapter.id, { state: pending ? 'dialogue' : remaining.some(task => task.state === 'failed') ? 'failed' : 'stopped',
            error: pending ? null : '本窗口已保存，其他窗口尚未完成。' })
          return
        }
        failedChapterIds.delete(chapter.id)
        if (completingChapters.has(chapter.id)) return
        completingChapters.add(chapter.id)
        try {
          await completeChapterProcessing(bookId, chapter.id, bookVersionId)
        } catch (reason) {
          if (retryTaskId && reason instanceof ApiError && reason.status === 409 && reason.code === 'RESOURCE_CONFLICT') {
            const remaining = (batchSnapshots.get(bookId)?.tasks ?? []).filter(task => task.chapterId === chapter.id && task.state !== 'completed')
            updateChapterProgress(bookId, chapter.id, { state: remaining.some(task => task.state === 'failed') ? 'failed' : 'stopped', error: '本窗口已保存，其他窗口尚未完成。' })
            return
          }
          const message = reason instanceof Error ? reason.message : '章节完成状态更新失败'
          failedChapterIds.add(chapter.id)
          updateChapterProgress(bookId, chapter.id, { state: 'failed', error: message })
          return
        } finally {
          completingChapters.delete(chapter.id)
        }
        const message = `${prefix}：已完成；${usageLabel()}`
        reconcileCompletedChapter(bookId, chapter.id)
        setProgress(message)
        const current = batchSnapshots.get(bookId) ?? EMPTY_BATCH
        publishBatch(bookId, {
          message,
          chapterStates: {
            ...current.chapterStates,
            [chapter.id]: {
              ...(current.chapterStates[chapter.id] ?? {
                completedWindows: 0,
                totalWindows: 0,
                error: null,
              }),
              state: 'processed',
              error: null,
            },
          },
          catalogRevision: current.catalogRevision + 1,
        })
      })
    }

    try {
      if (selectedPlans.length === 0) {
        const filtered = requested.filter(chapter => chapterFilterReason(chapter, chapterFilter)).length
        const message = filtered ? `自动跳过处理 ${filtered} 章，其余章节已处理；本次范围已检查完成。`
          : `所选 ${requested.length} 章均已处理，可直接查看已有结果。`
        setProgress(message)
        publishBatch(bookId, { running: false, stopRequested: false, message })
        onFinished()
        return
      }

      nextRosterIndex = 1
      let rosterPromise: Promise<void> | null = trackWork(scheduleRoster(selectedPlans[0], 0))
      let index = 0
      while (true) {
        if (batchShouldStop(bookId, stopRef.current)) throw abortReason ?? new BatchAbortError('批量处理已停止')
        if (index >= selectedPlans.length) {
          if (inFlight.size === 0) {
            // Close admission synchronously with the empty-pool check, before yielding.
            expandableBatches.delete(bookId)
            break
          }
          await new Promise<void>(resolve => { wakeQueue = resolve })
          wakeQueue = null
          continue
        }
        const plan = selectedPlans[index]
        if (!rosterPromise) {
          nextRosterIndex = index + 1
          rosterPromise = trackWork(scheduleRoster(plan, index))
        }
        await rosterPromise
        rosterPromise = null
        if (batchShouldStop(bookId, stopRef.current)) throw abortReason ?? new BatchAbortError('批量处理已停止')
        // 本章人物确认成功（或失败/空名单已记录）后，才启动下一章人物。
        // 下一章人物可与已确认章节的对白窗口并发，但人物任务之间绝不并发。
        if (index + 1 < selectedPlans.length) {
          nextRosterIndex = index + 2
          rosterPromise = trackWork(scheduleRoster(selectedPlans[index + 1], index + 1))
        }
        if (!plan.cancelled && !failedChapterIds.has(plan.chapter.id) && !skippedEmptyChapterIds.has(plan.chapter.id)) {
          trackWork(scheduleDialogue(plan, index))
        }
        index += 1
      }
      const outcomes = await Promise.allSettled(pendingWork)
      if (batchShouldStop(bookId, stopRef.current)) throw abortReason ?? new BatchAbortError('批量处理已停止')
      const rejected = outcomes.find(outcome => outcome.status === 'rejected')
      if (rejected) throw rejected.reason
      const selectedCount = new Set([...selectedPlans, ...directRetryPlans].map(plan => plan.chapter.id)).size
      const filteredCount = requested.filter(chapter => chapterFilterReason(chapter, chapterFilter)).length
      const skipped = requested.length - selectedCount - filteredCount
      const succeededCount = selectedCount - failedChapterIds.size - skippedEmptyChapterIds.size - cancelledChapterIds.size
      const emptySummary = (filteredCount ? `，按名单自动跳过 ${filteredCount} 章` : '')
        + (skippedEmptyChapterIds.size ? `，跳过无人物章节 ${skippedEmptyChapterIds.size} 章` : '')
        + (cancelledChapterIds.size ? `，已取消 ${cancelledChapterIds.size} 章` : '')
      const summary = failedChapterIds.size > 0
        ? `批量处理结束：成功 ${succeededCount} 章，失败 ${failedChapterIds.size} 章${emptySummary}${skipped ? `，跳过已处理 ${skipped} 章` : ''}，${usageLabel()}。`
        : `批量处理完成：${forceReprocess ? '重做' : '新处理'} ${succeededCount} 章${emptySummary}${skipped ? `，跳过已处理 ${skipped} 章` : ''}，${usageLabel()}。`
      setProgress(summary)
      if (failedChapterIds.size > 0) {
        setError(`批量处理结束：${succeededCount} 章成功，${failedChapterIds.size} 章失败；具体原因见任务列表。`)
      }
      publishBatch(bookId, { running: false, stopRequested: false, message: retryTaskId &&
        batchSnapshots.get(bookId)?.chapterStates[requested[0]?.id]?.state !== 'processed'
        && selectedPlans.every(plan => (plan.estimate.windows ?? []).every(window => (batchSnapshots.get(bookId)?.tasks ?? [])
          .some(task => task.id === `dialogue:${plan.chapter.id}:${String(window.window_id)}` && task.state === 'completed')))
        ? '所选失败窗口已恢复并保存；本章还有未完成窗口，请继续选择重试。' : summary })
      onFinished()
    } catch (reason) {
      stopRef.current = true
      await Promise.allSettled(pendingWork)
      const failure = abortReason ?? reason
      const message = failure instanceof Error ? failure.message : '批量处理失败'
      setError(message)
      const current = batchSnapshots.get(bookId) ?? EMPTY_BATCH
      publishBatch(bookId, {
        running: false,
        stopRequested: false,
        interrupted: true,
        message,
        tasks: current.tasks.map((task) => task.state === 'queued'
          ? { ...task, state: 'cancelled' as const, error: null }
          : task),
        chapterStates: Object.fromEntries(Object.entries(current.chapterStates).map(([chapterId, chapter]) => [
          chapterId,
          ['queued', 'roster', 'dialogue'].includes(chapter.state)
            ? { ...chapter, state: 'stopped' as const, error: message, pendingTasks: 0 }
            : { ...chapter, pendingTasks: 0 },
        ])),
      })
    } finally {
      expandableBatches.delete(bookId)
      publishBatch(bookId, { finishedAt: Date.now() })
      batchStopRequests.delete(bookId)
    }
}

type BatchDraft = { key: string } & (
  | { phase: 'estimating' | 'adding' | 'queued' }
  | { phase: 'ready'; work: BatchExecution; rosterTokens: number; dialogueTokens: number }
  | { phase: 'error'; message: string }
)

function chapterLabel(chapter: ChapterOut) {
  return chapter.title || `第 ${chapter.ordinal + 1} 章`
}

export function BatchProcessor(props: BatchProcessorProps) {
  const { bookId, bookVersionId, onFinished } = props
  const batchProgress = useBatchProgress(bookId)
  const notifiedFinish = useRef<number | null>(batchProgress.finishedAt)
  useEffect(() => {
    if (batchProgress.finishedAt && !batchProgress.running && notifiedFinish.current !== batchProgress.finishedAt) {
      notifiedFinish.current = batchProgress.finishedAt
      onFinished()
    }
  }, [batchProgress.finishedAt, batchProgress.running, onFinished])

  return <BatchForm key={JSON.stringify([bookId, bookVersionId])} {...props} batchProgress={batchProgress} />
}

function BatchForm({ bookId, bookVersionId, chapters, profiles, initialChapterId, batchProgress }:
  BatchProcessorProps & { batchProgress: BatchProgressSnapshot }) {
  const [startId, setStartId] = useState('')
  const [endId, setEndId] = useState('')
  const [forceReprocess, setForceReprocess] = useState(false)
  const [stored, setPreferences] = useProcessingPreferences()
  const [settings] = useGeneralSettings()
  const [draft, setDraft] = useState<BatchDraft>()
  const [previousFinish, setPreviousFinish] = useState<number | null>(null)
  const pending = useRef<AbortController | null>(null)
  const { profileId, maxRecheckRounds, maxFormatRetries, concurrency, tokenLimit } = stored
  const profile = profiles.find(candidate => candidate.id === profileId)
  const preferences = useMemo(() => withRosterLimit(stored, profile), [stored, profile])
  const strategyReason = dialogueStrategyDisabledReason(preferences.dialogueStrategy, maxRecheckRounds)

  const firstId = startId || chapters.find(chapter => chapter.id === initialChapterId)?.id || chapters[0]?.id || ''
  const lastId = endId || chapters.at(-1)?.id || ''
  const { requested, selected, filtered, processed, chapterFilter, key } = useMemo(() => {
    const start = chapters.findIndex(chapter => chapter.id === firstId)
    const end = chapters.findIndex(chapter => chapter.id === lastId)
    const requested = start >= 0 && end >= start ? chapters.slice(start, end + 1) : []
    const chapterFilter = normalizeChapterFilter(settings)
    const eligible = requested.filter(chapter => !chapterFilterReason(chapter, chapterFilter))
    const processed = eligible.filter(chapter => chapter.dialogue_processed).length
    const selected = forceReprocess ? eligible : eligible.filter(chapter => !chapter.dialogue_processed)
    const key = JSON.stringify([requested, forceReprocess, preferences, profile?.version, !!profile,
      chapterFilter, settings.allowOverwriteManualCharacters])
    return { requested, selected, filtered: requested.length - eligible.length, processed, chapterFilter, key }
  }, [chapters, firstId, lastId, settings, preferences, profile, forceReprocess])

  // Only pending local estimates can be cancelled. Admitted batches keep their execution snapshot.
  useEffect(() => {
    setDraft(previous => previous?.phase === 'adding' ? previous : undefined)
    return () => pending.current?.abort()
  }, [key])

  const current = draft?.key === key ? draft : undefined
  const ready = current?.phase === 'ready' ? current : undefined
  const estimatedTokens = ready ? ready.rosterTokens + ready.dialogueTokens : 0
  const adding = draft?.phase === 'adding'
  const estimating = current?.phase === 'estimating'
  const empty = ready && !selected.length
    ? filtered === requested.length ? '所选章节均被名单过滤，请调整范围或过滤名单。'
      : '未被过滤的章节均已处理。需要重新调用模型时，请在处理选项中勾选强制重做。'
    : ''
  const blocker = adding ? '正在加入任务队列，请稍候。'
    : estimating ? '正在估算 Token，修改范围或配置会取消本次估算。'
    : !bookVersionId ? '书籍版本尚未读取，请先重新读取书籍。'
    : !chapters.length ? '没有可处理的章节，请重新读取书籍。'
    : !requested.length ? '请选择有效的章节范围，结束章节不能早于开始章节。'
    : !profile ? '请在处理配置中重新读取并选择可用的模型配置。'
    : strategyReason || empty
  const showProgress = batchProgress.running || batchProgress.finishedAt !== previousFinish
  const failed = showProgress && batchProgress.finishedAt && !batchProgress.running && batchProgress.tasks.some(task => task.state === 'failed')
  const progress = (showProgress && batchProgress.message) || (current?.phase === 'queued' ? '已添加到任务队列，可继续选择其他范围。' : '')

  const calculateEstimate = async (version: string) => {
    const controller = new AbortController()
    pending.current = controller
    setDraft({ key, phase: 'estimating' })
    try {
      const plans = await mapWithConcurrency(selected, 4, async chapter => {
        controller.signal.throwIfAborted()
        const estimate = await estimateRange(bookId, {
          bookVersionId: version,
          range: { chapterId: chapter.id, startCp: chapter.start_cp, endCp: chapter.end_cp, dialogueStrategy: preferences.dialogueStrategy },
          readingMode: 'reread',
          visibleHorizonCp: null,
          budget: { maxInputTokens: null, maxOutputTokens: null, maxRecheckRounds, maxFormatRetries },
        }, controller.signal)
        if (estimate.book_id !== bookId || estimate.book_version_id !== version) {
          throw new Error('书籍版本已变化，请重新读取书籍后再估算。')
        }
        return { chapter, estimate }
      })
      if (controller.signal.aborted) return
      setDraft({
        key, phase: 'ready',
        work: { bookId, bookVersionId: version, requested, plans, preferences, forceReprocess, chapterFilter },
        rosterTokens: selected.reduce((sum, chapter) => sum + estimateRosterTokens(chapter.end_cp - chapter.start_cp, preferences), 0),
        dialogueTokens: plans.reduce((sum, plan) => sum + plan.estimate.total_tokens, 0),
      })
    } catch (reason) {
      if (controller.signal.aborted) return
      controller.abort()
      setDraft({ key, phase: 'error', message: reason instanceof Error ? reason.message : '批量 Token 估算失败' })
    }
  }

  const run = async () => {
    if (blocker || !bookVersionId || !profile) return
    setPreviousFinish(batchProgress.finishedAt)
    // Storage events from another tab can arrive after this click.
    const latest = getGeneralSettings()
    if (getProcessingPreferences() !== stored || latest.allowOverwriteManualCharacters !== settings.allowOverwriteManualCharacters
      || JSON.stringify(normalizeChapterFilter(latest)) !== JSON.stringify(chapterFilter)) {
      setDraft({ key, phase: 'error', message: '处理配置已改变，请使用当前配置重新估算。' })
      return
    }
    if (!ready) return calculateEstimate(bookVersionId)
    const { work } = ready
    setDraft({ key, phase: 'adding' })
    try {
      await enqueueWork({ bookId: work.bookId, versionId: work.bookVersionId,
        title: `批量处理：${chapterLabel(work.requested[0])} → ${chapterLabel(work.requested.at(-1)!)}`,
        keys: work.plans.flatMap(plan => [`roster:${plan.chapter.id}`, ...(plan.estimate.windows ?? [])
          .map(window => `dialogue:${plan.chapter.id}:${String(window.window_id)}`)]),
        payload: { type: 'batch', work } })
      setDraft({ key, phase: 'queued' })
    } catch (reason) {
      setDraft({ key, phase: 'error', message: reason instanceof Error ? reason.message : '添加任务失败' })
    }
  }

  const chapterOptions = chapters.map(chapter => <option key={chapter.id} value={chapter.id}>{chapterLabel(chapter)}</option>)
  return (
    <section className="card ndr-step-card" data-testid="batch-processor">
      <div className="ndr-step-heading">
        <span className="ndr-step-badge" aria-hidden="true">2</span>
        <div>
          <h3>批量处理配置</h3>
          <p className="hint">逐章确认人物、处理对白。估算不调用模型，确认入队后可能产生费用。</p>
        </div>
      </div>
      <div className="ndr-range-grid ndr-batch-config-grid">
        <label>
          开始章节
          <select value={firstId} onChange={event => setStartId(event.target.value)} disabled={adding} data-testid="batch-start">
            {chapterOptions}
          </select>
        </label>
        <label>
          结束章节
          <select value={lastId} onChange={event => setEndId(event.target.value)} disabled={adding} data-testid="batch-end">
            {chapterOptions}
          </select>
        </label>
      </div>
      {requested.length > 0 && <p className="hint" data-testid="batch-scope">
        已选 {requested.length} 章 · <strong>待处理 {selected.length} 章</strong>
        {filtered > 0 && ` · 名单跳过 ${filtered} 章`}
        {processed > 0 && ` · ${forceReprocess ? '其中重做' : '已处理跳过'} ${processed} 章`}
      </p>}
      <details className="ndr-batch-advanced">
        <summary>处理选项 · 复核 {maxRecheckRounds} 次 · 并发 {concurrency} · {tokenLimit === null ? '不限 Token' : `${tokenLimit.toLocaleString()} Token 上限`}</summary>
        <div className="ndr-range-grid ndr-batch-config-grid">
          <label>
            每个窗口最多复核次数
            <input type="number" min={0} value={maxRecheckRounds} onChange={event => setPreferences({ maxRecheckRounds: nonNegativeInteger(event.target.value) })} disabled={adding} data-testid="batch-max-rechecks" />
            <span className="hint">0 关闭。每轮复核全部对白，保留人工锁定结果，可能拆分多次模型调用。</span>
          </label>
          <FormatRetrySetting value={maxFormatRetries} disabled={adding}
            onChange={value => setPreferences({ maxFormatRetries: value })} testId="batch-format-retries" />
          <label>
            本次 Token 使用上限
            <input type="number" min={1} value={tokenLimit ?? ''} onChange={event => setPreferences({ tokenLimit: positiveIntegerOrNull(event.target.value) })} disabled={adding} data-testid="batch-token-limit" />
            <span className="hint">留空表示不限制。</span>
          </label>
          <label>
            最大并发任务数
            <input type="number" min={1} max={16} value={concurrency} onChange={event => setPreferences({ concurrency: Math.min(16, Math.max(1, Number(event.target.value) || 1)) })} disabled={adding} data-testid="batch-concurrency" />
            <span className="hint">人物和对白共享并发数，设为 1 时依次处理。</span>
          </label>
        </div>
        <label className="ndr-radio-row">
          <input type="checkbox" checked={forceReprocess} disabled={adding}
            onChange={event => setForceReprocess(event.target.checked)} data-testid="batch-force-reprocess" />
          强制重做已处理章节（重新调用模型，可能产生费用）
        </label>
      </details>
      {chapterFilter.chapterFilterEnabled && <p className="hint">强制重做也会跳过名单中的章节。<a className="ndr-button" href="/settings/general#chapter-filter-settings">调整过滤名单</a></p>}
      {ready && <div className="ndr-estimate" data-testid="batch-estimate" role="status">
        <strong>整批预计 {estimatedTokens.toLocaleString()} Tokens</strong>
        <span className="hint"> · 人物预留 {ready.rosterTokens.toLocaleString()} · 对白估算 {ready.dialogueTokens.toLocaleString()}</span>
        {!empty && <p className="hint">
          {forceReprocess && processed > 0 && '已包含已处理章节的重做费用估算。'}
          人物资料、复核、重试和推理可能增加实际用量。
          {tokenLimit !== null && estimatedTokens > tokenLimit && '预计会超过当前上限，系统只会在剩余额度允许时派发新任务。'}
        </p>}
      </div>}
      <div className="ndr-form-actions">
        <button type="button" className={ready && !empty ? 'ndr-primary' : undefined} title={blocker || undefined} disabled={!!blocker} onClick={() => void run()} data-testid="batch-run">
          {adding ? '正在入队…' : estimating ? '正在估算…' : !ready ? '预估 Token' : empty ? '没有待处理章节' : '确认并开始批量处理'}
        </button>
      </div>
      {blocker && <p className="hint" role="status" data-testid={empty && !progress ? 'batch-progress' : undefined}>{blocker}</p>}
      {progress && <p className={failed ? 'status-error' : 'hint'} role={failed ? 'alert' : 'status'} data-testid={failed ? 'batch-error' : undefined}>
        <span data-testid="batch-progress">{progress}</span> {failed && <Link className="ndr-button" to="/tasks">查看任务队列</Link>}
      </p>}
      {current?.phase === 'error' && <p className="status-error" role="alert" data-testid="batch-error">{current.message}</p>}
    </section>
  )
}
