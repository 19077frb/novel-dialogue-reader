import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import * as booksApi from '../src/api/books'
import * as profilesApi from '../src/api/profiles'
import * as reviewApi from '../src/api/review'
import type { ReviewItemOut, ReviewQueueResponse } from '../src/api/types'
import ReviewPage from '../src/pages/ReviewPage'
import { bookFixture } from './fixtures'
import { renderRoute } from './helpers'

vi.mock(import('../src/api/books'), async original => ({
  queryKeys: (await original()).queryKeys,
  fetchBook: vi.fn(),
  fetchChapters: vi.fn(),
  fetchGaps: vi.fn(),
  fetchQuoteDetail: vi.fn(),
}))

vi.mock(import('../src/api/profiles'), () => import('./profileListMock'))

vi.mock(import('../src/api/review'), async original => ({
  reviewKeys: (await original()).reviewKeys,
  fetchReviewQueue: vi.fn(),
  cleanupDependencyReviews: vi.fn(),
  fetchReviewItemDetail: vi.fn(),
  submitGapCorrection: vi.fn(),
  submitQuoteCorrection: vi.fn(),
  undoCorrection: vi.fn(),
  deferReviewItem: vi.fn(),
  flagReviewItem: vi.fn(),
  recheckQuote: vi.fn(),
}))

const BOOK = bookFixture(60)

function quoteReview(id: string, reason: ReviewItemOut['reason']): ReviewItemOut {
  return {
    id,
    target_type: 'quote',
    quote_id: 'q1',
    gap_id: null,
    target_text: '「雨停了。」',
    reason,
    queue_status: 'PENDING',
    candidates: {},
    annotation_version: 2,
    resolved_by_correction_id: null,
    version: 1,
    created_at: '2026-09-28T00:00:00+00:00',
    updated_at: '2026-09-28T00:00:00+00:00',
  }
}

const QUEUE: ReviewQueueResponse = {
  items: [
    quoteReview('r1', 'LOW_CONFIDENCE'),
    quoteReview('r1b', 'AMBIGUOUS_SPEAKER'),
    {
      id: 'r2',
      target_type: 'gap',
      quote_id: null,
      gap_id: 'gap1',
      target_text: '少女合上伞。',
      reason: 'SCENE_BOUNDARY',
      queue_status: 'PENDING',
      candidates: {},
      annotation_version: null,
      resolved_by_correction_id: null,
      version: 1,
      created_at: '2026-09-28T00:00:01+00:00',
      updated_at: '2026-09-28T00:00:01+00:00',
    },
  ],
  next_cursor: null,
  counts: {
    total: 3,
    by_status: { PENDING: 3 },
    by_reason: { LOW_CONFIDENCE: 1, AMBIGUOUS_SPEAKER: 1, SCENE_BOUNDARY: 1 },
    targets_total: 2,
    targets_by_status: { PENDING: 2 },
  },
}

