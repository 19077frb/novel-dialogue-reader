import type { ReactNode } from 'react'
import { Link } from 'react-router-dom'

export function BookNavigation({ bookId, currentPage, chapterId, pendingCount, children }: {
  bookId: string | undefined
  currentPage?: 'read' | 'preview' | 'characters' | 'review'
  chapterId?: string | null
  pendingCount?: number
  children?: ReactNode
}) {
  const suffix = chapterId ? `?chapterId=${encodeURIComponent(chapterId)}` : ''
  return (
    <nav className="ndr-book-nav" aria-label="本书导航">
      {currentPage !== 'read' && <Link to={`/books/${bookId}/read${suffix}`}>去阅读</Link>}
      {currentPage !== 'preview' && <Link to={`/books/${bookId}/preview${suffix}`}>预览与处理</Link>}
      {currentPage !== 'characters' && <Link to={`/books/${bookId}/characters${suffix}`}>全书人物</Link>}
      {currentPage !== 'review' && (
        <Link to={`/books/${bookId}/review`} data-testid={currentPage === 'read' ? 'reader-review-link' : undefined}>
          {pendingCount === undefined ? '待确认队列' : `待确认 ${pendingCount} 项`}
        </Link>
      )}
      {children}
      <Link to="/library">返回书架</Link>
    </nav>
  )
}
