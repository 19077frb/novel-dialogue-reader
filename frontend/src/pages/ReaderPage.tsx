import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link, useLocation, useParams, useSearchParams } from 'react-router-dom'
import { ArrowLeft, ArrowRight, Bookmark, List, Download } from 'lucide-react'

import { ReaderWorkspace } from '../components/ReaderWorkspace'
import { ContinuousReaderChapter } from '../components/ContinuousReaderChapter'
import { useReaderLayoutStore } from '../stores/readerLayoutStore'

import { annotationKeys, fetchAnnotations } from '../api/annotations'
import { fetchReviewQueue } from '../api/review'
import {
  fetchBook,
  fetchChapters,
  fetchContent,
  fetchQuotes,
  queryKeys,
  setChapterProcessingStatus,
} from '../api/books'
import { addBookmark, bookmarkKey } from '../api/bookmarks'
import { BookmarkList } from '../components/BookmarkList'
import { useReadingProgress } from '../hooks/useReadingProgress'
import { usePureReadingMode } from '../hooks/usePureReadingMode'
import { getGeneralSettings, useGeneralSettings } from '../settings/preferences'
import type { ChapterOut, ContentNodeOut, ReadingMode } from '../api/types'
import { ChapterNavigation } from '../components/ChapterNavigation'
import {
  useBatchAnnotationRevisions,
  useBatchCatalogRevision,
  useBatchChapterProgress,
  useBatchMessage,
  cancelChapterProcessing,
  hasChapterQueueWork,
  synchronizeManualChapterStatus,
} from '../components/BatchProcessor'
import { notifyManualChapterStatus } from '../processing/autoProcessing'
import type { CandidateRange } from '../components/DocumentRenderer'
import { DocumentRenderer } from '../components/DocumentRenderer'
import { ExportDialog } from '../components/ExportDialog'
import { QuoteDetailDrawer } from '../components/QuoteDetailDrawer'
import { ReadErrorNotice } from '../components/ReadErrorNotice'
import { SpeakerLegend } from '../components/SpeakerLegend'
import { AutomaticProcessing } from '../components/AutomaticProcessing'

function ReaderBatchMessage({ bookId }: { bookId: string }) {
  const message = useBatchMessage(bookId)
  return message ? <p className="hint" data-testid="reader-batch-progress">{message}</p> : null
}

/** 找到视口内第一个节点对应的起点；用于保存阅读位置（纯函数，便于测试）。 */
export function findCurrentStartCp(nodes: HTMLElement[], clipTop = 0): number | null {
  if (nodes.length === 0) return null
  for (const node of nodes) {
    const rect = node.getBoundingClientRect()
    const top = rect.top
    const raw = node.dataset.startCp
    if ((top >= clipTop || rect.bottom > clipTop) && raw !== undefined) return Number(raw)
  }
  const last = nodes[nodes.length - 1]?.dataset.startCp
  return last !== undefined ? Number(last) : null
}

/**
 * 阅读页：导入后即可阅读原文，并与预览页共用**同一套标注投影**
 * （`GET /api/books/{id}/annotations`）。翻页只查投影，不触发任何推理。
 */
