import { useEffect, useSyncExternalStore } from 'react'
import { ensureBatchLoaded, getBatchProgress, subscribeBatch } from './batchWorkflow'

const empty = getBatchProgress(undefined)

/** Subscribe only to the field the mounted page displays. */
export function useBatchProgress(bookId: string | undefined) {
  useEffect(() => { if (bookId) ensureBatchLoaded(bookId) }, [bookId])
  return useSyncExternalStore(subscribeBatch, () => getBatchProgress(bookId))
}

export function useBatchChapterProgress(bookId: string | undefined) {
  return useSyncExternalStore(subscribeBatch, () => getBatchProgress(bookId).chapterStates ?? empty.chapterStates)
}

export function useBatchAnnotationRevisions(bookId: string | undefined) {
  return useSyncExternalStore(subscribeBatch, () => getBatchProgress(bookId).annotationRevisions ?? empty.annotationRevisions)
}

export function useBatchCatalogRevision(bookId: string | undefined) {
  return useSyncExternalStore(subscribeBatch, () => getBatchProgress(bookId).catalogRevision ?? 0)
}

export function useBatchMessage(bookId: string | undefined) {
  return useSyncExternalStore(subscribeBatch, () => getBatchProgress(bookId).message ?? '')
}
