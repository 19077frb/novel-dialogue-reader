import { useEffect, useMemo, useRef, useState } from 'react'
import { RotateCcw, X } from 'lucide-react'
import { useGeneralSettings } from '../settings/preferences'
import type { ChapterOut, TocNodeOut } from '../api/types'
import { cancelChapterProcessing, retryChapterProcessing } from '../processing/batchWorkflow'
import type { ChapterProcessingProgress, ChapterProcessingState } from '../processing/batchTypes'
import { CollapsibleBlock } from './CollapsibleBlock'
import { chapterFilterReason } from '../processing/chapterFilter'

function chapterGroups(chapters: ChapterOut[]) {
  const groups: { key: string; volume: string | null; chapters: ChapterOut[] }[] = []
  for (const chapter of chapters) {
    const separator = chapter.title?.indexOf(' · ') ?? -1
    const volume = separator > 0 ? chapter.title!.slice(0, separator) : null
    const previous = groups[groups.length - 1]
    if (previous && previous.volume === volume) previous.chapters.push(chapter)
    else groups.push({ key: chapter.id, volume, chapters: [chapter] })
  }
  return groups
}

export interface ChapterNavigationProps {
  bookId?: string
  chapters: ChapterOut[]
  toc?: TocNodeOut[] | null
  activeChapterId: string | null
  onSelect: (chapter: ChapterOut, targetCp?: number) => void
  processingStates?: Record<string, ChapterProcessingProgress>
  onSetProcessingStatus?: (chapter: ChapterOut, processed: boolean) => Promise<ChapterOut>
}

const STATE_LABELS: Record<ChapterProcessingState, string> = {
  unprocessed: '未处理',
  queued: '排队中',
  roster: '正在识别人物',
  dialogue: '人物已确认，正在处理对白',
  processed: '已完成',
  failed: '失败',
  stopped: '已停止',
  skipped: '自动跳过处理',
}

const SUMMARY_STATES = ['unprocessed', 'queued', 'roster', 'dialogue', 'processed', 'failed', 'skipped'] as const

function VolumeProgressSummary({ volume, chapters, progressOf }: {
  volume: string
  chapters: ChapterOut[]
  progressOf: (chapter: ChapterOut) => ChapterProcessingProgress
}) {
  const counts = { unprocessed: 0, queued: 0, roster: 0, dialogue: 0, processed: 0, failed: 0, skipped: 0 }
  for (const chapter of chapters) {
    const state = progressOf(chapter).state
    counts[state === 'stopped' ? 'failed' : state] += 1
  }
  const labelOf = (state: typeof SUMMARY_STATES[number]) => state === 'failed' ? '失败/已停止' : STATE_LABELS[state]
  const summary = `共 ${chapters.length} 章；${SUMMARY_STATES.map(state => `${labelOf(state)} ${counts[state]} 章`).join('；')}`
  return <div className="ndr-volume-status" role="group" aria-label={`${volume}：${summary}`} title={summary}>
    <span className="ndr-volume-total">{chapters.length} 章</span>
    {SUMMARY_STATES.filter(state => counts[state] > 0).map(state => (
      <span key={state} className={`ndr-volume-count ${state}`} data-processing-state={state}
        aria-label={`${labelOf(state)} ${counts[state]} 章`} title={`${labelOf(state)} ${counts[state]} 章`}>
        {counts[state]}
      </span>
    ))}
  </div>
}

function progressLabel(progress: ChapterProcessingProgress): string {
  if (progress.cancelRequested) return '正在取消，等待请求收尾…'
  if (progress.reviewPending && progress.state === 'failed') return '对白已保存，复核未完成'
  if (progress.state === 'dialogue') {
    return `${STATE_LABELS.dialogue} ${progress.completedWindows}/${progress.totalWindows}`
  }
  return STATE_LABELS[progress.state]
}

interface NavigationNode {
  node: TocNodeOut
  chapter?: ChapterOut
  children: NavigationNode[]
  chapters: ChapterOut[]
  duplicateTarget?: boolean
}

