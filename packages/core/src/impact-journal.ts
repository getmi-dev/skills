// Local before/after impact journal (~/.config/mi-skills/improve-log.json).
// Tracks setup changes (`improve --apply`, `prune --apply`, `remove`) with baseline stats
// and evaluates measured deltas once >= 7 days have elapsed.
import { randomBytes } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import type { Stats } from "./stats"

const DAY_MS = 86_400_000
export const MAX_IMPACT_JOURNAL_ENTRIES = 100
export const DEFAULT_IMPACT_MIN_AGE_DAYS = 7
export const DEFAULT_IMPACT_MAX_AGE_DAYS = 90

export type SetupChangeAction = "improve_apply" | "prune" | "remove"

export interface ImpactBaseline {
  readonly turns: number
  readonly diffKeptRate?: number
  readonly steeredRate?: number
  readonly cacheHitRate?: number
}

export interface SetupChangeEntry {
  readonly id: string
  readonly timestamp: string
  readonly action: SetupChangeAction
  readonly target: string
  readonly summary: string
  readonly baseline: ImpactBaseline
}

export interface RecordSetupChangeInput {
  readonly id?: string
  readonly timestamp?: string
  readonly action: SetupChangeAction
  readonly target: string
  readonly summary: string
  readonly stats?: Stats
  readonly baseline?: ImpactBaseline
}

export interface EvaluatedImpact {
  readonly entry: SetupChangeEntry
  readonly ageDays: number
  readonly current: ImpactBaseline
  readonly diffKeptDelta?: number
  readonly steeredDelta?: number
  readonly cacheHitDelta?: number
}

export type ImpactFormat = "text" | "md"

const VALID_ACTIONS = new Set<string>(["improve_apply", "prune", "remove"])

function roundRate(value: number): number {
  return Math.round(value * 10_000) / 10_000
}

function clampRate(value: number): number {
  return roundRate(Math.max(0, Math.min(1, value)))
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

export function impactJournalPath(homeDir = os.homedir()): string {
  return path.join(homeDir, ".config", "mi-skills", "improve-log.json")
}

export function extractImpactBaseline(stats: Stats): ImpactBaseline {
  const diffKept = stats.quality.diffKept
  const diffKeptRate =
    diffKept && diffKept.checked > 0 ? clampRate(diffKept.kept / diffKept.checked) : undefined
  const steeredRate = stats.turns > 0 ? clampRate(stats.quality.steered / stats.turns) : undefined
  const cacheHitRate =
    stats.efficiency.cacheHitRate !== undefined ? clampRate(stats.efficiency.cacheHitRate) : undefined

  return {
    turns: stats.turns,
    ...(diffKeptRate !== undefined ? { diffKeptRate } : {}),
    ...(steeredRate !== undefined ? { steeredRate } : {}),
    ...(cacheHitRate !== undefined ? { cacheHitRate } : {}),
  }
}

function sanitizeEntry(raw: unknown): SetupChangeEntry | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null
  const o = raw as Record<string, unknown>
  if (
    typeof o.id !== "string" ||
    !o.id ||
    typeof o.timestamp !== "string" ||
    !Number.isFinite(Date.parse(o.timestamp)) ||
    typeof o.action !== "string" ||
    !VALID_ACTIONS.has(o.action) ||
    typeof o.target !== "string" ||
    typeof o.summary !== "string" ||
    !o.baseline ||
    typeof o.baseline !== "object" ||
    Array.isArray(o.baseline)
  ) {
    return null
  }
  const b = o.baseline as Record<string, unknown>
  const turns = finiteNumber(b.turns)
  const diffKeptRate = finiteNumber(b.diffKeptRate)
  const steeredRate = finiteNumber(b.steeredRate)
  const cacheHitRate = finiteNumber(b.cacheHitRate)

  return {
    id: o.id,
    timestamp: o.timestamp,
    action: o.action as SetupChangeAction,
    target: o.target,
    summary: o.summary,
    baseline: {
      turns: turns !== undefined && turns >= 0 ? turns : 0,
      ...(diffKeptRate !== undefined ? { diffKeptRate } : {}),
      ...(steeredRate !== undefined ? { steeredRate } : {}),
      ...(cacheHitRate !== undefined ? { cacheHitRate } : {}),
    },
  }
}

export function readImpactJournal(options: { readonly homeDir?: string } = {}): ReadonlyArray<SetupChangeEntry> {
  const file = impactJournalPath(options.homeDir)
  if (!existsSync(file)) return []
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed
      .map(sanitizeEntry)
      .filter((entry): entry is SetupChangeEntry => entry !== null)
      .slice(-MAX_IMPACT_JOURNAL_ENTRIES)
  } catch {
    return []
  }
}

