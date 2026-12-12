import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import * as books from '../src/api/books'
import { ApiError } from '../src/api/client'
import type { BookOut, ImportResult } from '../src/api/types'
import LibraryPage from '../src/pages/LibraryPage'
import { LIBRARY_ORDER_KEY, useLibraryLayoutStore } from '../src/stores/libraryLayoutStore'
import { jobFixture } from './fixtures'
import { renderWithProviders } from './helpers'

vi.mock(import('../src/api/books'), async original => ({
  queryKeys: (await original()).queryKeys,
  fetchBooks: vi.fn(),
  importBook: vi.fn(),
  mergeBooks: vi.fn(),
  mergeFiles: vi.fn(),
  fetchJob: vi.fn(),
  deleteBook: vi.fn(),
}))

const mockedFetchBooks = vi.mocked(books.fetchBooks)
const mockedImport = vi.mocked(books.importBook)
const mockedFetchJob = vi.mocked(books.fetchJob)

const IMPORT_RESULT: ImportResult = {
  chapter_repairs_applied: 0,
  quote_repairs_applied: 0,
  book_id: 'b1',
  book_version_id: 'v1',
  job_id: 'j1',
  format: 'TXT',
  import_status: 'COMPLETED',
  encoding: 'gb18030',
  encoding_confidence: 'medium',
  chapter_count: 3,
  node_count: 12,
  resource_count: 0,
  canonical_length_cp: 143,
  reused_book: false,
  reused_version: false,
  warnings: ['原文行尾不是 LF，导入时已规范化为 LF（source_map 标记为 synthetic）。'],
}

async function pickFile() {
  const input = screen.getByTestId('import-file-input') as HTMLInputElement
  const file = new File(['第一章\n正文。\n'], '雨夜.txt', { type: 'text/plain' })
  await userEvent.upload(input, file)
  return file
}