function navigationTree(toc: TocNodeOut[], chapters: ChapterOut[]) {
  const byChapter = new Map(chapters.map(chapter => [chapter.id, chapter]))
  const nodes = new Map<string, NavigationNode>()
  for (const node of toc) {
    if (!nodes.has(node.id)) nodes.set(node.id, { node, chapter: byChapter.get(node.chapter_id ?? ''), children: [], chapters: [] })
  }
  const roots: NavigationNode[] = []
  for (const item of nodes.values()) {
    const ancestors = new Set([item.node.id])
    let parent = item.node.parent_id
    while (parent && !ancestors.has(parent)) {
      ancestors.add(parent)
      parent = nodes.get(parent)?.node.parent_id ?? null
    }
    const owner = parent ? undefined : nodes.get(item.node.parent_id ?? '')
    if (owner) owner.children.push(item)
    else roots.push(item)
  }
  const covered = new Set<string>()
  const collect = (item: NavigationNode): Set<string> => {
    const targets = new Set(item.children.flatMap(child => [...collect(child)]))
    const own = item.chapter ? [item.chapter] : []
    item.chapters = [...new Map([...own, ...item.children.flatMap(child => child.chapters)].map(chapter => [chapter.id, chapter])).values()]
    if (item.chapter) {
      // Only an actual descendant reading entry can replace the same raw target.
      const target = JSON.stringify([item.chapter.id, item.node.target_cp ?? null])
      item.duplicateTarget = targets.has(target)
      targets.add(target)
    }
    for (const chapter of own) covered.add(chapter.id)
    return targets
  }
  roots.forEach(collect)
  return { roots, remaining: chapters.filter(chapter => !covered.has(chapter.id)) }
}

export function ChapterNavigation(props: ChapterNavigationProps) {
  return <ChapterNavigationContent key={props.bookId ?? ''} {...props} />
}

