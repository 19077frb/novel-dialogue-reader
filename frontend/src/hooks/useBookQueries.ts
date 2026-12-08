import { useQuery } from '@tanstack/react-query'
import { fetchBook, fetchChapters, queryKeys } from '../api/books'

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
