// Normalized cross-harness session/turn/tool model shared by all Wave 1 collectors,
// standalone stats, standalone improve, and upload payload builders.

export type TurnOutcome = "succeeded" | "failed" | "interrupted"

export interface NormalizedPermission {
  readonly effect?: string
  readonly rule?: string
  readonly waitedMs?: number
}

export interface NormalizedToolCall {
  readonly id?: string
  readonly name: string
  readonly input: Record<string, unknown>
  readonly status: "completed" | "error" | "running" | "pending"
  readonly errorType?: "permission" | "tool" | "unknown"
  readonly errorMessage?: string
  readonly createdAt?: number
  readonly completedAt?: number
  readonly permission?: NormalizedPermission
}

export interface NormalizedTokenUsage {
  readonly input: number
  readonly output: number
  readonly cacheRead: number
  readonly cacheWrite: number
  readonly uncachedInput: number
  readonly reasoning: number
}

export interface NormalizedTurn {
  readonly id?: string
  readonly sessionId: string
  /** Kept strictly local for `improve` steering/workflow analysis; never uploaded. */
  readonly promptText?: string
  readonly startedAt: number
  readonly endedAt: number
  readonly harness: string
  readonly model: string
  readonly agent: string
  readonly outcome: TurnOutcome
  readonly tools: ReadonlyArray<NormalizedToolCall>
  /** Files modified in this turn (extracted from edit/write tool calls). */
  readonly editedFiles: ReadonlyArray<string>
  readonly tokens: NormalizedTokenUsage
  readonly costUsd: number
  readonly costEstimated: boolean
  readonly cacheEstimated: boolean
}

export interface NormalizedNativeRef {
  readonly harness: string
  readonly id: string
}

export interface NormalizedSession {
  readonly id: string
  readonly source: string
  readonly nativeId: string
  readonly nativeRefs?: ReadonlyArray<NormalizedNativeRef>
  readonly directory: string
  readonly project?: string
  readonly title?: string
  readonly harness: string
  readonly model: string
  readonly agent?: string
  readonly customAgent?: string
  readonly parentId?: string
  readonly isSubagent?: boolean
  readonly subagentRole?: string
  readonly utility?: boolean
  readonly createdAt: number
  readonly updatedAt: number
  readonly turns: ReadonlyArray<NormalizedTurn>
}

export interface NormalizedLostTurn {
  readonly sessionId: string
  readonly directory?: string
  readonly harness: string
  readonly model: string
  readonly startedAt: number
  readonly endedAt: number
  readonly outcome: TurnOutcome
  readonly costUsd: number
  readonly tokens: {
    readonly input: number
    readonly output: number
    readonly cacheRead?: number
    readonly cacheWrite?: number
    readonly uncachedInput?: number
    readonly reasoning?: number
  }
}

export interface NormalizedUndoEvent {
  readonly sessionId: string
  readonly directory?: string
  readonly harness: string
  readonly model?: string
  readonly turns: number
  readonly time: number
}

export interface CollectorSourceSummary {
  readonly source: string
  readonly sessions: number
  readonly turns: number
  readonly skippedDuplicates: number
  readonly error?: string
}

export interface CollectorDataset {
  readonly sessions: ReadonlyArray<NormalizedSession>
  readonly lostTurns: ReadonlyArray<NormalizedLostTurn>
  readonly undoEvents: ReadonlyArray<NormalizedUndoEvent>
  readonly undoRecordingSince?: number
  readonly sources: ReadonlyArray<CollectorSourceSummary>
  readonly hasMiEnrichment: boolean
}

export interface CollectProgressEvent {
  readonly phase: "start" | "item" | "done"
  readonly source: string
  readonly sourceIndex?: number
  readonly sourceTotal?: number
  readonly completed?: number
  readonly total?: number
  readonly sessions?: number
  readonly turns?: number
  readonly error?: string
}

export interface CollectOptions {
  /** Only include turns/sessions active on or after this epoch ms timestamp. */
  readonly since?: number
  /** Filter to a single project/working directory. */
  readonly directory?: string
  /** Override home directory (useful for tests). */
  readonly homeDir?: string
  /** Limit collection to specific sources (e.g. ["claude", "codex"]). */
  readonly sources?: ReadonlyArray<string>
  /** Optional progress callback invoked per collector and per parsed log/session. */
  readonly onProgress?: (event: CollectProgressEvent) => void
}

export interface CollectorOutput {
  readonly source: string
  readonly sessions: NormalizedSession[]
  readonly lostTurns?: NormalizedLostTurn[]
  readonly undoEvents?: NormalizedUndoEvent[]
  readonly undoRecordingSince?: number
  readonly error?: string
}

export function emptyTokens(): NormalizedTokenUsage {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, uncachedInput: 0, reasoning: 0 }
}

/** Rough USD pricing table (per 1M tokens) used only when a native harness log omits USD cost. */
const MODEL_PRICING_PER_M: ReadonlyArray<{
  readonly match: RegExp
  readonly input: number
  readonly output: number
  readonly cacheRead: number
  readonly cacheWrite: number
}> = [
  { match: /claude-opus-4/i, input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 },
  { match: /claude-sonnet-4|claude-3-7-sonnet|claude-3-5-sonnet/i, input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  { match: /claude-haiku-4|claude-3-5-haiku/i, input: 0.8, output: 4, cacheRead: 0.08, cacheWrite: 1.0 },
  { match: /gpt-5\.?2?-pro|o1-pro|o3-pro/i, input: 15, output: 60, cacheRead: 3.75, cacheWrite: 15 },
  { match: /gpt-5|codex/i, input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 1.25 },
  { match: /gpt-4\.1-mini|gpt-4o-mini|o4-mini/i, input: 0.4, output: 1.6, cacheRead: 0.1, cacheWrite: 0.4 },
  { match: /gpt-4\.1|gpt-4o/i, input: 2.5, output: 10, cacheRead: 0.625, cacheWrite: 2.5 },
  { match: /gemini-2\.5-pro|gemini-3.*pro/i, input: 1.25, output: 10, cacheRead: 0.31, cacheWrite: 1.25 },
  { match: /gemini-2\.5-flash|gemini-3.*flash/i, input: 0.15, output: 0.6, cacheRead: 0.0375, cacheWrite: 0.15 },
]

export function estimateTokenCostUsd(model: string, tokens: NormalizedTokenUsage): number {
  if (!model) return 0
  const rule = MODEL_PRICING_PER_M.find((p) => p.match.test(model))
  if (!rule) return 0
  const uncached = Math.max(0, tokens.uncachedInput)
  const cacheRead = Math.max(0, tokens.cacheRead)
  const cacheWrite = Math.max(0, tokens.cacheWrite)
  const output = Math.max(0, tokens.output)
  return (
    (uncached * rule.input +
      cacheRead * rule.cacheRead +
      cacheWrite * rule.cacheWrite +
      output * rule.output) /
    1_000_000
  )
}

export function extractEditedFilesFromTools(tools: ReadonlyArray<NormalizedToolCall>): string[] {
  const files: string[] = []
  const seen = new Set<string>()
  const editNames = new Set([
    "edit", "write", "edit_file", "write_file", "writefile", "multiedit", "patch", "apply_patch", "notebookedit",
  ])
  for (const tool of tools) {
    if (!editNames.has(tool.name.toLowerCase())) continue
    const raw = tool.input.path ?? tool.input.filePath ?? tool.input.file_path ?? tool.input.Path
    if (typeof raw === "string" && raw && !seen.has(raw)) {
      seen.add(raw)
      files.push(raw)
    }
  }
  return files
}
