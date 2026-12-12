import { useQuery } from '@tanstack/react-query'
import { lazy, Suspense, useEffect, type ComponentType } from 'react'
import { Navigate, Route, Routes } from 'react-router-dom'

import { queryKeys } from './api/books'
import { fetchHealth } from './api/client'
import LibraryPage from './pages/LibraryPage'
import { useGeneralSettings } from './settings/preferences'
import { stopAutomaticProcessing } from './processing/autoProcessing'
import { AppShell } from './components/AppShell'
import { SavedTaskRecovery } from './components/SavedTaskRecovery'
import { usePageEntryScroll } from './hooks/usePageEntryScroll'

function PageLoadError({ error }: { error: unknown }) {
  return (
    <section className="card ndr-page-header" role="alert">
      <div>
        <h2>页面加载失败</h2>
        <p>请检查应用是否仍在运行。如果刚刚更新过应用，请重新加载页面。</p>
        {error instanceof Error && <details><summary>查看错误详情</summary>{error.message}</details>}
      </div>
      <button type="button" onClick={() => window.location.reload()}>重新加载页面</button>
    </section>
  )
}

/** Catch the import itself. Navigation and task recovery stay mounted. */
function loadPage(load: () => Promise<{ default: ComponentType }>) {
  return lazy(() => load().catch(error => ({ default: () => <PageLoadError error={error} /> })))
}

const ModelSettingsPage = loadPage(() => import('./pages/ModelSettingsPage'))
const PreviewPage = loadPage(() => import('./pages/PreviewPage'))
const ReviewPage = loadPage(() => import('./pages/ReviewPage'))
const ReaderPage = loadPage(() => import('./pages/ReaderPage'))
const CharactersPage = loadPage(() => import('./pages/CharactersPage'))
const BookmarksPage = loadPage(() => import('./pages/BookmarksPage'))
const PreprocessingPage = loadPage(() => import('./pages/PreprocessingPage'))
const SettingsPage = loadPage(() => import('./pages/SettingsPage'))
const TaskQueuePage = loadPage(() => import('./pages/TaskQueuePage'))

/** 后端连接状态：显示真实 /api/health 结果（不调用模型）。 */
export function HealthBadge() {
  const health = useQuery({
    queryKey: queryKeys.health(),
    queryFn: ({ signal }) => fetchHealth(signal),
    retry: false,
  })

  if (health.isPending) return <p data-testid="health-loading" className="hint">正在连接后端…</p>

  if (health.isError) {
    return (
      <div data-testid="health-error" className="ndr-health-error">
        <p className="status status-error">无法连接后端</p>
        <p className="hint">请确认应用启动窗口仍然打开，再重试连接。如果修改过服务地址，请使用启动时显示的地址。</p>
        <button type="button" onClick={() => void health.refetch()}>
          重试连接
        </button>
      </div>
    )
  }

  return (
    <div className="ndr-health-pill" data-testid="health-ok">
      <span className="ndr-health-dot" aria-hidden="true" />
      <span title={`服务：${health.data.status}；数据库：${health.data.database.state}`}>
        {health.data.status === 'ok' ? '服务已连接' : health.data.status === 'degraded' ? '服务异常' : health.data.status} · v{health.data.version} · 数据库 {({ READY: '就绪', ERROR: '异常', OUTDATED: '需要升级', NOT_INITIALIZED: '尚未初始化' } as Record<string, string>)[health.data.database.state] ?? health.data.database.state}
        {health.data.database.detail ? ` — ${health.data.database.detail}` : ''}
      </span>
    </div>
  )
}

export default function App() {
  usePageEntryScroll()
  const [settings] = useGeneralSettings()
  useEffect(() => { if (!settings.autoProcessing) stopAutomaticProcessing() }, [settings.autoProcessing])
  useEffect(() => {
    document.documentElement.style.setProperty('--ndr-reading-font-size', `${settings.fontSize}px`)
    document.documentElement.style.setProperty('--ndr-reading-line-height', String(settings.lineHeight))
  }, [settings.fontSize, settings.lineHeight])
  return (
    <AppShell status={<HealthBadge />} recovery={<SavedTaskRecovery />}>
      <Suspense fallback={<p role="status" className="hint">正在加载页面…</p>}>
        <Routes>
          <Route path="/" element={<Navigate to="/library" replace />} />
          <Route path="/library" element={<LibraryPage />} />
          <Route path="/tasks" element={<TaskQueuePage />} />
          <Route path="/books/:bookId/read" element={<ReaderPage />} />
          <Route path="/books/:bookId/bookmarks" element={<BookmarksPage />} />
          <Route path="/books/:bookId/preprocessing" element={<PreprocessingPage />} />
          <Route path="/books/:bookId/characters" element={<CharactersPage />} />
          <Route path="/books/:bookId/preview" element={<PreviewPage />} />
          <Route path="/books/:bookId/review" element={<ReviewPage />} />
          <Route path="/settings/models" element={<ModelSettingsPage />} />
          <Route path="/settings/general" element={<SettingsPage />} />
          <Route path="*" element={<p className="status-error">页面不存在。</p>} />
        </Routes>
      </Suspense>
    </AppShell>
  )
}