export function recordSetupChange(
  input: RecordSetupChangeInput,
  options: { readonly homeDir?: string; readonly now?: number } = {},
): SetupChangeEntry {
  const nowMs = options.now ?? Date.now()
  const entry: SetupChangeEntry = {
    id: input.id?.trim() || `${nowMs.toString(36)}-${randomBytes(3).toString("hex")}`,
    timestamp: input.timestamp ?? new Date(nowMs).toISOString(),
    action: input.action,
    target: input.target,
    summary: input.summary,
    baseline: input.baseline ?? (input.stats ? extractImpactBaseline(input.stats) : { turns: 0 }),
  }

  const next = [...readImpactJournal(options), entry].slice(-MAX_IMPACT_JOURNAL_ENTRIES)
  const file = impactJournalPath(options.homeDir)
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`, "utf8")
  return entry
}

function rateDelta(before: number | undefined, after: number | undefined): number | undefined {
  return before !== undefined && after !== undefined ? roundRate(after - before) : undefined
}

export function evaluateJournalImpact(
  currentStats: Stats,
  options: {
    readonly homeDir?: string
    readonly now?: number
    readonly minAgeDays?: number
    readonly maxAgeDays?: number
  } = {},
): ReadonlyArray<EvaluatedImpact> {
  const nowMs = options.now ?? Date.now()
  const minAgeDays = options.minAgeDays ?? DEFAULT_IMPACT_MIN_AGE_DAYS
  const maxAgeDays = options.maxAgeDays ?? DEFAULT_IMPACT_MAX_AGE_DAYS
  const current = extractImpactBaseline(currentStats)

  const results: EvaluatedImpact[] = []
  for (const entry of readImpactJournal({ homeDir: options.homeDir })) {
    const ageDays = (nowMs - Date.parse(entry.timestamp)) / DAY_MS
    if (!Number.isFinite(ageDays) || ageDays < minAgeDays || ageDays > maxAgeDays) continue

    const diffKeptDelta = rateDelta(entry.baseline.diffKeptRate, current.diffKeptRate)
    const steeredDelta = rateDelta(entry.baseline.steeredRate, current.steeredRate)
    const cacheHitDelta = rateDelta(entry.baseline.cacheHitRate, current.cacheHitRate)
    if (diffKeptDelta === undefined && steeredDelta === undefined && cacheHitDelta === undefined) continue

    results.push({
      entry,
      ageDays: Math.round(ageDays * 10) / 10,
      current,
      ...(diffKeptDelta !== undefined ? { diffKeptDelta } : {}),
      ...(steeredDelta !== undefined ? { steeredDelta } : {}),
      ...(cacheHitDelta !== undefined ? { cacheHitDelta } : {}),
    })
  }

  return results.sort((a, b) => Date.parse(b.entry.timestamp) - Date.parse(a.entry.timestamp))
}

const fmtPct = (rate: number) => `${(rate * 100).toFixed(1).replace(/\.0$/, "")}%`
const fmtPp = (delta: number) => `${delta >= 0 ? "+" : ""}${(delta * 100).toFixed(1).replace(/\.0$/, "")}pp`

const IMPACT_METRICS = [
  ["steered", "steeredRate", "steeredDelta"],
  ["diff-kept", "diffKeptRate", "diffKeptDelta"],
  ["cache hit", "cacheHitRate", "cacheHitDelta"],
] as const

export function formatJournalImpact(
  impacts: ReadonlyArray<EvaluatedImpact>,
  format: ImpactFormat = "text",
): string {
  if (impacts.length === 0) return ""
  const md = format === "md"
  const lines: string[] = [
    md ? "## Measured impact of recent setup changes" : "Measured impact of recent setup changes",
  ]

  for (const item of impacts.slice(0, 10)) {
    const metrics: string[] = []
    for (const [label, rateKey, deltaKey] of IMPACT_METRICS) {
      const before = item.entry.baseline[rateKey]
      const after = item.current[rateKey]
      const delta = item[deltaKey]
      if (before !== undefined && after !== undefined && delta !== undefined) {
        metrics.push(`${label} ${fmtPct(before)} -> ${fmtPct(after)} (${fmtPp(delta)})`)
      }
    }
    const target = md ? `\`${item.entry.target}\`` : item.entry.target
    lines.push(
      `${md ? "- " : "  • "}${item.entry.timestamp.slice(0, 10)} [${item.entry.action}] ${target} (${Math.round(item.ageDays)}d ago): ${metrics.join(", ")}`,
    )
  }

  return `${lines.join("\n")}\n`
}
