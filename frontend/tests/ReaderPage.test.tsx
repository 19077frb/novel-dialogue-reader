import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useQueryClient } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import * as annotationsApi from '../src/api/annotations'
import * as booksApi from '../src/api/books'
import * as bookmarksApi from '../src/api/bookmarks'
import * as batch from '../src/components/BatchProcessor'
import * as profiles from '../src/api/profiles'
import { updateProcessingPreferences } from '../src/processing/preferences'
import * as automatic from '../src/processing/autoProcessing'
import type { ChapterOut, ContentNodeOut } from '../src/api/types'
import ReaderPage, { findReadingAnchor } from '../src/pages/ReaderPage'
import { bookFixture, quoteFixture } from './fixtures'
import { renderRoute } from './helpers'
import { updateGeneralSettings } from '../src/settings/preferences'
import { useReaderLayoutStore } from '../src/stores/readerLayoutStore'

vi.mock(import('../src/api/annotations'), async original => ({
  annotationKeys: (await original()).annotationKeys,
  fetchAnnotations: vi.fn(),
}))

vi.mock(import('../src/api/books'), async original => ({
  queryKeys: (await original()).queryKeys,
  fetchBook: vi.fn(),
  fetchChapters: vi.fn(),
  fetchContent: vi.fn(),
  fetchQuotes: vi.fn(),
  fetchQuoteDetail: vi.fn(() => new Promise<never>(() => {})),
  saveReadingProgress: vi.fn(),
  setChapterProcessingStatus: vi.fn(),
  resourceUrl: (await original()).resourceUrl,
}))

const BOOK = bookFixture(60, { read_position_cp: 30, version: 3 })

const CHAPTERS: ChapterOut[] = [
  { id: 'c1', ordinal: 0, title: '第一章', start_cp: 0, end_cp: 20, source_href: null },
  { id: 'c2', ordinal: 1, title: '第二章', start_cp: 21, end_cp: 60, source_href: null },
] as ChapterOut[]

function nodesFor(chapterId: string): ContentNodeOut[] {
  return [
    {
      node_id: 'n00000',
      node_type: 'paragraph',
      ordinal: 0,
      start_cp: chapterId === 'c2' ? 21 : 0,
      end_cp: chapterId === 'c2' ? 30 : 9,
      chapter_id: chapterId,
      chapter_ordinal: chapterId === 'c2' ? 1 : 0,
      text: chapterId === 'c2' ? '「第二章的正文。」' : '「第一章的正文。」',
      payload: {},
    },
  ] as ContentNodeOut[]
}

function quotesFor(chapterId: string) {
  const start = chapterId === 'c2' ? 21 : 0
  return {
    items: [
      quoteFixture({
        quote_id: `q-${chapterId}`,
        chapter_id: chapterId,
        chapter_ordinal: chapterId === 'c2' ? 1 : 0,
        start_cp: start,
        end_cp: start + 9,
        text: chapterId === 'c2' ? '第二章的正文。' : '第一章的正文。',
        delimited_text: chapterId === 'c2' ? '「第二章的正文。」' : '「第一章的正文。」',
      }),
    ],
    next_cursor: null,
  }
}

