import { useMutation, useQueryClient } from '@tanstack/react-query'
import { ArrowDown, ArrowUp, Bookmark, CheckCircle2, Files, Library, Plus, X } from 'lucide-react'
import { type ReactNode, useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'

import { mergeBooks, mergeFiles, queryKeys } from '../api/books'
import type { BookOut, MergeResult } from '../api/types'
import { CollapsibleBlock } from './CollapsibleBlock'
import { DisabledHint } from './DisabledHint'
import { ACCEPTED_SUFFIXES, ENCODING_OPTIONS } from './ImportDropzone'
import { ListPagination, PaginatedItems, useListPagination } from './ListPagination'
import { OperationTimer, useOperationClock } from './OperationTimer'
import '../styles/volumes.css'

type Source = 'files' | 'shelf'
type Volume = { id: string; title: string; original: string; source: BookOut | File }
type Props = {
  files: File[]
  books: BookOut[]
  hasMore: boolean
  loading: boolean
  shelfError?: ReactNode
  loadMore: () => Promise<unknown>
  onClose: () => void
}

const collator = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' })
function sortKey(title: string) {
  const digits = '零一二三四五六七八九'
  return title.normalize('NFKC').replace(/第([一二三四五六七八九]?)(十?)([一二三四五六七八九]?)卷/gu,
    (whole, tens, ten, units) => ten ? `第${(digits.indexOf(tens) || 1) * 10 + digits.indexOf(units)}卷`
      : tens && !units ? `第${digits.indexOf(tens)}卷` : whole)
}

function byName(a: Volume, b: Volume) {
  return collator.compare(sortKey(a.original), sortKey(b.original))
}

function fileVolumes(files: File[], existing: Volume[] = []): Volume[] {
  const seen = new Set(existing.map(row => row.id))
  const additions: Volume[] = []
  for (const file of files) {
    const id = JSON.stringify([file.name, file.size, file.lastModified])
    if (seen.has(id)) continue
    seen.add(id)
    additions.push({ id, original: file.name, title: file.name.replace(/\.(txt|epub)$/i, '').slice(0, 512), source: file })
  }
  return existing.concat(additions.sort(byName))
}

function suggestTitle(volumes: Volume[]) {
  if (!volumes.length) return ''
  const first = volumes[0].original.replace(/\.(txt|epub)$/i, '')
  const series = first.replace(/[\s_·\-（(【\[]*(?:第?[0-9０-９一二三四五六七八九十]+卷|vol\.?\s*\d+|\d+$).*$/iu, '').trim()
  return (series || first).slice(0, 508) + '（合卷）'
}

function ShelfPicker({ books, loading, shelfError, hasMore, loadMore, chosen, onChange }:
  Pick<Props, 'books' | 'loading' | 'shelfError' | 'hasMore' | 'loadMore'> & { chosen: Volume[]; onChange: (next: Volume[]) => void }) {
  const [search, setSearch] = useState('')
  const visible = books.filter(book => book.title.toLocaleLowerCase().includes(search.trim().toLocaleLowerCase()))
  const ids = new Set(chosen.map(item => item.id))
  return <CollapsibleBlock title="书架分卷" summary={`已选 ${chosen.length} 本 · 按勾选顺序加入`}>
    {books.length > 6 && <label className="ndr-field">筛选已加载的书
      <input type="search" placeholder="输入书名" value={search} onChange={e => setSearch(e.target.value)} />
    </label>}
    {shelfError}
    {!shelfError && !visible.length && <p className="hint">{loading ? '正在读取书架…' : books.length ? '已加载的书中没有匹配项。' : '书架还是空的，请从本地文件添加分卷。'}</p>}
    <PaginatedItems label="可选分卷" scope={search} pageSize={6} className="ndr-volume-choices"
      loading={loading} hasMore={hasMore} loadMore={loadMore}>
      {visible.map(book => <label key={book.id}>
        <input type="checkbox" checked={ids.has(book.id)} disabled={!book.active_version_id}
          title={book.active_version_id ? undefined : '此书没有可读版本，请先重新导入。'}
          onChange={e => onChange(e.target.checked
            ? [...chosen, { id: book.id, original: book.title, title: book.title, source: book }]
            : chosen.filter(item => item.id !== book.id))} />
        <span>{book.title}<small className="hint">
          {book.format === 'SET' ? '合卷' : book.format} · {new Date(book.created_at).toLocaleString('zh-CN')} 导入
        </small><small className="hint">{!book.active_version_id ? '没有可读版本，请重新导入'
          : book.last_read_chapter_title ? `读到 ${book.last_read_chapter_title}` : '从卷首开始'}</small></span>
      </label>)}
    </PaginatedItems>
  </CollapsibleBlock>
}

function VolumeOrder({ items, onChange }: { items: Volume[]; onChange: (next: Volume[]) => void }) {
  const page = useListPagination(items.length, 6)
  const move = (index: number, delta: number) => {
    const next = items.slice()
    const target = index + delta
    next.splice(target, 0, ...next.splice(index, 1))
    onChange(next)
    page.setPage(Math.floor(target / page.pageSize))
  }
  return <CollapsibleBlock title="卷序与卷名" summary={
    <div className="ndr-volume-summary">
      <span className="hint">已选 {items.length} 卷 · 可直接修改卷名</span>
      {items.length > 1 && <button type="button" onClick={() => { onChange([...items].sort(byName)); page.setPage(0) }}>按原名排序</button>}
    </div>
  }>
    <ol className="ndr-volume-order">
      {items.map((item, i) => page.isVisible(i) && <li key={item.id}>
        <span className="ndr-volume-index">{i + 1}</span>
        <label className="ndr-field">
          <span title={item.original}>{item.original}</span>
          <input value={item.title} maxLength={512} aria-label={`第 ${i + 1} 卷卷名`} onChange={e => {
            const next = items.slice()
            next[i] = { ...item, title: e.target.value }
            onChange(next)
          }} />
        </label>
        <div className="ndr-volume-controls">
          <button type="button" title={i === 0 ? '已经是第一卷。' : '上移一卷'} aria-label={`上移第 ${i + 1} 卷`}
            disabled={i === 0} onClick={() => move(i, -1)}><ArrowUp size={16} /></button>
          <button type="button" title={i === items.length - 1 ? '已经是最后一卷。' : '下移一卷'} aria-label={`下移第 ${i + 1} 卷`}
            disabled={i === items.length - 1} onClick={() => move(i, 1)}><ArrowDown size={16} /></button>
          <button type="button" title="从本次合卷移除，保留原书" aria-label={`移除第 ${i + 1} 卷`}
            onClick={() => onChange(items.filter(row => row.id !== item.id))}><X size={16} /></button>
        </div>
      </li>)}
    </ol>
    <ListPagination label="已选分卷" pagination={page} />
  </CollapsibleBlock>
}

function MergeSummary({ result, title }: { result: MergeResult; title: string }) {
  return <div className="ndr-volume-success">
    <CheckCircle2 size={32} aria-hidden="true" />
    <h3 role="status">《{title}》已加入书架</h3>
    <p>{result.volume_count} 卷 · {result.chapter_count} 章 · {result.character_count} 个人物 · {result.annotation_count} 条标注</p>
    <p className="hint">保留了 {result.reading_positions} 处阅读进度，其他卷从卷首开始。另复制了 {result.copied_bookmarks} 个已有书签。</p>
    {result.warnings?.length ? <CollapsibleBlock title="合卷提示" summary={`共 ${result.warnings.length} 条`}>
      <PaginatedItems label="合卷提示" pageSize={5}>{result.warnings.map((warning, i) =>
        <p className="hint" key={i}>{warning}</p>)}</PaginatedItems>
    </CollapsibleBlock> : null}
    <Link className="ndr-button ndr-primary" to={`/books/${result.book_id}/read`}>
      <Bookmark size={16} aria-hidden="true" />选择续读位置
    </Link>
  </div>
}

export function VolumeMergeDialog({ files, books, onClose, ...remote }: Props) {
  const dialog = useRef<HTMLDialogElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const client = useQueryClient()
  const clock = useOperationClock()
  const [mode, setMode] = useState<Source>(files.length || !books.length ? 'files' : 'shelf')
  const [draft, setDraft] = useState<Record<Source, Volume[]>>(() => ({ files: fileVolumes(files), shelf: [] }))
  const [customTitle, setCustomTitle] = useState<string>()
  const [encoding, setEncoding] = useState('')
  const [notice, setNotice] = useState(files.length === draft.files.length ? '' : '已跳过重复选择的文件。')
  const requestId = useRef<string>()
  const items = draft[mode]
  const title = customTitle ?? suggestTitle(items)
  const local = mode === 'files'
  const merge = useMutation({
    onMutate: clock.start,
    onSettled: clock.finish,
    mutationFn: async () => {
      const request_id = requestId.current ??= crypto.randomUUID()
      const common = { title: title.trim(), request_id }
      if (local) return mergeFiles({ ...common, encoding, volumes: items.map(row => ({
        file: row.source as File, title: row.title.trim(),
      })) })
      return mergeBooks({ ...common, volumes: items.map(row => ({
        book_id: row.id, book_version_id: (row.source as BookOut).active_version_id!, title: row.title.trim(),
      })) })
    },
    onSuccess: () => { void client.invalidateQueries({ queryKey: queryKeys.books() }) },
  })
  useEffect(() => {
    const el = dialog.current!
    el.showModal()
    el.focus({ preventScroll: true })
    return () => el.close()
  }, [])
  const edit = () => {
    requestId.current = undefined
    setNotice('')
    if (merge.isError) merge.reset()
  }
  const update = (next: Volume[]) => {
    edit()
    setDraft({ ...draft, [mode]: next })
  }
  const addFiles = (chosen: File[]) => {
    if (!chosen.length || merge.isPending) return
    const next = fileVolumes(chosen, items)
    if (next.length !== items.length) update(next)
    if (next.length !== items.length + chosen.length) setNotice('已跳过重复选择的文件。')
  }
  const busy = merge.isPending ? '正在创建合卷，请等待完成。' : undefined
  const unsupported = local && items.find(row => !/\.(txt|epub)$/i.test(row.original))
  const empty = items.findIndex(row => !row.title.trim())
  const reason = busy ?? (unsupported ? `请移除「${unsupported.original}」，只支持 TXT 和 EPUB。`
    : items.length < 2 ? '请至少选择两卷。' : empty !== -1 ? `请填写第 ${empty + 1} 卷的卷名。`
      : !title.trim() ? '请填写合卷书名。' : undefined)
  return <dialog className="ndr-dialog-backdrop ndr-volume-backdrop" aria-labelledby="merge-title"
    ref={dialog} tabIndex={-1} onCancel={e => { e.preventDefault(); if (!busy) onClose() }}>
    <div className="ndr-dialog ndr-volume-dialog">
      <header className="ndr-dialog-header">
        <h2 id="merge-title">合并分卷</h2>
        <button type="button" disabled={Boolean(busy)} title={busy} onClick={onClose}>关闭</button>
      </header>
      {merge.data ? <MergeSummary result={merge.data} title={title.trim()} /> : <>
        <fieldset disabled={merge.isPending} title={busy} className="ndr-volume-steps">
          <section>
            <div className="ndr-step-heading"><span className="ndr-step-badge">1</span>
              <div><h3>选择分卷</h3><p className="hint">保留原书和文件，不调用模型。</p></div>
            </div>
            <div className="ndr-volume-tabs">
              <button type="button" aria-pressed={local} onClick={() => { if (!local) { edit(); setMode('files') } }}>
                <Files size={16} aria-hidden="true" />本地文件
              </button>
              <button type="button" aria-pressed={!local} onClick={() => { if (local) { edit(); setMode('shelf') } }}>
                <Library size={16} aria-hidden="true" />书架选书
              </button>
            </div>
            {local ? <>
              <div className="ndr-volume-drop" onDragOver={e => e.preventDefault()}
                onDrop={e => { e.preventDefault(); addFiles(Array.from(e.dataTransfer.files)) }}>
                <input type="file" ref={input} multiple hidden accept={ACCEPTED_SUFFIXES.join(',')}
                  aria-label="添加本地分卷" onChange={e => { addFiles(Array.from(e.target.files ?? [])); e.target.value = '' }} />
                <button type="button" onClick={() => input.current?.click()}><Plus size={16} aria-hidden="true" />添加文件</button>
                <p className="hint">可拖入多份 TXT 或 EPUB，按文件名排序后加入。</p>
              </div>
              {items.some(item => /\.txt$/i.test(item.original)) && <label className="ndr-field">TXT 编码
                <select value={encoding} onChange={e => { edit(); setEncoding(e.target.value) }}>
                  {ENCODING_OPTIONS.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
                </select>
              </label>}
              <p className="hint">相同文件已在书架时沿用单卷成果，其他文件仅加入合卷。</p>
              {notice && <p role="status" className="hint">{notice}</p>}
            </> : <ShelfPicker books={books} {...remote} chosen={items} onChange={update} />}
          </section>
          <section>
            <div className="ndr-step-heading"><span className="ndr-step-badge">2</span>
              <div><h3>确认顺序与书名</h3><p className="hint">每卷的阅读位置会生成书签，同名人物先分开。</p></div>
            </div>
            <label className="ndr-field">合卷书名
              <input value={title} maxLength={512} placeholder="输入新书的书名" onChange={e => { edit(); setCustomTitle(e.target.value) }} />
            </label>
            {items.length ? <VolumeOrder key={mode} items={items} onChange={update} />
              : <p className="hint ndr-volume-placeholder">选好分卷后，在这里调整顺序。</p>}
          </section>
        </fieldset>
        <footer>
          <div>
            {merge.error && <p role="alert" className="status-error">{merge.error.message}</p>}
            {merge.isPending ? <OperationTimer {...clock.clock} /> : null}
            {reason ? <DisabledHint reason={reason} /> : <p className="hint">将 {items.length} 卷合为一本独立的新书。</p>}
          </div>
          <button type="button" className="ndr-primary" onClick={() => merge.mutate()} disabled={Boolean(reason)} title={reason}>
            {busy ? '正在合卷…' : '创建合卷'}
          </button>
        </footer>
      </>}
    </div>
  </dialog>
}
