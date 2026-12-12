import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { lazy, Suspense, useState } from 'react'
import { Link } from 'react-router-dom'

import { deleteBook, fetchBooks, importBook, queryKeys } from '../api/books'
import { ApiError } from '../api/client'
import type { BookOut } from '../api/types'
import { SortableBookShelf } from '../components/SortableBookShelf'
import { Button } from '../components/ui/button'
import { BookOpen, Library, LibraryBig, Upload } from 'lucide-react'
import { ImportDropzone, ENCODING_OPTIONS } from '../components/ImportDropzone'
import { VolumeMergeDialog } from '../components/VolumeMergeDialog'
import type { JobPanelProps } from '../components/JobPanel'
import { ListPagination, useListPagination } from '../components/ListPagination'
import { clearBatchProgress, isBatchRunning } from '../processing/batchWorkflow'
import { OperationTimer, useOperationClock } from '../components/OperationTimer'
import { ReadErrorNotice } from '../components/ReadErrorNotice'

const ImportJobPanel = lazy(async () => {
  try {
    return { default: (await import('../components/JobPanel')).JobPanel }
  } catch (error) {
    return { default: ({ jobId }: JobPanelProps) => (
      <div role="alert">
        <p>书已导入，任务详情加载失败。可以直接阅读，无需再次导入。</p>
        <Link className="ndr-button" reloadDocument to={`/tasks?jobId=${encodeURIComponent(jobId)}`}>在任务队列查看详情</Link>
        {error instanceof Error && <details><summary>查看错误详情</summary>{error.message}</details>}
      </div>
    ) }
  }
})

interface EncodingCandidate {
  encoding: string
  ok: boolean
  plausibility: number
  detail?: string
}

function candidatesOf(error: ApiError | null): EncodingCandidate[] {
  const raw = error?.details?.candidates
  if (!Array.isArray(raw)) return []
  return raw as EncodingCandidate[]
}