export default function ReaderPage() {
  const [settings] = useGeneralSettings()
  const { bookId } = useParams<{ bookId: string }>()
  const location = useLocation()
  const [searchParams] = useSearchParams()
  const requestedChapterId = searchParams.get('chapterId')
  const requestedPosition = searchParams.get('positionCp')
  const [resumeCp, setResumeCp] = useState<number | null>(null)
  const [resumeExplicit, setResumeExplicit] = useState(false)
  const [resumeRequestKey, setResumeRequestKey] = useState<string | null>(null)
  const restoredRef = useRef<string | null>(null)
  const chapterNavigationRequest = useRef(0)
  const initializedChapterRef = useRef<string | null>(null)
  const queryClient = useQueryClient()
  const batchChapterProgress = useBatchChapterProgress(bookId)
  const annotationRevisions = useBatchAnnotationRevisions(bookId)
  const catalogRevision = useBatchCatalogRevision(bookId)
  const catalogRefreshTimer = useRef<number | null>(null)
  const documentRef = useRef<HTMLDivElement>(null)
  const { pureReading, changeMode, cancelRestore } = usePureReadingMode(documentRef)
  const [streamCount, setStreamCount] = useState(0)
  const [visibleChapterId, setVisibleChapterId] = useState<string | null>(null)
  const pendingPage = useRef<string | null>(null)
  const chapterTopPending = useRef(false)
  const [chapterId, setChapterId] = useState<string | null>(null)
  const [pageCursor, setPageCursor] = useState<{ scope: string; cursor: string | null }>({ scope: '', cursor: null })
  const [contentPages, setContentPages] = useState<{ scope: string; pages: Map<string | null, ContentNodeOut[]> }>({ scope: '', pages: new Map() })
  const [notice, setNotice] = useState<string | null>(null)
  const [showCandidates, setShowCandidates] = useState(() => getGeneralSettings().showCandidates)
  const [showAnnotations, setShowAnnotations] = useState(() => getGeneralSettings().showAnnotations)
  const [readingModeOverride, setReadingModeOverride] = useState<ReadingMode | null>(null)
  const [selectedQuote, setSelectedQuote] = useState<{ quoteId: string; reviewItemId: string | null } | null>(null)
  const [exportOpen, setExportOpen] = useState(false)
  const sidebarTab = useReaderLayoutStore(state => state.tabs[bookId ?? ''] ?? 'chapters')
  const changeSidebarTab = useReaderLayoutStore(state => state.setTab)
  const setSidebarTab = (tab: 'chapters' | 'bookmarks') => changeSidebarTab(bookId ?? '', tab)
  const [visitedBookmarks, setVisitedBookmarks] = useState<Record<string, boolean>>({})
  useEffect(() => {
    if (bookId && sidebarTab === 'bookmarks') setVisitedBookmarks(previous => previous[bookId] ? previous : { ...previous, [bookId]: true })
  }, [bookId, sidebarTab])

  const book = useQuery({
    queryKey: queryKeys.book(bookId ?? ''),
    queryFn: ({ signal }) => fetchBook(bookId as string, signal),
    enabled: Boolean(bookId),
  })

  const contentScope = JSON.stringify([bookId, book.data?.active_version_id, chapterId])
  const cursor = pageCursor.scope === contentScope ? pageCursor.cursor : null
  const setCursor = useCallback((next: string | null) => setPageCursor({ scope: contentScope, cursor: next }), [contentScope])

  const chapters = useQuery({
    queryKey: queryKeys.chapters(bookId ?? ''),
    queryFn: ({ signal }) => fetchChapters(bookId as string, signal),
    enabled: Boolean(bookId) && book.isSuccess,
  })

  useEffect(() => () => {
    if (catalogRefreshTimer.current !== null) window.clearTimeout(catalogRefreshTimer.current)
    catalogRefreshTimer.current = null
  }, [bookId])

  useEffect(() => {
    if (!bookId || catalogRevision === 0 || catalogRefreshTimer.current !== null) return
    catalogRefreshTimer.current = window.setTimeout(() => {
      catalogRefreshTimer.current = null
      void queryClient.invalidateQueries({ queryKey: queryKeys.chapters(bookId), exact: true })
    }, 400)
  }, [catalogRevision, bookId, queryClient])

  const content = useQuery({
    queryKey: [...queryKeys.content(bookId ?? '', chapterId, cursor), book.data?.active_version_id],
    queryFn: async ({ signal }) => {
      const result = await fetchContent(bookId as string, { chapterId, cursor, limit: 500 }, signal)
      if (result.book_version_id !== book.data?.active_version_id) throw new Error('原文版本已改变，请重新打开阅读页。')
      return result
    },
    enabled: Boolean(bookId) && chapterId !== null,
  })

  // 候选引语（扫描器结果，不含说话人判断）
  const quotes = useInfiniteQuery({
    // Keep the shared invalidation prefix, but isolate the infinite data shape
    // from PreviewPage's single-page query and from other book versions.
    queryKey: [...queryKeys.quotes(bookId ?? '', chapterId), 'reader-pages', book.data?.active_version_id],
    initialPageParam: null as string | null,
    queryFn: ({ signal, pageParam }) =>
      fetchQuotes(bookId as string, { chapterId, cursor: pageParam, limit: 500 }, signal),
    getNextPageParam: (page) => page.next_cursor ?? undefined,
    enabled: Boolean(bookId && book.data?.active_version_id) && chapterId !== null,
  })

  // Each real navigation may repeat a bookmark URL; data refreshes must not
  // reinitialize it or override later manual chapter selections.
  useEffect(() => {
    const key = JSON.stringify([bookId, requestedChapterId, requestedPosition, location.key])
    if (!book.data || !chapters.data?.length || initializedChapterRef.current === key) return
    const position = !getGeneralSettings().resumeReading || (book.data.read_position_version_id && book.data.read_position_version_id !== book.data.active_version_id) ? 0 : book.data.read_position_cp
    const match =
      chapters.data.find((chapter) => chapter.id === requestedChapterId) ??
      chapters.data.find((chapter) => position >= chapter.start_cp && position < chapter.end_cp) ??
      chapters.data[0]
    initializedChapterRef.current = key
    setChapterId(match ? match.id : null)
    const target = requestedPosition !== null ? Number(requestedPosition) : requestedChapterId ? null : position
    setResumeCp(match && target !== null && Number.isInteger(target) && target >= match.start_cp && target < match.end_cp ? target : null)
    setResumeExplicit(requestedPosition !== null)
    setResumeRequestKey(key)
    restoredRef.current = null
  }, [bookId, requestedChapterId, requestedPosition, location.key, book.data, chapters.data])

  useEffect(() => {
    pendingPage.current = null
    if (!content.data || content.data.chapter_id !== chapterId) return
    const pageNodes = content.data.nodes
    setContentPages(previous => {
      const pages = previous.scope === contentScope ? new Map(previous.pages) : new Map<string | null, ContentNodeOut[]>()
      pages.set(cursor, pageNodes)
      return { scope: contentScope, pages }
    })
  }, [content.data, cursor, chapterId, contentScope])

  const nodes = useMemo(() => contentPages.scope === contentScope ? [...contentPages.pages.values()].flat() : [], [contentPages, contentScope])
  const candidates = useMemo<CandidateRange[]>(
    () =>
      [...new Map((quotes.data?.pages.flatMap(page => page.items) ?? [])
        .map(quote => [quote.quote_id, quote])).values()].map((quote) => ({
        quoteId: quote.quote_id,
        startCp: quote.start_cp,
        endCp: quote.end_cp,
        nestingDepth: quote.nesting_depth,
      })),
    [quotes.data],
  )
  const activeChapter = chapters.data?.find((chapter) => chapter.id === chapterId) ?? null
  const initialReadingEnabled = settings.enableExperimentalFeatures && settings.enableInitialReading
  const readingMode: ReadingMode = initialReadingEnabled
    ? readingModeOverride ?? book.data?.reading_mode ?? 'reread' : 'reread'
  const persist = useReadingProgress(bookId ?? '', book.data, setNotice)
  const bookmark = useMutation({ mutationFn: ({ cp, note }: { cp: number; note: string }) => addBookmark(bookId!, {
    book_version_id: book.data!.active_version_id!, chapter_id: chapterId!, position_cp: cp, note,
  }), onSuccess: () => { setNotice('书签已添加。'); void queryClient.invalidateQueries({ queryKey: bookmarkKey(bookId!) }) },
  onError: (error) => setNotice(`添加书签失败：${error.message}`) })

  useEffect(() => {
    const key = `${resumeRequestKey}:${chapterId}:${resumeCp}`
    if (resumeCp === null || !nodes.length || restoredRef.current === key) return
    const paragraph = Array.from(documentRef.current?.querySelectorAll<HTMLElement>('[data-paragraph-start]') ?? [])
      .find(item => Number(item.dataset.paragraphStart) <= resumeCp && Number(item.dataset.paragraphEnd) > resumeCp)
    const target = paragraph ?? Array.from(documentRef.current?.querySelectorAll<HTMLElement>('[data-node-id]') ?? [])
      .find(node => Number(node.dataset.endCp) > resumeCp && Number(node.dataset.startCp) <= resumeCp)
    if (target && documentRef.current) {
      restoredRef.current = key
      const container = documentRef.current
      if (resumeExplicit) {
        // A bookmark or directory target is an explicit request to reveal that text.
        target.scrollIntoView?.({ block: 'start' })
      } else if (['auto', 'scroll'].includes(getComputedStyle(container).overflowY)) {
        // Restore text inside its own viewport, keeping the page header in place.
        container.scrollTop += target.getBoundingClientRect().top - container.getBoundingClientRect().top - container.clientTop
      }
    }
    else if (content.data?.chapter_id === chapterId && content.data.next_cursor && !content.isFetching) {
      setCursor(content.data.next_cursor)
    }
  }, [nodes, chapterId, resumeCp, resumeRequestKey, resumeExplicit, content.data, content.isFetching])

  // 初读 horizon：本章末端。
  // 后文才出现的证据不会提前着色，也不会提前把两个声音合成同一个颜色。
  const visibleHorizonCp = readingMode === 'initial' ? activeChapter?.end_cp ?? null : null

  // 标注投影：只读查询（不写库、不调用模型）。
  const annotations = useQuery({
    queryKey: annotationKeys.range(
      bookId ?? '',
      activeChapter?.start_cp ?? 0,
      activeChapter?.end_cp ?? 0,
      readingMode,
      visibleHorizonCp,
    ),
    queryFn: ({ signal }) =>
      fetchAnnotations(
        bookId as string,
        {
          startCp: activeChapter?.start_cp ?? 0,
          endCp: activeChapter?.end_cp ?? 0,
          readingMode,
          visibleHorizonCp,
        },
        signal,
      ),
    enabled:
      Boolean(bookId) &&
      activeChapter !== null &&
      activeChapter.end_cp > activeChapter.start_cp,
  })
  const activeAnnotationRevision = activeChapter
    ? annotationRevisions[activeChapter.id] ?? 0
    : 0
  useEffect(() => {
    if (!bookId || !activeChapter || activeAnnotationRevision === 0) return
    const timer = window.setTimeout(() => {
      void queryClient.invalidateQueries({
        queryKey: annotationKeys.range(
          bookId,
          activeChapter.start_cp,
          activeChapter.end_cp,
          readingMode,
          visibleHorizonCp,
        ),
        exact: true,
      })
    }, 300)
    return () => window.clearTimeout(timer)
  }, [
    activeAnnotationRevision,
    activeChapter,
    bookId,
    queryClient,
    readingMode,
    visibleHorizonCp,
  ])
  const annotationItems = showAnnotations ? annotations.data?.items ?? [] : []

  // 待确认数量（只读）：阅读页顶部提示，点击进入队列页。
  const pending = useQuery({
    queryKey: ['review-items', bookId ?? '', 'pending-count'],
    queryFn: ({ signal }) =>
      fetchReviewQueue(bookId as string, { queueStatus: 'PENDING', limit: 1 }, signal),
    enabled: Boolean(bookId),
  })

  useEffect(() => { setStreamCount(0); setVisibleChapterId(chapterId) }, [chapterId, bookId, book.data?.active_version_id])

  const handleScroll = useCallback(() => {
    const container = documentRef.current
    if (!container || container.dataset.layoutAdjusting === 'true') return
    const bounds = container.getBoundingClientRect()
    if (bounds.top >= window.innerHeight || bounds.bottom < 0) return
    const elements = Array.from(
      container.querySelectorAll<HTMLElement>('[data-node-id]'),
    ) as HTMLElement[]
    const startCp = findCurrentStartCp(elements, Math.max(0, bounds.top))
    if (pureReading && startCp !== null) {
      const visibleChapter = chapters.data?.find(chapter => startCp >= chapter.start_cp && startCp < chapter.end_cp)
      if (visibleChapter) setVisibleChapterId(visibleChapter.id)
    }
    if (startCp !== null && !content.isFetching && content.data?.chapter_id === chapterId && !chapterTopPending.current) persist(startCp, readingMode)
  }, [persist, readingMode, content.isFetching, content.data, chapterId, pureReading, chapters.data])

  useEffect(() => {
    window.addEventListener('scroll', handleScroll, { passive: true })
    return () => window.removeEventListener('scroll', handleScroll)
  }, [handleScroll])

  const handleChapterSelect = useCallback(
    (chapter: ChapterOut, targetCp?: number, preserveAnchor = false) => {
      if (!preserveAnchor) cancelRestore()
      const position = targetCp != null && Number.isInteger(targetCp) && targetCp >= chapter.start_cp && targetCp <= chapter.end_cp
        ? Math.min(targetCp, Math.max(chapter.start_cp, chapter.end_cp - 1)) : null
      if (documentRef.current) documentRef.current.scrollTop = 0
      chapterTopPending.current = position === null && chapter.id !== chapterId
      pendingPage.current = null
      setCursor(null)
      setChapterId(chapter.id)
      setResumeCp(position)
      setResumeExplicit(true)
      setResumeRequestKey(`chapter-navigation:${++chapterNavigationRequest.current}`)
      restoredRef.current = null
      setNotice(null)
      persist(position ?? chapter.start_cp, readingMode, true)
    },
    [persist, readingMode, setCursor, chapterId, cancelRestore],
  )
  const chapterIndex = chapters.data?.findIndex(chapter => chapter.id === chapterId) ?? -1
  const previousChapter = chapterIndex > 0 ? chapters.data?.[chapterIndex - 1] : undefined
  const nextChapter = chapterIndex >= 0 ? chapters.data?.[chapterIndex + 1] : undefined
  const chapterNavigationReason = chapters.isError ? '目录读取失败，请在左侧重新读取目录。'
    : chapters.isPending ? '正在读取目录，请等待完成。'
    : chapterIndex < 0 ? '没有可切换的章节。' : undefined
  const previousReason = chapterNavigationReason ?? (!previousChapter ? '已经是第一章。' : undefined)
  const nextReason = chapterNavigationReason ?? (!nextChapter ? '已经是最后一章。' : undefined)

  useEffect(() => {
    if (content.isFetching || !content.isSuccess || content.data.chapter_id !== chapterId) return
    if (chapterTopPending.current && (nodes.length > 0 || content.data.nodes.length === 0)) {
      chapterTopPending.current = false
      if (documentRef.current) {
        documentRef.current.scrollTop = 0
        if (getComputedStyle(documentRef.current).overflowY === 'visible') documentRef.current.scrollIntoView?.({ block: 'start' })
      }
    }
  }, [nodes, chapterId, content.data, content.isSuccess, content.isFetching])

  const loadNextContentPage = useCallback(() => {
    const next = content.data?.next_cursor
    if (!next || content.data?.chapter_id !== chapterId || content.isFetching || content.isError || pendingPage.current === next) return
    pendingPage.current = next
    setCursor(next)
  }, [chapterId, content.data, content.isFetching, content.isError, setCursor])

  useEffect(() => {
    if (!pureReading || streamCount !== 0) return
    const container = documentRef.current
    if (!container) return
    const loadNearEnd = () => {
      if (container.dataset.layoutAdjusting === 'true' || content.isFetching || content.isError || !content.isSuccess || content.data.chapter_id !== chapterId) return
      if (container.scrollHeight - container.clientHeight - container.scrollTop > container.clientHeight) return
      if (content.data.next_cursor) loadNextContentPage()
      else if (nextChapter && !nextReason) setStreamCount(1)
    }
    container.addEventListener('scroll', loadNearEnd, { passive: true })
    container.addEventListener('reader-layout-ready', loadNearEnd)
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(loadNearEnd)
    observer?.observe(container)
    loadNearEnd()
    return () => { container.removeEventListener('scroll', loadNearEnd); container.removeEventListener('reader-layout-ready', loadNearEnd); observer?.disconnect() }
  }, [pureReading, streamCount, nodes, content.data, content.isFetching, content.isError, content.isSuccess, chapterId, nextChapter, nextReason, loadNextContentPage])

  const exitPureReading = useCallback(() => {
    const container = documentRef.current
    const elements = Array.from(container?.querySelectorAll<HTMLElement>('[data-node-id]') ?? [])
    const cp = findCurrentStartCp(elements, Math.max(0, container?.getBoundingClientRect().top ?? 0))
    const visibleChapter = cp === null ? null : chapters.data?.find(chapter => cp >= chapter.start_cp && cp < chapter.end_cp)
    // Capture before removing the appended chapters; restoration can wait for the
    // regular reader to load that paragraph, including any preceding content pages.
    changeMode(false)
    if (visibleChapter && cp !== null && visibleChapter.id !== chapterId) handleChapterSelect(visibleChapter, cp, true)
  }, [changeMode, chapterId, chapters.data, handleChapterSelect])

  useEffect(() => {
    if (!pureReading) return
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); exitPureReading() }
    }
    window.addEventListener('keydown', escape)
    return () => window.removeEventListener('keydown', escape)
  }, [pureReading, exitPureReading])

  const focusQuote = useCallback((quoteId: string | null | undefined) => {
    if (!quoteId) return
    const target = documentRef.current?.querySelector(`[data-quote-id="${quoteId}"]`)
    target?.scrollIntoView({ block: 'center', behavior: 'smooth' })
  }, [])

  if (!bookId) return <p className="status-error">缺少书籍 ID。</p>

  const encodingLabel = book.data?.active_version
    ? book.data.active_version.encoding === 'xml'
      ? 'EPUB'
      : book.data.active_version.encoding
    : ''

  return (
    <div className="ndr-page ndr-reader" data-focus-mode={pureReading}>
      {pureReading && <button type="button" className="ndr-reader-focus-exit" data-testid="reader-focus-exit" title="退出阅读模式（Esc）" onClick={exitPureReading}>退出阅读模式</button>}
      <header className="ndr-reader-header card ndr-page-header">
        <div>
          <h2>{book.data?.title ?? '载入中…'}</h2>
          <p className="hint">
            {book.data?.format ?? ''}
            {encodingLabel ? ` · ${encodingLabel}` : ''}
            {book.data ? ` · 最后读到：${book.data.last_read_chapter_title ?? activeChapter?.title ?? '尚未记录'}` : ''}
          </p>
        </div>
        <nav className="ndr-book-nav" aria-label="本书导航">
          <Link to={`/books/${bookId}/preview${chapterId ? `?chapterId=${encodeURIComponent(chapterId)}` : ''}`}>预览与处理</Link>
          <Link to={`/books/${bookId}/characters${chapterId ? `?chapterId=${encodeURIComponent(chapterId)}` : ''}`}>全书人物</Link>
          <Link to={`/books/${bookId}/review`} data-testid="reader-review-link">
            待确认 {pending.data?.counts.targets_by_status?.PENDING ?? 0} 项
          </Link>
          <button type="button" onClick={() => setExportOpen(true)} data-testid="open-export">
            <Download size={15} aria-hidden="true" /> 导出
          </button>
          <Link to="/library">返回书架</Link>
        </nav>
      </header>

      <ReaderWorkspace chapterTitle={activeChapter?.title} toolbarActions={
        <button type="button" data-testid="reader-focus-enter" onClick={() => { setSelectedQuote(null); setExportOpen(false); setNotice(null); setStreamCount(0); setVisibleChapterId(chapterId); changeMode(true) }}>阅读模式</button>
      } navigation={
        <aside className="card ndr-reader-sidebar">
          <div className="ndr-sidebar-tabs" role="tablist" aria-label="阅读导航" onKeyDown={event => {
            if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
            event.preventDefault()
            const next = event.key === 'Home' ? 'chapters' : event.key === 'End' ? 'bookmarks' : sidebarTab === 'chapters' ? 'bookmarks' : 'chapters'
            setSidebarTab(next)
            document.getElementById(next === 'chapters' ? 'chapter-tab' : 'bookmark-tab')?.focus()
          }}>
            <button role="tab" id="chapter-tab" aria-selected={sidebarTab === 'chapters'} aria-controls="chapter-panel"
              tabIndex={sidebarTab === 'chapters' ? 0 : -1}
              className={sidebarTab === 'chapters' ? 'ndr-primary' : ''} onClick={() => setSidebarTab('chapters')}><List size={16} aria-hidden="true" />目录</button>
            <button role="tab" id="bookmark-tab" aria-selected={sidebarTab === 'bookmarks'} aria-controls="bookmark-panel"
              tabIndex={sidebarTab === 'bookmarks' ? 0 : -1}
              className={sidebarTab === 'bookmarks' ? 'ndr-primary' : ''} onClick={() => setSidebarTab('bookmarks')}><Bookmark size={16} aria-hidden="true" />书签</button>
          </div>
          <div id="chapter-panel" role="tabpanel" aria-labelledby="chapter-tab" hidden={sidebarTab !== 'chapters'}>
          {chapters.isSuccess && (
            <ChapterNavigation
              key={`${bookId}:${book.data?.active_version_id}`}
              bookId={bookId}
              chapters={chapters.data}
              toc={book.data?.active_version?.toc}
              activeChapterId={chapterId}
              onSelect={handleChapterSelect}
              processingStates={batchChapterProgress}
              onSetProcessingStatus={async (chapter, processed) => {
                const versionId = book.data?.active_version_id
                if (!bookId || !versionId) throw new Error('书籍版本尚未读取完成')
                if (hasChapterQueueWork(bookId, chapter.id)) await cancelChapterProcessing(bookId, chapter.id)
                const saved = await setChapterProcessingStatus(bookId, chapter.id, versionId, processed)
                synchronizeManualChapterStatus(bookId, saved)
                notifyManualChapterStatus(bookId, versionId, chapter.id, processed)
                queryClient.setQueryData<ChapterOut[]>(queryKeys.chapters(bookId), previous =>
                  previous?.map(item => item.id === saved.id ? saved : item))
                return saved
              }}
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
          <ReaderBatchMessage bookId={bookId} />
          <AutomaticProcessing bookId={bookId} bookVersionId={book.data?.active_version_id} chapterId={pureReading ? visibleChapterId ?? chapterId : chapterId} />
          {chapters.isPending && <p className="hint">正在读取目录…</p>}
          </div>
          {(sidebarTab === 'bookmarks' || visitedBookmarks[bookId]) && <div key={bookId} id="bookmark-panel" role="tabpanel" aria-labelledby="bookmark-tab" hidden={sidebarTab !== 'bookmarks'}>
            <p className="hint">点击正文段落旁的书签按钮保存书签。</p>
            <BookmarkList bookId={bookId} activeVersionId={book.data?.active_version_id} />
            <Link className="ndr-button" to={`/books/${bookId}/bookmarks`}>打开独立书签页</Link>
          </div>}
        </aside>
      }>
        <div className="card ndr-reader-main">
        <section className="ndr-reader-content" data-testid="reader-content" ref={documentRef} onScroll={handleScroll}>
      {notice && (
        <p className="hint" data-testid="reader-notice">
          {notice}
        </p>
      )}
      {book.isError && (
        <ReadErrorNotice
          label="书籍读取失败"
          error={book.error}
          retrying={book.isFetching}
          onRetry={() => void book.refetch()}
          testId="book-read-error"
        />
      )}

          {chapterId === null && <p className="hint">这本书没有可显示的章节。</p>}
          {pureReading && chapters.isError && <ReadErrorNotice label="目录读取失败" error={chapters.error} retrying={chapters.isFetching} onRetry={() => void chapters.refetch()} testId="focus-chapters-error" />}
          {content.isPending && chapterId !== null && nodes.length === 0 && <p className="hint">正在读取正文…</p>}
          {content.isError && (!pureReading || nodes.length === 0) && (
            <ReadErrorNotice
              label="正文读取失败"
              error={content.error}
              retrying={content.isFetching}
              onRetry={() => void content.refetch()}
            />
          )}
          {nodes.length > 0 && (
            <>
              <h1 className="ndr-chapter-heading">{activeChapter?.title ?? '正文'}</h1>
              <div className="ndr-quote-legend">
                <label>
                  <input
                    type="checkbox"
                    checked={showCandidates}
                    onChange={(event) => setShowCandidates(event.target.checked)}
                    data-testid="toggle-candidates"
                  />
                  候选引语 {candidates.length} 条（检测到的引号内容，尚未判定说话人）
                  {quotes.hasNextPage ? '（本章还有更多候选未加载）' : ''}
                </label>
                <label>
                  <input
                    type="checkbox"
                    checked={showAnnotations}
                    onChange={(event) => setShowAnnotations(event.target.checked)}
                    data-testid="toggle-annotations"
                  />
                  本章已标注 {annotations.data?.items?.length ?? 0} 句对白
                </label>
                {initialReadingEnabled && <label>
                  阅读模式
                  <select
                    value={readingMode}
                    onChange={(event) =>
                      { const mode = event.target.value as ReadingMode; setReadingModeOverride(mode); persist(book.data?.read_position_cp ?? activeChapter?.start_cp ?? 0, mode, true) }
                    }
                    data-testid="reader-reading-mode"
                  >
                    <option value="initial">初读（试验）</option>
                    <option value="reread">重读</option>
                  </select>
                </label>}
              </div>
              {!pureReading && quotes.isError && (
                <ReadErrorNotice
                  label={quotes.isFetchNextPageError ? '后续候选引语读取失败' : '候选引语读取失败'}
                  error={quotes.error}
                  retrying={quotes.isFetching}
                  onRetry={() => void (quotes.isFetchNextPageError ? quotes.fetchNextPage() : quotes.refetch())}
                  testId="quotes-read-error"
                />
              )}
              {!pureReading && quotes.hasNextPage && !quotes.isFetchNextPageError && (
                <div>
                  <button type="button" disabled={quotes.isFetching}
                    title={quotes.isFetching ? '正在读取候选引语，请等待完成。' : undefined}
                    onClick={() => void quotes.fetchNextPage()}>
                    {quotes.isFetching ? '正在读取候选引语…' : '加载更多候选引语'}
                  </button>
                  {quotes.isFetching && <p className="hint">正在读取候选引语，请等待完成。</p>}
                </div>
              )}
              {!pureReading && readingMode === 'initial' && annotations.data && (
                <p className="hint" data-testid="reader-horizon">
                  初读：只显示到位置 {annotations.data.visible_horizon_cp ?? '—'} 为止的证据
                  {annotations.data.counts.withheld > 0
                    ? `（${annotations.data.counts.withheld} 条后文证据暂不显示）`
                    : ''}
                  {annotations.data.identity_reverts > 0
                    ? `；${annotations.data.identity_reverts} 处身份合并在后文才揭示`
                    : ''}
                </p>
              )}
              {annotations.isError && (
                <p className="hint" data-testid="annotations-error">
                  对白标注读取失败，请稍后重试。
                </p>
              )}
              {!pureReading && showAnnotations && (annotations.data?.legend?.length ?? 0) > 0 && (
                <SpeakerLegend
                  legend={annotations.data?.legend ?? []}
                  onFocus={(item) => focusQuote(item.first_quote_id)}
                />
              )}
              <DocumentRenderer
                bookId={bookId}
                pureReading={pureReading}
                nodes={nodes}
                candidates={showCandidates ? candidates : []}
                annotations={annotationItems}
                pendingReviewQuotes={annotations.data?.pending_review_quotes}
                onQuoteClick={(quoteId) => setSelectedQuote({ quoteId, reviewItemId: null })}
                bookmarkPending={bookmark.isPending}
                onBookmark={(cp, text) => {
                  if (!activeChapter || !book.data?.active_version_id || bookmark.isPending) return
                  const note = window.prompt(`保存这段话为书签：${text.trim().slice(0, 80)}\n备注（可留空，最多 512 字）`, '')
                  if (note !== null) bookmark.mutate({ cp, note: note.slice(0, 512) })
                }}
              />
            </>
          )}
          {pureReading && nodes.length > 0 && content.isFetching && <p className="hint" role="status">正在读取后续正文…</p>}
          {pureReading && nodes.length > 0 && content.isError && <ReadErrorNotice
            label="后续正文读取失败" error={content.error} retrying={content.isFetching}
            onRetry={() => void content.refetch()} testId="focus-content-error" />}
          {!pureReading && content.data?.next_cursor && (
            <button
              type="button"
              onClick={() => setCursor(content.data?.next_cursor ?? null)}
              data-testid="load-more"
            >
              加载本章后续内容
            </button>
          )}
          {pureReading && chapters.data?.slice(chapterIndex + 1, chapterIndex + 1 + streamCount).map((chapter, offset) => {
            const index = chapterIndex + 1 + offset
            return <ContinuousReaderChapter key={`${bookId}:${book.data?.active_version_id}:${chapter.id}`} bookId={bookId}
              versionId={book.data?.active_version_id} chapter={chapter} readingMode={readingMode} showAnnotations={showAnnotations}
              containerRef={documentRef} lastChapter={index === chapters.data!.length - 1}
              onTailReady={() => {
                // Near-end is measured by the tail component. Short chapters can
                // fill the one-screen buffer without becoming the top paragraph.
                if (index === chapterIndex + streamCount && index < chapters.data!.length - 1) setStreamCount(count => count === offset + 1 ? count + 1 : count)
              }} />
          })}
          {pureReading && !nextChapter && content.isSuccess && !content.data.next_cursor && <p className="hint ndr-reader-end" role="status">已到全书末尾</p>}
        </section>
        <nav className="ndr-chapter-navigation" aria-label="章节切换">
          <button type="button" disabled={Boolean(previousReason)}
            title={previousReason ?? `上一章：${previousChapter?.title || '未命名章节'}`}
            onClick={() => { if (previousChapter) handleChapterSelect(previousChapter) }}><ArrowLeft size={16} aria-hidden="true" />上一章</button>
          <button type="button" disabled={Boolean(nextReason)}
            title={nextReason ?? `下一章：${nextChapter?.title || '未命名章节'}`}
            onClick={() => { if (nextChapter) handleChapterSelect(nextChapter) }}>下一章<ArrowRight size={16} aria-hidden="true" /></button>
        </nav>
        </div>
      </ReaderWorkspace>

      <ExportDialog
        bookId={bookId}
        open={exportOpen}
        onClose={() => setExportOpen(false)}
        chapters={chapters.data ?? []}
        readPositionCp={book.data?.read_position_cp ?? 0}
      />

      <QuoteDetailDrawer
        quoteId={selectedQuote?.quoteId ?? null}
        reviewItemId={selectedQuote?.reviewItemId ?? null}
        onClose={() => setSelectedQuote(null)}
        onCorrected={() => void pending.refetch()}
      />
    </div>
  )
}
