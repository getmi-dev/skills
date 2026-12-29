// Unified multi-harness collector orchestrator.
// Collects native logs directly from all supported coding agent harnesses.
import type {
  CollectOptions,
  CollectorDataset,
  CollectorOutput,
  CollectorSourceSummary,
  NormalizedSession,
} from "../model"
import { collectAntigravity } from "./antigravity"
import { collectClaude } from "./claude"
import { collectCodex } from "./codex"
import { collectCopilot } from "./copilot"
import { collectCursor } from "./cursor"
import { collectOpenCode } from "./opencode"
import { collectPi } from "./pi"

export { collectAntigravity } from "./antigravity"
export { collectClaude } from "./claude"
export { collectCodex } from "./codex"
export { collectCopilot } from "./copilot"
export { collectCursor } from "./cursor"
export { collectOpenCode } from "./opencode"
export { collectPi } from "./pi"

export const ALL_COLLECTOR_SOURCES = [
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
 * Collects normalized sessions directly from installed harness native logs without spawning external CLIs.
 */
export function collectAllHarnesses(options: CollectOptions = {}): CollectorDataset {
  const allowedSources = options.sources?.length ? new Set(options.sources.map((s) => s.toLowerCase())) : undefined
  const activeCollectors = allowedSources
    ? NATIVE_COLLECTORS.filter((collector) => allowedSources.has(collector.id))
    : NATIVE_COLLECTORS

  const sessions: NormalizedSession[] = []
  const summaries: CollectorSourceSummary[] = []
  const seenKeys = new Set<string>()
  const sourceTotal = activeCollectors.length

  for (let i = 0; i < activeCollectors.length; i++) {
    const collector = activeCollectors[i]!
    const sourceIndex = i + 1
    options.onProgress?.({
      phase: "start",
      source: collector.id,
      sourceIndex,
      sourceTotal,
    })

    const collectorOpts: CollectOptions = options.onProgress
      ? {
          ...options,
          onProgress: (ev) =>
            options.onProgress!({
              ...ev,
              source: collector.id,
              sourceIndex,
              sourceTotal,
            }),
        }
      : options

    const result = collector.run(collectorOpts)
    let kept = 0
    let keptTurns = 0
    let skippedDuplicates = 0

    for (const s of result.sessions) {
      const key = `${s.harness}:${s.nativeId}`
      if (seenKeys.has(key)) {
        skippedDuplicates++
        continue
      }
      seenKeys.add(key)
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

    options.onProgress?.({
      phase: "done",
      source: collector.id,
      sourceIndex,
      sourceTotal,
      sessions: kept,
      turns: keptTurns,
      ...(result.error ? { error: result.error } : {}),
    })
  }

  sessions.sort((a, b) => b.updatedAt - a.updatedAt)

  return {
    sessions,
    lostTurns: [],
    undoEvents: [],
    sources: summaries,
    hasMiEnrichment: false,
  }
}
