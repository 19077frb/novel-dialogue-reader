import type { AnalyzeRosterInput } from '../api/characters'
import type { CreateJobInput } from '../api/jobs'
import type { ChapterOut, EstimateOut } from '../api/types'
import type { BatchUsage } from './batchUsage'
import type { ChapterFilter } from './chapterFilter'
import type { ProcessingPreferences } from './preferences'

export type ChapterProcessingState =
  | 'unprocessed'
  | 'queued'
  | 'roster'
  | 'dialogue'
  | 'processed'
  | 'failed'
  | 'stopped'
  | 'skipped'
export interface ChapterProcessingProgress {
  state: ChapterProcessingState
  completedWindows: number
  totalWindows: number
  error: string | null
  cancelRequested?: boolean
  pendingTasks?: number
  reviewPending?: boolean
  // Only a new admission may supersede the previous manual display override.
  manualStatusCleared?: boolean
}
export type BatchTaskState = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled'
export type BatchTaskType = 'roster' | 'dialogue'

export interface BatchTaskProgress {
  id: string
  type: BatchTaskType
  chapterId: string
  chapterTitle: string
  windowId: string | null
  windowLabel: string
  state: BatchTaskState
  error: string | null
  retryable?: boolean
  jobId?: string | null
}

export interface BatchProgressSnapshot {
  startedAt: number
  finishedAt: number | null
  running: boolean
  stopRequested: boolean
  interrupted?: boolean
  message: string
  chapterStates: Record<string, ChapterProcessingProgress>
  annotationRevisions: Record<string, number>
  catalogRevision: number
  tasks: BatchTaskProgress[]
  revision: number
}

export interface ChapterPlan {
  chapter: ChapterOut
  estimate: EstimateOut
  completedWindows?: number
  totalWindows?: number
  reuseRoster?: boolean
  returnedRosterId?: string
  cancelled?: boolean
}

export interface BatchExecution {
  queueId?: string
  chapterFilter?: ChapterFilter
  restoring?: boolean
  bookId: string
  bookVersionId: string
  requested: ChapterOut[]
  plans: ChapterPlan[]
  preferences: ProcessingPreferences
  forceReprocess?: boolean
  initialSpent?: number
  initialTotalSpent?: number
  initialUnknownRuns?: number
  onUsage?: (spent: number) => void
  onProgress?: (message: string) => void
  onError?: (message: string | null) => void
  onTokenLimit?: (value: string) => void
  onFinished?: () => void
  retryTaskId?: string
  expandable?: boolean
  canStart?: () => boolean
  onPoolReady?: () => void
}

type RetryAction = { jobId: string; calls: number; action: 'retry' | 'resume'; paid: boolean }
export type RetryActions = Map<string, RetryAction>

interface AutomaticHistory {
  versionId: string
  spent: number
  totalSpent: number
  unknownRuns: number
  held: string[]
  unresolved?: string[]
  confirmed?: string[]
  blocked: boolean
}

export interface BatchRuntime extends BatchUsage {
  execution: BatchExecution
  startedAt: number
  requests: Record<string, { type: 'roster' | 'dialogue'; input: AnalyzeRosterInput | CreateJobInput; jobId?: string }>
  automatic?: AutomaticHistory
}

export interface SavedBatch extends Omit<BatchRuntime, 'startedAt' | 'accounted'> {
  schema: 1
  snapshot: BatchProgressSnapshot
  accounted: string[]
}
