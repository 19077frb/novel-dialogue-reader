import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { Link } from 'react-router-dom'
import { ArrowUpRight, RefreshCw, Trash2 } from 'lucide-react'
import '../styles/reader-layout.css'

import { bookmarkKey, deleteBookmark, editBookmark, fetchBookmarks } from '../api/bookmarks'
import type { BookmarkOut } from '../api/types'
import { ReadErrorNotice } from './ReadErrorNotice'
import { CollapsibleBlock } from './CollapsibleBlock'
import { PaginatedItems } from './ListPagination'
import { DisabledHint } from './DisabledHint'

function readingUrl(item: BookmarkOut) {
  return `/books/${item.book_id}/read?chapterId=${item.chapter_id}&positionCp=${item.position_cp}`
}

function VolumeBookmark({ item }: { item: BookmarkOut }) {
  const label = `第 ${item.volume_number} 卷${item.note ? ' · ' + item.note : ''}`
  return <article data-testid="bookmark-card">
    <Link className="ndr-button ndr-volume-bookmark" to={readingUrl(item)}
      aria-label={`跳转阅读，${label}，${item.chapter_title}`}>
      <span className="ndr-bookmark-volume">{label}</span>
      <ArrowUpRight size={16} aria-hidden="true" />
      <span>{item.chapter_title}</span>
    </Link>
  </article>
}

function BookmarkCard({ item, activeVersionId, saved }: { item: BookmarkOut; activeVersionId?: string | null; saved: () => Promise<void> }) {
  const [note, setNote] = useState(item.note)
  const mutation = useMutation({
    mutationFn: async (remove: boolean) => { if (remove) await deleteBookmark(item.book_id, item); else await editBookmark(item.book_id, item, note) },
    onSuccess: saved,
  })
  return <article className="ndr-bookmark-card" data-testid="bookmark-card">
    {item.volume_number && <span className="ndr-bookmark-volume">第 {item.volume_number} 卷</span>}
    <h3>{item.chapter_title}</h3>
    {item.excerpt && <blockquote>{item.excerpt.split(/\r?\n/u)[0].trim()}</blockquote>}
    {item.note && <p className="ndr-bookmark-note">{item.note}</p>}
    <time className="hint" dateTime={item.created_at}>{new Date(item.created_at).toLocaleString('zh-CN')}</time>
    <div className="ndr-form-actions">
      {item.book_version_id === activeVersionId ? <Link className="ndr-button ndr-primary" to={readingUrl(item)}><ArrowUpRight size={15} aria-hidden="true" />跳转阅读</Link> : <span className="hint">原文版本已更换，暂不能跳转。</span>}
      <button title={mutation.isPending ? '正在保存或删除书签，请等待完成。' : undefined} className="ndr-danger" disabled={mutation.isPending} onClick={() => { if (window.confirm('删除这个书签？正文和阅读进度将保留。')) mutation.mutate(true) }}><Trash2 size={15} aria-hidden="true" />删除书签</button>
    </div>
    <details className="ndr-bookmark-edit">
      <summary>编辑备注</summary>
    <label className="ndr-field">书签备注<textarea value={note} maxLength={512} onChange={e => setNote(e.target.value)} /></label>
    <div className="ndr-form-actions">
      <button title={mutation.isPending ? '正在保存或删除书签，请等待完成。' : note === item.note ? '备注尚未修改，请先编辑备注再保存。' : undefined} className="ndr-primary" disabled={mutation.isPending || note === item.note} onClick={() => mutation.mutate(false)}>保存备注</button>
    </div>
    <DisabledHint reason={mutation.isPending ? '正在保存或删除书签，请等待完成。' : note === item.note && '备注尚未修改，请先编辑备注再保存。'} />
    </details>
    {mutation.error && <p className="status-error" role="alert">{mutation.error.message}；请重新读取后重试。</p>}
  </article>
}

export function BookmarkList({ bookId, activeVersionId, volumePicker = false }: {
  bookId: string
  activeVersionId?: string | null
  volumePicker?: boolean
}) {
  const client = useQueryClient()
  const list = useInfiniteQuery({ queryKey: bookmarkKey(bookId), initialPageParam: null as string | null,
    queryFn: ({ pageParam, signal }) => fetchBookmarks(bookId, pageParam, signal), getNextPageParam: page => page.next_cursor ?? undefined })
  const items = (list.data?.pages.flatMap(page => page.items) ?? []).sort((a, b) =>
    (a.volume_number ?? Infinity) - (b.volume_number ?? Infinity) || a.position_cp - b.position_cp)
  const refresh = <button className="ndr-bookmark-refresh" title={list.isFetching ? '正在读取书签，请等待完成后再刷新。' : undefined} onClick={() => void list.refetch()} disabled={list.isFetching}><RefreshCw size={15} aria-hidden="true" />重新读取书签</button>
  return <div>
    {!volumePicker && refresh}
    {list.isPending && <p>正在读取书签…</p>}
    {list.isError && <ReadErrorNotice label="书签读取失败" query={list} />}
    {!list.isPending && !list.isError && !items.length && <p className="hint">还没有书签。阅读时点击段落旁的书签按钮，收藏想再看的段落。</p>}
    <CollapsibleBlock title={volumePicker ? '选择续读位置' : '书签列表'} summary={volumePicker ? null : `已加载 ${items.length} 个书签`}>
    <PaginatedItems label="书签" pageSize={5} scope={bookId} className="ndr-bookmark-list"
      hasMore={list.hasNextPage} loading={list.isFetching} loadMore={async () => {
        const result = await list.fetchNextPage()
        if (result.isError) throw result.error
      }}>
      {items.map(item => volumePicker && item.volume_number && item.book_version_id === activeVersionId
        ? <VolumeBookmark key={item.id} item={item} />
        : <BookmarkCard key={`${item.id}:${item.version}`} item={item} activeVersionId={activeVersionId}
            saved={() => client.invalidateQueries({ queryKey: bookmarkKey(bookId) })} />)}
    </PaginatedItems>
    </CollapsibleBlock>
    {volumePicker && refresh}
  </div>
}
