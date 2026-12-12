import { fetchChapters, fetchProcessingStatus } from '../api/books'
import { estimateRange, dialogueStrategyDisabledReason } from '../api/jobs'
import type { ProcessingPreferences } from './preferences'
import { estimateRosterTokens } from './preferences'
import { mapWithConcurrency } from './concurrency'
import { announceAutomatic } from './taskActivity'
import { getGeneralSettings } from '../settings/preferences'
import { chapterFilterReason, normalizeChapterFilter } from './chapterFilter'
import {
  automaticChapterFilter, appendAutomaticProcessing, automaticAllowance, refreshAutomaticAllowance,
  canAppendAutomaticProcessing, hasBatchWork, hasUnresolvedChapterResult, isBatchRunning,
  stopAutomaticBatches, runBatchProcessing,
} from './batchWorkflow'

interface AutoSession { versionId?: string; spent: number; attempted: Set<string>; blocked: boolean; message: string; checked: string; revision: number }
const sessions = new Map<string, AutoSession>()
const planningBooks = new Map<string, symbol>()
let activeBook: string | null = null
function sessionFor(bookId: string, versionId?: string) {
  const previous = sessions.get(bookId)
  if (!previous || versionId && previous.versionId !== versionId) {
    if (previous) previous.revision += 1
    sessions.set(bookId, { versionId, spent: 0, attempted: new Set(), blocked: false, message: '', checked: '', revision: 0 })
  }
  return sessions.get(bookId)!
}
export function autoMessage(bookId: string) { return sessionFor(bookId).message }
export function autoBusy(bookId: string) { return activeBook === bookId || isBatchRunning(bookId) }
export function notifyManualChapterStatus(bookId: string, versionId: string, chapterId: string, processed: boolean) {
  const session = sessionFor(bookId, versionId)
  const key = `${versionId}:${chapterId}`
  if (processed) session.attempted.add(key)
  else session.attempted.delete(key)
  session.checked = ''
  session.revision += 1
}
export function resetAutomaticProcessing(bookId: string) {
  if (autoBusy(bookId) || refreshAutomaticAllowance(bookId) === false) return false
  sessions.delete(bookId)
  return true
}
export function stopAutomaticProcessing() {
  const pending = new Set(planningBooks.keys())
  if (activeBook) pending.add(activeBook)
  for (const bookId of pending) {
    const session = sessionFor(bookId)
    session.blocked = true
    session.revision += 1
    session.message = '自动处理已停止，已发送的请求会完成后退出。'
    if (!isBatchRunning(bookId)) announceAutomatic(bookId, 'stopped')
  }
  stopAutomaticBatches()
}

