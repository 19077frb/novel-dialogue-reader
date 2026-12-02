import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef, type RefObject } from 'react'
import { annotationKeys, fetchAnnotations } from '../api/annotations'
import { fetchContent } from '../api/books'
import type { ChapterOut, ReadingMode } from '../api/types'
import { useBatchAnnotationRevisions } from './BatchProcessor'
import { DocumentRenderer } from './DocumentRenderer'
import { ReadErrorNotice } from './ReadErrorNotice'

/** A read-only chapter in the continuous stream; fetching never changes reading progress. */
export function ContinuousReaderChapter({ bookId, versionId, chapter, readingMode, showAnnotations, containerRef, onTailReady, lastChapter }: {
  bookId: string
  versionId: string | null | undefined
  chapter: ChapterOut
  readingMode: ReadingMode
  showAnnotations: boolean
  containerRef: RefObject<HTMLElement>
  onTailReady: () => void
  lastChapter: boolean
}) {
  const section = useRef<HTMLElement>(null)
  const client = useQueryClient()
  const revisions = useBatchAnnotationRevisions(bookId)
  const horizon = readingMode === 'initial' ? chapter.end_cp : null
  const content = useInfiniteQuery({
    queryKey: ['reader-continuous-content', bookId, versionId, chapter.id],
    initialPageParam: null as string | null,
    queryFn: async ({ signal, pageParam }) => {
      const result = await fetchContent(bookId, { chapterId: chapter.id, cursor: pageParam, limit: 500 }, signal)
      if (result.book_version_id !== versionId) throw new Error('原文版本已改变，请退出纯净阅读后重新打开。')
      return result
    },
    getNextPageParam: page => page.next_cursor ?? undefined,
  })
  const annotations = useQuery({
    queryKey: annotationKeys.range(bookId, chapter.start_cp, chapter.end_cp, readingMode, horizon),
    queryFn: ({ signal }) => fetchAnnotations(bookId, { startCp: chapter.start_cp, endCp: chapter.end_cp, readingMode, visibleHorizonCp: horizon }, signal),
    enabled: chapter.end_cp > chapter.start_cp,
  })
  const revision = revisions[chapter.id] ?? 0
  useEffect(() => {
    if (!revision) return
    const timer = window.setTimeout(() => {
      void client.invalidateQueries({ queryKey: annotationKeys.range(bookId, chapter.start_cp, chapter.end_cp, readingMode, horizon), exact: true })
    }, 300)
    return () => window.clearTimeout(timer)
  }, [bookId, chapter.id, chapter.start_cp, chapter.end_cp, readingMode, horizon, revision, client])

  useEffect(() => {
    const container = containerRef.current
    if (!container) return
    const check = () => {
      if (!section.current || container.dataset.layoutAdjusting === 'true' || content.isFetching || content.isError) return
      const nearEnd = section.current.getBoundingClientRect().bottom - container.getBoundingClientRect().bottom <= container.clientHeight
      if (!nearEnd) return
      if (content.hasNextPage) void content.fetchNextPage()
      else if (content.isSuccess) onTailReady()
    }
    container.addEventListener('scroll', check, { passive: true })
    container.addEventListener('reader-layout-ready', check)
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(check)
    if (section.current) observer?.observe(section.current)
    check()
    return () => { container.removeEventListener('scroll', check); container.removeEventListener('reader-layout-ready', check); observer?.disconnect() }
  }, [containerRef, content.isFetching, content.isError, content.isSuccess, content.hasNextPage, content.fetchNextPage, content.data, onTailReady])

  const nodes = content.data?.pages.flatMap(page => page.nodes) ?? []
  return <section className="ndr-continuous-chapter" ref={section} data-testid="continuous-chapter" data-chapter-id={chapter.id}>
    <h1 className="ndr-chapter-heading">{chapter.title}</h1>
    <DocumentRenderer bookId={bookId} nodes={nodes} annotations={showAnnotations ? annotations.data?.items ?? [] : []} pureReading />
    {annotations.isError && <ReadErrorNotice label="对白标注读取失败" error={annotations.error} retrying={annotations.isFetching} onRetry={() => void annotations.refetch()} testId="continuous-annotations-error" />}
    {content.isFetching && <p className="hint" role="status">正在读取后续正文…</p>}
    {content.isError && <ReadErrorNotice label="后续正文读取失败" error={content.error} retrying={content.isFetching}
      onRetry={() => void (content.isFetchNextPageError ? content.fetchNextPage() : content.refetch())} testId="continuous-content-error" />}
    {lastChapter && content.isSuccess && !content.hasNextPage && <p className="hint ndr-reader-end" role="status">已到全书末尾</p>}
  </section>
}
