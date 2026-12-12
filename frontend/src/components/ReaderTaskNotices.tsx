import { useEffect, useMemo, useState } from 'react'
import { CircleAlert, CircleCheck, CirclePause, CirclePlay } from 'lucide-react'
import type { ChapterOut, TocNodeOut } from '../api/types'
import { watchReaderActivity } from '../processing/readerActivity'
import type { NoticeKind, NoticePhase, TaskNotice } from '../processing/taskActivity'

const kinds: Record<NoticeKind, string> = {
  INFERENCE: '对白归属', PREVIEW: '试运行', CHARACTER_ROSTER: '人物识别', CONFIRM: '确认人物',
  CHARACTER_MERGE: '人物合并', IMPORT: '导入', EXPORT: '导出', VOLUMES: '合卷',
  RECHECK: '局部复核', RECOMPUTE: '重新扫描', AUTO: '自动处理', BATCH: '批量处理', SINGLE: '单章处理',
}
const phases: Record<NoticePhase, string> = {
  running: '开始处理', completed: '已完成', failed: '失败', stopping: '正在停止', stopped: '已停止',
  paused: '已暂停', unknown: '结果未知', partial: '部分完成', budget: '额度已用完',
}
const warning = (item: TaskNotice) => ['failed', 'unknown', 'partial', 'budget'].includes(item.state)

// Keep one slot per actual task. A fast finish can replace its waiting start,
// but a burst of concurrent windows must never overwrite each other.
function enqueue(queue: TaskNotice[], item: TaskNotice) {
  const index = queue.findIndex(entry => entry.key === item.key)
  if (index >= 0 && queue[index].state === item.state) return queue
  const next = queue.slice()
  if (index >= 0) next.splice(index, 1)
  if (index === 0) next.unshift(item)
  else if (warning(item)) {
    const position = next.findIndex((entry, i) => i > 0 && !warning(entry))
    next.splice(position < 0 ? next.length : position, 0, item)
  } else next.splice(index < 0 ? next.length : index, 0, item)
  return next
}

// SET entries are prefixed with volume-N/ at each level. Descendants
// follow the volume root and refine its first chapter in nested sets.
function volumeNumbers(toc?: TocNodeOut[] | null) {
  const numbers = new Map<string, string>()
  for (const node of toc ?? []) {
    if (!node.chapter_id) continue
    const path = node.id.match(/^volume-\d+(?:\/volume-\d+)*(?=\/|$)/)?.[0]
    if (path) numbers.set(node.chapter_id, path.replaceAll('volume-', '').replaceAll('/', '.'))
  }
  return numbers
}

function heading(item: TaskNotice, bookId: string, chapters: ChapterOut[], volumes: Map<string, string>) {
  const otherBook = item.bookId && item.bookId !== bookId
  const chapter = !otherBook && item.chapterId ? chapters.find(entry => entry.id === item.chapterId) : undefined
  const source = otherBook ? '其他书籍' : item.kind === 'PREVIEW' ? '试运行' : item.source
  const volume = chapter && volumes.get(chapter.id)
  if (volume && chapter?.filter_title) return [source, `卷序${volume}`, chapter.filter_title].filter(Boolean).join(' · ')
  const number = chapter ? chapter.ordinal + 1 : Number.isSafeInteger(item.chapterNumber) ? item.chapterNumber : undefined
  const title = (chapter?.title || (typeof item.chapterTitle === 'string' ? item.chapterTitle : '')).trim()
  const numbered = /^第.{1,8}[章节卷话回幕部篇]|^\d+[.、· ]/.test(title)
  const name = !number || numbered ? title : title ? `${number} · ${title}` : `第 ${number} 章`
  const fallback = item.chapterId ? '章节任务' : item.source === '单章' ? '自定义范围' : '书籍任务'
  return [source, name || fallback].filter(Boolean).join(' · ')
}

function label(item: TaskNotice) {
  if (!item.windowNumber || !Number.isSafeInteger(item.windowNumber) || item.windowNumber < 1) return kinds[item.kind]
  const total = item.windowCount && Number.isSafeInteger(item.windowCount) && item.windowCount >= item.windowNumber
    ? `/${item.windowCount}` : ''
  return `窗口 ${item.windowNumber}${total}`
}

interface Props {
  bookId: string
  chapters: ChapterOut[]
  volumeToc?: TocNodeOut[] | null
}

export function ReaderTaskNotices({ bookId, chapters, volumeToc }: Props) {
  const volumes = useMemo(() => volumeNumbers(volumeToc), [volumeToc])
  const [queue, setQueue] = useState<TaskNotice[]>([])
  const current = queue[0]
  const duration = current && warning(current) ? 4000 : 3000
  useEffect(() => {
    let close: (() => void) | undefined
    const sync = () => {
      close?.()
      if (document.hidden) { setQueue([]); return }
      close = watchReaderActivity(item => setQueue(previous => enqueue(previous, item)))
    }
    sync()
    document.addEventListener('visibilitychange', sync)
    return () => {
      document.removeEventListener('visibilitychange', sync)
      close?.()
    }
  }, [])
  useEffect(() => {
    if (!current) return
    const timer = window.setTimeout(() => {
      setQueue(previous => previous[0] === current ? previous.slice(1) : previous)
    }, duration)
    return () => window.clearTimeout(timer)
  }, [current, duration])

  const Icon = !current || current.state === 'running' ? CirclePlay
    : current.state === 'completed' ? CircleCheck : warning(current) ? CircleAlert : CirclePause
  return <div className="ndr-reader-notice-slot" role="status" aria-live="polite" aria-atomic="true">
    {current && <div key={`${current.key}:${current.state}`} className="ndr-reader-task-notice"
      style={{ animationDuration: `${duration}ms` }} data-alert={warning(current)} data-testid="reader-task-notice">
      <span>{heading(current, bookId, chapters, volumes)}</span>
      <strong><Icon size={14} aria-hidden="true" />{label(current)} · {phases[current.state]}</strong>
    </div>}
  </div>
}