function ChapterNavigationContent({ bookId, chapters, toc, activeChapterId, onSelect, processingStates = {}, onSetProcessingStatus }: ChapterNavigationProps) {
  const [settings] = useGeneralSettings()
  const selectionTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const statusLocks = useRef(new Set<string>())
  const [manualUpdates, setManualUpdates] = useState<Record<string, { source: ChapterOut; saved: ChapterOut }>>({})
  const canToggle = settings.doubleClickChapterStatus && Boolean(onSetProcessingStatus)
  useEffect(() => () => { if (selectionTimer.current) clearTimeout(selectionTimer.current) }, [bookId, canToggle])
  const [busy, setBusy] = useState<Record<string, boolean>>({})
  const [error, setError] = useState<string | null>(null)
  const groups = useMemo(() => chapterGroups(chapters), [chapters])
  const tree = useMemo(() => toc == null ? null : navigationTree(toc, chapters), [toc, chapters])
  const activeGroup = groups.find(group => group.chapters.some(chapter => chapter.id === activeChapterId))?.key
  const [openVolumes, setOpenVolumes] = useState<Record<string, boolean>>({})
  const ancestors: string[] = []
  const findActive = (items: NavigationNode[]) => {
    for (const item of items) {
      if (item.children.length && item.chapters.some(chapter => chapter.id === activeChapterId)) ancestors.push(item.node.id)
      findActive(item.children)
    }
  }
  if (tree) findActive(tree.roots)
  const ancestorKey = JSON.stringify(ancestors)
  useEffect(() => {
    const ids = JSON.parse(ancestorKey) as string[]
    setOpenVolumes(current => ({ ...current, ...Object.fromEntries(ids.map(id => [id, true])) }))
  }, [ancestorKey, activeChapterId])
  useEffect(() => {
    if (activeGroup) setOpenVolumes(current => ({ ...current, [activeGroup]: true }))
  }, [activeGroup, activeChapterId])
  const effectiveProgress = (chapter: ChapterOut): ChapterProcessingProgress => {
    const manual = manualUpdates[chapter.id]
    chapter = manual?.source === chapter ? manual.saved : chapter
    const filterReason = chapterFilterReason(chapter, settings)
    const original = processingStates[chapter.id]
    const recorded = original?.state === 'skipped' && !filterReason ? undefined : original
    if (filterReason && !recorded?.cancelRequested && !(recorded?.pendingTasks ?? 0)
      && !['queued', 'roster', 'dialogue'].includes(recorded?.state ?? '')) {
      return { state: 'skipped', completedWindows: 0, totalWindows: 0, error: filterReason }
    }
    const manualStatus = chapter.processing_status_override === true
      || chapter.processing_status_override === false && !recorded?.manualStatusCleared
    return manualStatus
      ? { state: chapter.processing_status_override ? 'processed' as const : 'unprocessed' as const,
        completedWindows: 0, totalWindows: 0, error: null }
      : chapter.dialogue_processed && !recorded?.reviewPending && !recorded?.cancelRequested && !(recorded?.pendingTasks ?? 0)
      && !['queued', 'roster', 'dialogue'].includes(recorded?.state ?? '')
      ? { state: 'processed' as const, completedWindows: recorded?.totalWindows ?? 0, totalWindows: recorded?.totalWindows ?? 0, error: null }
      : recorded ?? {
      state: chapter.dialogue_processed ? 'processed' as const : 'unprocessed' as const,
      completedWindows: 0, totalWindows: 0, error: null,
    }
  }
  const renderChapters = (items: ChapterOut[], volume: string | null, navigation?: TocNodeOut) => <ol>
          {items.map((sourceChapter) => {
            const manual = manualUpdates[sourceChapter.id]
            const chapter = manual?.source === sourceChapter ? manual.saved : sourceChapter
            const active = chapter.id === activeChapterId
            const recorded = processingStates[chapter.id]
            const manualStatus = chapter.processing_status_override === true
              || chapter.processing_status_override === false && !recorded?.manualStatusCleared
            const progress = effectiveProgress(chapter)
            const cancellable = !manualStatus && (recorded?.cancelRequested || (recorded?.pendingTasks ?? 0) > 0
              || ['queued', 'roster', 'dialogue'].includes(recorded?.state ?? '')
              || progress.cancelRequested || (progress.pendingTasks ?? 0) > 0 || ['queued', 'roster', 'dialogue'].includes(progress.state))
            const retryable = !cancellable && ['failed', 'stopped'].includes(progress.state)
            const label = `${cancellable ? '取消' : '重试'}${chapter.title ?? `第 ${chapter.ordinal + 1} 节`}的任务`
            const displayTitle = navigation ? navigation.title : volume ? chapter.title?.slice(volume.length + 3) : chapter.title
            const select = () => navigation?.target_cp != null ? onSelect(chapter, navigation.target_cp) : onSelect(chapter)
            return (
              <li key={chapter.id} className="ndr-chapter-row">
                <button type="button"
                  className={`ndr-chapter ndr-chapter-${progress.state}${active ? ' active' : ''}`}
                  data-processing-state={progress.state}
                  title={Boolean(busy[chapter.id]) && statusLocks.current.has(chapter.id) ? '正在保存章节完成状态，请等待保存完成后再操作。' : progress.error ?? undefined}
                  aria-current={active ? 'true' : undefined}
                  disabled={Boolean(busy[chapter.id]) && statusLocks.current.has(chapter.id)}
                  onClick={event => {
                    if (!canToggle || event.detail === 0) { select(); return }
                    if (selectionTimer.current) clearTimeout(selectionTimer.current)
                    selectionTimer.current = setTimeout(select, 500)
                  }}>
                  <span className="ndr-chapter-title" onDoubleClick={event => {
                    event.stopPropagation(); toggleStatus(sourceChapter, progress.state !== 'processed')
                  }}>{displayTitle ?? `第 ${chapter.ordinal + 1} 节`}</span>
                  <span className="ndr-chapter-range">{progressLabel(progress)}</span>
                </button>
                {bookId && (cancellable || retryable) && <button type="button"
                  className={`ndr-chapter-action${cancellable ? ' ndr-danger' : ''}`}
                  title={progress.cancelRequested ? '正在取消本章，请等待在途请求收尾。' : busy[chapter.id] ? '正在提交本章操作，请等待完成后再重试或取消。' : cancellable ? label : `${label}，结果未知时可能重复计费`}
                  aria-label={label} disabled={busy[chapter.id] || progress.cancelRequested}
                  onClick={() => act(chapter, Boolean(cancellable))}>
                  {cancellable ? <X size={16} aria-hidden="true" /> : <RotateCcw size={16} aria-hidden="true" />}
                </button>}
              </li>
            )
          })}
          </ol>
  const toggleStatus = (chapter: ChapterOut, processed: boolean) => {
    if (selectionTimer.current) clearTimeout(selectionTimer.current)
    if (!canToggle || !onSetProcessingStatus || statusLocks.current.has(chapter.id)) return
    statusLocks.current.add(chapter.id)
    setBusy(current => ({ ...current, [chapter.id]: true })); setError(null)
    void onSetProcessingStatus(chapter, processed).then(saved => {
      setManualUpdates(current => ({ ...current, [chapter.id]: { source: chapter, saved } }))
    }).catch(reason => setError(`${chapter.title ?? '本章'}：${reason instanceof Error ? reason.message : '状态保存失败'}`))
      .finally(() => { statusLocks.current.delete(chapter.id); setBusy(current => ({ ...current, [chapter.id]: false })) })
  }
  const act = (chapter: ChapterOut, cancel: boolean) => {
    if (!bookId) return
    setBusy(current => ({ ...current, [chapter.id]: true })); setError(null)
    void (cancel ? cancelChapterProcessing(bookId, chapter.id) : retryChapterProcessing(bookId, chapter.id))
      .catch(reason => setError(`${chapter.title ?? '本章'}：${reason instanceof Error ? reason.message : '操作失败'}`))
      .finally(() => setBusy(current => ({ ...current, [chapter.id]: false })))
  }
  const renderTree = (items: NavigationNode[]) => <ol className="ndr-toc-tree">
    {items.map(item => <li key={item.node.id}>
      {item.children.length > 0 ? <CollapsibleBlock title={item.node.title}
        summary={<VolumeProgressSummary volume={item.node.title} chapters={item.chapters} progressOf={effectiveProgress} />}
        open={openVolumes[item.node.id] ?? ancestors.includes(item.node.id)}
        onOpenChange={open => setOpenVolumes(current => ({ ...current, [item.node.id]: open }))}>
        {item.chapter && !item.duplicateTarget && renderChapters([item.chapter], null, item.node)}
        {renderTree(item.children)}
      </CollapsibleBlock> : item.chapter ? renderChapters([item.chapter], null, item.node) : <span>{item.node.title}</span>}
    </li>)}
  </ol>
  return (
    <nav className="ndr-chapter-nav" aria-label="章节导航">
      {error && <p className="status-error" role="alert">{error}</p>}
      {canToggle && <p className="hint">双击切换未处理/已完成，并撤销本章旧队列；未处理章节可重新自动入队。</p>}
      {bookId && Object.values(processingStates).some(progress => ['failed', 'stopped'].includes(progress.state))
        && <p className="hint">点击章节旁的重试按钮补做未完成任务。原请求结果未知时会直接重发，可能重复计费。</p>}
      {chapters.length === 0 ? (
        <p className="hint">这本书还没有章节。</p>
      ) : (
        <>
          <p className="ndr-chapter-status-legend" data-testid="chapter-status-legend">
            <span className="unprocessed">未处理</span>
            <span className="queued">排队中</span>
            <span className="roster">识别人物</span>
            <span className="dialogue">处理对白</span>
            <span className="processed">已完成</span>
            <span className="failed">失败/已停止</span>
            <span className="skipped">自动跳过处理</span>
          </p>
          {tree ? <>{renderTree(tree.roots)}{renderChapters(tree.remaining, null)}</> : groups.map(group => group.volume ? (
            <CollapsibleBlock key={group.key} title={group.volume}
              summary={<VolumeProgressSummary volume={group.volume} chapters={group.chapters} progressOf={effectiveProgress} />}
              open={openVolumes[group.key] ?? group.key === activeGroup}
              onOpenChange={open => setOpenVolumes(current => ({ ...current, [group.key]: open }))}>
              {renderChapters(group.chapters, group.volume)}
            </CollapsibleBlock>
          ) : <div key={group.key}>{renderChapters(group.chapters, null)}</div>)}
        </>
      )}
    </nav>
  )
}