describe('ReaderPage', () => {
  afterEach(() => vi.restoreAllMocks())
  it.each(['auto', 'scroll', 'visible'])('自动续读仅恢复正文独立滚动容器，进入时不抢焦点（overflow %s）', async overflowY => {
    vi.mocked(booksApi.fetchBook).mockResolvedValue({ ...BOOK, read_position_cp: 25 })
    const originalStyle = window.getComputedStyle
    const style = vi.spyOn(window, 'getComputedStyle').mockImplementation(element => {
      const result = originalStyle(element)
      if (element.classList.contains('ndr-reader-content')) result.overflowY = overflowY
      return result
    })
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return { top: this.hasAttribute('data-paragraph-start') ? 400 : 100, bottom: 500 } as DOMRect
    })
    const descriptor = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView')
    const scroll = vi.fn()
    Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: scroll })
    try {
      renderRoute('/books/:bookId/read', <ReaderPage />, '/books/b1/read')
      await screen.findByText(/第二章的正文/)
      const container = document.querySelector<HTMLElement>('.ndr-reader-content')!
      await waitFor(() => expect(container.scrollTop).toBe(overflowY === 'visible' ? 0 : 300))
      expect(scroll).not.toHaveBeenCalled()
      expect(screen.getByTestId('reader-focus-enter')).not.toHaveFocus()
    } finally {
      style.mockRestore()
      rect.mockRestore()
      if (descriptor) Object.defineProperty(Element.prototype, 'scrollIntoView', descriptor)
      else Reflect.deleteProperty(Element.prototype, 'scrollIntoView')
    }
  })

  it.each(['auto', 'visible'])('显式正文位置仍定位目标段落并带入视口（overflow %s）', async overflowY => {
    const originalStyle = window.getComputedStyle
    const style = vi.spyOn(window, 'getComputedStyle').mockImplementation(element => {
      const result = originalStyle(element)
      if (element.classList.contains('ndr-reader-content')) result.overflowY = overflowY
      return result
    })
    const descriptor = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView')
    const scroll = vi.fn()
    Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: scroll })
    try {
      renderRoute('/books/:bookId/read', <ReaderPage />, '/books/b1/read?chapterId=c2&positionCp=25')
      await waitFor(() => expect(scroll).toHaveBeenCalledTimes(1))
      expect((scroll.mock.contexts[0] as HTMLElement).dataset.paragraphStart).toBe('21')
      expect(scroll).toHaveBeenCalledWith({ block: 'start' })
    } finally {
      style.mockRestore()
      if (descriptor) Object.defineProperty(Element.prototype, 'scrollIntoView', descriptor)
      else Reflect.deleteProperty(Element.prototype, 'scrollIntoView')
    }
  })

  function longChapterQuotes() {
    const items = Array.from({ length: 501 }, (_, i) => ({
      ...quotesFor('c1').items[0], quote_id: `long-${i}`, start_cp: i * 3, end_cp: i * 3 + 3,
      text: '话', delimited_text: '「话」',
    }))
    vi.mocked(booksApi.fetchContent).mockResolvedValue({
      book_id: 'b1', book_version_id: 'v1', canonical_length_cp: 1503,
      chapter_id: 'c1', start_cp: 0, end_cp: 1503, next_cursor: null,
      nodes: [{ ...nodesFor('c1')[0], text: '「话」'.repeat(501), end_cp: 1503 }],
    })
    vi.mocked(booksApi.fetchQuotes).mockImplementation(async (_id, query) => ({
      items: query?.cursor ? items.slice(500) : items.slice(0, 500),
      next_cursor: query?.cursor ? null : 'next-500',
    }))
    return items
  }

  it('501条候选按需追加，不切断正文，后续候选可打开详情', async () => {
    longChapterQuotes()
    renderRoute('/books/:bookId/read', <ReaderPage />, '/books/b1/read?chapterId=c1')
    await waitFor(() => expect(screen.getAllByTestId('candidate-quote')).toHaveLength(500))
    expect(booksApi.fetchQuotes).toHaveBeenCalledTimes(1)
    expect(screen.getByText(/候选引语 500 条/)).toBeInTheDocument()
    const contentCalls = vi.mocked(booksApi.fetchContent).mock.calls.length
    await userEvent.click(screen.getByRole('button', { name: '加载更多候选引语' }))
    await waitFor(() => expect(screen.getAllByTestId('candidate-quote')).toHaveLength(501))
    expect(booksApi.fetchQuotes).toHaveBeenLastCalledWith('b1', {
      chapterId: 'c1', cursor: 'next-500', limit: 500,
    }, expect.anything())
    expect(booksApi.fetchContent).toHaveBeenCalledTimes(contentCalls)
    expect(screen.queryByRole('button', { name: '加载更多候选引语' })).not.toBeInTheDocument()
    await userEvent.click(screen.getAllByTestId('candidate-quote')[500])
    expect(await screen.findByTestId('quote-detail-drawer')).toBeInTheDocument()
    expect(booksApi.fetchQuoteDetail).toHaveBeenCalledWith('long-500', expect.anything())
  })

  it('后续页失败保留500条，重试只请求失败游标，按ID消除重复候选', async () => {
    const items = longChapterQuotes()
    let attempts = 0
    vi.mocked(booksApi.fetchQuotes).mockImplementation(async (_id, query) => {
      if (!query?.cursor) return { items: items.slice(0, 500), next_cursor: 'next-500' }
      if (++attempts === 1) throw new Error('候选分页暂时不可读')
      return { items: items.slice(499), next_cursor: null }
    })
    renderRoute('/books/:bookId/read', <ReaderPage />, '/books/b1/read?chapterId=c1')
    await screen.findByRole('button', { name: '加载更多候选引语' })
    await userEvent.click(screen.getByRole('button', { name: '加载更多候选引语' }))
    const error = await screen.findByTestId('quotes-read-error')
    expect(error).toHaveTextContent('后续候选引语读取失败：候选分页暂时不可读')
    expect(screen.getAllByTestId('candidate-quote')).toHaveLength(500)
    await userEvent.click(within(error).getByRole('button', { name: '重新读取' }))
    await waitFor(() => expect(screen.getAllByTestId('candidate-quote')).toHaveLength(501))
    expect(vi.mocked(booksApi.fetchQuotes).mock.calls.map(call => call[1]?.cursor)).toEqual([null, 'next-500', 'next-500'])
    expect(screen.queryByTestId('quotes-read-error')).not.toBeInTheDocument()
  })

  it('首次候选读取失败可重试，正文保持显示', async () => {
    vi.mocked(booksApi.fetchQuotes).mockRejectedValueOnce(new Error('候选首次读取失败'))
    renderRoute('/books/:bookId/read', <ReaderPage />, '/books/b1/read?chapterId=c1')
    await screen.findByText(/第一章的正文/)
    const error = await screen.findByTestId('quotes-read-error')
    expect(error).toHaveTextContent('候选引语读取失败：候选首次读取失败')
    await userEvent.click(within(error).getByRole('button', { name: '重新读取' }))
    expect(await screen.findByTestId('candidate-quote')).toBeInTheDocument()
  })

  it('切章时不沿用候选游标，在途旧章响应不能混入新章', async () => {
    let resolveOld!: (page: ReturnType<typeof quotesFor>) => void
    vi.mocked(booksApi.fetchQuotes).mockImplementation(async (_id, query) => {
      if (query?.chapterId === 'c2') return quotesFor('c2')
      if (query?.cursor) return new Promise(resolve => { resolveOld = resolve })
      return { ...quotesFor('c1'), next_cursor: 'old-chapter-cursor' }
    })
    renderRoute('/books/:bookId/read', <ReaderPage />, '/books/b1/read?chapterId=c1')
    await screen.findByRole('button', { name: '加载更多候选引语' })
    await userEvent.click(screen.getByRole('button', { name: '加载更多候选引语' }))
    expect(screen.getByRole('button', { name: '正在读取候选引语…' })).toBeDisabled()
    const oldSignal = vi.mocked(booksApi.fetchQuotes).mock.calls.at(-1)?.[2]
    await userEvent.click(screen.getByRole('button', { name: /第二章/ }))
    await screen.findByText(/第二章的正文/)
    expect(oldSignal?.aborted).toBe(true)
    await act(async () => resolveOld({
      items: [{ ...quotesFor('c2').items[0], quote_id: 'late-old-quote' }], next_cursor: null,
    }))
    expect(screen.getAllByTestId('candidate-quote')).toHaveLength(1)
    expect(screen.getByTestId('candidate-quote')).toHaveAttribute('data-quote-id', 'q-c2')
    expect(booksApi.fetchQuotes).toHaveBeenLastCalledWith('b1', {
      chapterId: 'c2', cursor: null, limit: 500,
    }, expect.anything())
  })

  it('重扫刷新从首页重算游标，书籍版本变化也从首页读取', async () => {
    let revision = 0
    let activeVersion = 'v1'
    const contentFixture = vi.mocked(booksApi.fetchContent).getMockImplementation()!
    vi.mocked(booksApi.fetchContent).mockImplementation(async (...args) => ({
      ...await contentFixture(...args), book_version_id: activeVersion,
    }))
    vi.mocked(booksApi.fetchQuotes).mockImplementation(async (_id, query) => ({
      items: [{ ...quotesFor('c1').items[0], quote_id: `r${revision}-${query?.cursor ?? 'first'}` }],
      next_cursor: query?.cursor ? null : `cursor-r${revision}`,
    }))
    function Fixture() {
      const client = useQueryClient()
      return <><button onClick={() => {
        revision++
        void client.invalidateQueries({ queryKey: ['quotes', 'b1'] })
      }}>测试重扫刷新</button><button onClick={() => {
        activeVersion = 'v2'
        client.setQueryData(booksApi.queryKeys.book('b1'), { ...BOOK, active_version_id: 'v2' })
      }}>测试版本变化</button><ReaderPage /></>
    }
    renderRoute('/books/:bookId/read', <Fixture />, '/books/b1/read?chapterId=c1')
    await screen.findByRole('button', { name: '加载更多候选引语' })
    await userEvent.click(screen.getByRole('button', { name: '加载更多候选引语' }))
    await waitFor(() => expect(booksApi.fetchQuotes).toHaveBeenCalledTimes(2))
    await userEvent.click(screen.getByRole('button', { name: '测试重扫刷新' }))
    await waitFor(() => expect(booksApi.fetchQuotes).toHaveBeenCalledTimes(4))
    expect(vi.mocked(booksApi.fetchQuotes).mock.calls.map(call => call[1]?.cursor))
      .toEqual([null, 'cursor-r0', null, 'cursor-r1'])
    await userEvent.click(screen.getByRole('button', { name: '测试版本变化' }))
    await waitFor(() => expect(booksApi.fetchQuotes).toHaveBeenCalledTimes(5))
    expect(vi.mocked(booksApi.fetchQuotes).mock.calls.at(-1)?.[1]?.cursor).toBeNull()
    expect(await screen.findByRole('button', { name: '加载更多候选引语' })).toBeInTheDocument()
    expect(screen.getByText(/候选引语 1 条/)).toBeInTheDocument()
  })

  it('同步异页完成状态且连续章节完成不会推迟目录刷新，普通进度不刷新正文目录', async () => {
    batch.clearBatchProgress('b1')
    const view = renderRoute('/books/:bookId/read', <ReaderPage />, '/books/b1/read')
    await screen.findByText(/第二章的正文/)
    const initialCatalogCalls = vi.mocked(booksApi.fetchChapters).mock.calls.length
    const initialContentCalls = vi.mocked(booksApi.fetchContent).mock.calls.length
    const initialAnnotationCalls = vi.mocked(annotationsApi.fetchAnnotations).mock.calls.length
    vi.useFakeTimers()
    const startedAt = Date.now()
    const send = (revision: number, catalogRevision: number) => {
      const raw = JSON.stringify({ schema: 1, execution: { bookId: 'b1' }, snapshot: {
        startedAt, revision, catalogRevision, tasks: [],
        chapterStates: { c1: { state: 'processed', pendingTasks: 0, completedWindows: 1, totalWindows: 1, error: null } },
        annotationRevisions: {},
      } })
      act(() => window.dispatchEvent(new StorageEvent('storage', { key: 'ndr:tasks:v1:batch:b1', newValue: raw })))
    }
    try {
      send(1, 1)
      expect(document.querySelector('[data-processing-state="processed"]')).not.toBeNull()
      for (let i = 2; i <= 4; i++) {
        await act(async () => { await vi.advanceTimersByTimeAsync(100) })
        send(i, i)
      }
      expect(booksApi.fetchChapters).toHaveBeenCalledTimes(initialCatalogCalls)
      await act(async () => { await vi.advanceTimersByTimeAsync(100) })
      expect(booksApi.fetchChapters).toHaveBeenCalledTimes(initialCatalogCalls + 1)
      send(5, 4) // Only task progress changed.
      await act(async () => { await vi.advanceTimersByTimeAsync(800) })
      expect(booksApi.fetchChapters).toHaveBeenCalledTimes(initialCatalogCalls + 1)
      expect(booksApi.fetchContent).toHaveBeenCalledTimes(initialContentCalls)
      expect(annotationsApi.fetchAnnotations).toHaveBeenCalledTimes(initialAnnotationCalls)
    } finally {
      view.unmount()
      batch.clearBatchProgress('b1')
      vi.useRealTimers()
    }
  })
  it.each(['initial', 'reread'] as const)('右下角上一章/下一章沿目录切换并保存阅读位置（%s）', async mode => {
    vi.mocked(booksApi.fetchBook).mockResolvedValue({ ...BOOK, reading_mode: mode })
    vi.mocked(booksApi.fetchChapters).mockResolvedValue(CHAPTERS.map((chapter, index) => ({ ...chapter, ordinal: index * 10 })))
    vi.mocked(booksApi.saveReadingProgress).mockResolvedValue({ book_id: 'b1', book_version_id: 'v1', read_position_cp: 0, reading_mode: mode, version: 4 })
    renderRoute('/books/:bookId/read', <ReaderPage />, '/books/b1/read?chapterId=c2')
    await screen.findByText(/第二章的正文/)
    const previous = screen.getByRole('button', { name: '上一章' })
    const next = screen.getByRole('button', { name: '下一章' })
    expect(next).toBeDisabled()
    expect(next).toHaveAttribute('title', '已经是最后一章。')
    const reading = document.querySelector<HTMLElement>('.ndr-reader-content')!
    reading.scrollTop = 500
    await userEvent.click(previous)
    expect(await screen.findByText(/第一章的正文/)).toBeInTheDocument()
    expect(reading.scrollTop).toBe(0)
    await waitFor(() => expect(booksApi.saveReadingProgress).toHaveBeenCalledWith('b1', expect.objectContaining({ readPositionCp: 0, readingMode: mode })))
    expect(previous).toBeDisabled()
    expect(previous).toHaveAttribute('title', '已经是第一章。')
    await userEvent.click(next)
    expect(await screen.findByText(/第二章的正文/)).toBeInTheDocument()
    await waitFor(() => expect(booksApi.saveReadingProgress).toHaveBeenCalledWith('b1', expect.objectContaining({ readPositionCp: 21, readingMode: mode })))
    expect(screen.getByRole('link', { name: '预览与处理' })).toHaveAttribute('href', '/books/b1/preview?chapterId=c2')
  })

  it('布局调整跳过正文与窗口滚动，解锁后继续保存真实阅读位置', async () => {
    vi.mocked(booksApi.saveReadingProgress).mockResolvedValue({ book_id: 'b1', book_version_id: 'v1', read_position_cp: 21, reading_mode: 'initial', version: 4 })
    renderRoute('/books/:bookId/read', <ReaderPage />, '/books/b1/read?chapterId=c2')
    await screen.findByText(/第二章的正文/)
    const section = document.querySelector<HTMLElement>('.ndr-reader-content')!
    vi.spyOn(section, 'getBoundingClientRect').mockReturnValue({ top: 100, bottom: 500 } as DOMRect)
    for (const node of section.querySelectorAll<HTMLElement>('[data-node-id]')) {
      vi.spyOn(node, 'getBoundingClientRect').mockReturnValue({ top: 110, bottom: 160 } as DOMRect)
    }
    vi.useFakeTimers()
    try {
      section.dataset.layoutAdjusting = 'true'
      fireEvent.scroll(section); fireEvent.scroll(window)
      await act(() => vi.advanceTimersByTimeAsync(650))
      expect(booksApi.saveReadingProgress).not.toHaveBeenCalled()
      delete section.dataset.layoutAdjusting
      fireEvent.scroll(section)
      await act(() => vi.advanceTimersByTimeAsync(650))
      expect(booksApi.saveReadingProgress).toHaveBeenCalledWith('b1', expect.objectContaining({ readPositionCp: 21 }))
    } finally { vi.useRealTimers() }
  })

  it('无章节时禁用章节切换，不请求正文或保存位置', async () => {
    vi.mocked(booksApi.fetchChapters).mockResolvedValue([])
    renderRoute('/books/:bookId/read', <ReaderPage />, '/books/b1/read')
    await waitFor(() => expect(screen.getByRole('button', { name: '下一章' })).toHaveAttribute('title', '没有可切换的章节。'))
    expect(screen.getByRole('button', { name: '上一章' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '下一章' })).toBeDisabled()
    expect(booksApi.fetchContent).not.toHaveBeenCalled()
    expect(booksApi.saveReadingProgress).not.toHaveBeenCalled()
  })

  it('目录读取失败时解释禁用原因，正文读取失败时仍允许切换', async () => {
    vi.mocked(booksApi.fetchContent).mockImplementation(async (_bookId, query) => {
      if (query?.chapterId === 'c2') throw new Error('测试正文读取失败')
      return { book_id: 'b1', book_version_id: 'v1', canonical_length_cp: 60,
        chapter_id: 'c1', start_cp: 0, end_cp: 20, nodes: nodesFor('c1'), next_cursor: null }
    })
    const page = renderRoute('/books/:bookId/read', <ReaderPage />, '/books/b1/read?chapterId=c2')
    await screen.findByText(/测试正文读取失败/)
    expect(screen.getByRole('button', { name: '上一章' })).toBeEnabled()
    await userEvent.click(screen.getByRole('button', { name: '上一章' }))
    expect(await screen.findByText(/第一章的正文/)).toBeInTheDocument()
    page.unmount()
    vi.mocked(booksApi.fetchChapters).mockRejectedValue(new Error('测试目录读取失败'))
    renderRoute('/books/:bookId/read', <ReaderPage />, '/books/b1/read')
    await waitFor(() => expect(screen.getByRole('button', { name: '下一章' })).toHaveAttribute('title', '目录读取失败，请在左侧重新读取目录。'))
    expect(screen.getByRole('button', { name: '上一章' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '下一章' })).toBeDisabled()
  })
  it('纯净阅读保留正文节点，退出和 Esc 恢复普通阅读交互', async () => {
    act(() => updateGeneralSettings({ showReviewMarkers: true }))
    renderRoute('/books/:bookId/read', <ReaderPage />, '/books/b1/read?chapterId=c2')
    await screen.findByText(/第二章的正文/)
    const section = document.querySelector<HTMLElement>('.ndr-reader-content')!
    const paragraph = section.querySelector('[data-node-id]')!
    expect(within(section).getByRole('button', { name: /保存书签/ })).toBeInTheDocument()
    await userEvent.click(screen.getByTestId('reader-focus-enter'))
    expect(document.querySelector('.ndr-reader')).toHaveAttribute('data-focus-mode', 'true')
    expect(document.querySelector('.ndr-reader-content')).toBe(section)
    expect(section.querySelector('[data-node-id]')).toBe(paragraph)
    expect(within(section).queryByRole('button', { name: /保存书签/ })).not.toBeInTheDocument()
    expect(within(section).queryByRole('img', { name: '对白待确认' })).not.toBeInTheDocument()
    const annotation = within(section).getByTestId('annotation-span')
    expect(annotation.style.color).toBeTruthy()
    expect(annotation).not.toHaveAttribute('title')
    const calls = vi.mocked(booksApi.fetchQuoteDetail).mock.calls.length
    fireEvent.click(annotation)
    expect(booksApi.fetchQuoteDetail).toHaveBeenCalledTimes(calls)
    await userEvent.click(screen.getByTestId('reader-focus-exit'))
    expect(within(section).getByRole('button', { name: /保存书签/ })).toBeInTheDocument()
    await userEvent.click(screen.getByTestId('reader-focus-enter'))
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(document.querySelector('.ndr-reader')).not.toHaveAttribute('data-focus-mode', 'true')
    expect(section.querySelector('[data-node-id]')).toBe(paragraph)
  })

  it('纯净阅读按顺序追加本章500节点分页和下一章，保留前文与各章初读边界，预载不改变进度', async () => {
    const third = { ...CHAPTERS[1], id: 'c3', ordinal: 2, title: '第三章', start_cp: 61, end_cp: 70 }
    vi.mocked(booksApi.fetchChapters).mockResolvedValue([...CHAPTERS, third])
    vi.mocked(booksApi.fetchContent).mockImplementation(async (_id, query) => ({
      book_id: 'b1', book_version_id: 'v1', canonical_length_cp: 70,
      chapter_id: query?.chapterId ?? null, start_cp: 0, end_cp: 70,
      nodes: query?.chapterId === 'c1'
        ? query?.cursor
          ? [{ ...nodesFor('c1')[0], node_id: 'tail', text: '本章最后一段' }]
          : Array.from({ length: 500 }, (_, index) => ({ ...nodesFor('c1')[0], node_id: `page-${index}` }))
        : query?.chapterId === 'c3' ? [{ ...nodesFor('c2')[0], node_id: 'third', chapter_id: 'c3', start_cp: 61, end_cp: 70, text: '第三章的正文' }] : nodesFor(query?.chapterId ?? 'c1'),
      next_cursor: query?.chapterId === 'c1' && !query?.cursor ? 'tail-page' : null,
    }))
    renderRoute('/books/:bookId/read', <ReaderPage />, '/books/b1/read?chapterId=c1')
    await waitFor(() => expect(screen.getAllByTestId('ndr-node')).toHaveLength(500))
    const section = document.querySelector<HTMLElement>('.ndr-reader-content')!
    const originalBounds = HTMLElement.prototype.getBoundingClientRect
    const streamBounds = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return this.dataset.testid === 'continuous-chapter' ? { top: 1500, bottom: 2000 } as DOMRect : originalBounds.call(this)
    })
    Object.defineProperties(section, { clientHeight: { configurable: true, value: 500 }, scrollHeight: { configurable: true, value: 1500 } })
    await userEvent.click(screen.getByTestId('reader-focus-enter'))
    const first = screen.getAllByTestId('ndr-node')[0]
    section.style.overflowY = 'auto'
    delete section.dataset.layoutAdjusting
    section.scrollTop = 500
    // Layout-driven prefetch is distinct from a user's scroll, which saves progress.
    fireEvent(section, new Event('reader-layout-ready'))
    await screen.findByText('本章最后一段')
    await screen.findByText(/第二章的正文/)
    expect(screen.getAllByTestId('ndr-node')).toHaveLength(502)
    expect(screen.getAllByTestId('ndr-node')[0]).toBe(first)
    expect(section.scrollTop).toBe(500)
    expect(vi.mocked(booksApi.fetchContent).mock.calls.map(call => [call[1]?.chapterId, call[1]?.cursor]))
      .toEqual([['c1', null], ['c1', 'tail-page'], ['c2', null]])
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 650)) })
    expect(booksApi.saveReadingProgress).not.toHaveBeenCalled()
    expect(annotationsApi.fetchAnnotations).toHaveBeenCalledWith('b1', expect.objectContaining({ startCp: 0, endCp: 20, visibleHorizonCp: 20 }), expect.anything())
    expect(annotationsApi.fetchAnnotations).toHaveBeenCalledWith('b1', expect.objectContaining({ startCp: 21, endCp: 60, visibleHorizonCp: 60 }), expect.anything())
    vi.spyOn(section, 'getBoundingClientRect').mockReturnValue({ top: 0, bottom: 500 } as DOMRect)
    vi.spyOn(screen.getByTestId('continuous-chapter'), 'getBoundingClientRect').mockReturnValue({ top: 50, bottom: 800 } as DOMRect)
    for (const node of section.querySelectorAll<HTMLElement>('[data-node-id]')) {
      const visible = Number(node.dataset.startCp) === 21
      vi.spyOn(node, 'getBoundingClientRect').mockReturnValue({ top: visible ? 50 : -100, bottom: visible ? 100 : -50 } as DOMRect)
    }
    fireEvent.scroll(section)
    await screen.findByText('第三章的正文')
    await waitFor(() => expect(booksApi.saveReadingProgress).toHaveBeenCalledWith('b1', expect.objectContaining({ readPositionCp: 21 })))
    expect(screen.getByText('已到全书末尾')).toBeInTheDocument()
    expect(vi.mocked(annotationsApi.fetchAnnotations).mock.calls.filter(call => call[1].startCp === 0)
      .every(call => call[1].visibleHorizonCp === 20)).toBe(true)
    await userEvent.click(screen.getByTestId('reader-focus-exit'))
    await waitFor(() => expect(document.querySelector('[data-testid="continuous-chapter"]')).toBeNull())
    expect(screen.getByText(/第二章的正文/)).toBeInTheDocument()
    expect(screen.queryByText('本章最后一段')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '下一章' })).toHaveAttribute('title', '下一章：第三章')
    streamBounds.mockRestore()
  })

  it('下一短章尾部进入预读范围时继续拼接，不等待视口顶部跨章，也不保存预载章首', async () => {
    vi.mocked(booksApi.fetchChapters).mockResolvedValue([...CHAPTERS,
      { ...CHAPTERS[1], id: 'c3', ordinal: 2, title: '第三章', start_cp: 61, end_cp: 70 },
    ])
    vi.mocked(booksApi.fetchContent).mockImplementation(async (_id, query) => ({
      book_id: 'b1', book_version_id: 'v1', canonical_length_cp: 70,
      chapter_id: query?.chapterId ?? null, start_cp: 0, end_cp: 70, next_cursor: null,
      nodes: query?.chapterId === 'c3'
        ? [{ ...nodesFor('c2')[0], chapter_id: 'c3', start_cp: 61, end_cp: 70, text: '第三章短正文' }]
        : nodesFor(query?.chapterId ?? 'c1'),
    }))
    renderRoute('/books/:bookId/read', <ReaderPage />, '/books/b1/read?chapterId=c1')
    await screen.findByText(/第一章的正文/)
    const section = screen.getByTestId('reader-content')
    Object.defineProperties(section, { clientHeight: { configurable: true, value: 700 }, scrollHeight: { configurable: true, value: 800 } })
    vi.spyOn(section, 'getBoundingClientRect').mockReturnValue({ top: 0, bottom: 700 } as DOMRect)
    // The first chapter remains at the viewport top; the next short chapter is already near the bottom.
    await userEvent.click(screen.getByTestId('reader-focus-enter'))
    delete section.dataset.layoutAdjusting
    fireEvent(section, new Event('reader-layout-ready'))
    await screen.findByText('第三章短正文')
    expect(screen.getAllByTestId('continuous-chapter').map(chapter => chapter.dataset.chapterId)).toEqual(['c2', 'c3'])
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 650)) })
    expect(booksApi.saveReadingProgress).not.toHaveBeenCalled()
  })

  it('纯净续载失败保留本章正文，滚轮不越章，重试仅重读失败分页', async () => {
    let attempts = 0
    vi.mocked(booksApi.fetchChapters).mockResolvedValue([CHAPTERS[0]])
    vi.mocked(booksApi.fetchContent).mockImplementation(async (_id, query) => {
      if (query?.cursor && attempts++ === 0) throw new Error('测试后续分页失败')
      return {
        book_id: 'b1', book_version_id: 'v1', canonical_length_cp: 60,
        chapter_id: query?.chapterId ?? null, start_cp: 0, end_cp: 60,
        nodes: query?.cursor ? [{ ...nodesFor('c1')[0], node_id: 'tail', text: '重试后续正文' }] : nodesFor('c1'),
        next_cursor: query?.cursor ? null : 'tail-page',
      }
    })
    renderRoute('/books/:bookId/read', <ReaderPage />, '/books/b1/read?chapterId=c1')
    await screen.findByText(/第一章的正文/)
    const section = document.querySelector<HTMLElement>('.ndr-reader-content')!
    await userEvent.click(screen.getByTestId('reader-focus-enter'))
    const alert = await screen.findByTestId('focus-content-error')
    expect(alert).toHaveTextContent('测试后续分页失败')
    expect(within(section).getByText(/第一章的正文/)).toBeInTheDocument()
    fireEvent.wheel(section, { deltaY: 100 })
    fireEvent.scroll(section)
    expect(attempts).toBe(1)
    expect(vi.mocked(booksApi.fetchContent).mock.calls.every(call => call[1]?.chapterId === 'c1')).toBe(true)
    await userEvent.click(within(alert).getByRole('button', { name: '重新读取' }))
    await screen.findByText('重试后续正文')
    expect(within(section).getByText(/第一章的正文/)).toBeInTheDocument()
    expect(vi.mocked(booksApi.fetchContent).mock.calls.map(call => call[1]?.cursor)).toEqual([null, 'tail-page', 'tail-page'])
  })

  it('纯净预读下一章失败保留前文与重试入口，恢复后最后一章停止追加', async () => {
    let attempts = 0
    vi.mocked(booksApi.fetchContent).mockImplementation(async (_id, query) => {
      if (query?.chapterId === 'c2' && attempts++ === 0) throw new Error('测试正文读取失败')
      return {
        book_id: 'b1', book_version_id: 'v1', canonical_length_cp: 60,
        chapter_id: query?.chapterId ?? null, start_cp: 0, end_cp: 60,
        nodes: nodesFor(query?.chapterId ?? 'c1'), next_cursor: null,
      }
    })
    renderRoute('/books/:bookId/read', <ReaderPage />, '/books/b1/read?chapterId=c1')
    await screen.findByText(/第一章的正文/)
    await userEvent.click(screen.getByTestId('reader-focus-enter'))
    const section = document.querySelector<HTMLElement>('.ndr-reader-content')!
    const alert = await screen.findByTestId('continuous-content-error')
    expect(alert).toHaveTextContent('后续正文读取失败：测试正文读取失败')
    expect(within(section).getByText(/第一章的正文/)).toBeInTheDocument()
    fireEvent.wheel(section, { deltaY: 100 })
    expect(attempts).toBe(1)
    await userEvent.click(within(alert).getByRole('button', { name: '重新读取' }))
    await screen.findByText(/第二章的正文/)
    const calls = vi.mocked(booksApi.fetchContent).mock.calls.length
    fireEvent.scroll(section)
    fireEvent.wheel(section, { deltaY: 100 })
    expect(booksApi.fetchContent).toHaveBeenCalledTimes(calls)
    expect(screen.getByText('已到全书末尾')).toBeInTheDocument()
    expect(screen.getByTestId('reader-focus-exit')).toBeInTheDocument()
  })

  beforeEach(() => {
    useReaderLayoutStore.setState({ sidebarOpen: true, sidebarSize: 25, tabs: {} })
    act(() => updateGeneralSettings({ showReviewMarkers: false, enableExperimentalFeatures: true, enableInitialReading: true }))
    act(() => batch.clearBatchProgress('b1'))
    vi.mocked(booksApi.setChapterProcessingStatus).mockReset()

    vi.mocked(booksApi.fetchBook).mockReset().mockResolvedValue(BOOK)
    vi.mocked(booksApi.fetchChapters).mockReset().mockResolvedValue(CHAPTERS)
    vi.mocked(booksApi.fetchContent).mockReset().mockImplementation(async (_bookId, query) => ({
      book_id: 'b1',
      book_version_id: 'v1',
      canonical_length_cp: 60,
      chapter_id: query?.chapterId ?? null,
      start_cp: 0,
      end_cp: 60,
      nodes: nodesFor(query?.chapterId ?? 'c1'),
      next_cursor: null,
    }))
    vi.mocked(booksApi.fetchQuotes).mockReset().mockImplementation(async (_bookId, query) =>
      quotesFor(query?.chapterId ?? 'c1'),
    )
    vi.mocked(annotationsApi.fetchAnnotations).mockReset().mockResolvedValue({
      identity_reverts: 0,
      pending_review_quotes: [{ quote_id: 'q-c2', start_cp: 21, end_cp: 30 }],
      book_id: 'b1',
      book_version_id: 'v1',
      reading_mode: 'initial',
      visible_horizon_cp: 30,
      start_cp: 21,
      end_cp: 60,
      items: [
        {
          quote_id: 'q-c2',
          scene_id: 's1',
          start_cp: 21,
          end_cp: 30,
          kind: 'speech',
          assignment: 'EXISTING',
          basis: 'DIRECT',
          status: 'ACCEPTED',
          source: 'MODEL',
          speaker_group_id: 'g1',
          label: 'S1',
          speaker_description: '本章主人公',
          color_index: 0,
          stale: false,
          user_locked: false,
          withheld: false,
        },
      ],
      legend: [
        {
          group_id: 'g1',
          label: 'S1',
          scene_id: 's1',
          color_index: 0,
          first_quote_id: 'q-c2',
          description: '',
          quote_count: 1,
        },
      ],
      counts: {
        total: 1,
        accepted: 1,
        provisional: 0,
        unknown: 0,
        stale: 0,
        withheld: 0,
        unprocessed_quotes: 0,
      },
      scenes: [],
    })
    vi.mocked(booksApi.saveReadingProgress).mockReset().mockResolvedValue({
      book_id: 'b1',
      book_version_id: 'v1',
      read_position_cp: 21,
      reading_mode: 'initial',
      version: 4,
    })
  })

  it.each(['enableExperimentalFeatures', 'enableInitialReading'] as const)('关闭 %s 时旧初读书籍使用重读，重新开启恢复模式选择并保留章节', async key => {
    updateGeneralSettings({ [key]: false })
    renderRoute('/books/:bookId/read', <ReaderPage />, '/books/b1/read?chapterId=c2')
    await screen.findByText(/第二章的正文/)
    await waitFor(() => expect(annotationsApi.fetchAnnotations).toHaveBeenCalledWith('b1',
      expect.objectContaining({ readingMode: 'reread', visibleHorizonCp: null }), expect.anything()))
    expect(screen.queryByTestId('reader-reading-mode')).not.toBeInTheDocument()
    act(() => updateGeneralSettings({ [key]: true }))
    expect(screen.getByRole('option', { name: '初读（试验）' })).toBeInTheDocument()
    await userEvent.selectOptions(screen.getByTestId('reader-reading-mode'), 'initial')
    act(() => updateGeneralSettings({ [key]: false }))
    expect(screen.queryByTestId('reader-reading-mode')).not.toBeInTheDocument()
    await waitFor(() => expect(annotationsApi.fetchAnnotations).toHaveBeenLastCalledWith('b1',
      expect.objectContaining({ readingMode: 'reread', visibleHorizonCp: null }), expect.anything()))
    expect(vi.mocked(booksApi.fetchContent).mock.calls.every(call => call[1]?.chapterId === 'c2')).toBe(true)
  })

  it('目录双击保存状态，不重新读取正文和标注，也不切换当前阅读章', async () => {
    updateGeneralSettings({ doubleClickChapterStatus: true })
    vi.mocked(booksApi.setChapterProcessingStatus).mockImplementation(async (_book, chapterId, _version, processed) => ({
      ...CHAPTERS.find(chapter => chapter.id === chapterId)!, dialogue_processed: Boolean(processed), processing_status_override: processed,
    }))
    renderRoute('/books/:bookId/read', <ReaderPage />, '/books/b1/read')
    const title = await screen.findByText(CHAPTERS[0].title as string)
    await waitFor(() => expect(annotationsApi.fetchAnnotations).toHaveBeenCalled())
    const contentCount = vi.mocked(booksApi.fetchContent).mock.calls.length
    const annotationCount = vi.mocked(annotationsApi.fetchAnnotations).mock.calls.length
    await userEvent.dblClick(title)
    await waitFor(() => expect(title.closest('button')).toHaveAttribute('data-processing-state', 'processed'))
    expect(booksApi.setChapterProcessingStatus).toHaveBeenCalledWith('b1', 'c1', 'v1', true)
    expect(booksApi.fetchContent).toHaveBeenCalledTimes(contentCount)
    expect(annotationsApi.fetchAnnotations).toHaveBeenCalledTimes(annotationCount)
    act(() => updateGeneralSettings({ doubleClickChapterStatus: false }))
  })

  it('双击先撤销本章旧队列，再保存状态并通知自动处理重新检查', async () => {
    const pending = vi.spyOn(batch, 'hasChapterQueueWork').mockReturnValue(true)
    const cancel = vi.spyOn(batch, 'cancelChapterProcessing').mockResolvedValue()
    const notify = vi.spyOn(automatic, 'notifyManualChapterStatus')
    try {
      updateGeneralSettings({ doubleClickChapterStatus: true })
      vi.mocked(booksApi.setChapterProcessingStatus).mockImplementation(async (_book, id, _version, processed) => ({
        ...CHAPTERS.find(chapter => chapter.id === id)!, dialogue_processed: Boolean(processed), processing_status_override: processed,
      }))
      renderRoute('/books/:bookId/read', <ReaderPage />, '/books/b1/read')
      const title = await screen.findByText(CHAPTERS[0].title as string)
      await userEvent.dblClick(title)
      await waitFor(() => expect(title.closest('button')).toHaveAttribute('data-processing-state', 'processed'))
      expect(cancel).toHaveBeenCalledWith('b1', 'c1')
      expect(cancel.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(booksApi.setChapterProcessingStatus).mock.invocationCallOrder[0])
      expect(notify).toHaveBeenLastCalledWith('b1', 'v1', 'c1', true)
      pending.mockReturnValue(false)
      await userEvent.dblClick(title)
      await waitFor(() => expect(title.closest('button')).toHaveAttribute('data-processing-state', 'unprocessed'))
      expect(cancel).toHaveBeenCalledTimes(1)
      expect(notify).toHaveBeenLastCalledWith('b1', 'v1', 'c1', false)
    } finally {
      pending.mockRestore(); cancel.mockRestore(); notify.mockRestore()
      act(() => updateGeneralSettings({ doubleClickChapterStatus: false }))
    }
  })

  it('多级目录同章别名按目标位置重复跳转，不改变上下章顺序', async () => {
    let version = BOOK.version
    vi.mocked(booksApi.saveReadingProgress).mockImplementation(async (_id, input) => ({
      book_id: 'b1', book_version_id: 'v1', read_position_cp: input.readPositionCp,
      reading_mode: input.readingMode, version: ++version,
    }))
    vi.mocked(booksApi.fetchBook).mockResolvedValue({ ...BOOK, active_version: { ...BOOK.active_version!, toc: [
      { id: 'root', parent_id: null, title: '全书目录', chapter_id: null, target_cp: null },
      { id: 'later', parent_id: 'root', title: '第二段目录', chapter_id: 'c2', target_cp: 40 },
      { id: 'early', parent_id: 'later', title: '首段目录', chapter_id: 'c2', target_cp: 21 },
      { id: 'terminal', parent_id: 'root', title: '章末目录', chapter_id: 'c2', target_cp: 60 },
    ] } })
    const descriptor = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView')
    const scroll = vi.fn()
    Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: scroll })
    vi.mocked(booksApi.fetchContent).mockImplementation(async (_bookId, query) => ({
      book_id: 'b1', book_version_id: 'v1', canonical_length_cp: 60, chapter_id: query?.chapterId ?? null,
      start_cp: 0, end_cp: 60, next_cursor: null,
      nodes: query?.chapterId === 'c2' ? [...nodesFor('c2'), { ...nodesFor('c2')[0], node_id: 'later',
        ordinal: 1, start_cp: 40, end_cp: 60, text: '目录目标正文。' }] : nodesFor('c1'),
    }))
    const view = renderRoute('/books/:bookId/read', <ReaderPage />, '/books/b1/read?chapterId=c2')
    try {
      await screen.findByText(/第二章的正文/)
      const originalParagraph = document.querySelector('[data-paragraph-start="21"]')
      const contentCalls = vi.mocked(booksApi.fetchContent).mock.calls.length
      fireEvent.click(screen.getByRole('button', { name: '收起第二段目录' }))
      expect(document.querySelector('[data-paragraph-start="21"]')).toBe(originalParagraph)
      expect(booksApi.fetchContent).toHaveBeenCalledTimes(contentCalls)
      expect(booksApi.saveReadingProgress).not.toHaveBeenCalled()
      fireEvent.click(screen.getByRole('button', { name: '展开第二段目录' }))
      for (const [title, position, paragraph] of [['第二段目录', '40', '40'], ['首段目录', '21', '21'],
        ['第二段目录', '40', '40'], ['章末目录', '59', '40']] as const) {
        scroll.mockClear()
        await userEvent.click(screen.getByText(title, { selector: '.ndr-chapter-title' }))
        await waitFor(() => expect(scroll).toHaveBeenCalledTimes(1))
        expect((scroll.mock.contexts.at(-1) as HTMLElement).dataset.paragraphStart).toBe(paragraph)
        await waitFor(() => expect(booksApi.saveReadingProgress).toHaveBeenLastCalledWith('b1', expect.objectContaining({ readPositionCp: Number(position) })))
        expect(document.querySelector('[data-paragraph-start="21"]')).toBe(originalParagraph)
        expect(booksApi.fetchContent).toHaveBeenCalledTimes(contentCalls)
      }
      await userEvent.click(screen.getByRole('button', { name: '上一章' }))
      await screen.findByText(/第一章的正文/)
      expect(screen.getByRole('button', { current: true })).toHaveTextContent('第一章')
    } finally {
      view.unmount()
      if (descriptor) Object.defineProperty(Element.prototype, 'scrollIntoView', descriptor)
      else Reflect.deleteProperty(Element.prototype, 'scrollIntoView')
    }
  })

  it('侧栏书签每次点击都重新定位，同章不同书签和手动换章后也能跳转', async () => {
    const fetchMarks = vi.spyOn(bookmarksApi, 'fetchBookmarks').mockResolvedValue({ items: [21, 40].map(position => ({
      id: `mark-${position}`, version: 1, book_id: 'b1', book_version_id: 'v1', chapter_id: 'c2',
      chapter_title: '第二章', position_cp: position, excerpt: `书签${position}`, note: '', created_at: '2026-09-28T00:00:00Z',
    })), next_cursor: null } as never)
    const descriptor = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView')
    const scroll = vi.fn()
    Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: scroll })
    vi.mocked(booksApi.fetchContent).mockImplementation(async (_bookId, query) => ({
      book_id: 'b1', book_version_id: 'v1', canonical_length_cp: 60, chapter_id: query?.chapterId ?? null,
      start_cp: 0, end_cp: 60, next_cursor: null,
      nodes: query?.chapterId === 'c2' ? [...nodesFor('c2'), { ...nodesFor('c2')[0], node_id: 'later',
        ordinal: 1, start_cp: 40, end_cp: 45, text: '第二段正文。' }] : nodesFor('c1'),
    }))
    function Fixture() {
      const client = useQueryClient()
      return <><button onClick={() => {
        void client.invalidateQueries({ queryKey: booksApi.queryKeys.book('b1') })
        void client.invalidateQueries({ queryKey: booksApi.queryKeys.chapters('b1') })
      }}>测试刷新资料</button><ReaderPage /></>
    }
    const view = renderRoute('/books/:bookId/read', <Fixture />, '/books/b1/read?chapterId=c2')
    try {
      await screen.findByText(/第二章的正文/)
      await userEvent.click(screen.getByRole('tab', { name: '书签' }))
      const links = await screen.findAllByRole('link', { name: '跳转阅读' })
      const targetPosition = () => (scroll.mock.contexts.at(-1) as HTMLElement)?.dataset.paragraphStart
      for (let i = 1; i <= 3; i++) {
        scroll.mockClear()
        await userEvent.click(links[0])
        await waitFor(() => expect(scroll).toHaveBeenCalledTimes(1))
        expect(targetPosition()).toBe('21')
      }
      scroll.mockClear()
      await userEvent.click(links[1])
      await waitFor(() => expect(scroll).toHaveBeenCalledTimes(1))
      expect(targetPosition()).toBe('40')
      await userEvent.click(links[0])
      await userEvent.click(screen.getByRole('tab', { name: '目录' }))
      await userEvent.click(screen.getByRole('button', { name: /第一章/ }))
      await screen.findByText(/第一章的正文/)
      scroll.mockClear()
      const calls = vi.mocked(booksApi.fetchChapters).mock.calls.length
      vi.mocked(booksApi.fetchBook).mockResolvedValue({ ...BOOK, version: 4, read_position_cp: 40 })
      await userEvent.click(screen.getByRole('button', { name: '测试刷新资料' }))
      await waitFor(() => expect(booksApi.fetchChapters).toHaveBeenCalledTimes(calls + 1))
      expect(screen.getByRole('button', { current: true })).toHaveTextContent('第一章')
      expect(scroll).not.toHaveBeenCalled()
      await userEvent.click(screen.getByRole('tab', { name: '书签' }))
      await userEvent.click(screen.getAllByRole('link', { name: '跳转阅读' })[0])
      await screen.findByText(/第二章的正文/)
      await waitFor(() => expect(targetPosition()).toBe('21'))
      expect(scroll).toHaveBeenCalledTimes(1)
      // Jumping does not trap the sidebar: the directory tab remains selectable.
      await userEvent.click(screen.getByRole('tab', { name: '目录' }))
      expect(screen.getByRole('tab', { name: '目录' })).toHaveAttribute('aria-selected', 'true')
    } finally {
      view.unmount(); fetchMarks.mockRestore()
      if (descriptor) Object.defineProperty(Element.prototype, 'scrollIntoView', descriptor)
      else Reflect.deleteProperty(Element.prototype, 'scrollIntoView')
    }
  })

  it('合卷等读者选定起点才调度自动处理，保存位置后不强制切回书签', async () => {
    useReaderLayoutStore.setState({ sidebarOpen: false })
    vi.mocked(booksApi.fetchBook).mockResolvedValue({ ...BOOK, format: 'SET', read_position_cp: 0, read_position_version_id: null })
    vi.spyOn(bookmarksApi, 'fetchBookmarks').mockResolvedValue({ items: [{
      id: 'm', book_id: 'b1', book_version_id: 'v1', chapter_id: 'c2', chapter_title: '第二章',
      position_cp: 21, volume_number: 2, note: '上次读到', excerpt: '', version: 1, created_at: '2026-09-28T00:00:00Z',
      updated_at: '2026-09-28T00:00:00Z',
    }], next_cursor: null })
    vi.spyOn(profiles, 'fetchProfiles').mockResolvedValue([{ id: 'p' }] as never)
    const schedule = vi.spyOn(automatic, 'scheduleAutomaticProcessing').mockResolvedValue(undefined)
    updateProcessingPreferences({ profileId: 'p' })
    updateGeneralSettings({ autoProcessing: true })
    vi.useFakeTimers()
    const view = renderRoute('/books/:bookId/read', <ReaderPage />, '/books/b1/read')
    const tick = async () => {
      // Flush dependent query results before advancing the automatic processing timer.
      for (let i = 0; i < 5; i++) await act(async () => { await vi.advanceTimersByTimeAsync(800) })
    }
    try {
      await tick()
      expect(screen.getByRole('tab', { name: '书签' })).toHaveAttribute('aria-selected', 'true')
      expect(schedule).not.toHaveBeenCalled()
      expect(booksApi.saveReadingProgress).not.toHaveBeenCalled()
      fireEvent.click(screen.getByRole('link', { name: /跳转阅读，第 2 卷/ }))
      await tick()
      fireEvent.click(screen.getByRole('tab', { name: '目录' }))
      await tick()
      expect(screen.getByRole('tab', { name: '目录' })).toHaveAttribute('aria-selected', 'true')
      expect(schedule).toHaveBeenCalled()
      expect(schedule.mock.calls.every(([, , chapterId]) => chapterId === 'c2')).toBe(true)
    } finally {
      view.unmount()
      vi.useRealTimers()
      updateGeneralSettings({ autoProcessing: false })
      updateProcessingPreferences({ profileId: '' })
    }
  })

  it('切换目录和隐藏导航保留未保存备注，不重新读取正文或写位置', async () => {
    const fetchMarks = vi.spyOn(bookmarksApi, 'fetchBookmarks').mockResolvedValue({ items: [{
      id: 'draft-mark', version: 1, book_id: 'b1', book_version_id: 'v1', chapter_id: 'c2',
      chapter_title: '第二章', position_cp: 21, excerpt: '书签正文', note: '', created_at: '2026-09-28T00:00:00Z',
    }], next_cursor: null } as never)
    const view = renderRoute('/books/:bookId/read', <ReaderPage />, '/books/b1/read?chapterId=c2')
    try {
      const document = await screen.findByTestId('document-renderer')
      expect(fetchMarks).not.toHaveBeenCalled()
      await userEvent.click(screen.getByRole('tab', { name: '书签' }))
      await userEvent.click(await screen.findByText('编辑备注'))
      const note = screen.getByLabelText('书签备注')
      fireEvent.change(note, { target: { value: '尚未保存' } })
      const fetchCount = vi.mocked(booksApi.fetchContent).mock.calls.length
      const saveCount = vi.mocked(booksApi.saveReadingProgress).mock.calls.length
      await userEvent.click(screen.getByRole('tab', { name: '目录' }))
      await userEvent.click(screen.getByRole('tab', { name: '书签' }))
      expect(screen.getByLabelText('书签备注')).toBe(note)
      expect(note).toHaveValue('尚未保存')
      await userEvent.click(screen.getByRole('button', { name: '隐藏阅读导航' }))
      await userEvent.click(screen.getByRole('button', { name: '显示阅读导航' }))
      expect(note).toHaveValue('尚未保存')
      expect(screen.getByTestId('document-renderer')).toBe(document)
      expect(booksApi.fetchContent).toHaveBeenCalledTimes(fetchCount)
      expect(booksApi.saveReadingProgress).toHaveBeenCalledTimes(saveCount)
    } finally { view.unmount(); fetchMarks.mockRestore() }
  })

  it('按书签位置打开对应章节并渲染正文', async () => {
    // 目录标签已为侧栏命名，内容区无需重复标题。
    renderRoute('/books/:bookId/read', <ReaderPage />, '/books/b1/read')

    expect(await screen.findByText(/第二章的正文/)).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: '目录' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.queryByRole('heading', { name: '目录' })).not.toBeInTheDocument()
    expect(screen.getByRole('navigation', { name: '章节导航' })).toBeInTheDocument()
    const active = screen.getByRole('button', { current: true })
    expect(active).toHaveTextContent('第二章')
    expect(screen.getByRole('link', { name: '预览与处理' })).toHaveAttribute('href', '/books/b1/preview?chapterId=c2')
  })

  it('删除前文按钮，书签跳转保留章首并自动加载到目标分页', async () => {
    vi.mocked(booksApi.fetchContent).mockImplementation(async (_bookId, query) => ({
      book_id: 'b1', book_version_id: 'v1', canonical_length_cp: 60,
      chapter_id: query?.chapterId ?? null, start_cp: 21, end_cp: 60,
      nodes: query?.cursor
        ? [{ ...nodesFor('c2')[0], node_id: 'later', start_cp: 40, end_cp: 45, text: '目标句子。' }]
        : nodesFor('c2'),
      next_cursor: query?.cursor ? null : 'second-page',
    }))
    renderRoute('/books/:bookId/read', <ReaderPage />, '/books/b1/read?chapterId=c2&positionCp=40')
    expect(await screen.findByText(/目标句子/)).toBeInTheDocument()
    expect(screen.getByText(/第二章的正文/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '查看本章前文' })).not.toBeInTheDocument()
    expect(vi.mocked(booksApi.fetchContent).mock.calls).toHaveLength(2)
    for (const [, query] of vi.mocked(booksApi.fetchContent).mock.calls) expect(query?.startCp).toBeUndefined()
  })

  it('书籍读取失败时显示具体错误并允许重新读取', async () => {
    vi.mocked(booksApi.fetchBook).mockRejectedValueOnce(new Error('数据库暂时繁忙'))
    renderRoute('/books/:bookId/read', <ReaderPage />, '/books/b1/read')

    expect(await screen.findByTestId('book-read-error')).toHaveTextContent(
      '书籍读取失败：数据库暂时繁忙',
    )
    vi.mocked(booksApi.fetchBook).mockResolvedValueOnce(BOOK)
    await userEvent.click(screen.getByRole('button', { name: '重新读取' }))

    expect(await screen.findByText(/第二章的正文/)).toBeInTheDocument()
  })

  it('返回链接的章节优先于旧书签，后续手动换章不会被链接覆盖', async () => {
    renderRoute('/books/:bookId/read', <ReaderPage />, '/books/b1/read?chapterId=c1')
    expect(await screen.findByText(/第一章的正文/)).toBeInTheDocument()
    expect(screen.getByRole('button', { current: true })).toHaveTextContent('第一章')
    await userEvent.click(screen.getByRole('button', { name: /第二章/ }))
    expect(await screen.findByText(/第二章的正文/)).toBeInTheDocument()
    expect(screen.getByRole('button', { current: true })).toHaveTextContent('第二章')
  })

  it.each([
    [null, null, true, '', 'cover'],
    ['v1', null, true, '', 'cover'],
    ['v1', 'plate', true, '', 'plate'],
    ['v1', 'c1', true, '', 'c1'],
    ['v1', 'plate', false, '', 'cover'],
    ['old', 'plate', true, '', 'cover'],
    ['v1', 'plate', true, '?chapterId=cover&positionCp=0', 'cover'],
  ] as const)('共用起点时按进度与显式跳转定位（%s, %s, %s, %s）', async (version, chapter, resume, query, expected) => {
    vi.mocked(booksApi.fetchBook).mockResolvedValue({
      ...BOOK, read_position_cp: 0, read_position_version_id: version, read_position_chapter_id: chapter,
    })
    vi.mocked(booksApi.fetchChapters).mockResolvedValue([
      { ...CHAPTERS[0], id: 'cover', title: '封面', end_cp: 0 },
      { ...CHAPTERS[0], id: 'plate', title: '插页', ordinal: 1, end_cp: 0 },
      { ...CHAPTERS[0], ordinal: 2 },
    ])
    act(() => updateGeneralSettings({ resumeReading: resume }))
    try {
      renderRoute('/books/:bookId/read', <ReaderPage />, '/books/b1/read' + query)
      await waitFor(() => expect(booksApi.fetchContent).toHaveBeenCalledWith('b1',
        expect.objectContaining({ chapterId: expected }), expect.anything()))
      if (query) await waitFor(() => expect(booksApi.saveReadingProgress).toHaveBeenCalledWith('b1',
        expect.objectContaining({ readPositionChapterId: expected, readPositionCp: 0 })))
    } finally {
      act(() => updateGeneralSettings({ resumeReading: true }))
    }
  })

  it('无效或外书章节链接回退到本书书签章节', async () => {
    renderRoute('/books/:bookId/read', <ReaderPage />, '/books/b1/read?chapterId=foreign-chapter')
    expect(await screen.findByText(/第二章的正文/)).toBeInTheDocument()
  })

  it('切换章节时保存阅读位置', async () => {
    renderRoute('/books/:bookId/read', <ReaderPage />, '/books/b1/read')
    await screen.findByText(/第二章的正文/)

    await userEvent.click(screen.getByRole('button', { name: /第一章/ }))

    await waitFor(() => expect(booksApi.saveReadingProgress).toHaveBeenCalledTimes(1))
    expect(booksApi.saveReadingProgress).toHaveBeenCalledWith('b1', {
      bookVersionId: 'v1',
      readPositionCp: 0,
      readPositionChapterId: 'c1',
      readingMode: 'initial',
      expectedVersion: 3,
    })
    expect(await screen.findByText(/第一章的正文/)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: '预览与处理' })).toHaveAttribute('href', '/books/b1/preview?chapterId=c1')
  })

  it('显示候选引语覆盖，并可关闭（覆盖不等于识别结果）', async () => {
    renderRoute('/books/:bookId/read', <ReaderPage />, '/books/b1/read')

    const marks = await screen.findAllByTestId('candidate-quote')
    expect(marks).toHaveLength(1)
    expect(marks[0]).toHaveTextContent('「第二章的正文。」')
    expect(screen.getByText(/候选引语 1 条/)).toBeInTheDocument()

    await userEvent.click(screen.getByTestId('toggle-candidates'))
    await waitFor(() => expect(screen.queryAllByTestId('candidate-quote')).toHaveLength(0))
  })

  it('保存的开关显示当前队列标记，关闭人物和候选显示后仍保留', async () => {
    updateGeneralSettings({ showReviewMarkers: true })
    renderRoute('/books/:bookId/read', <ReaderPage />, '/books/b1/read')
    expect(await screen.findByRole('img', { name: '对白待确认' })).toBeInTheDocument()
    await userEvent.click(screen.getByTestId('toggle-candidates'))
    await userEvent.click(screen.getByTestId('toggle-annotations'))
    expect(screen.queryByTestId('annotation-span')).not.toBeInTheDocument()
    expect(screen.getByRole('img', { name: '对白待确认' })).toBeInTheDocument()
    act(() => updateGeneralSettings({ showReviewMarkers: false }))
    expect(screen.queryByRole('img', { name: '对白待确认' })).not.toBeInTheDocument()
  })

  it('显示后端投影的颜色/编号，并可关闭标注（原文不变）', async () => {
    renderRoute('/books/:bookId/read', <ReaderPage />, '/books/b1/read')
    await screen.findByText(/第二章的正文/)

    const span = screen.getByTestId('annotation-span')
    expect(span).toHaveTextContent('「第二章的正文。」')
    expect(screen.getAllByTestId('annotation-label')[0]).toHaveTextContent('〔S1〕')
    expect(screen.getByTestId('speaker-legend')).toHaveTextContent('S1')
    expect(screen.getByText(/已标注 1 句对白/)).toBeInTheDocument()

    const callsBefore = vi.mocked(annotationsApi.fetchAnnotations).mock.calls.length
    await userEvent.click(screen.getByTestId('toggle-annotations'))
    await waitFor(() => expect(screen.queryByTestId('annotation-span')).toBeNull())
    expect(screen.getByText(/第二章的正文/)).toBeInTheDocument()
    // 只改显示：不会重新拉取投影，也不会有任何模型调用
    expect(vi.mocked(annotationsApi.fetchAnnotations).mock.calls.length).toBe(callsBefore)
  })

  it('切到重读模式会按新阅读模式重新取投影', async () => {
    renderRoute('/books/:bookId/read', <ReaderPage />, '/books/b1/read')
    await screen.findByText(/第二章的正文/)

    await userEvent.selectOptions(screen.getByTestId('reader-reading-mode'), 'reread')
    await waitFor(() =>
      expect(
        vi.mocked(annotationsApi.fetchAnnotations).mock.calls.some(
          (call) => (call[1] as { readingMode?: string } | undefined)?.readingMode === 'reread',
        ),
      ).toBe(true),
    )
  })

  it('findReadingAnchor 取第一个进入视口的节点', () => {
    const make = (top: number, startCp: number) =>
      ({
        getBoundingClientRect: () => ({ top }),
        dataset: { startCp: String(startCp) },
      }) as unknown as HTMLElement

    expect(findReadingAnchor([])).toBeNull()
    expect(findReadingAnchor([make(-50, 5), make(10, 20)])?.cp).toBe(20)
    expect(findReadingAnchor([make(-50, 5), make(-10, 9)])?.cp).toBe(9)
    const partiallyVisible = { getBoundingClientRect: () => ({ top: -50, bottom: 30 }), dataset: { startCp: '5' } } as unknown as HTMLElement
    expect(findReadingAnchor([partiallyVisible, make(40, 20)])?.cp).toBe(5)
  })
})
