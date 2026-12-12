import { useEffect, useMemo, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { dialogueStrategyDisabledReason, estimateRange } from '../api/jobs'
import type { ChapterOut, ModelProfileOut } from '../api/types'
import { useBatchProgress } from '../processing/batchProgress'
import type { BatchExecution, BatchProgressSnapshot } from '../processing/batchTypes'
import { chapterFilterReason, normalizeChapterFilter } from '../processing/chapterFilter'
import { mapWithConcurrency } from '../processing/concurrency'
import { estimateRosterTokens, getProcessingPreferences, useProcessingPreferences, withRosterLimit } from '../processing/preferences'
import { enqueueWork } from '../processing/workQueue'
import { getGeneralSettings, useGeneralSettings } from '../settings/preferences'
import { FormatRetrySetting } from './FormatRetrySetting'

interface BatchProcessorProps {
  bookId: string
  bookVersionId: string | null | undefined
  chapters: ChapterOut[]
  profiles: ModelProfileOut[]
  onFinished: () => void
  initialChapterId?: string | null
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
