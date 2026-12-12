import { useState } from 'react'
import { Link } from 'react-router-dom'
import { useBatchProgress } from '../processing/batchProgress'
import { batchProfileId, retryBatchTask } from '../processing/batchWorkflow'
import { serviceBlockReason, useServiceBlocks } from '../processing/serviceGate'

export function BatchRetryControls({ bookId, taskId, expectedRangeId, chapterRetry = false }: {
  bookId: string; taskId?: string; expectedRangeId?: string; chapterRetry?: boolean
}) {
  const progress = useBatchProgress(bookId)
  const serviceBlocks = useServiceBlocks()
  const serviceBlock = serviceBlocks.find(block => block.profileId === batchProfileId(bookId))
  const [busy, setBusy] = useState<Record<string, boolean>>({})
  const [error, setError] = useState<string | null>(null)
  const tasks = progress.tasks.filter(task => (!taskId || task.id === taskId)
    && (task.state === 'failed' || taskId && task.state === 'cancelled' && !progress.running
      && progress.chapterStates?.[task.chapterId]?.state !== 'processed'))
  if (!tasks.length) return null
  return <div className="ndr-form-actions">
    {tasks.map(task => <button key={task.id} type="button" disabled={busy[task.id] || progress.stopRequested || Boolean(serviceBlock)}
      title={busy[task.id] ? '本窗口正在准备重试，请等待加入队列。' : progress.stopRequested ? '队列正在停止，请等待请求收尾后再重试。' : serviceBlock ? serviceBlockReason(serviceBlock) : task.state === 'cancelled'
        ? '仅补做本章原范围内失败或已停止的任务，保留已完成窗口，可能产生模型费用。'
        : '优先恢复已有结果。原请求结果未知时会直接重发，可能重复计费。'}
      onClick={() => { setBusy(current => ({ ...current, [task.id]: true })); setError(null); void retryBatchTask(bookId, task.id, chapterRetry || task.state === 'cancelled', expectedRangeId)
        .catch(reason => setError(reason instanceof Error ? reason.message : '重试失败'))
        .finally(() => setBusy(current => ({ ...current, [task.id]: false }))) }}>
      {busy[task.id] ? '准备重试…' : chapterRetry ? `重试「${task.chapterTitle}」未完成任务`
        : task.state === 'cancelled' ? '补做本章未完成任务（可能计费）' : `重试${task.type === 'roster' ? '人物识别' : task.windowLabel}`}{!taskId && `（${task.chapterTitle}）`}
    </button>)}
    {error && <p className="status-error" role="alert">{error}</p>}
    {serviceBlock && <p className="hint">{serviceBlockReason(serviceBlock)} <Link className="ndr-button" to="/tasks">前往任务队列</Link></p>}
    <p className="hint">点击重试会复用已完成的结果。原请求结果未知时会直接重发，可能重复计费。</p>
  </div>
}
