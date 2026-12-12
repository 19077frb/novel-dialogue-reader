import { useQuery, useQueryClient } from '@tanstack/react-query'
import { fetchBook, fetchChapters, queryKeys } from '../api/books'

/** Queue counts, drawer details and the highlighted text share the same edits. */
export function useRefreshReviews() {
  const client = useQueryClient()
  return () => {
    for (const key of ['review-items', 'review-item', 'quote-detail', 'annotations']) {
      void client.invalidateQueries({ queryKey: [key] })
    }
  }
}

export function useBook(bookId: string | undefined) {
  return useQuery({
    queryKey: queryKeys.book(bookId ?? ''),
    queryFn: ({ signal }) => fetchBook(bookId as string, signal),
    enabled: Boolean(bookId),
  })
}

export function useBookChapters(bookId: string | undefined, enabled = true) {
  return useQuery({
    queryKey: queryKeys.chapters(bookId ?? ''),
    queryFn: ({ signal }) => fetchChapters(bookId as string, signal),
    enabled: Boolean(bookId) && enabled,
  })
}