describe('LibraryPage', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    useLibraryLayoutStore.setState({ order: [] })
    localStorage.removeItem(LIBRARY_ORDER_KEY)
    vi.mocked(books.deleteBook).mockReset()
    mockedImport.mockReset()
    mockedFetchBooks.mockReset().mockResolvedValue({ items: [], next_cursor: null })
    mockedFetchJob.mockReset().mockResolvedValue(jobFixture({
      kind: 'IMPORT',
      progress: { chapters: 3, nodes: 12 },
      updated_at: '2026-09-28T00:00:01+00:00',
    }))
  })

  it('空书架给出导入与阅读的入口', async () => {
    renderWithProviders(<LibraryPage />)
    expect(await screen.findByTestId('library-empty')).toHaveTextContent('导入 TXT 或 EPUB，即可开始阅读')
  })

  const duplicateBooks = ['b1', 'b2'].map((id) => ({
    id, title: '义妹人生', format: 'EPUB', import_status: 'COMPLETED',
    read_position_cp: 0, active_version: null, created_at: '2026-09-30T12:00:00Z',
  } as BookOut))

  const combined = {
    book_id: 'set', book_version_id: 'v', job_id: 'j', volume_count: 2, chapter_count: 3,
    character_count: 1, annotation_count: 5, reading_positions: 1, copied_bookmarks: 0, warnings: [], reused: false,
  }

  it('拖入多卷去重和排序，失败重试沿用请求，改名后才创建新请求', async () => {
    const merge = vi.mocked(books.mergeFiles).mockReset().mockRejectedValueOnce(new Error('连接中断'))
      .mockRejectedValueOnce(new Error('第二卷需要重选')).mockResolvedValue(combined)
    renderWithProviders(<LibraryPage />)
    const [ten, two, extra] = ['晨雾 第十卷.txt', '晨雾 第二卷.epub', '附件.pdf'].map(name => new File([name], name))
    fireEvent.drop(screen.getByTestId('import-dropzone'), { dataTransfer: { files: [ten, two, two, extra] } })
    const dialog = within(await screen.findByRole('dialog', { name: '合并分卷' }))
    const submit = dialog.getByRole('button', { name: '创建合卷' })
    expect(submit).toBeDisabled()
    expect(dialog.getByText(/请移除「附件.pdf」/)).toBeVisible()
    const bad = dialog.getAllByLabelText(/第 \d+ 卷卷名/).findIndex(field => (field as HTMLInputElement).value === '附件.pdf')
    await userEvent.click(dialog.getByRole('button', { name: `移除第 ${bad + 1} 卷` }))
    expect(dialog.getByLabelText('第 1 卷卷名')).toHaveValue('晨雾 第二卷')
    expect(dialog.getByLabelText('合卷书名')).toHaveValue('晨雾（合卷）')
    await userEvent.click(submit)
    await dialog.findByText('连接中断')
    await userEvent.click(submit)
    await dialog.findByText('第二卷需要重选')
    fireEvent.change(dialog.getByLabelText('第 2 卷卷名'), { target: { value: '尾声' } })
    await userEvent.click(submit)
    expect(await dialog.findByRole('link', { name: '选择续读位置' })).toHaveAttribute('href', '/books/set/read')
    const [first, retry, edited] = merge.mock.calls.map(([payload]) => payload)
    expect(retry).toEqual(first)
    expect(edited.request_id).not.toBe(first.request_id)
    expect(edited.volumes).toEqual([{ file: two, title: '晨雾 第二卷' }, { file: ten, title: '尾声' }])
    expect(mockedImport).not.toHaveBeenCalled()
  })

  it('书架换页、筛选、切换入口后仍按选择顺序提交原版本', async () => {
    const all = Array.from({ length: 8 }, (_, i) => ({
      ...duplicateBooks[0], id: 'b' + i, active_version_id: 'v' + i, title: '故事' + i,
    }))
    mockedFetchBooks.mockResolvedValueOnce({ items: all.slice(0, 6), next_cursor: 'next' })
      .mockResolvedValue({ items: all.slice(6), next_cursor: null })
    const merge = vi.mocked(books.mergeBooks).mockReset().mockResolvedValue(combined)
    renderWithProviders(<LibraryPage />)
    await screen.findByText('故事0')
    await userEvent.click(screen.getByRole('button', { name: '合并分卷' }))
    const dialog = within(screen.getByRole('dialog'))
    const click = (name: string) => userEvent.click(dialog.getByRole('button', { name }))
    await userEvent.click(dialog.getByRole('checkbox', { name: /故事4/ }))
    await click('下一页')
    await userEvent.click(await dialog.findByRole('checkbox', { name: /故事7/ }))
    await userEvent.type(dialog.getByLabelText('筛选已加载的书'), '故事4')
    expect(dialog.getByRole('checkbox', { name: /故事4/ })).toBeChecked()
    await click('本地文件')
    await click('书架选书')
    await click('上移第 2 卷')
    await click('创建合卷')
    await dialog.findByText(/已加入书架/)
    expect(merge.mock.calls[0][0].volumes).toEqual([7, 4].map(i => ({
      book_id: 'b' + i, book_version_id: 'v' + i, title: '故事' + i,
    })))
  })

  it('按需翻页，失败可原页重试，跨页整理不改变每页的书籍范围', async () => {
    const [a, b, c, d] = ['甲', '乙', '丙', '丁'].map(title => ({ ...duplicateBooks[0], id: title, title }))
    const first = { items: [a, b], next_cursor: 'opaque/2+' }
    mockedFetchBooks.mockResolvedValueOnce(first).mockRejectedValueOnce(new Error('连接中断'))
      .mockResolvedValueOnce({ items: [c, d], next_cursor: null })
    renderWithProviders(<LibraryPage />)
    const click = (name: string) => userEvent.click(screen.getByRole('button', { name }))
    await screen.findByText('甲')
    expect(mockedFetchBooks).toHaveBeenCalledTimes(1)
    await click('整理书架')
    await click('后移《甲》')
    await click('下一页')
    expect(await screen.findByRole('alert')).toHaveTextContent('连接中断')
    expect(screen.getAllByTestId('book-card')[0]).toHaveTextContent('乙')
    await click('下一页')
    await screen.findByText('丙')
    expect(mockedFetchBooks).toHaveBeenLastCalledWith(expect.any(AbortSignal), first.next_cursor)
    expect(screen.queryByText('甲')).not.toBeInTheDocument()
    await click('前移《丁》')
    await click('上一页')
    expect(screen.getAllByTestId('book-card')[0]).toHaveTextContent('乙')
    expect(localStorage.getItem(LIBRARY_ORDER_KEY)).toBeNull()
    await click('保存顺序')
    expect(useLibraryLayoutStore.getState().order).toEqual(['乙', '甲', '丁', '丙'])
    await click('下一页')
    expect(screen.getAllByTestId('book-card')[0]).toHaveTextContent('丁')
    expect(mockedFetchBooks).toHaveBeenCalledTimes(3)
  })

  it('末页删除最后一本后重新读取并回到有效页', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    vi.mocked(books.deleteBook).mockResolvedValue(undefined)
    mockedFetchBooks.mockResolvedValueOnce({ items: [duplicateBooks[0]], next_cursor: 'more' })
      .mockResolvedValueOnce({ items: [duplicateBooks[1]], next_cursor: null })
      .mockResolvedValue({ items: [duplicateBooks[0]], next_cursor: null })
    renderWithProviders(<LibraryPage />)
    await userEvent.click(await screen.findByRole('button', { name: '下一页' }))
    await userEvent.click(await screen.findByTestId('delete-book-b2'))
    expect(await screen.findByTestId('delete-book-b1')).toBeVisible()
    expect(screen.queryByRole('navigation', { name: '书架分页' })).not.toBeInTheDocument()
  })

  it('翻页失败后删除使书架只剩一页时，移除已失效的重试提示', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    vi.mocked(books.deleteBook).mockResolvedValue(undefined)
    mockedFetchBooks.mockResolvedValueOnce({ items: [duplicateBooks[0]], next_cursor: 'more' })
      .mockRejectedValueOnce(new Error('连接中断'))
      .mockResolvedValue({ items: [duplicateBooks[1]], next_cursor: null })
    renderWithProviders(<LibraryPage />)
    await userEvent.click(await screen.findByRole('button', { name: '下一页' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('连接中断')
    await userEvent.click(screen.getByTestId('delete-book-b1'))
    expect(await screen.findByTestId('delete-book-b2')).toBeVisible()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.queryByRole('navigation', { name: '书架分页' })).not.toBeInTheDocument()
  })

  it('确认后只删除选中同名书，更新书架', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true)
    mockedFetchBooks.mockResolvedValue({ items: duplicateBooks, next_cursor: null })
    vi.mocked(books.deleteBook).mockResolvedValue(undefined)
    renderWithProviders(<LibraryPage />)
    await screen.findByTestId('delete-book-b1')
    expect(screen.getAllByRole('link', { name: '开始阅读' })[0]).toHaveClass('ndr-button', 'ndr-primary')
    expect(screen.getAllByRole('link', { name: '开始阅读' })[0]).toHaveAttribute('href', '/books/b1/read')
    mockedFetchBooks.mockResolvedValue({ items: [duplicateBooks[1]], next_cursor: null })
    await userEvent.click(screen.getByTestId('delete-book-b1'))
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining('书籍 ID：b1'))
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining('将永久删除本书的阅读进度'))
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining('并删除书籍及导出文件，此操作无法撤销'))
    expect(books.deleteBook).toHaveBeenCalledWith('b1')
    await waitFor(() => expect(screen.queryByTestId('delete-book-b1')).not.toBeInTheDocument())
    expect(screen.getByTestId('delete-book-b2')).toBeInTheDocument()
    expect(screen.getByText('已永久删除《义妹人生》，此操作无法撤销。')).toHaveAttribute('role', 'status')
  })

  it('取消确认不删除，删除失败保留书籍并显示具体原因', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
    mockedFetchBooks.mockResolvedValue({ items: duplicateBooks, next_cursor: null })
    renderWithProviders(<LibraryPage />)
    await userEvent.click(await screen.findByTestId('delete-book-b1'))
    expect(books.deleteBook).not.toHaveBeenCalled()
    confirm.mockReturnValue(true)
    vi.mocked(books.deleteBook).mockRejectedValue(new Error('本书仍有任务正在运行'))
    await userEvent.click(screen.getByTestId('delete-book-b1'))
    expect(await screen.findByTestId('delete-book-error')).toHaveTextContent('本书仍有任务正在运行')
    expect(screen.getAllByTestId('book-card')).toHaveLength(2)
  })

  it('删除未结束时仅禁止目标书籍阅读，失败后恢复入口', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    mockedFetchBooks.mockResolvedValue({ items: duplicateBooks, next_cursor: null })
    let rejectDelete!: (error: Error) => void
    vi.mocked(books.deleteBook).mockImplementation(() => new Promise((_resolve, reject) => {
      rejectDelete = reject
    }))
    mockedImport.mockResolvedValue(IMPORT_RESULT)
    renderWithProviders(<LibraryPage />)
    await pickFile()
    await userEvent.click(screen.getByTestId('import-submit'))
    const result = await screen.findByTestId('import-result')
    await userEvent.click(await screen.findByTestId('delete-book-b1'))
    expect(result).toHaveTextContent('正在删除这本书')
    expect(result).not.toHaveTextContent('阅读这本书')
    expect(result).not.toHaveTextContent('检查预处理结果')
    expect(screen.getByTestId('delete-book-b1')).toBeDisabled()
    expect(screen.getAllByRole('link', { name: '开始阅读' })).toHaveLength(1)
    expect(screen.getByRole('link', { name: '开始阅读' })).toHaveAttribute('href', '/books/b2/read')
    rejectDelete(new Error('删除失败'))
    await screen.findByTestId('delete-book-error')
    expect(await screen.findByRole('link', { name: '阅读这本书' })).toBeVisible()
    expect(screen.getAllByRole('link', { name: '开始阅读' })).toHaveLength(2)
  })

  it('导入时锁定选项，成功后可直接阅读，换文件清除上次结果', async () => {
    let finish!: (result: ImportResult) => void
    mockedImport.mockImplementation(() => new Promise(resolve => { finish = resolve }))
    renderWithProviders(<LibraryPage />)

    await pickFile()
    const title = screen.getByTestId('import-title')
    await userEvent.type(title, '雨夜')
    await userEvent.click(screen.getByTestId('import-submit'))
    expect(await screen.findByTestId('import-pending')).toBeVisible()
    expect(title).toBeDisabled()
    expect(screen.getByTestId('import-encoding')).toBeDisabled()
    expect(screen.getByTestId('import-file-input')).toBeDisabled()
    finish(IMPORT_RESULT)
    const result = await screen.findByTestId('import-result')
    expect(title).toBeEnabled()
    expect(title).toHaveValue('')
    expect(screen.getByRole('link', { name: '阅读这本书' })).toHaveAttribute('href', '/books/b1/read')
    expect(result).toHaveTextContent('导入完成：TXT，3 章，12 个节点，143 字符')
    expect(result).toHaveTextContent('自动预处理完成：章节修复 0 处，引号修复 0 处。')
    expect(screen.getByRole('link', { name: '检查预处理结果' })).toHaveAttribute('href', '/books/b1/preprocessing')
    expect(result).toHaveTextContent('编码 gb18030')
    expect(result).toHaveTextContent('synthetic')
    await pickFile()
    expect(screen.queryByTestId('import-result')).not.toBeInTheDocument()
    expect(mockedImport).toHaveBeenCalledTimes(1)
  })

  it('编码选错时给出候选与有损预演，并可一键换编码重试', async () => {
    mockedImport.mockRejectedValueOnce(
      new ApiError(422, {
        code: 'VALIDATION_ERROR',
        message: '按 utf-8 解码失败',
        details: {
          requested_encoding: 'utf-8',
          preview: '���� ��ҹ',
          preview_is_lossy: true,
          candidates: [
            { encoding: 'utf-8', ok: false, plausibility: 0 },
            { encoding: 'gb18030', ok: true, plausibility: 1 },
            { encoding: 'big5', ok: false, plausibility: 0 },
          ],
        },
      }),
    )
    mockedImport.mockResolvedValueOnce(IMPORT_RESULT)

    renderWithProviders(<LibraryPage />)
    await pickFile()
    await userEvent.click(screen.getByTestId('import-submit'))

    const error = await screen.findByTestId('import-error')
    expect(error).toHaveTextContent('导入失败（VALIDATION_ERROR）')
    expect(screen.getByTestId('import-preview')).toHaveTextContent('���� ��ҹ')
    expect(screen.queryByTestId('retry-utf-8')).toBeNull()
    expect(screen.getByTestId('retry-gb18030')).toBeInTheDocument()

    await userEvent.click(screen.getByTestId('retry-gb18030'))
    await waitFor(() => expect(mockedImport).toHaveBeenCalledTimes(2))
    expect(mockedImport.mock.calls[1][0].encoding).toBe('gb18030')
    expect(await screen.findByTestId('import-result')).toBeInTheDocument()
  })

  it('格式不支持时给出可理解的错误', async () => {
    mockedImport.mockRejectedValueOnce(
      new ApiError(415, {
        code: 'UNSUPPORTED_MEDIA_TYPE',
        message: '只支持 .txt 与 .epub 文件',
        details: { filename: 'book.md' },
      }),
    )
    renderWithProviders(<LibraryPage />)
    await pickFile()
    await userEvent.click(screen.getByTestId('import-submit'))

    const error = await screen.findByTestId('import-error')
    expect(error).toHaveTextContent('只支持 .txt 与 .epub 文件')
    await pickFile()
    expect(screen.queryByTestId('import-error')).not.toBeInTheDocument()
  })
})
