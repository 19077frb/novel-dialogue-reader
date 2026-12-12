import { useEffect, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Link } from 'react-router-dom'
import { fetchProfiles, profileKeys } from '../api/profiles'
import { queryKeys } from '../api/books'
import { ReadErrorNotice } from './ReadErrorNotice'
import { OperationTimer } from './OperationTimer'
import { BatchRetryControls } from './BatchRetryControls'
import { isAutomaticBatch } from '../processing/batchWorkflow'
import { useBatchProgress } from '../processing/batchProgress'
import { useGeneralSettings, updateGeneralSettings } from '../settings/preferences'
import { useProcessingPreferences, withRosterLimit } from '../processing/preferences'
import { autoBusy, autoMessage, resetAutomaticProcessing, scheduleAutomaticProcessing, stopAutomaticProcessing } from '../processing/autoProcessing'

export function AutomaticProcessing({ bookId, bookVersionId, chapterId, choosingVolume = false }: {
  bookId: string; bookVersionId?: string | null; chapterId: string | null; choosingVolume?: boolean
}) {
  const [settings] = useGeneralSettings()
  const [preferences] = useProcessingPreferences()
  const client = useQueryClient()
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState(false)
  const progress = useBatchProgress(bookId)
  const profiles = useQuery({ queryKey: profileKeys.profiles(), queryFn: ({ signal }) => fetchProfiles(signal), enabled: settings.autoProcessing })
  useEffect(() => {
    if (choosingVolume || !settings.autoProcessing || !bookVersionId || !chapterId) return
    const controller = new AbortController()
    const tick = () => {
      const profile = profiles.data?.find(candidate => candidate.id === preferences.profileId)
      if (profile) {
        void scheduleAutomaticProcessing(bookId, bookVersionId, chapterId, settings.lookAheadChapters, withRosterLimit(preferences, profile),
          () => { void client.invalidateQueries({ queryKey: queryKeys.chapters(bookId) }) }, controller.signal)
      }
      setMessage(autoMessage(bookId)); setBusy(autoBusy(bookId))
    }
    const initial = window.setTimeout(tick, 700)
    const timer = window.setInterval(tick, 2000)
    return () => { controller.abort(); window.clearTimeout(initial); window.clearInterval(timer) }
  }, [bookId, bookVersionId, chapterId, choosingVolume, settings.autoProcessing, settings.lookAheadChapters, preferences, profiles.data, client])
  if (!settings.autoProcessing) return null
  const failed = !progress.running && !choosingVolume && progress.tasks.find(task => task.state === 'failed')
  const retry = failed && isAutomaticBatch(bookId, bookVersionId) ? failed : undefined
  const resetLocked = busy || progress.running || choosingVolume
  const resetReason = choosingVolume ? '请先选择阅读起点。' : resetLocked ? '请等待本书正在处理的任务结束，或先停止处理。' : undefined
  return <section className="card" data-testid="automatic-processing">
    <h3>自动提前处理</h3>
    <p className="hint">处理当前章及后 {settings.lookAheadChapters} 章；切换章节时自动补充队列，空闲位置会接续处理。已完成章节直接复用结果。<Link className="ndr-button" to="/settings/general#automatic-settings">调整设置</Link></p>
    {!preferences.profileId && <p className="hint">请先在通用设置中选择模型。</p>}
    {preferences.profileId && profiles.isSuccess && !profiles.data.some(profile => profile.id === preferences.profileId) && <p className="status-error">所选模型配置已不可用，请到通用设置重新选择。</p>}
    {profiles.isError && <ReadErrorNotice label="模型配置读取失败" query={profiles} />}
    <p role="status">{choosingVolume ? '选好书签、章节或开始阅读后再处理。' : message || '等待空闲任务位置…'}</p>
    <OperationTimer startedAt={progress.startedAt} finishedAt={progress.finishedAt}
      completed={progress.tasks.filter(task => task.state === 'completed').length} total={progress.tasks.length} />
    {retry && <BatchRetryControls bookId={bookId} taskId={retry.id} chapterRetry />}
    <button className="ndr-danger" onClick={() => { stopAutomaticProcessing(); updateGeneralSettings({ autoProcessing: false }) }}>停止自动处理</button>
    <button title={resetReason} disabled={resetLocked} onClick={() => {
      try {
        setMessage(resetAutomaticProcessing(bookId) ? '已刷新额度和重试记录，等待自动处理。' : '正在核实旧任务，请等待收尾后再刷新额度。')
      } catch (error) {
        setMessage(error instanceof Error ? error.message : '刷新额度失败，请先检查任务队列。')
      }
    }}>{retry && !retry.retryable ? '刷新额度并跳过结果未知的章节' : '刷新额度并重试'}</button>
    {resetReason && <p className="hint">{resetReason}</p>}
  </section>
}
