import { useInfiniteQuery, useMutation, useQuery } from '@tanstack/react-query'
import { useMemo, useState } from 'react'
import { useParams } from 'react-router-dom'
import { CollapsibleBlock } from '../components/CollapsibleBlock'
import { PaginatedItems } from '../components/ListPagination'
import { ReadErrorNotice } from '../components/ReadErrorNotice'

import { RotateCcw } from 'lucide-react'
import { QuoteContext } from '../components/QuoteContext'
import { queueStatusLabel, queueStatuses, reviewReasons, gapDecisionLabel } from '../ui/labels'
import { useBook, useBookChapters, useRefreshReviews } from '../hooks/useBookQueries'
import { BookNavigation } from '../components/BookNavigation'
import {
  cleanupDependencyReviews, fetchReviewItemDetail, fetchReviewQueue, reviewKeys,
  submitGapCorrection, type GapCorrectionInput, type ReviewFilters,
} from '../api/review'
import type {
  ReviewItemOut,
  ReviewQueueStatus,
  ReviewReason,
} from '../api/types'
import { GapDecisionControls } from '../components/GapDecisionControls'
import { QuoteDetailDrawer } from '../components/QuoteDetailDrawer'

interface GroupedReviewItem {
  item: ReviewItemOut
  reasons: ReviewReason[]
  statuses: ReviewQueueStatus[]
}

function groupReviewItems(items: ReviewItemOut[]): GroupedReviewItem[] {
  const grouped = new Map<string, GroupedReviewItem>()
  for (const item of items) {
    const key = item.quote_id ? `quote:${item.quote_id}` : item.gap_id ? `gap:${item.gap_id}` : item.id
    const existing = grouped.get(key)
    if (!existing) {
      grouped.set(key, { item, reasons: [item.reason], statuses: [item.queue_status] })
      continue
    }
    if (!existing.reasons.includes(item.reason)) existing.reasons.push(item.reason)
    if (!existing.statuses.includes(item.queue_status)) existing.statuses.push(item.queue_status)
    // Prefer an unresolved format warning when several reasons share a quote.
    if (item.queue_status === 'PENDING' &&
      (existing.item.queue_status !== 'PENDING' || item.reason === 'MODEL_OUTPUT_WARNING')) {
      existing.item = item
    }
  }
  return [...grouped.values()]
}

