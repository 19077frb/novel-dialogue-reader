import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link, useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom'
import { ProcessingFlow, type ProcessingStep } from '../components/ProcessingFlow'
import { BookNavigation } from '../components/BookNavigation'
import { CollapsibleBlock } from '../components/CollapsibleBlock'
import { ListPagination, useListPagination } from '../components/ListPagination'

import { annotationKeys, fetchAnnotations } from '../api/annotations'
import {
  completeChapterProcessing,
  fetchContent,
  fetchQuotes,
  queryKeys,
} from '../api/books'
import {
  estimateRange,
  dialogueStrategyDisabledReason,
  freshIdempotencyKey,
  fetchUsage,
  fetchRecentJobs,
  jobKeys,
  type BudgetInput,
} from '../api/jobs'
import { fetchProfiles, profileKeys } from '../api/profiles'
import type { AnnotationItemOut, JobDetailOut } from '../api/types'
import { BudgetForm } from '../components/BudgetForm'
import { OperationTimer, useRequestClock } from '../components/OperationTimer'
import { BatchProcessor, reconcileCompletedChapter, useBatchProgress } from '../components/BatchProcessor'
import { CharacterRosterPanel } from '../components/CharacterRosterPanel'
import type { CandidateRange } from '../components/DocumentRenderer'
import { DocumentRenderer } from '../components/DocumentRenderer'
import { EstimateSummary } from '../components/EstimateSummary'
import { ExportDialog } from '../components/ExportDialog'
import { JobPanel } from '../components/JobPanel'
import { RangePicker, type RangeValue } from '../components/RangePicker'
import { ReadErrorNotice } from '../components/ReadErrorNotice'
import { SpeakerLegend } from '../components/SpeakerLegend'
import { UsageSummary } from '../components/UsageSummary'
import { WindowPicker, windowSelection } from '../components/WindowPicker'
import { TERMINAL_JOB_STATES } from '../processing/jobCompletion'
import { useSingleWorkflow } from '../processing/singleWorkflow'
import { enqueueWork, useAdmissions, occupiedAdmissionKeys } from '../processing/workQueue'
import type { SingleWorkflow } from '../processing/singleWorkflow'
import { inferenceOptions, useProcessingPreferences } from '../processing/preferences'
import { ThinkingSettings } from '../components/ThinkingSettings'
import { DialogueStrategySettings } from '../components/DialogueStrategySettings'
import { RosterRepairSettings } from '../components/RosterRepairSettings'
import { getGeneralSettings, useGeneralSettings } from '../settings/preferences'
import { chapterFilterReason } from '../processing/chapterFilter'
import { useBook, useBookChapters } from '../hooks/useBookQueries'

interface SingleWindowTask {
  windowId: string
  ordinal: string
  job: JobDetailOut | null
  error: string | null
}

const SINGLE_TASK_LABELS: Record<string, string> = {
  QUEUED: '排队中', RUNNING: '处理中', PAUSING: '正在停止', PAUSED: '已停止',
  COMPLETED: '已完成', FAILED: '失败', BUDGET_EXHAUSTED: '额度耗尽',
  PARTIAL: '部分完成', NEEDS_RECONCILIATION: '需要确认调用结果',
}

// 处理只生成一套完整标注；初读/重读仅由阅读页在展示投影时切换。
const PROCESSING_READING_MODE = 'reread' as const

/**
 * 预览页：范围选择 → 本地估算 → 小范围试运行 → 任务面板 → 原文/标注对比。
 *
 * - 预览与正式处理调用**同一套** `POST /api/jobs`（`mode: preview | process`），
 *   结果直接写进同一份标注投影，没有第二套临时识别存储。
 * - 原文/标注切换、图例点击都只改前端渲染，不发起任何模型调用。
 * - 任务面板显示后端的真实 `calls` / `cached_windows`，不伪造成功结果。
 */