/** Called only by an explicitly enabled reader; no retries of failed paid calls. */
export async function scheduleAutomaticProcessing(bookId: string, bookVersionId: string, chapterId: string,
  lookAhead: number, preferences: ProcessingPreferences, onFinished: () => void = () => undefined, signal?: AbortSignal) {
  const session = sessionFor(bookId, bookVersionId)
  let allowance
  try { allowance = automaticAllowance(bookId, bookVersionId) }
  catch (error) {
    const message = error instanceof Error ? error.message : '读取自动任务记录失败，请先检查任务队列。'
    if (!signal?.aborted && session.message !== message) announceAutomatic(bookId, 'failed')
    session.message = message
    return
  }
  session.spent = allowance?.spent ?? session.spent
  const strategyReason = dialogueStrategyDisabledReason(preferences.dialogueStrategy, preferences.maxRecheckRounds)
  if (strategyReason) {
    if (!signal?.aborted && session.message !== strategyReason) announceAutomatic(bookId, 'failed')
    session.message = strategyReason
    return
  }
  const appending = canAppendAutomaticProcessing(bookId, bookVersionId)
  if (planningBooks.has(bookId) || (activeBook && !appending) || (hasBatchWork() && !appending)
    || session.blocked || !preferences.profileId) return
  if (signal?.aborted) return
  if (!appending && allowance?.blocked) {
    session.message = '上次自动处理未完成。可在目录中重试失败章节，已完成的结果会保留。'
    return
  }
  if (preferences.tokenLimit !== null && allowance?.unknownRuns) {
    session.message = '上次模型调用的用量未知，无法可靠继续原额度。请先核实任务详情和费用。'
    return
  }
  const revision = session.revision
  const stale = () => signal?.aborted || session.blocked || revision !== session.revision
  const chapterFilter = automaticChapterFilter(bookId) ?? normalizeChapterFilter(getGeneralSettings())
  const filterSignature = JSON.stringify(chapterFilter)
  const signature = JSON.stringify([bookVersionId, chapterId, lookAhead, preferences, revision, chapterFilter])
  if (session.checked === signature) return
  const planningToken = Symbol('automatic-estimate')
  planningBooks.set(bookId, planningToken)
  const releasePlanning = () => { if (planningBooks.get(bookId) === planningToken) planningBooks.delete(bookId) }
  const ownsActiveBook = !appending
  if (ownsActiveBook) activeBook = bookId
  try {
    if (!appending) {
      const status = await fetchProcessingStatus(bookId)
      if (stale()) return
      if (status.active_jobs > 0) { session.message = '等待当前任务结束后自动处理。'; return }
    }
    if (preferences.tokenLimit !== null && session.spent >= preferences.tokenLimit) {
      announceAutomatic(bookId, 'budget')
      session.blocked = true; session.message = '自动处理额度已用完，请调整或刷新额度后重试。'; return
    }
    const chapters = await fetchChapters(bookId)
    if (stale()) return
    const index = chapters.findIndex(chapter => chapter.id === chapterId)
    if (index < 0) return
    const requested = chapters.slice(index, index + Math.max(0, Math.min(100, lookAhead)) + 1)
    const selected = requested.filter(chapter => {
      if (chapterFilterReason(chapter, chapterFilter)) return false
      if (allowance?.held.includes(chapter.id)) {
        session.message = '已跳过上次停止的章节。需要补做时，请在任务队列中重试。'
        return false
      }
      if (chapter.dialogue_processed || session.attempted.has(`${bookVersionId}:${chapter.id}`)) return false
      if (allowance?.unresolved?.includes(chapter.id) || hasUnresolvedChapterResult(bookId, bookVersionId, chapter.id)) {
        session.message = '本章请求结果尚不明确，未自动重发。可在目录或任务队列中重试，可能重复计费。'
        return false
      }
      return true
    })
    if (selected.length === 0) {
      const filtered = requested.filter(chapter => chapterFilterReason(chapter, chapterFilter)).length
      if (filtered) session.message = `按过滤名单自动跳过处理 ${filtered} 章。`
      session.checked = signature; return
    }
    session.message = '正在估算当前章与后续章节（不消耗模型额度）…'
    const plans = await mapWithConcurrency(selected, 4, async chapter => {
      const estimate = await estimateRange(bookId, { bookVersionId,
        range: { chapterId: chapter.id, startCp: chapter.start_cp, endCp: chapter.end_cp, dialogueStrategy: preferences.dialogueStrategy },
        readingMode: 'reread', budget: { maxInputTokens: null, maxOutputTokens: null, maxRecheckRounds: preferences.maxRecheckRounds } })
      if (chapter.processing_status_override === false) return { chapter, estimate }
      const all = estimate.windows ?? []
      const windows = all.filter(window => window.processing_status !== 'completed')
      const completedWindows = all.length - windows.length
      if (!completedWindows) return { chapter, estimate, reuseRoster: allowance?.confirmed?.includes(chapter.id) }
      return { chapter, reuseRoster: true, totalWindows: all.length, completedWindows,
        estimate: { ...estimate, windows, total_tokens: windows.reduce((n, w) => n + (Number(w.estimated_tokens) || 0), 0) } }
    })
    if (stale()) return
    if (filterSignature !== JSON.stringify(automaticChapterFilter(bookId) ?? normalizeChapterFilter(getGeneralSettings()))) return
    if (canAppendAutomaticProcessing(bookId, bookVersionId)) {
      let added = 0
      for (const plan of plans) {
        if (appendAutomaticProcessing(bookId, bookVersionId, [plan])) {
          added += 1
          session.attempted.add(`${bookVersionId}:${plan.chapter.id}`)
        }
      }
      if (added === plans.length) session.checked = signature
      if (added) session.message = `已根据当前阅读位置追加 ${added} 章，等待空闲位置处理。`
      return
    }
    // An append estimate belongs to its original pool and must never become a new batch.
    if (appending || hasBatchWork() || (activeBook && activeBook !== bookId)) return
    if ((await fetchProcessingStatus(bookId)).active_jobs > 0) return
    if (stale()) return
    const history = JSON.stringify(allowance)
    const canStart = () => !stale() && !hasBatchWork() && activeBook === bookId
      && history === JSON.stringify(automaticAllowance(bookId, bookVersionId))
      && filterSignature === JSON.stringify(normalizeChapterFilter(getGeneralSettings()))
    if (!canStart()) return
    const estimated = plans.reduce((sum, plan) => sum + plan.estimate.total_tokens + (plan.reuseRoster ? 0 : estimateRosterTokens(plan.chapter.end_cp - plan.chapter.start_cp, preferences)), 0)
    session.message = `自动处理 ${selected.length} 章，预计约 ${estimated.toLocaleString()} Tokens。`
    await runBatchProcessing({ bookId, bookVersionId, requested, plans, preferences, expandable: true, chapterFilter,
      canStart,
      onPoolReady: () => {
        selected.forEach(chapter => session.attempted.add(`${bookVersionId}:${chapter.id}`))
        session.checked = signature
        releasePlanning()
      },
      initialSpent: session.spent, initialTotalSpent: allowance?.totalSpent, initialUnknownRuns: allowance?.unknownRuns, onUsage: spent => { session.spent = spent },
      onError: message => {
        session.blocked = Boolean(message)
        if (message) session.message = message
      },
      onProgress: message => { session.message = message }, onFinished })
  } catch (reason) {
    if (stale()) return
    session.blocked = true
    session.message = reason instanceof Error ? reason.message : '自动处理失败，请重试。'
    announceAutomatic(bookId, 'failed', chapterId)
  } finally {
    releasePlanning()
    if (ownsActiveBook) activeBook = null
  }
}
