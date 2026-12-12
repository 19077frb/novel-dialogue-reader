const strategies = [
  'complete', 'complete-review',
  'complete-blocks', 'complete-blocks-review',
  'complete-blocks-isolated', 'complete-blocks-isolated-review',
  'complete-blocks-isolated-feedback-review',
] as const

export type DialogueStrategy = 'legacy' | typeof strategies[number]

/** Treat absent or unrecognized persisted values as the original window strategy. */
export function normalizeStrategy(value: unknown): DialogueStrategy {
  return strategies.find(strategy => strategy === value) ?? 'legacy'
}
