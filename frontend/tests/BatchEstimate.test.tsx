import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { MemoryRouter } from 'react-router-dom'
import { estimateRange } from '../src/api/jobs'
import type { ChapterOut, EstimateOut, ModelProfileOut } from '../src/api/types'
import { BatchProcessor } from '../src/components/BatchProcessor'
import { updateProcessingPreferences } from '../src/processing/preferences'
import { enqueueWork } from '../src/processing/workQueue'
import { updateGeneralSettings } from '../src/settings/preferences'

vi.mock('../src/api/jobs', async original => ({
  ...await original<typeof import('../src/api/jobs')>(), estimateRange: vi.fn(),
}))
vi.mock('../src/processing/workQueue', () => ({ enqueueWork: vi.fn(), getAdmissions: () => [] }))

const chapters: ChapterOut[] = ['序章', '正篇', '后记'].map((title, ordinal) => ({
  id: `c${ordinal}`, ordinal, title, start_cp: ordinal * 100, end_cp: (ordinal + 1) * 100,
  dialogue_processed: false,
}))
const profile = { id: 'model', version: 1 } as ModelProfileOut
const props = { bookId: 'book', bookVersionId: 'v1', chapters, profiles: [profile], onFinished: vi.fn() }
const view = (changes: Partial<typeof props> = {}) =>
  <MemoryRouter><BatchProcessor {...props} {...changes} /></MemoryRouter>
const run = () => fireEvent.click(screen.getByTestId('batch-run'))
const change = (name: string, value: string) =>
  fireEvent.change(screen.getByTestId(`batch-${name}`), { target: { value } })

function estimate(tokens: number, id = 'w1'): EstimateOut {
  return { book_id: 'book', book_version_id: 'v1', input_tokens: tokens, output_tokens: 0,
    total_tokens: tokens, target_count: 1, window_count: 1, windows: [{ window_id: id }] }
}

function delayedEstimate() {
  let resolve!: (value: EstimateOut) => void
  let reject!: (error: Error) => void
  const pending = new Promise<EstimateOut>((yes, no) => { resolve = yes; reject = no })
  vi.mocked(estimateRange).mockReturnValueOnce(pending)
  return { resolve, reject }
}

beforeEach(() => {
  updateProcessingPreferences({ profileId: profile.id })
  vi.mocked(estimateRange).mockResolvedValue(estimate(10))
  vi.mocked(enqueueWork).mockResolvedValue('00000000-0000-4000-8000-000000000001')
})
afterEach(() => { cleanup(); localStorage.clear(); vi.resetAllMocks() })

it.each(['resolve', 'reject'])('范围变化后丢弃迟到的旧估算 %s，入队保持章节顺序', async outcome => {
  const old = delayedEstimate()
  render(view())
  change('end', 'c0')
  expect(screen.getByTestId('batch-run')).not.toHaveClass('ndr-primary')
  run()
  const signal = vi.mocked(estimateRange).mock.calls[0][2]
  change('end', 'c2')
  change('start', 'c1')
  expect(signal?.aborted).toBe(true)
  const first = delayedEstimate()
  const second = delayedEstimate()
  run()
  await act(async () => second.resolve(estimate(200, 'later')))
  expect(screen.getByTestId('batch-run')).toBeDisabled()
  await act(async () => first.resolve(estimate(100, 'earlier')))
  await act(async () => outcome === 'resolve'
    ? old.resolve(estimate(9999, 'stale')) : old.reject(new Error('旧请求失败')))
  expect(screen.queryByTestId('batch-error')).not.toBeInTheDocument()
  expect(screen.getByTestId('batch-estimate')).toHaveTextContent('4,500 Tokens · 人物预留 4,200 · 对白估算 300')
  expect(screen.getByTestId('batch-run')).toHaveClass('ndr-primary')
  run()
  await waitFor(() => expect(enqueueWork).toHaveBeenCalledTimes(1))
  expect(vi.mocked(enqueueWork).mock.calls[0][0]).toMatchObject({
    keys: ['roster:c1', 'dialogue:c1:earlier', 'roster:c2', 'dialogue:c2:later'],
    payload: { work: { requested: chapters.slice(1), preferences: { profileId: 'model' } } },
  })
})