export default function LibraryPage() {
  const queryClient = useQueryClient()
  const importClock = useOperationClock()
  const deleteClock = useOperationClock()
  const [encoding, setEncoding] = useState('')
  const [title, setTitle] = useState('')
  const [file, setFile] = useState<File | null>(null)
  const [mergeFiles, setMergeFiles] = useState<File[] | null>(null)
  const [deleteError, setDeleteError] = useState<string | null>(null)
  const [deleteNotice, setDeleteNotice] = useState<string | null>(null)

  const books = useInfiniteQuery({
    // SavedTaskRecovery shares the first page, not the infinite-query envelope.
    queryKey: [...queryKeys.books(), 'shelf'],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) => pageParam
      ? fetchBooks(signal, pageParam)
      : queryClient.fetchQuery({
          queryKey: queryKeys.books(),
          queryFn: ({ signal }) => fetchBooks(signal),
          retry: false,
        }),
    getNextPageParam: page => page.next_cursor ?? undefined,
  })
  const pages = books.data?.pages ?? []
  const loaded = pages.reduce((count, page) => count + page.items.length, 0)
  const pagination = useListPagination(loaded, pages[0]?.items.length || 1)

  const importMutation = useMutation({
    onMutate: importClock.start,
    onSettled: importClock.finish,
    mutationFn: (vars: { file: File; encoding: string }) =>
      importBook({
        file: vars.file,
        encoding: vars.encoding || undefined,
        title: title.trim() || undefined,
      }),
    onSuccess: () => {
      setFile(null)
      setTitle('')
      void queryClient.invalidateQueries({ queryKey: queryKeys.books() })
    },
  })
  const { data: result, error: importError, isPending: importing } = importMutation
  const error = importError && !(importError instanceof ApiError)
    ? new ApiError(0, { code: 'UNKNOWN', message: importError.message || '导入失败' }) : importError
  const pendingHint = importing ? '文件正在导入，请等待解析完成。' : undefined

  const deleteMutation = useMutation({
    onMutate: deleteClock.start,
    onSettled: deleteClock.finish,
    mutationFn: (book: BookOut) => deleteBook(book.id),
    onSuccess: (_data, book) => {
      clearBatchProgress(book.id)
      if (result?.book_id === book.id) importMutation.reset()
      queryClient.removeQueries({ predicate: (query) => query.queryKey.includes(book.id) })
      void queryClient.invalidateQueries({ queryKey: queryKeys.books() })
      setDeleteError(null)
      setDeleteNotice(`已永久删除《${book.title}》，此操作无法撤销。`)
    },
    onError: (reason) => {
      setDeleteError(reason instanceof Error ? reason.message : '删除失败')
    },
  })

  const handleDelete = (book: BookOut) => {
    setDeleteError(null)
    setDeleteNotice(null)
    if (isBatchRunning(book.id)) {
      setDeleteError('本书仍在批量处理，请先停止批量处理并等待结束后再删除。')
      return
    }
    if (!window.confirm(
      `确定删除《${book.title}》吗？\n导入时间：${new Date(book.created_at).toLocaleString('zh-CN')}\n` +
      `书籍 ID：${book.id}\n\n将永久删除本书的阅读进度、人物、标注和任务记录，` +
      '并删除书籍及导出文件，此操作无法撤销。',
    )) return
    deleteMutation.mutate(book)
  }

  const preview = typeof error?.details?.preview === 'string' ? error.details.preview : ''
  const candidates = candidatesOf(error)
  const warnings = result?.warnings ?? []
  const deletingId = deleteMutation.isPending ? deleteMutation.variables?.id : undefined

  return (
    <div className="ndr-page ndr-library">
      <header className="card ndr-page-header">
        <div>
          <h2><Library size={22} aria-hidden="true" /> 书架</h2>
          <p className="hint">
            导入书籍，继续上次阅读。
          </p>
        </div>
        <div className="ndr-library-actions">
          <button type="button" onClick={() => setMergeFiles([])} disabled={importing || Boolean(deletingId)}
            title={pendingHint ?? (deletingId ? '请等待书籍删除完成。' : '选择书架上的书或本地文件，合为一本新书。')}>
            <LibraryBig size={16} aria-hidden="true" />合并分卷
          </button>
          {loaded > 0 && <a className="ndr-button ndr-jump-to-import" href="#import-book">
            <Upload size={16} aria-hidden="true" />导入书籍
          </a>}
        </div>
      </header>
      <div className="ndr-library-layout">
      <section className="card ndr-library-books" aria-label="全部书籍">
        {deleteError && <p className="status-error" role="alert" data-testid="delete-book-error">{deleteError}</p>}
        {deleteNotice && <p className="status-ok" role="status">{deleteNotice}</p>}
        {books.isPending && <p className="hint">正在读取书架…</p>}
        {books.isError && !books.isFetchNextPageError && <ReadErrorNotice label="书架读取失败" query={books} />}
        <OperationTimer {...deleteClock.clock} />
        {books.isSuccess && !loaded && (
          <div className="ndr-library-empty" data-testid="library-empty">
            <BookOpen size={40} strokeWidth={1.2} aria-hidden="true" />
            <h3>把第一本书放上书架</h3>
            <p className="hint">导入 TXT 或 EPUB，即可开始阅读。人物与对白识别可在阅读时配置。</p>
            <a className="ndr-button" href="#import-book">导入第一本书</a>
          </div>
        )}
        {loaded > 0 && (
          <>
            <ListPagination key={books.hasNextPage ? 'more' : 'end'}
              label="书架" pagination={pagination} loading={books.isFetching}
              hasMore={books.hasNextPage} loadMore={() => books.fetchNextPage({ throwOnError: true })} />
            <SortableBookShelf books={pages[pagination.page].items} onDelete={handleDelete}
              paged={books.hasNextPage || pages.length > 1}
              deletingId={deletingId} />
          </>
        )}
      </section>
      <section className="card ndr-library-import" id="import-book" tabIndex={-1} aria-labelledby="import-heading">
        <h2 id="import-heading"><Upload size={18} aria-hidden="true" /> 导入书籍</h2>
        <ImportDropzone onFile={selected => { importMutation.reset(); setFile(selected) }}
          onVolumes={setMergeFiles} disabled={importing} />
        {file && <p className="ndr-import-selected" role="status">已选择：<strong>{file.name}</strong></p>}

        <div className="ndr-import-controls">
          <label className="ndr-field">
            书名（可选）
            <input
              type="text"
              disabled={importing}
              title={pendingHint}
              value={title}
              placeholder="留空则用文件内的书名或文件名"
              onChange={(event) => setTitle(event.target.value)}
              data-testid="import-title"
            />
          </label>
          <label className="ndr-field">
            TXT 编码
            <select
              disabled={importing}
              title={pendingHint}
              value={encoding}
              onChange={(event) => setEncoding(event.target.value)}
              data-testid="import-encoding"
            >
              {ENCODING_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </label>
          <Button
            type="button"
            className="ndr-primary"
            variant="primary"
            disabled={!file || importing}
            title={pendingHint ?? (!file ? '请先选择 TXT 或 EPUB 文件。' : undefined)}
            onClick={() => file && importMutation.mutate({ file, encoding })}
            data-testid="import-submit"
          >
            <Upload size={16} aria-hidden="true" />{importing ? '正在导入…' : '开始导入'}
          </Button>
        </div>

        {!file && !importing && <p className="hint">先选择 TXT 或 EPUB 文件，再开始导入。</p>}
        {!importMutation.isIdle && <OperationTimer {...importClock.clock} />}

        {importing && (
          <p data-testid="import-pending" className="hint" role="status">
            正在解析文件，请等待导入结束后再选择文件或修改书名和编码。
          </p>
        )}

        {result && (
          <div className="ndr-import-result" data-testid="import-result">
            <p className="status-ok" role="status">
              导入完成：{result.format}，{result.chapter_count} 章，{result.node_count} 个节点，
              {result.canonical_length_cp} 字符
              {result.encoding ? `，编码 ${result.encoding}` : '（EPUB 文档自带编码）'}
              {result.reused_version ? '（复用已有版本）' : ''}
            </p>
            <p className="hint">{result.reused_version ? '已沿用本书的预处理结果与调整。' : `自动预处理完成：章节修复 ${result.chapter_repairs_applied ?? 0} 处，引号修复 ${result.quote_repairs_applied ?? 0} 处。`}</p>
            {deletingId === result.book_id ? <p className="hint">正在删除这本书，请等待清理完成。</p> :
              <div className="ndr-import-result-actions">
                <Link className="ndr-button ndr-primary" to={`/books/${result.book_id}/read`}>
                  <BookOpen size={16} aria-hidden="true" />阅读这本书
                </Link>
                <Link className="ndr-button" to={`/books/${result.book_id}/preprocessing`}>检查预处理结果</Link>
              </div>}
            {warnings.length > 0 && (
              <ul className="hint">
                {warnings.map((warning) => (
                  <li key={warning}>{warning}</li>
                ))}
              </ul>
            )}
            <Suspense fallback={<p role="status" className="hint">正在加载导入任务详情…</p>}>
              <ImportJobPanel jobId={result.job_id} />
            </Suspense>
          </div>
        )}

        {error && (
          <div className="ndr-import-error" data-testid="import-error">
            <p className="status-error" role="alert">
              导入失败（{error.code}）：{error.message}
            </p>
            {candidates.length > 0 && (
              <>
                <p className="hint">可用的编码候选（按可信度）：</p>
                <ul className="ndr-candidates">
                  {candidates.map((candidate) => (
                    <li key={candidate.encoding}>
                      <code>{candidate.encoding}</code>
                      <span>
                        {' '}
                        {candidate.ok ? `可用（可读性 ${candidate.plausibility}）` : '不可用'}
                      </span>
                      {candidate.ok && file && (
                        <button
                          type="button"
                          onClick={() =>
                            importMutation.mutate({ file, encoding: candidate.encoding })
                          }
                          data-testid={`retry-${candidate.encoding}`}
                        >
                          用 {candidate.encoding} 重试
                        </button>
                      )}
                    </li>
                  ))}
                </ul>
              </>
            )}
            {preview && (
              <details open>
                <summary>编码预演（用于挑选编码）</summary>
                <pre data-testid="import-preview">{preview}</pre>
              </details>
            )}
          </div>
        )}
      </section>

      </div>
      {mergeFiles && <VolumeMergeDialog files={mergeFiles} books={pages.flatMap(page => page.items)}
        loading={books.isFetching} hasMore={books.hasNextPage}
        shelfError={books.isError && !books.isFetchNextPageError && <ReadErrorNotice label="书架读取失败" query={books} />}
        loadMore={() => books.fetchNextPage({ throwOnError: true })}
        onClose={() => setMergeFiles(null)} />}
    </div>
  )
}