describe('ReviewPage', () => {
  it('待确认跨页去重并按需读取后续批次', async () => {
    const rows = Array.from({ length: 21 }, (_, i) => ({ ...QUEUE.items![0], id: `r${i}`, quote_id: `q${i}`, target_text: `「测试对白 ${i}」` }))
    vi.mocked(reviewApi.fetchReviewQueue).mockImplementation(async (_book, filters) => ({
      ...QUEUE, items: filters?.cursor ? [rows[20], { ...rows[20], id: 'other-reason', reason: 'UNKNOWN_SPEAKER' }] : rows,
      next_cursor: filters?.cursor ? null : 'next',
    }) as never)
    renderRoute('/books/:bookId/review', <ReviewPage />, '/books/b1/review')
    await screen.findByText('「测试对白 0」')
    const nav = screen.getByRole('navigation', { name: '待确认分页' })
    expect(screen.getByText('「测试对白 20」')).not.toBeVisible()
    await userEvent.click(within(nav).getByRole('button', { name: '下一页' }))
    expect(reviewApi.fetchReviewQueue).toHaveBeenCalledTimes(1)
    await userEvent.click(within(nav).getByRole('button', { name: '下一页' }))
    await waitFor(() => expect(screen.getByText('原因：无法确定说话人')).toBeVisible())
    expect(screen.getAllByText('「测试对白 20」')).toHaveLength(1)
    expect(reviewApi.fetchReviewQueue).toHaveBeenCalledWith('b1', expect.objectContaining({ cursor: 'next' }), expect.anything())
  })
  beforeEach(() => {
    vi.mocked(booksApi.fetchQuoteDetail).mockReset()
    vi.mocked(reviewApi.submitGapCorrection).mockReset()

    vi.mocked(booksApi.fetchBook).mockReset().mockResolvedValue(BOOK)
    vi.mocked(booksApi.fetchChapters).mockReset().mockResolvedValue([
      { id: 'c1', ordinal: 0, title: '第一章', start_cp: 0, end_cp: 60, source_href: null },
    ] as never)
    vi.mocked(booksApi.fetchGaps).mockReset()
    vi.mocked(reviewApi.fetchReviewItemDetail).mockReset().mockResolvedValue({
      item: QUEUE.items![2], gap_decision: 'UNCERTAIN', left_scene_version: 7,
      context_before: '「雨停了。」', context_after: '「走吧。」',
    })
    vi.mocked(reviewApi.fetchReviewQueue).mockReset().mockResolvedValue(QUEUE)
    vi.mocked(profilesApi.fetchProfiles).mockReset().mockResolvedValue([])
  })

  it('列出队列项（带对白原文与 Gap 叙述）并显示权威计数', async () => {
    renderRoute('/books/:bookId/review', <ReviewPage />, '/books/b1/review')

    const rows = await screen.findAllByTestId('review-item')
    expect(rows).toHaveLength(2)
    expect(rows[0]).toHaveTextContent('「雨停了。」')
    expect(rows[0]).toHaveTextContent('原因：置信度低')
    expect(rows[0]).toHaveTextContent('原因：人物归属有分歧')
    expect(screen.getAllByText('「雨停了。」')).toHaveLength(1)
    expect(rows[1]).toHaveTextContent('少女合上伞。')
    expect(rows[1]).toHaveTextContent('原因：场景边界待确认')
    expect(screen.getByTestId('review-counts')).toHaveTextContent('全书共 2 项')
    expect(screen.getByTestId('review-counts')).toHaveTextContent('待确认 2')
  })

  it('空队列提示调整筛选以继续检查其他记录', async () => {
    vi.mocked(reviewApi.fetchReviewQueue).mockResolvedValue({
      items: [],
      next_cursor: null,
      counts: {
        total: 0,
        by_status: {},
        by_reason: {},
        targets_total: 0,
        targets_by_status: {},
      },
    } as never)

    renderRoute('/books/:bookId/review', <ReviewPage />, '/books/b1/review')
    expect(await screen.findByTestId('review-empty')).toHaveTextContent('可调整章节、原因或状态筛选')
  })

  it('校验警告有中文原因和警告样式，并可按原因筛选', async () => {
    vi.mocked(reviewApi.fetchReviewQueue).mockResolvedValue({
      ...QUEUE,
      items: [{ ...QUEUE.items![0], reason: 'MODEL_OUTPUT_WARNING' }],
    } as never)
    renderRoute('/books/:bookId/review', <ReviewPage />, '/books/b1/review')
    expect(await screen.findByText('原因：模型结果校验警告')).toHaveClass('status-warning')
    expect(screen.getByRole('option', { name: '模型结果校验警告' })).toBeInTheDocument()
  })

  it('清理误触发记录后重新读取队列，保留真实问题并显示统计', async () => {
    vi.mocked(reviewApi.cleanupDependencyReviews).mockResolvedValue({
      resolved_records: 100, restored_quotes: 100, preserved_records: 2,
    })
    renderRoute('/books/:bookId/review', <ReviewPage />, '/books/b1/review')
    const beforeRows = await screen.findAllByTestId('review-item')
    await userEvent.click(screen.getByTestId('cleanup-dependency-reviews'))
    expect(reviewApi.cleanupDependencyReviews).toHaveBeenCalledWith('b1')
    expect(await screen.findByText(/已清理 100 条误触发记录/)).toHaveTextContent('保留 2 条')
    await waitFor(() => expect(reviewApi.fetchReviewQueue).toHaveBeenCalledTimes(2))
    expect(screen.getAllByTestId('review-item')).toHaveLength(beforeRows.length)
  })

  it('清理被运行任务阻止时显示真实原因', async () => {
    vi.mocked(reviewApi.cleanupDependencyReviews).mockRejectedValue(new Error('请等待本书任务结束'))
    renderRoute('/books/:bookId/review', <ReviewPage />, '/books/b1/review')
    await screen.findAllByTestId('review-item')
    await userEvent.click(screen.getByTestId('cleanup-dependency-reviews'))
    expect(await screen.findByRole('alert')).toHaveTextContent('请等待本书任务结束')
  })

  it('Gap 项走 Gap 更正接口（不能误用说话人确认）', async () => {
    vi.mocked(reviewApi.submitGapCorrection).mockResolvedValue({
      correction_id: 'c1',
      gap_id: 'gap1',
      decision: 'BREAK',
      previous_decision: 'UNCERTAIN',
      affected_quote_ids: ['q1'],
      stale_quote_ids: [],
      closed_scene_ids: ['s1'],
      opened_scene_id: 's2',
      resolved_review_item_ids: [],
      created_review_item_ids: [],
      updated_review_counts: {},
    } as never)

    renderRoute('/books/:bookId/review', <ReviewPage />, '/books/b1/review')
    const rows = await screen.findAllByTestId('review-item')
    await userEvent.click(within(rows[1]).getByTestId('review-open-gap'))
    expect(booksApi.fetchGaps).not.toHaveBeenCalled()
    expect(await screen.findByTestId('quote-context')).toHaveTextContent('「雨停了。」少女合上伞。「走吧。」')
    expect(reviewApi.fetchReviewItemDetail).toHaveBeenCalledWith('r2', expect.anything())
    await userEvent.click(within(rows[1]).getByTestId('gap-decision-BREAK'))

    await waitFor(() =>
      expect(reviewApi.submitGapCorrection).toHaveBeenCalledWith('gap1', {
        decision: 'BREAK', expectedDecision: 'UNCERTAIN', expectedSceneVersion: 7,
      }),
    )
  })

  it('边界按需读取，失败可重试，保存冲突保留真实错误', async () => {
    vi.mocked(reviewApi.fetchReviewItemDetail).mockRejectedValueOnce(new Error('原文读取出错'))
    vi.mocked(reviewApi.submitGapCorrection).mockRejectedValueOnce(new Error('另一页已更新边界'))
    renderRoute('/books/:bookId/review', <ReviewPage />, '/books/b1/review')
    const open = await screen.findByTestId('review-open-gap')
    expect(reviewApi.fetchReviewItemDetail).not.toHaveBeenCalled()
    await userEvent.click(open)
    expect(await screen.findByRole('alert')).toHaveTextContent('原文读取出错')
    await userEvent.click(screen.getByRole('button', { name: '重新读取' }))
    await userEvent.click(await screen.findByTestId('gap-decision-CONTINUE'))
    expect(await screen.findByRole('alert')).toHaveTextContent('另一页已更新边界')
    expect(open).toHaveAttribute('aria-expanded', 'true')
  })

  it('筛选条件会带进队列查询（按章节）', async () => {
    renderRoute('/books/:bookId/review', <ReviewPage />, '/books/b1/review')
    await screen.findAllByTestId('review-item')

    await userEvent.selectOptions(screen.getByTestId('review-chapter'), 'c1')
    await waitFor(() =>
      expect(vi.mocked(reviewApi.fetchReviewQueue)).toHaveBeenCalledWith(
        'b1',
        expect.objectContaining({ chapterId: 'c1' }),
        expect.anything(),
      ),
    )
    await userEvent.click(screen.getByRole('button', { name: '重置筛选' }))
    expect(screen.getByTestId('review-chapter')).toHaveValue('')
    expect(screen.getByTestId('review-status')).toHaveValue('PENDING')
  })
})
