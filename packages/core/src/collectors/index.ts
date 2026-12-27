// Unified multi-harness collector orchestrator.
// Collects native logs from all Wave 1 harnesses and merges/deduplicates with optional mi.db enrichment.
import type {
  CollectOptions,
  CollectorDataset,
  CollectorOutput,
  CollectorSourceSummary,
  NormalizedLostTurn,
  NormalizedSession,
  NormalizedUndoEvent,
} from "../model"
import { collectAntigravity } from "./antigravity"
import { collectClaude } from "./claude"
import { collectCodex } from "./codex"
import { collectCopilot } from "./copilot"
import { collectCursor } from "./cursor"
import { collectMi } from "./mi"
import { collectOpenCode } from "./opencode"
import { collectPi } from "./pi"

export { collectAntigravity } from "./antigravity"
export { collectClaude } from "./claude"
export { collectCodex } from "./codex"
export { collectCopilot } from "./copilot"
export { collectCursor } from "./cursor"
export { collectMi } from "./mi"
export { collectOpenCode } from "./opencode"
export { collectPi } from "./pi"

export const ALL_COLLECTOR_SOURCES = [
  "mi",
  "claude",
  "codex",
  "opencode",
  "antigravity",
  "pi",
  "cursor",
  "copilot",
] as const

type CollectorFn = (options: CollectOptions) => CollectorOutput

const NATIVE_COLLECTORS: ReadonlyArray<{ readonly id: string; readonly run: CollectorFn }> = [
  { id: "claude", run: collectClaude },
  { id: "codex", run: collectCodex },
  { id: "opencode", run: collectOpenCode },
  { id: "antigravity", run: collectAntigravity },
  { id: "pi", run: collectPi },
  { id: "cursor", run: collectCursor },
  { id: "copilot", run: collectCopilot },
]

/**
 * Collects normalized sessions across all installed harnesses without spawning external CLIs.
 * When `mi.db` is present, Mi sessions take precedence for any native sessions they own/imported
 * (unlocking undo events, diff-kept file snapshots, and permission wait times) while non-Mi native
 * sessions are merged seamlessly without double counting.
 */
export function collectAllHarnesses(options: CollectOptions = {}): CollectorDataset {
  const allowedSources = options.sources?.length ? new Set(options.sources.map((s) => s.toLowerCase())) : undefined
  const wantMi = options.includeMi !== false && (!allowedSources || allowedSources.has("mi"))

  const sessions: NormalizedSession[] = []
  const lostTurns: NormalizedLostTurn[] = []
  const undoEvents: NormalizedUndoEvent[] = []
  const summaries: CollectorSourceSummary[] = []
  let undoRecordingSince: number | undefined
  let hasMiEnrichment = false

  // Track native session IDs already claimed by mi.db so native collectors don't double-count them.
  const claimedNativeKeys = new Set<string>()
  const claimedBareIds = new Set<string>()

  if (wantMi) {
    const miResult = collectMi(options)
    if (miResult.sessions.length > 0 || (miResult.lostTurns?.length ?? 0) > 0 || (miResult.undoEvents?.length ?? 0) > 0) {
      hasMiEnrichment = true
    }
    for (const s of miResult.sessions) {
      sessions.push(s)
      for (const ref of s.nativeRefs ?? []) {
        claimedNativeKeys.add(`${ref.harness}:${ref.id}`)
        if (ref.id.length >= 12) claimedBareIds.add(ref.id)
      }
    }
    if (miResult.lostTurns) lostTurns.push(...miResult.lostTurns)
    if (miResult.undoEvents) undoEvents.push(...miResult.undoEvents)
    if (miResult.undoRecordingSince !== undefined) undoRecordingSince = miResult.undoRecordingSince

    summaries.push({
      source: "mi",
      sessions: miResult.sessions.length,
      turns: miResult.sessions.reduce((sum, s) => sum + s.turns.length, 0),
      skippedDuplicates: 0,
      ...(miResult.error ? { error: miResult.error } : {}),
    })
  }

  for (const collector of NATIVE_COLLECTORS) {
    if (allowedSources && !allowedSources.has(collector.id)) continue
    const result = collector.run(options)
    let kept = 0
    let keptTurns = 0
    let skippedDuplicates = 0

    for (const s of result.sessions) {
      const key = `${s.harness}:${s.nativeId}`
      if (claimedNativeKeys.has(key) || (s.nativeId.length >= 12 && claimedBareIds.has(s.nativeId))) {
        skippedDuplicates++
        continue
      }
      claimedNativeKeys.add(key)
      sessions.push(s)
      kept++
      keptTurns += s.turns.length
    }

    summaries.push({
      source: collector.id,
      sessions: kept,
      turns: keptTurns,
      skippedDuplicates,
      ...(result.error ? { error: result.error } : {}),
    })
  }

  sessions.sort((a, b) => b.updatedAt - a.updatedAt)

  return {
    sessions,
    lostTurns,
    undoEvents,
    ...(undoRecordingSince !== undefined ? { undoRecordingSince } : {}),
    sources: summaries,
    hasMiEnrichment,
  }
}