export default function PreviewPage() {
  const { bookId } = useParams<{ bookId: string }>()
  const [searchParams] = useSearchParams()
  const requestedChapterId = searchParams.get('chapterId')
  const queryClient = useQueryClient()
  const location = useLocation()
  const navigate = useNavigate()
  const documentRef = useRef<HTMLDivElement>(null)
  const initializedRef = useRef<string | null>(null)
  const locatedHashRef = useRef<string | null>(null)

  const [range, setRange] = useState<RangeValue>({ chapterId: null, startCp: 0, endCp: null })
  const processingMode = searchParams.get('processingMode') === 'batch'
    || location.hash.startsWith('#processing-batch') ? 'batch' : 'single'
  const selectProcessingMode = (mode: 'single' | 'batch') => {
    const nextParams = new URLSearchParams(location.search)
    if (mode === 'batch') nextParams.set('processingMode', 'batch')
    else nextParams.delete('processingMode')
    navigate({ pathname: location.pathname, search: nextParams.toString(), hash: '#processing-configuration' })
  }
  const [preferences, setPreferences] = useProcessingPreferences()
  const [settings] = useGeneralSettings()
  const { concurrency, profileId } = preferences
  const options = inferenceOptions(preferences)
  const budget = useMemo<BudgetInput>(() => ({
    maxInputTokens: preferences.tokenLimit, maxOutputTokens: preferences.maxOutputTokens,
    maxRecheckRounds: preferences.maxRecheckRounds,
    maxFormatRetries: preferences.maxFormatRetries,
  }), [preferences.tokenLimit, preferences.maxOutputTokens, preferences.maxRecheckRounds, preferences.maxFormatRetries])
  const setBudget = (value: BudgetInput) => setPreferences({
    tokenLimit: value.maxInputTokens, maxOutputTokens: value.maxOutputTokens,
    maxRecheckRounds: value.maxRecheckRounds,
    maxFormatRetries: value.maxFormatRetries ?? 1,
  })
  const setConcurrency = (value: number) => setPreferences({ concurrency: value })
  const setProfileId = useCallback((value: string) => setPreferences({ profileId: value }), [setPreferences])
  const [viewMode, setViewMode] = useState<'annotated' | 'original'>('annotated')
  const [selectedWindowIds, setSelectedWindowIds] = useState<string[]>([])
  const selectionKeyRef = useRef('')
  const selectionTouchedRef = useRef(false)
  const [jobId, setJobId] = useState<string | null>(null)
  const manuallySelectedJobRef = useRef<string | null>(null)
  const taskDetailRef = useRef<HTMLElement | null>(null)
  const [detailRequest, setDetailRequest] = useState(0)
  const showTaskDetails = (id: string) => {
    manuallySelectedJobRef.current = id
    setJobId(id)
    goToStep('results')
    setDetailRequest(current => current + 1)
  }
  useEffect(() => {
    if (!detailRequest) return
    taskDetailRef.current?.scrollIntoView?.({ block: 'start', behavior: 'auto' })
    taskDetailRef.current?.focus({ preventScroll: true })
  }, [detailRequest])
  const [currentJob, setCurrentJob] = useState<JobDetailOut | null>(null)
  const [singleTasks, setSingleTasks] = useState<SingleWindowTask[]>([])
  const singlePagination = useListPagination(singleTasks.length, 20, `${bookId}:${singleTasks[0]?.windowId ?? ''}`)
  const [notice, setNotice] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [exportOpen, setExportOpen] = useState(false)
  const [confirmedRoster, setConfirmedRoster] = useState<{ key: string; confirmed: boolean } | null>(null)
  const batchProgress = useBatchProgress(bookId)
  const singleProgress = useSingleWorkflow(bookId)
  const admissions = useAdmissions()
  const restoredWindows = useRef(new Set<string>())

  const book = useBook(bookId)
  const chapters = useBookChapters(bookId)
  const profiles = useQuery({
    queryKey: profileKeys.profiles(),
    queryFn: ({ signal }) => fetchProfiles(signal),
  })
  const filterReasonFor = (filter = settings) => range.chapterId
    ? chapterFilterReason(chapters.data?.find(chapter => chapter.id === range.chapterId)?.title, filter)
    : filter.chapterFilterEnabled && filter.chapterFilterTerms.some(term => term.trim())
      ? '已启用章节过滤名单，请先选择一个章节再处理。' : null
  const filterReason = filterReasonFor()
  const rosterContext = JSON.stringify([bookId, book.data?.active_version_id, range.chapterId])
  const rosterConfirmed = confirmedRoster?.key === rosterContext && confirmedRoster.confirmed
  const stepAnchors: Record<ProcessingStep, string> = {
    config: 'processing-configuration', range: processingMode === 'batch' ? 'processing-batch' : 'processing-workflow',
    roster: 'processing-roster', run: 'processing-run',
    results: processingMode === 'batch' ? 'processing-batch-results' : 'processing-results',
  }
  const steps: { id: ProcessingStep; label: string }[] = [
    { id: 'config', label: '处理配置' },
    { id: 'range', label: processingMode === 'batch' ? '批量范围与执行' : '处理范围' },
    ...(processingMode === 'single' ? [
      ...(range.chapterId ? [{ id: 'roster' as const, label: '确认人物' }] : []),
      { id: 'run' as const, label: '对白处理' },
    ] : []),
    { id: 'results', label: '查看结果' },
  ]
  const hash = location.hash.slice(1)
  const requestedStep = (Object.keys(stepAnchors) as ProcessingStep[]).find(step => stepAnchors[step] === hash)
    ?? (['processing-results', 'processing-usage', 'processing-document', 'single-task-details'].includes(hash) ? 'results'
      : hash === 'processing-workflow' ? 'range' : 'config')
  const currentStep = steps.some(step => step.id === requestedStep) ? requestedStep
    : processingMode === 'batch' ? 'range' : 'run'
  const goToStep = (step: ProcessingStep) => {
    const nextParams = new URLSearchParams(location.search)
    if (processingMode === 'batch') nextParams.set('processingMode', 'batch')
    navigate({ pathname: location.pathname, search: nextParams.toString(), hash: `#${stepAnchors[step]}` })
  }
  useEffect(() => {
    if (hash === 'batch-task-list') {
      navigate('/tasks', { replace: true })
      return
    }
    if (!['processing-usage', 'processing-document', 'single-task-details'].includes(hash)) {
      locatedHashRef.current = null
      return
    }
    if (locatedHashRef.current === hash) return
    const target = document.getElementById(hash)
    if (!target) return
    locatedHashRef.current = hash
    target?.scrollIntoView?.({ block: 'nearest', behavior: 'auto' })
    target?.focus({ preventScroll: true })
  }, [location.hash, jobId, navigate])
  const recentJobs = useQuery({ queryKey: ['recent-single-jobs', bookId, book.data?.active_version_id, range.chapterId],
    queryFn: ({ signal }) => fetchRecentJobs({ bookId: bookId!, versionId: book.data!.active_version_id!,
      chapterId: range.chapterId ?? undefined, kind: 'INFERENCE' }, signal),
    enabled: Boolean(book.data?.active_version_id) && !singleProgress,
  })
  useEffect(() => {
    if (singleProgress || !recentJobs.data?.length) return
    const jobs = recentJobs.data
    const active = jobs.find(job => !TERMINAL_JOB_STATES.has(job.state)) ?? jobs[0]
    setCurrentJob(active)
    setJobId(active.id)
  }, [recentJobs.data, singleProgress])

  useEffect(() => {
    if (!singleProgress || singleProgress.versionId !== book.data?.active_version_id) return
    setSingleTasks(singleProgress.tasks)
    const job = singleProgress.tasks.find(task => task.job && !TERMINAL_JOB_STATES.has(task.job.state))?.job
      ?? singleProgress.tasks.filter(task => task.job).at(-1)?.job
    if (job) { setCurrentJob(job); if (!manuallySelectedJobRef.current) setJobId(job.id) }
    if (singleProgress.error) setError(singleProgress.error)
    const completed = singleProgress.tasks.filter(task => task.job?.state === 'COMPLETED' && !restoredWindows.current.has(task.job.id))
    if (completed.length) {
      completed.forEach(task => restoredWindows.current.add(task.job!.id))
      void queryClient.invalidateQueries({ queryKey: ['window-preview', bookId] })
      void queryClient.invalidateQueries({ queryKey: ['annotations'] })
      void queryClient.invalidateQueries({ queryKey: jobKeys.usage(bookId ?? '') })
    }
    if (!singleProgress.running && !singleProgress.error && singleProgress.completeChapter && singleProgress.chapterId) {
      reconcileCompletedChapter(bookId!, singleProgress.chapterId)
      void queryClient.invalidateQueries({ queryKey: queryKeys.chapters(bookId!) })
    }
  }, [singleProgress, book.data?.active_version_id, bookId, queryClient])

  // 阅读页传入当前章节；按本书目录验证，只在进入该链接时初始化，之后由用户控制。
  useEffect(() => {
    const key = JSON.stringify([bookId, requestedChapterId])
    if (initializedRef.current === key) return
    const list = chapters.data
    if (!list || list.length === 0) return
    const chapter = list.find((item) => item.id === requestedChapterId) ?? list[0]
    initializedRef.current = key
    setRange({ chapterId: chapter.id, startCp: chapter.start_cp, endCp: chapter.end_cp })
  }, [bookId, requestedChapterId, chapters.data])

  useEffect(() => {
    if (!profiles.data || profiles.data.some(profile => profile.id === profileId)) return
    setProfileId(profiles.data[0]?.id ?? '')
  }, [profiles.data, profileId, setProfileId])

  const canonicalLengthCp = book.data?.active_version?.canonical_length_cp ?? 0
  const returnChapterId = chapters.data?.some((chapter) => chapter.id === requestedChapterId)
    ? requestedChapterId : range.chapterId
  const resolvedEnd = range.endCp ?? canonicalLengthCp
  const rangeValid = Number.isInteger(range.startCp) && Number.isInteger(resolvedEnd)
    && range.startCp >= 0 && resolvedEnd > range.startCp && resolvedEnd <= canonicalLengthCp
  const invalidRange = rangeValid ? undefined : canonicalLengthCp
    ? `请在 0 到 ${canonicalLengthCp} 之间填写整数，结束位置要大于起始位置。`
    : book.isPending ? '正在读取书籍…' : '当前没有可处理的正文，请检查书籍与目录。'
  const selectedChapter = chapters.data?.find(chapter => chapter.id === range.chapterId)
  const availableProfiles = profiles.isSuccess ? profiles.data : undefined
  const profile = availableProfiles?.find(item => item.id === profileId)
  const profileReason = profiles.isPending ? '正在读取模型配置'
    : !availableProfiles ? '请在处理配置中重新读取模型列表'
    : !profile ? '请在处理配置中选择模型配置' : null
  const quoteChapter = range.chapterId ?? chapters.data?.find(
    chapter => chapter.start_cp <= range.startCp && chapter.end_cp >= resolvedEnd,
  )?.id ?? null

  const content = useQuery({
    queryKey: [...queryKeys.content(bookId ?? '', range.chapterId, 'preview'), range.startCp, resolvedEnd],
    queryFn: ({ signal }) =>
      fetchContent(
        bookId as string,
        range.chapterId ? { chapterId: range.chapterId, limit: 500 }
          : { startCp: range.startCp, endCp: resolvedEnd, limit: 500 },
        signal,
      ),
    enabled: Boolean(bookId) && rangeValid,
  })
  const quotes = useQuery({
    queryKey: queryKeys.quotes(bookId ?? '', quoteChapter),
    queryFn: ({ signal }) => fetchQuotes(bookId as string, { chapterId: quoteChapter, limit: 500 }, signal),
    enabled: Boolean(bookId) && rangeValid,
  })
  const annotations = useQuery({
    queryKey: annotationKeys.range(
      bookId ?? '',
      range.startCp,
      resolvedEnd,
      PROCESSING_READING_MODE,
      null,
    ),
    queryFn: ({ signal }) =>
      fetchAnnotations(
        bookId as string,
        {
          startCp: range.startCp,
          endCp: resolvedEnd,
          readingMode: PROCESSING_READING_MODE,
          visibleHorizonCp: null,
        },
        signal,
      ),
    enabled: Boolean(bookId) && rangeValid,
  })
  const usage = useQuery({
    queryKey: jobKeys.usage(bookId ?? ''),
    queryFn: ({ signal }) => fetchUsage(bookId as string, signal),
    enabled: Boolean(bookId),
  })

  const nodes = content.data?.nodes ?? []
  const candidates = useMemo<CandidateRange[]>(
    () =>
      (quotes.data?.items ?? [])
        .filter(quote => quote.start_cp >= range.startCp && quote.end_cp <= resolvedEnd)
        .map((quote) => ({
          quoteId: quote.quote_id,
          startCp: quote.start_cp,
          endCp: quote.end_cp,
          nestingDepth: quote.nesting_depth,
        })),
    [quotes.data, range.startCp, resolvedEnd],
  )
  const items = annotations.data?.items ?? []
  const visibleItems = useMemo<AnnotationItemOut[]>(
    () => (viewMode === 'annotated' ? items : []),
    [items, viewMode],
  )

  const estimateQuery = useQuery({
    queryKey: ['window-preview', bookId, book.data?.active_version_id, range, resolvedEnd, budget, preferences.dialogueStrategy],
    queryFn: ({ signal }) =>
      estimateRange(bookId as string, {
        bookVersionId: book.data?.active_version_id ?? null,
        range: { chapterId: range.chapterId, startCp: range.startCp, endCp: resolvedEnd, dialogueStrategy: preferences.dialogueStrategy },
        readingMode: PROCESSING_READING_MODE,
        visibleHorizonCp: null,
        budget,
      }, signal),
    enabled: Boolean(bookId) && rangeValid && range.chapterId !== null
      && processingMode === 'single'
      && !dialogueStrategyDisabledReason(preferences.dialogueStrategy, budget.maxRecheckRounds),
    staleTime: Infinity,
    refetchOnWindowFocus: false,
    retry: false,
  })
  const estimate = rangeValid ? estimateQuery.data ?? null : null
  const { items: plannedWindows, tokens, targets } = windowSelection(
    range.chapterId ? estimate?.windows ?? [] : [], selectedWindowIds,
  )
  const estimateClock = useRequestClock(estimateQuery.isFetching)
  useEffect(() => {
    if (!estimate) return
    const ids = (estimate.windows ?? []).map((window) => String(window.window_id))
    const key = JSON.stringify([bookId, estimate.book_version_id, range.chapterId, range.startCp, resolvedEnd, ids])
    if (key === selectionKeyRef.current && selectionTouchedRef.current) return
    if (key !== selectionKeyRef.current) selectionTouchedRef.current = false
    selectionKeyRef.current = key
    setSelectedWindowIds((estimate.windows ?? []).filter(window => window.processing_status !== 'completed').map(window => String(window.window_id)))
  }, [estimate, bookId, range.chapterId, range.startCp, resolvedEnd])

  const jobMutation = useMutation({
    mutationFn: async (mode: 'preview' | 'process') => {
      if (invalidRange) throw new Error(invalidRange)
      if (profileReason) throw new Error(profileReason)
      const skipReason = filterReasonFor(getGeneralSettings())
      if (skipReason) throw new Error(skipReason)
      const reason = dialogueStrategyDisabledReason(preferences.dialogueStrategy, budget.maxRecheckRounds)
      if (reason) throw new Error(reason)
      manuallySelectedJobRef.current = null
      setDetailRequest(0)
      const versionId = book.data?.active_version_id ?? null
      if (range.chapterId && (!estimate || estimateQuery.isFetching || estimateQuery.isError || selectedWindowIds.length === 0)) {
        throw new Error('请等待窗口预览完成并选择至少一个窗口')
      }
      if (range.chapterId && plannedWindows.length === 0) {
        throw new Error('没有选中当前章节的有效窗口，不能开始处理')
      }
      const totalEstimated = plannedWindows.reduce((total, window) => total + Math.max(1, Number(window.estimated_tokens) || 1), 0)
      const allocate = (limit: number | null, estimated: number) =>
        limit === null ? null : Math.max(1, Math.floor(limit * estimated / totalEstimated))
      const selected = plannedWindows.length ? plannedWindows : [{ window_id: 'range', ordinal: 1, estimated_tokens: 1 }]
      const work: SingleWorkflow = {
        bookId: bookId!, versionId: versionId!, chapterId: range.chapterId,
        startCp: range.startCp, endCp: resolvedEnd, mode, concurrency, running: true, error: null,
        clearManualStatus: mode === 'process' && selectedChapter?.processing_status_override != null,
        completeChapter: mode === 'process' && Boolean(range.chapterId) && (estimate?.windows ?? []).every(
          window => window.processing_status === 'completed' || selectedWindowIds.includes(String(window.window_id))),
        tasks: selected.map(window => ({
          windowId: String(window.window_id), ordinal: String(window.ordinal), job: null, error: null,
          input: {
            bookId: bookId!, mode, bookVersionId: versionId,
            range: { chapterId: range.chapterId, startCp: range.startCp, endCp: resolvedEnd, dialogueStrategy: preferences.dialogueStrategy },
            selectedWindowIds: plannedWindows.length ? [String(window.window_id)] : null,
            profileId: profileId || null, inferenceOptions: options, readingMode: PROCESSING_READING_MODE,
            visibleHorizonCp: null, runNow: true,
            budget: plannedWindows.length ? { ...budget,
              maxInputTokens: allocate(budget.maxInputTokens, Math.max(1, Number(window.estimated_tokens) || 1)),
              maxOutputTokens: allocate(budget.maxOutputTokens, Math.max(1, Number(window.estimated_tokens) || 1)) } : budget,
            idempotencyKey: freshIdempotencyKey(`${mode}:${bookId}:window`, JSON.stringify({ versionId, range, profileId, budget, windowId: window.window_id })),
          },
        })),
      }
      setError(null)
      setNotice(null)
      await enqueueWork({ bookId: work.bookId, versionId: work.versionId,
        bookTitle: book.data?.title,
        title: `单章处理：${selectedChapter?.title ?? '自定义范围'}`,
        keys: work.tasks.map(task => `dialogue:${work.chapterId}:${task.windowId}`),
        payload: { type: 'single', work } })
    },
    onSuccess: () => {
      setError(null)
      setNotice('已添加到任务队列，可继续选择其他章节或窗口。')
      goToStep('results')
    },
    onError: (err: unknown) => setError(err instanceof Error ? err.message : '创建任务失败'),
  })

  const syncCompletion = useMutation({
    mutationFn: async () => {
      if (!bookId || !range.chapterId || !book.data?.active_version_id) throw new Error('请先选择章节')
      await completeChapterProcessing(bookId, range.chapterId, book.data.active_version_id)
      reconcileCompletedChapter(bookId, range.chapterId)
      await queryClient.invalidateQueries({ queryKey: queryKeys.chapters(bookId) })
    },
    onSuccess: () => { setError(null); setNotice('章节完成状态已同步，未调用模型。') },
    onError: (reason: unknown) => setError(reason instanceof Error ? reason.message : '状态同步失败'),
  })

  const handleJobUpdate = useCallback(
    (job: JobDetailOut) => {
      setCurrentJob(job)
      setSingleTasks((tasks) => tasks.map((task) => task.job?.id === job.id ? { ...task, job } : task))
      if (!TERMINAL_JOB_STATES.has(job.state)) {
        return
      }
      setNotice(
        job.state === 'COMPLETED'
          ? '任务完成：阅读标注已保存，返回阅读即可查看结果。'
          : `任务结束于 ${SINGLE_TASK_LABELS[job.state] ?? job.state}，请在任务面板查看原因。`,
      )
      // 失效**整族**投影查询：阅读页用的是「初读 horizon = 本章末端」的另一个键，
      // 只失效 horizon=null 那一个会让阅读页继续用旧（可能是空）的结果。
      void queryClient.invalidateQueries({ queryKey: ['annotations'] })
      void queryClient.invalidateQueries({ queryKey: jobKeys.usage(bookId ?? '') })
    },
    [bookId, queryClient],
  )

  const focusQuote = useCallback((quoteId: string | null | undefined) => {
    if (!quoteId) return
    const container = documentRef.current
    const target = container?.querySelector(`[data-quote-id="${quoteId}"]`)
    target?.scrollIntoView({ block: 'center', behavior: 'smooth' })
  }, [])

  const handleRosterConfirmedChange = useCallback((confirmed: boolean) => {
    setConfirmedRoster({ key: rosterContext, confirmed })
  }, [rosterContext])

  // 本章人物是逐句归属的前置：只有选中单一章节时才要求先确认名单与主人公；
  // 整本或自定义码点范围没有“本章”，后端也不会注入章节人物名单。
  const rosterRequired = range.chapterId !== null
  const runBlockers: string[] = []
  const selectedKeys = selectedWindowIds.map(id => `dialogue:${range.chapterId}:${id}`)
  if (admissions.some(item => item.bookId === bookId && item.versionId === book.data?.active_version_id
    && ['queued', 'running'].includes(item.phase) && occupiedAdmissionKeys(item).some(key => selectedKeys.includes(key)))) {
    runBlockers.push('所选窗口已有任务在任务队列中等待执行或正在执行，请选择其他窗口或前往任务队列查看')
  }
  if (filterReason) runBlockers.push(filterReason)
  const strategyReason = dialogueStrategyDisabledReason(preferences.dialogueStrategy, budget.maxRecheckRounds)
  if (strategyReason) runBlockers.push(strategyReason)
  if (!singleProgress && recentJobs.isPending) runBlockers.push('正在读取已有任务')
  if (recentJobs.isError) runBlockers.push('已有任务读取失败，请重新读取后再处理')
  if (invalidRange) runBlockers.push(invalidRange)
  if (profileReason) runBlockers.push(profileReason)
  if (rosterRequired && !rosterConfirmed) runBlockers.push('请先在确认人物步骤保存本章名单')
  if (range.chapterId && (!estimate || estimateQuery.isFetching || estimateQuery.isError)) {
    runBlockers.push(estimateQuery.isError ? '请重新估算窗口，或返回处理范围查看错误' : '正在读取窗口预览')
  } else if (range.chapterId && !plannedWindows.length) {
    runBlockers.push(estimate?.windows?.length ? '请在处理范围中勾选窗口' : '本章没有可处理的窗口，请换一章')
  }
  if (jobMutation.isPending) runBlockers.unshift('正在添加任务，请等待提交完成')
  const runDisabled = runBlockers.length > 0
  const selection = (
    <div className="ndr-run-selection" aria-live="polite">
      <div>
        <strong>{selectedChapter?.title ?? (range.startCp === 0 && resolvedEnd === canonicalLengthCp ? '整本书' : '自定义范围')}</strong>
        <span>{profile ? `${profile.name} · ${profile.model}` : profileReason}</span>
      </div>
      <div>
        <strong>{range.chapterId
          ? `已选 ${plannedWindows.length}/${estimate?.window_count ?? '…'} 个窗口 · ${targets} 句对白`
          : `字符位置 ${range.startCp} – ${resolvedEnd}`}</strong>
        <span>{estimateQuery.isFetching ? '正在估算…' : estimateQuery.isError ? '估算失败'
          : estimate ? `对白约 ${(range.chapterId ? tokens : estimate.total_tokens).toLocaleString()} Tokens` : '尚未估算'}</span>
      </div>
    </div>
  )
  const selectedTask = singleTasks.find(task => task.job?.id === jobId)
  const usagePanel = (
    <section className="card ndr-preview-usage" id="processing-usage" tabIndex={-1} data-testid="preview-usage">
      <h2>用量</h2>
      {usage.isPending && <p className="hint">正在读取用量…</p>}
      {usage.isError && <ReadErrorNotice label="用量读取失败" error={usage.error}
        retrying={usage.isFetching} onRetry={() => void usage.refetch()} />}
      {usage.data && <UsageSummary usage={usage.data} currentJob={currentJob} expandDetails={hash === 'processing-usage'} />}
    </section>
  )

  if (!bookId) return <p className="status-error">缺少书籍 ID。</p>

  return (
    <div className="ndr-page ndr-preview">
      <header className="ndr-reader-header card ndr-page-header">
        <div>
          <h2>预览与按章处理：{book.data?.title ?? '载入中…'}</h2>
          <p className="hint">
            选择范围、确认人物，再处理对白。
          </p>
        </div>
        <BookNavigation bookId={bookId} currentPage="preview" chapterId={returnChapterId}>
          <button type="button" onClick={() => setExportOpen(true)} data-testid="open-export">
            导出
          </button>
        </BookNavigation>
      </header>

      {book.isError && (
        <ReadErrorNotice
          label="书籍读取失败"
          error={book.error}
          retrying={book.isFetching}
          onRetry={() => void book.refetch()}
        />
      )}
      {chapters.isError && (
        <ReadErrorNotice
          label="目录读取失败"
          error={chapters.error}
          retrying={chapters.isFetching}
          onRetry={() => void chapters.refetch()}
        />
      )}

      {profiles.isError && <ReadErrorNotice label="模型配置读取失败" error={profiles.error}
        retrying={profiles.isFetching} onRetry={() => void profiles.refetch()} />}

      <ProcessingFlow steps={steps} current={currentStep} onChange={goToStep}
        running={Boolean(singleProgress?.running || batchProgress.running)} />

      <div className="ndr-processing-panel" hidden={currentStep !== 'config'} data-preview-step="config">
      <section className="card ndr-inline-section ndr-processing-optional">
        <div>
          <h3>书籍预处理</h3>
          <p className="hint">导入时已检查章节与引号，可跳过此项。</p>
        </div>
        <Link className="ndr-button" to={`/books/${bookId}/preprocessing${returnChapterId ? `?chapterId=${encodeURIComponent(returnChapterId)}` : ''}`}>打开预处理</Link>
      </section>

      <section className="card ndr-step-card" id="processing-configuration" tabIndex={-1} data-testid="processing-mode-picker">
        <div className="ndr-step-heading">
          <div>
            <h3>选择处理方式</h3>
            <p className="hint">单章可挑选对白，批量按章自动处理。两种方式共用并记住下方设置。</p>
          </div>
        </div>
        <div className="ndr-radio-row">
          <label>
            <input
              type="radio"
              name="processing-mode"
              checked={processingMode === 'single'}
              disabled={jobMutation.isPending}
              onChange={() => selectProcessingMode('single')}
              data-testid="processing-mode-single"
            />
            单章处理
          </label>
          <label>
            <input
              type="radio"
              name="processing-mode"
              checked={processingMode === 'batch'}
              disabled={jobMutation.isPending}
              onChange={() => selectProcessingMode('batch')}
              data-testid="processing-mode-batch"
            />
            批量处理
          </label>
        </div>
      </section>

      <section className="card ndr-shared-configuration">
      {profiles.isPending && <p role="status">正在读取模型配置…</p>}
      {availableProfiles && <ThinkingSettings compact disabled={jobMutation.isPending} profiles={availableProfiles}
        disabledReason="正在保存本次任务，请稍后调整下一次处理的配置。"
        profileId={profileId} onProfileChange={setProfileId}
        profileTestId={processingMode === 'batch' ? 'batch-profile' : 'preview-profile'} />}
      <CollapsibleBlock title="对白策略与人物修复" defaultOpen={false}>
      <DialogueStrategySettings value={preferences.dialogueStrategy} rounds={preferences.maxRecheckRounds}
        disabled={jobMutation.isPending}
        onChange={dialogueStrategy => setPreferences({ dialogueStrategy })} />
      <RosterRepairSettings preferences={preferences} onChange={setPreferences}
        disabled={jobMutation.isPending} />
      </CollapsibleBlock>
      </section>

      </div>

      <div hidden={processingMode !== 'single'} className="ndr-processing-panel">
      <div hidden={currentStep !== 'range'} data-preview-step="range" className="ndr-processing-panel" id={processingMode === 'single' ? 'processing-workflow' : undefined} tabIndex={-1}>

      <section className="card ndr-preview-controls ndr-step-card">
        <div className="ndr-step-heading">
          <span className="ndr-step-badge" aria-hidden="true">2</span>
          <div>
            <h3>选择处理范围</h3>
            <p className="hint">按章可勾选窗口。也可以选择整本，或手动填写字符位置。</p>
          </div>
        </div>
        <RangePicker
          chapters={chapters.data ?? []}
          value={range}
          canonicalLengthCp={canonicalLengthCp}
          invalidReason={invalidRange}
          onChange={(next) => {
            setRange(next)
            if (next.chapterId !== range.chapterId || next.startCp !== range.startCp || next.endCp !== range.endCp) {
              selectionKeyRef.current = ''
              selectionTouchedRef.current = false
              setSelectedWindowIds([])
            }
            setNotice(null)
          }}
        />
        <div className="ndr-processing-windows">
        {range.chapterId && (
          <>
            {estimateQuery.isFetching && <p className="hint" role="status">正在生成窗口预览…</p>}
            {estimateQuery.isError && <ReadErrorNotice label="窗口预览失败" error={estimateQuery.error}
              retrying={estimateQuery.isFetching} onRetry={() => void estimateQuery.refetch()} />}
            {estimate && (estimate.windows?.length ?? 0) > 0 && <WindowPicker
              windows={estimate.windows ?? []} selectedIds={selectedWindowIds}
              onChange={ids => { selectionTouchedRef.current = true; setSelectedWindowIds(ids) }} disabled={jobMutation.isPending || estimateQuery.isFetching}
            />}
            {estimate?.windows?.length && estimate.windows.every(window => window.processing_status === 'completed')
              && chapters.data?.some(chapter => chapter.id === range.chapterId && !chapter.dialogue_processed
                && chapter.start_cp === range.startCp && chapter.end_cp === resolvedEnd) ? <p className="hint">
                全部窗口已有标注，可直接同步章节完成状态。
                <button type="button" disabled={jobMutation.isPending || syncCompletion.isPending || estimateQuery.isFetching}
                  title={jobMutation.isPending ? '窗口任务正在提交，请等待完成。' : syncCompletion.isPending ? '正在同步章节完成状态，请等待保存完成。' : estimateQuery.isFetching ? '正在读取窗口，请等待读取完成。' : undefined}
                  onClick={() => syncCompletion.mutate()}>同步章节完成状态</button>
              </p> : null}
            {estimate && !estimateQuery.isFetching && (estimate.windows?.length ?? 0) === 0 && (
              <p className="hint">本章没有可处理的对白窗口。</p>
            )}
          </>
        )}
        </div>
      </section>

      </div>
      <div hidden={currentStep !== 'roster'} data-preview-step="roster" id="processing-roster" tabIndex={-1}>
      <CharacterRosterPanel
        skipReason={filterReason}
        step={3}
        bookId={bookId}
        bookVersionId={book.data?.active_version_id ?? null}
        chapterId={range.chapterId}
        profileId={profile?.id ?? ''}
        inferenceOptions={options}
        onConfirmedChange={handleRosterConfirmedChange}
      />
      </div>

      <section hidden={currentStep !== 'run'} data-preview-step="run" id="processing-run" tabIndex={-1} className="card ndr-preview-controls ndr-step-card">
        <div className="ndr-step-heading">
          <span className="ndr-step-badge" aria-hidden="true">{range.chapterId ? 4 : 3}</span>
          <div>
            <h3>对白处理</h3>
            <p className="hint">试运行和正式处理都会保存标注。{profile?.protocol === 'fake-provider'
              ? '当前使用本地模拟服务。' : '调用模型可能产生费用。'}</p>
          </div>
        </div>
        <div data-testid="run-selection">{selection}</div>
        <CollapsibleBlock title="预算与并发" summary="留空额度表示不限，按当前设置提交任务。" defaultOpen={false}>
        <div className="ndr-processing-budget">
        <BudgetForm value={budget} onChange={setBudget} />
        <fieldset className="ndr-budget-form">
          <legend>并发限制</legend>
          <label>
            最大并发窗口数
            <input
              type="number"
              min={1}
              max={16}
              value={concurrency}
              onChange={(event) => setConcurrency(Math.min(16, Math.max(1, Number(event.target.value) || 1)))}
              data-testid="preview-concurrency"
            />
          </label>
          <p className="hint">只影响对白窗口，不改变人物识别范围。</p>
        </fieldset>
        </div>
        </CollapsibleBlock>
        <div className="ndr-form-actions">
          <button
            type="button"
            onClick={() => void estimateQuery.refetch()}
            disabled={!rangeValid || estimateQuery.isFetching || jobMutation.isPending || Boolean(strategyReason)}
            data-testid="preview-estimate"
            title={!rangeValid ? '请先选择有效的处理范围。' : estimateQuery.isFetching ? '正在生成窗口预览，请等待完成。' : jobMutation.isPending ? '正在提交窗口任务，请等待完成。' : strategyReason ?? undefined}
          >
            重新估算（本地）
          </button>
          <button
            type="button"
            onClick={() => jobMutation.mutate('preview')}
            disabled={runDisabled}
            data-testid="preview-run"
            title={runDisabled ? runBlockers.join('；') : undefined}
          >
            试运行预览（调用模型）
          </button>
          <button
            type="button"
            className="ndr-primary"
            onClick={() => jobMutation.mutate('process')}
            disabled={runDisabled}
            data-testid="preview-process"
            title={runDisabled ? runBlockers.join('；') : undefined}
          >
            按此范围正式处理
          </button>
        </div>
        {runBlockers.length > 0 && (
          <p className="hint" data-testid="preview-run-hint">
            {runBlockers[0]}
          </p>
        )}
        {error && (
          <p className="status-error" data-testid="preview-error">
            {error}
          </p>
        )}
        {!range.chapterId && estimateQuery.isError && (
          <ReadErrorNotice label="本地估算失败" error={estimateQuery.error}
            retrying={estimateQuery.isFetching} onRetry={() => void estimateQuery.refetch()} />
        )}
        {notice && (
          <p className="hint" data-testid="preview-notice">
            {notice}
          </p>
        )}
        <OperationTimer {...estimateClock} />
        {estimate && <EstimateSummary estimate={estimate} chapter={rosterRequired} />}
      </section>

      </div>

      <div hidden={processingMode !== 'batch' || currentStep !== 'range'} data-preview-step="range" className="ndr-processing-panel"
        id="processing-batch" tabIndex={-1}>
        <BatchProcessor
          bookId={bookId}
          initialChapterId={requestedChapterId}
          bookVersionId={book.data?.active_version_id}
          chapters={chapters.data ?? []}
          profiles={availableProfiles ?? []}
          showConfiguration
          showQueueLink={false}
          onFinished={() => {
            void queryClient.invalidateQueries({ queryKey: ['window-preview', bookId] })
            void queryClient.invalidateQueries({ queryKey: ['annotations'] })
            void queryClient.invalidateQueries({ queryKey: queryKeys.chapters(bookId) })
            void queryClient.invalidateQueries({ queryKey: jobKeys.usage(bookId) })
          }}
        />
      </div>

      <div hidden={currentStep !== 'results'} data-preview-step="results" className="ndr-processing-panel" id={stepAnchors.results} tabIndex={-1}>
      {notice && processingMode === 'single' && <p className="hint" data-testid="preview-result-notice">{notice}</p>}
      <aside className="ndr-processing-result-sidebar">
      {usagePanel}
      <div hidden={processingMode !== 'single'} className="ndr-processing-tasks">
      {singleTasks.length > 0 && (
        <section className="card" data-testid="single-task-progress">
          <CollapsibleBlock title="单章任务明细" defaultOpen={false} summary={`共 ${singleTasks.length} 个窗口；失败 ${singleTasks.filter(task => task.error || task.job?.state === 'FAILED').length} 个`}>
          <div className="ndr-table-wrap"><table>
            <thead><tr><th>窗口</th><th>状态</th><th>详情</th></tr></thead>
            <tbody>{singleTasks.map((task, index) => (
              <tr key={task.windowId} hidden={!singlePagination.isVisible(index)} data-testid={`single-task-${task.windowId}`}>
                <td>窗口 {task.ordinal}</td>
                <td>{task.job ? SINGLE_TASK_LABELS[task.job.state] ?? task.job.state : task.error ? '未派发' : '等待派发'}</td>
                <td>
                  {task.error || task.job?.last_error}
                  {task.job && <button type="button" aria-pressed={jobId === task.job.id}
                    className={jobId === task.job.id ? 'ndr-primary' : undefined}
                    aria-controls="single-task-details" onClick={() => showTaskDetails(task.job!.id)}>查看任务</button>}
                </td>
              </tr>
            ))}</tbody>
          </table></div>
          <ListPagination pagination={singlePagination} label="单章任务" />
          </CollapsibleBlock>
        </section>
      )}
      {jobId && (
        <section className="card" id="single-task-details" ref={taskDetailRef} tabIndex={-1}
          aria-labelledby="single-task-details-heading" data-testid="single-task-details" data-job-id={jobId}>
          <h3 id="single-task-details-heading">{selectedTask ? `窗口 ${selectedTask.ordinal} 任务详情` : '任务详情'}</h3>
          <JobPanel key={jobId} jobId={jobId} onUpdate={handleJobUpdate} compact />
          <CollapsibleBlock title="重新处理当前选择" defaultOpen={false}>
          <div className="ndr-recompute-entry" data-testid="recompute-entry">
            {selection}
            <p className="hint">{runBlockers[0] ?? '可调整预算重新处理。新任务使用上方选择，命中缓存的窗口会复用结果。'}</p>
            <button
              type="button"
              disabled={runDisabled}
              onClick={() => jobMutation.mutate('process')}
              data-testid="preview-recompute"
              title={runDisabled ? runBlockers.join('；') : undefined}
            >
              重新处理当前选择（可能计费）
            </button>
          </div>
          </CollapsibleBlock>
        </section>
      )}
      </div>
      </aside>

      <section className="card ndr-preview-reading" id="processing-document" tabIndex={-1}>
        <h2>原文与标注</h2>
        <div className="ndr-preview-viewbar">
          <div className="ndr-radio-row">
            <label>
              <input
                type="radio"
                name="preview-view"
                checked={viewMode === 'original'}
                onChange={() => setViewMode('original')}
                data-testid="view-original"
              />
              原文
            </label>
            <label>
              <input
                type="radio"
                name="preview-view"
                checked={viewMode === 'annotated'}
                onChange={() => setViewMode('annotated')}
                data-testid="view-annotated"
              />
              标注（颜色与编号）
            </label>
          </div>
          <p className="hint" data-testid="view-summary">
            字符位置 {range.startCp} – {resolvedEnd} · 已标注 {items.length} 条 · 已载入候选 {candidates.length} 条
            {(content.data?.next_cursor || quotes.data?.next_cursor) && '（仅预览部分内容，完整结果请去阅读页）'}
          </p>
        </div>

        {viewMode === 'annotated' && (
          <div className="ndr-preview-side">
            <div>
              <SpeakerLegend
                legend={annotations.data?.legend ?? []}
                onFocus={(item) => focusQuote(item.first_quote_id)}
              />
            </div>
            {annotations.data && (
              <dl className="ndr-annotation-counts" data-testid="annotation-counts">
                <dt>总计</dt>
                <dd>{annotations.data.counts.total}</dd>
                <dt>已接受</dt>
                <dd>{annotations.data.counts.accepted}</dd>
                <dt>待确认</dt>
                <dd>{annotations.data.counts.provisional}</dd>
                <dt>未知</dt>
                <dd>{annotations.data.counts.unknown}</dd>
                <dt>后文证据（暂不显示）</dt>
                <dd>{annotations.data.counts.withheld}</dd>
                <dt>尚未处理</dt>
                <dd>{annotations.data.counts.unprocessed_quotes}</dd>
              </dl>
            )}
          </div>
        )}

        {content.isError && <ReadErrorNotice label="正文读取失败" error={content.error}
          retrying={content.isFetching} onRetry={() => void content.refetch()} />}
        {quotes.isError && <ReadErrorNotice label="对白读取失败" error={quotes.error}
          retrying={quotes.isFetching} onRetry={() => void quotes.refetch()} />}
        {annotations.isError && <ReadErrorNotice label="标注读取失败" error={annotations.error}
          retrying={annotations.isFetching} onRetry={() => void annotations.refetch()} />}
        <div
          className="ndr-reader-content ndr-preview-document"
          data-testid="preview-document"
          ref={documentRef}
        >
          {content.isSuccess && !nodes.length && <p className="hint">这里没有完整段落，请扩大范围或选择整章。</p>}
          {nodes.length > 0 && (
            <DocumentRenderer
              bookId={bookId}
              nodes={nodes}
              candidates={viewMode === 'annotated' ? candidates : []}
              annotations={visibleItems}
              pendingReviewQuotes={annotations.data?.pending_review_quotes}
            />
          )}
        </div>
      </section>
      </div>
      <ExportDialog
        bookId={bookId}
        open={exportOpen}
        onClose={() => setExportOpen(false)}
        chapters={chapters.data ?? []}
        readPositionCp={book.data?.read_position_cp ?? 0}
      />
    </div>
  )
}
