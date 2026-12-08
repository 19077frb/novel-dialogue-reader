import { useQuery } from '@tanstack/react-query'
import { useParams, useSearchParams } from 'react-router-dom'

import { fetchBook, queryKeys } from '../api/books'
import { QuoteNormalizationPanel } from '../components/QuoteNormalizationPanel'
import { ReadErrorNotice } from '../components/ReadErrorNotice'
import { ChapterRepairPanel } from '../components/ChapterRepairPanel'
import { BookNavigation } from '../components/BookNavigation'

export default function PreprocessingPage() {
  const { bookId = '' } = useParams()
  const [params] = useSearchParams()
  const chapterId = params.get('chapterId')
  const book = useQuery({ queryKey: queryKeys.book(bookId), queryFn: ({ signal }) => fetchBook(bookId, signal) })
  return <div className="ndr-page">
    <header className="card ndr-page-header ndr-reader-header"><div><h2>预处理：{book.data?.title ?? '当前书籍'}</h2><p className="hint">检查章节与引号边界，整理目录和对白识别范围。</p></div>
      <BookNavigation bookId={bookId} chapterId={chapterId} />
    </header>
    {book.isError && <ReadErrorNotice label="书籍读取失败" error={book.error} retrying={book.isFetching} onRetry={() => void book.refetch()} />}
    <ChapterRepairPanel bookId={bookId} bookVersionId={book.data?.active_version_id} />
    <QuoteNormalizationPanel bookId={bookId} />
  </div>
}