it('即使先改再改回，旧估算也不能恢复确认按钮', async () => {
  const old = delayedEstimate()
  render(view())
  run()
  change('token-limit', '3000')
  change('token-limit', '')
  await act(async () => old.resolve(estimate(100)))
  expect(screen.queryByTestId('batch-estimate')).not.toBeInTheDocument()
  run()
  await screen.findByTestId('batch-estimate')
  act(() => updateProcessingPreferences({ thinkingEffort: 'low' }))
  expect(screen.getByTestId('batch-run')).toHaveTextContent('预估')
  expect(enqueueWork).not.toHaveBeenCalled()
})

it.each<[string, Partial<typeof props>]>([
  ['模型版本', { profiles: [{ ...profile, version: 2 }] }],
  ['章节边界', { chapters: [{ ...chapters[0], end_cp: 99 }, ...chapters.slice(1)] }],
  ['处理状态', { chapters: [{ ...chapters[0], dialogue_processed: true }, ...chapters.slice(1)] }],
  ['书籍版本', { bookVersionId: 'v2' }],
])('%s改变后重新估算，同值刷新保留估算结果', async (_, update) => {
  const { rerender } = render(view())
  run()
  await screen.findByTestId('batch-estimate')
  rerender(view({ profiles: [{ ...profile }], chapters: chapters.map(c => ({ ...c })) }))
  expect(screen.getByTestId('batch-estimate')).toBeInTheDocument()
  rerender(view(update))
  expect(screen.queryByTestId('batch-estimate')).not.toBeInTheDocument()
})

it('模型列表失效时阻止提交，恢复后需要重新估算', async () => {
  const { rerender } = render(view())
  run()
  await screen.findByTestId('batch-estimate')
  rerender(view({ profiles: [] }))
  expect(screen.queryByTestId('batch-estimate')).not.toBeInTheDocument()
  expect(screen.getByTestId('batch-run')).toBeDisabled()
  expect(screen.getByTestId('batch-run')).toHaveAttribute('title', expect.stringContaining('处理配置'))
  run()
  rerender(view())
  expect(screen.getByTestId('batch-run')).toHaveTextContent('预估')
  expect(enqueueWork).not.toHaveBeenCalled()
})

it('整批中任何一个响应版本过期都会阻止确认，重试成功后清除错误', async () => {
  vi.mocked(estimateRange).mockResolvedValueOnce({ ...estimate(10), book_version_id: 'v0' })
  render(view())
  run()
  expect(await screen.findByTestId('batch-error')).toHaveTextContent('书籍版本')
  expect(screen.queryByTestId('batch-estimate')).not.toBeInTheDocument()
  run()
  await screen.findByTestId('batch-estimate')
  expect(screen.queryByTestId('batch-error')).not.toBeInTheDocument()
  expect(enqueueWork).not.toHaveBeenCalled()
})

it('按过滤名单优先统计，跳过所有章节时不入队，强制重做仍遵守名单', async () => {
  updateGeneralSettings({ chapterFilterEnabled: true, chapterFilterTerms: ['序章', '后记'] })
  render(view({ chapters: chapters.map(chapter => ({ ...chapter, dialogue_processed: true })) }))
  expect(screen.getByTestId('batch-scope')).toHaveTextContent('已选 3 章 · 待处理 0 章 · 名单跳过 2 章 · 已处理跳过 1 章')
  run()
  expect(await screen.findByTestId('batch-estimate')).toHaveTextContent('0 Tokens')
  expect(screen.getByTestId('batch-run')).toBeDisabled()
  expect(estimateRange).not.toHaveBeenCalled()
  fireEvent.click(screen.getByTestId('batch-force-reprocess'))
  expect(screen.getByTestId('batch-scope')).toHaveTextContent('待处理 1 章 · 名单跳过 2 章 · 其中重做 1 章')
  run()
  expect(await screen.findByTestId('batch-estimate')).toHaveTextContent('2,110')
  expect(estimateRange).toHaveBeenCalledTimes(1)
  expect(vi.mocked(estimateRange).mock.calls[0][1].range.chapterId).toBe('c1')
  act(() => updateGeneralSettings({ chapterFilterEnabled: false }))
  expect(screen.queryByTestId('batch-estimate')).not.toBeInTheDocument()
  expect(enqueueWork).not.toHaveBeenCalled()
})
