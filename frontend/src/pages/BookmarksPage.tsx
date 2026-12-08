import { useQuery } from '@tanstack/react-query'
import { useParams } from 'react-router-dom'

import { fetchBook, queryKeys } from '../api/books'
import { BookmarkList } from '../components/BookmarkList'
import { BookNavigation } from '../components/BookNavigation'

export default function BookmarksPage() {
  const { bookId = '' } = useParams()
  const book = useQuery({ queryKey: queryKeys.book(bookId), queryFn: ({ signal }) => fetchBook(bookId, signal) })
  return <div className="ndr-page">
    <header className="card ndr-page-header ndr-reader-header"><div><h2>书签：{book.data?.title ?? '当前书籍'}</h2><p className="hint">收藏句子、记录备注，随时跳回书签所在位置。</p></div>
      <BookNavigation bookId={bookId} />
    </header><section className="card"><BookmarkList bookId={bookId} activeVersionId={book.data?.active_version_id} /></section>
  </div>
}