export default function ReviewPage() {
  const { bookId } = useParams<{ bookId: string }>()
  const refresh = useRefreshReviews()
  const [chapterId, setChapterId] = useState('')
  const [reason, setReason] = useState<'' | ReviewReason>('')
  const [queueStatus, setQueueStatus] = useState<'' | ReviewQueueStatus>('PENDING')
  const [selected, setSelected] = useState<{ quoteId: string; reviewItemId: string } | null>(null)
  const [openItem, setOpenItem] = useState<string | null>(null)
  const defaultFilters = !chapterId && !reason && queueStatus === 'PENDING'
  const resetFilters = () => {
    setChapterId('')
    setReason('')
    setQueueStatus('PENDING')
    setOpenItem(null)
  }

  const filters = useMemo<ReviewFilters>(
    () => ({
      chapterId: chapterId || null,
      reason: reason || '',
      queueStatus: queueStatus || '',
      limit: 50,
    }),
    [chapterId, reason, queueStatus],
  )

  const book = useBook(bookId)
  const chapters = useBookChapters(bookId)
  const chapterTitles = new Map(chapters.data?.map(chapter => [
    chapter.id, `${chapter.ordinal + 1}. ${chapter.title || '未命名章节'}`,
  ]))
  const gapDetail = useQuery({
    queryKey: reviewKeys.detail(openItem ?? ''),
    queryFn: ({ signal }) => fetchReviewItemDetail(openItem!, signal),
    enabled: !!openItem,
  })
  const queue = useInfiniteQuery({
    queryKey: reviewKeys.queue(bookId ?? '', filters),
    initialPageParam: null as string | null,
    queryFn: ({ pageParam, signal }) =>
      fetchReviewQueue(bookId as string, { ...filters, cursor: pageParam }, signal),
    getNextPageParam: page => page.next_cursor ?? undefined,
    enabled: Boolean(bookId),
  })
  const pages = queue.data?.pages ?? []

  const items = pages.flatMap((page) => page.items ?? [])
  const groupedItems = groupReviewItems(items)
  const counts = pages[0]?.counts

  const decision = useMutation({
    mutationFn: ({ gapId, input }: { gapId: string; input: GapCorrectionInput }) =>
      submitGapCorrection(gapId, input),
    onSuccess: () => {
      setOpenItem(null)
      refresh()
    },
    onError: refresh,
  })

  const cleanup = useMutation({
    mutationFn: () => cleanupDependencyReviews(bookId!),
    onSuccess: refresh,
  })
  const cleanupBlocker = cleanup.isPending ? '正在清理记录，请等待完成。'
    : book.isError ? '书籍读取失败，请先重新读取书籍。'
    : !book.data ? '正在读取书籍，请稍候。'
    : !book.data.active_version_id ? '本书还没有可用正文，请先完成导入。' : null

  if (!bookId) return <p className="status-error">缺少书籍 ID。</p>

  return (
    <div className="ndr-page ndr-review">
      <header className="ndr-reader-header card ndr-page-header">
        <div>
          <h2>待确认队列：{book.data?.title ?? '载入中…'}</h2>
          <p className="hint">
            对照原文核对人物和场景。手动更正不会调用模型。
          </p>
        </div>
        <BookNavigation bookId={bookId} currentPage="review" />
      </header>

      {book.isError && <ReadErrorNotice label="书籍读取失败" query={book} />}
      {chapters.isError && <ReadErrorNotice label="章节读取失败" query={chapters} />}
      <section className="card ndr-review-filters" aria-label="筛选待确认项" onChange={() => setOpenItem(null)}>
        {counts && (
          <div className="ndr-review-counts" data-testid="review-counts">
            <strong>全书共 {counts.targets_total} 项</strong>
            {Object.entries(queueStatuses).map(([key, label]) => (
              <span key={key}>{label} <b>{counts.targets_by_status?.[key] ?? 0}</b></span>
            ))}
            <span className="hint">同一项有多个原因时，可能出现在不同状态中。</span>
          </div>
        )}
        <label className="ndr-field">
          章节
          <select
            value={chapterId}
            onChange={(event) => setChapterId(event.target.value)}
            data-testid="review-chapter"
          >
            <option value="">全部章节</option>
            {Array.from(chapterTitles, ([id, title]) => <option key={id} value={id}>{title}</option>)}
          </select>
        </label>
        <label className="ndr-field">
          原因
          <select
            value={reason}
            onChange={(event) => setReason(event.target.value as '' | ReviewReason)}
            data-testid="review-reason"
          >
            <option value="">全部原因</option>
            {Object.entries(reviewReasons).map(([value, label]) => (
              <option key={value} value={value}>{label}</option>
            ))}
          </select>
        </label>
        <label className="ndr-field">
          状态
          <select
            value={queueStatus}
            onChange={(event) => setQueueStatus(event.target.value as '' | ReviewQueueStatus)}
            data-testid="review-status"
          >
            <option value="PENDING">待确认</option>
            <option value="DEFERRED">已跳过（延后）</option>
            <option value="RESOLVED">已解决</option>
            <option value="">全部状态</option>
          </select>
        </label>
        <button type="button" onClick={resetFilters}
          disabled={defaultFilters}
          title={defaultFilters ? '已显示全书待确认项。' : '显示全书待确认项'}>
          <RotateCcw size={15} aria-hidden="true" />重置筛选
        </button>
      </section>

      <section className="card ndr-review-results">
        {decision.isError && <p role="alert" className="status-error">场景边界保存失败：{decision.error.message}</p>}
        {decision.isSuccess && <p role="status" className="status-ok">
          已保存“{gapDecisionLabel(decision.data.decision)}”，{decision.data.stale_quote_ids?.length ?? 0} 句对白需重新确认。
        </p>}
        {queue.isPending && <p className="hint">正在读取队列…</p>}
        {queue.isError && !queue.isFetchNextPageError && <ReadErrorNotice label="队列读取失败" query={queue} />}
        {queue.isSuccess && items.length === 0 && (
          <p className="hint" data-testid="review-empty">
            当前筛选没有匹配的记录。可调整章节、原因或状态筛选，继续检查其他记录。
          </p>
        )}
        {items.length > 0 && <CollapsibleBlock title="待确认列表" summary={`当前筛选已加载 ${groupedItems.length} 项`}>
        <div data-testid="review-list"><PaginatedItems label="待确认" scope={`${bookId}:${chapterId}:${reason}:${queueStatus}`} listTag="ul" className="ndr-review-list"
          hasMore={queue.hasNextPage} loading={queue.isFetching}
          loadMore={() => queue.fetchNextPage({ throwOnError: true })}>
          {groupedItems.map(({ item, reasons, statuses }) => {
            const { quote_id: quoteId, gap_id: gapId } = item
            const open = item.id === openItem
            const detail = open && gapDetail.data?.item.gap_id === gapId ? gapDetail.data : null
            return (
              <li key={item.id} data-testid="review-item" data-review-id={item.id}>
                <div className="ndr-review-item-main">
                  {item.chapter_id && <strong>{chapterTitles.get(item.chapter_id)}</strong>}
                  <span className="hint">{quoteId ? '对白' : '场景边界'}</span>
                  {reasons.map((value) => (
                    <span className={`ndr-badge${value === 'MODEL_OUTPUT_WARNING' ? ' status-warning' : ''}`} key={value}>
                      原因：{reviewReasons[value]}
                    </span>
                  ))}
                  {statuses.map((value) => (
                    <span className="ndr-badge" key={value}>
                      {queueStatusLabel(value)}
                    </span>
                  ))}
                </div>
                <p className="ndr-review-text">{item.target_text || '原文暂不可用'}</p>
                <div className="ndr-review-item-actions">
                  {quoteId && (
                    <button
                      type="button"
                      onClick={() => setSelected({ quoteId, reviewItemId: item.id })}
                      data-testid="review-open"
                    >
                      查看并确认
                    </button>
                  )}
                  {gapId && (
                    <button type="button" aria-expanded={open} disabled={decision.isPending}
                      title={decision.isPending ? '正在保存场景边界，请等待完成。' : undefined}
                      onClick={() => setOpenItem(open ? null : item.id)} data-testid="review-open-gap">
                      {open ? '收起' : '处理场景边界'}
                    </button>
                  )}
                </div>
                {gapId && open && <div className="ndr-review-boundary">
                  {gapDetail.isPending && <p className="hint">正在读取前后文…</p>}
                  {gapDetail.isError && <ReadErrorNotice label="场景边界读取失败" query={gapDetail} />}
                  {gapDetail.isSuccess && !detail?.gap_decision && (
                    <p className="status-error" role="alert">未能核对当前场景边界，请刷新页面后重试。</p>
                  )}
                  {gapDetail.isSuccess && detail?.gap_decision && <>
                    <QuoteContext before={detail.context_before} text={detail.item.target_text}
                      after={detail.context_after} contextWindowCp={120} />
                    <GapDecisionControls gap={{ decision: detail.gap_decision }} busy={decision.isPending}
                      onDecide={value => decision.mutate({ gapId, input: {
                        decision: value,
                        expectedDecision: detail.gap_decision!,
                        expectedSceneVersion: detail.left_scene_version,
                      } })} />
                  </>}
                </div>}
              </li>
            )
          })}
        </PaginatedItems></div>
        </CollapsibleBlock>}
      </section>

      <section className="card ndr-review-maintenance">
        <h3>整理历史记录</h3>
        <p className="hint">清理本书因改单句而连带产生的历史待确认记录，恢复对应对白的显示。真实不确定项、结构调整及来源不明的记录继续保留。请在本书任务结束后操作。</p>
        <button type="button" onClick={() => cleanup.mutate()} disabled={Boolean(cleanupBlocker)}
          title={cleanupBlocker ?? undefined} data-testid="cleanup-dependency-reviews">
          清理历史误触发的重新确认
        </button>
        {cleanupBlocker && <p className="hint" role="status">{cleanupBlocker}</p>}
        {cleanup.data && <p role="status">已清理 {cleanup.data.resolved_records} 条误触发记录，恢复 {cleanup.data.restored_quotes} 句正常显示；保留 {cleanup.data.preserved_records} 条需继续检查的记录。</p>}
        {cleanup.isError && <p className="status-error" role="alert">清理失败：{cleanup.error.message}</p>}
      </section>

      <QuoteDetailDrawer
        quoteId={selected?.quoteId ?? null}
        reviewItemId={selected?.reviewItemId ?? null}
        onClose={() => setSelected(null)}
      />
    </div>
  )
}
