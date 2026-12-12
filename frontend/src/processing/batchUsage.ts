import type { JobDetailOut } from '../api/types'
import { unknownUsageRuns } from './retrySafety'

export interface BatchUsage {
  spent: number
  totalSpent: number
  unknownRuns: number
  accounted: Set<string>
  partialUsage?: Record<string, { tokens: number; unknown: number }>
}

function jobTokens(job: JobDetailOut): number {
  const value = job.usage?.total_tokens
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value
  const input = job.usage?.input_tokens
  const output = job.usage?.output_tokens
  return [input, output].reduce<number>((sum, tokens) =>
    sum + (typeof tokens === 'number' && Number.isFinite(tokens) && tokens >= 0 ? tokens : 0), 0)
}

/** A resumed job keeps its ID and may add calls. Only add the uncounted difference. */
export function accountJob(usage: BatchUsage, job: JobDetailOut) {
  const previous = usage.partialUsage?.[job.id]
  if (usage.accounted.has(job.id) && !previous) return
  const tokens = jobTokens(job)
  const unknown = unknownUsageRuns(job)
  const added = Math.max(0, tokens - (previous?.tokens ?? 0))
  usage.spent += added
  usage.totalSpent += added
  usage.unknownRuns += Math.max(0, unknown - (previous?.unknown ?? 0))
  usage.accounted.add(job.id)
  if (job.state === 'COMPLETED') {
    if (usage.partialUsage) delete usage.partialUsage[job.id]
  } else {
    usage.partialUsage ??= {}
    usage.partialUsage[job.id] = {
      tokens: Math.max(previous?.tokens ?? 0, tokens),
      unknown: Math.max(previous?.unknown ?? 0, unknown),
    }
  }
}
