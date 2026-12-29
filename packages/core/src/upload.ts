// Builds and validates strictly sanitized public stats upload payloads (`--upload-preview` / `mi-share share`).
// Guarantees zero prompts, zero source code, zero file paths, zero repo names, and zero secrets/PII.
import { existsSync } from "node:fs"
import { createHmac, randomBytes } from "node:crypto"
import {
  duration,
  formatMoney,
  isoWeekFromDate,
  parseIsoWeekMondayMs,
  sanitizeCommandPrefix,
  scanIngestPayload,
  slugify,
  validateStatsInvariants,
  type InvariantValidationResult,
  type PublicStatsUploadPayload,
  type ScanResult,
  type SkillUsageSignal,
  type UploadPrivacyOptions,
  type UsageBucket,
} from "@mi-share/shared"
import type { CollectorDataset } from "./model"
import type { LocalSkillInventory } from "./skills"
import { computeStats, type Stats, type StatsGitRunner } from "./stats"

export interface BuildUploadOptions extends UploadPrivacyOptions {
  /** ISO week override (defaults to current UTC ISO week). */
  readonly week?: string
  /** Local random seed (stored locally in ~/.config/mi-skills/, never uploaded directly). */
  readonly localSeed?: string
  /** Opaque random per-device hex ID (never hostname/MAC) for multi-machine weekly merging. */
  readonly deviceId?: string
  /** Optional short user-chosen machine label (e.g. "work-laptop", max 32 safe chars). */
  readonly machineLabel?: string
  /** Provenance marker ("live" | "backfill"). */
  readonly ingestSource?: "live" | "backfill"
  /** Optional CLI version string. */
  readonly clientVersion?: string
}

export function deriveContributorHash(localSeed: string, week: string, deviceId?: string): string {
  const input = deviceId ? `${localSeed}:${deviceId}` : localSeed
  return createHmac("sha256", `mi-share:v1:${week}`).update(input).digest("hex").slice(0, 32)
}

export function generateLocalSeed(): string {
  return randomBytes(24).toString("hex")
}

export function generateDeviceId(): string {
  return randomBytes(12).toString("hex")
}

export const DEFAULT_BACKFILL_WEEKS = 12
export const MAX_BACKFILL_WEEKS = 16

/**
 * Transforms local `Stats` + optional `LocalSkillInventory` into a sanitized public upload payload.
 * Strips all project paths, file paths, command arguments, and prompts, then runs `scanIngestPayload`
 * and `validateStatsInvariants`.
 */
export function buildUploadPayload(
  stats: Stats,
  inventory: LocalSkillInventory | undefined,
  options: BuildUploadOptions = { mode: "anonymous" },
): {
  readonly payload: PublicStatsUploadPayload
  readonly scan: ScanResult
  readonly invariants: InvariantValidationResult
} {
  const week = options.week ?? isoWeekFromDate(new Date(stats.until))
  const seed = options.localSeed ?? generateLocalSeed()
  const deviceId = options.deviceId !== undefined ? options.deviceId.trim() : undefined
  const machineLabel = options.machineLabel !== undefined ? options.machineLabel.trim() : undefined
  const contributorHash = deriveContributorHash(seed, week, deviceId)

  const diffByModel = new Map<string, { kept: number; checked: number }>()
  for (const row of stats.quality.diffKept?.byModel ?? []) {
    diffByModel.set(`${row.harness}\0${row.model}`, { kept: row.kept, checked: row.checked })
  }
  const undoneByModel = new Map<string, number>()
  for (const row of stats.quality.undoneByModel ?? []) {
    undoneByModel.set(`${row.harness}\0${row.model}`, row.undone)
  }
  const cacheByModel = new Map<string, { read: number; write: number; input: number }>()
  for (const row of stats.efficiency.cacheByModel ?? []) {
    cacheByModel.set(`${row.harness}\0${row.model}`, {
      read: row.readTokens,
      write: row.writeTokens,
      input: row.readTokens + row.writeTokens + row.uncachedTokens,
    })
  }

  const usage: UsageBucket[] = stats.usage.map((row) => {
    const key = `${row.harness}\0${row.model}`
    const diff = diffByModel.get(key)
    const undone = undoneByModel.get(key)
    const cache = cacheByModel.get(key)
    const totalInput = cache ? Math.max(row.input, cache.input, cache.read + cache.write) : row.input
    return {
      harness: row.harness,
      model: row.model || "default",
      turns: row.turns,
      inputTokens: totalInput,
      outputTokens: row.output,
      ...(cache
        ? {
            cacheReadTokens: cache.read,
            cacheWriteTokens: cache.write,
            ...(cache.input > 0 ? { cacheInputTokens: cache.input } : {}),
          }
        : {}),
      ...(options.hideCost ? {} : { costUsd: Math.round(row.cost * 100) / 100 }),
      ...(undone !== undefined ? { undoneTurns: undone } : {}),
      ...(diff ? { diffKeptTurns: diff.kept, diffCheckedTurns: diff.checked } : {}),
    }
  })

  // Sanitize friction keys so ZERO file paths or command arguments ever enter the upload payload.
  const sanitizedFailedCommands = mergeSanitizedCounts(
    stats.friction.failedCommands.map((item) => ({
      key: sanitizeCommandPrefix(item.key),
      count: item.count,
      sessions: item.sessions,
    })),
  )

  const sanitizedDenied = mergeSanitizedCounts(
    stats.friction.denied.map((item) => ({
      key: sanitizePermissionLabel(item.key),
      count: item.count,
      sessions: item.sessions,
    })),
  )

  // Attribute skill and custom agent usage back to canonical GitHub repos when discovered locally
  // (never sending local file paths!).
  const skillSignals: SkillUsageSignal[] = stats.skills.bySkill.slice(0, 50).map((s) => {
    const slug = slugify(s.name)
    const local = inventory?.bySlug.get(slug)
    return {
      slug,
      ...(local?.githubRepo ? { githubRepo: local.githubRepo } : {}),
      ...(local?.githubPath ? { githubPath: local.githubPath } : {}),
      ...(local?.normalizedContentHash ? { contentHash: local.normalizedContentHash } : {}),
      kind: "skill",
      invocations: s.uses,
      sessions: s.sessions,
      harnesses: s.harnesses,
      ...(s.byHarness && s.byHarness.length > 0
        ? {
            byHarness: s.byHarness.map((h) => ({
              harness: h.harness,
              invocations: h.invocations,
              ...(h.steered > 0 ? { steered: h.steered } : {}),
              ...(h.undone > 0 ? { undone: h.undone } : {}),
            })),
          }
        : {}),
      ...(s.steered !== undefined && s.steered > 0 ? { steered: s.steered } : {}),
      ...(s.undone !== undefined && s.undone > 0 ? { undone: s.undone } : {}),
    }
  })

  const agentSignalsMap = new Map<string, { invocations: number; sessions: number; harnesses: Set<string>; local?: ReturnType<NonNullable<LocalSkillInventory["agentsBySlug"]>["get"]> }>()
  for (const sub of stats.agents.subagents.slice(0, 30)) {
    const slug = slugify(sub.name)
    if (!slug || sub.runs <= 0) continue
    const local = inventory?.agentsBySlug.get(slug)
    const cur = agentSignalsMap.get(slug) ?? { invocations: 0, sessions: 0, harnesses: new Set<string>(), local }
    cur.invocations += sub.runs
    cur.sessions += sub.runs
    for (const h of sub.harnesses) cur.harnesses.add(h)
    agentSignalsMap.set(slug, cur)
  }
  for (const mode of stats.agents.modes) {
    const slug = slugify(mode.name)
    if (!slug || mode.sessions <= 0) continue
    const local = inventory?.agentsBySlug.get(slug)
    if (!local) continue
    const cur = agentSignalsMap.get(slug) ?? { invocations: 0, sessions: 0, harnesses: new Set<string>(), local }
    cur.invocations += mode.sessions
    cur.sessions += mode.sessions
    if (local.harness) cur.harnesses.add(local.harness)
    agentSignalsMap.set(slug, cur)
  }

  const agentSignals: SkillUsageSignal[] = [...agentSignalsMap.entries()]
    .slice(0, 30)
    .map(([slug, entry]) => ({
      slug,
      ...(entry.local?.githubRepo ? { githubRepo: entry.local.githubRepo } : {}),
      ...(entry.local?.githubPath ? { githubPath: entry.local.githubPath } : {}),
      ...(entry.local?.normalizedContentHash ? { contentHash: entry.local.normalizedContentHash } : {}),
      kind: "agent" as const,
      invocations: entry.invocations,
      sessions: entry.sessions,
      harnesses: [...entry.harnesses].sort(),
    }))

  const skills: SkillUsageSignal[] = [...skillSignals, ...agentSignals]

  const harnesses = [...new Set(stats.usage.map((u) => u.harness))].sort()

  const payload: PublicStatsUploadPayload = {
    schemaVersion: 1,
    week,
    contributorHash,
    ...(deviceId !== undefined ? { deviceId } : {}),
    ...(machineLabel !== undefined ? { machineLabel } : {}),
    mode: options.mode,
    ...(options.mode === "attributed" ? { leaderboardOptIn: Boolean(options.leaderboardOptIn) } : {}),
    harnesses,
    hasMiEnrichment: stats.hasMiEnrichment,
    sessions: stats.sessions,
    turns: stats.turns,
    agentMs: stats.agentMs,
    activeDays: Math.min(7, Math.max(0, Math.floor(stats.activity.activeDays))),
    currentStreakDays: stats.activity.currentStreakDays,
    longestStreakDays: stats.activity.longestStreakDays,
    usage,
    quality: {
      ...(stats.quality.undone !== undefined ? { undone: stats.quality.undone, undoBase: stats.quality.undoBase } : {}),
      steered: stats.quality.steered,
      changedFiles: stats.quality.changedFiles,
      ...(stats.quality.diffKept ? { diffKept: stats.quality.diffKept.kept, diffChecked: stats.quality.diffKept.checked } : {}),
    },
    time: {
      prompts: stats.time.prompts,
      promptWaitMs: stats.time.promptWaitMs,
      questions: stats.time.questions,
      questionWaitMs: stats.time.questionWaitMs,
      interruptedTurns: stats.time.interrupted.turns,
      interruptedMs: stats.time.interrupted.ms,
      failedTurns: stats.time.failed.turns,
      failedMs: stats.time.failed.ms,
      loopingTurns: stats.time.looping,
    },
    tools: {
      totalCalls: stats.tools.total,
      totalErrors: stats.tools.errors,
      topTools: stats.tools.byTool.slice(0, 15).map((t) => ({
        name: t.name,
        calls: t.calls,
        errors: t.errors,
        sessions: t.sessions,
      })),
      mcpServers: stats.tools.mcpServers.slice(0, 15).map((m) => ({
        server: m.server,
        calls: m.calls,
        errors: m.errors,
        tools: m.tools,
        sessions: m.sessions,
      })),
      topBashPrefixes: stats.tools.topBash.slice(0, 10).map((b) => ({
        key: b.prefix,
        count: b.calls,
        sessions: b.sessions,
      })),
    },
    friction: {
      denied: sanitizedDenied,
      failedCommands: sanitizedFailedCommands,
    },
    subagents: stats.agents.subagents.slice(0, 15).map((a) => ({
      role: slugify(a.name) || "subagent",
      harness: a.harnesses[0] ?? "unknown",
      runs: a.runs,
      succeeded: a.succeeded,
      failed: a.failed,
    })),
    skills,
    ...(options.ingestSource ? { ingestSource: options.ingestSource } : {}),
    ...(options.clientVersion ? { clientVersion: options.clientVersion } : {}),
  }

  const scan = scanIngestPayload(payload)
  const invariants = validateStatsInvariants(payload)
  return { payload, scan, invariants }
}

function sanitizePermissionLabel(raw: string): string {
  const firstWord = raw.trim().split(/\s+/)[0]?.toLowerCase() ?? "other"
  if (firstWord === "bash" || firstWord === "shell") {
    return `bash:${sanitizeCommandPrefix(raw.slice(firstWord.length))}`
  }
  return slugify(firstWord) || "other"
}

function mergeSanitizedCounts(
  items: ReadonlyArray<{ readonly key: string; readonly count: number; readonly sessions: number }>,
) {
  const acc = new Map<string, { count: number; sessions: number }>()
  for (const item of items) {
    if (!item.key || item.key === "other") continue
    const prev = acc.get(item.key) ?? { count: 0, sessions: 0 }
    prev.count += item.count
    prev.sessions += item.sessions
    acc.set(item.key, prev)
  }
  return [...acc.entries()]
    .map(([key, v]) => ({ key, count: v.count, sessions: v.sessions }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 8)
}

export function formatUploadPreview(
  payload: PublicStatsUploadPayload,
  scan: ScanResult,
  invariants?: InvariantValidationResult,
): string {
  const totalCost = payload.usage.reduce((s, u) => s + (u.costUsd ?? 0), 0)
  const costHidden = payload.usage.length > 0 && payload.usage.every((u) => u.costUsd === undefined)
  const deviceLine =
    payload.machineLabel || payload.deviceId
      ? `Device: ${payload.machineLabel ?? "unlabeled"}${payload.deviceId ? ` (${payload.deviceId.slice(0, 8)}…)` : ""}`
      : null
  const inv = invariants ?? validateStatsInvariants(payload)
  const invStatus =
    inv.action === "accept"
      ? "PASSED"
      : inv.action === "quarantine"
        ? `WARN (${inv.findings.length} anomaly finding(s) — may be quarantined)`
        : `FAILED (${inv.findings.length} invariant violation(s))`
  const lines = [
    `skills upload preview (${payload.week})`,
    `Mode: ${payload.mode}${payload.leaderboardOptIn ? " (leaderboard opt-in)" : ""} · Contributor hash: ${payload.contributorHash.slice(0, 12)}…`,
    ...(deviceLine ? [deviceLine] : []),
    `Privacy scan: ${scan.ok ? "PASSED (0 secrets, 0 PII, 0 prompts, 0 file paths)" : `FAILED (${scan.findings.length} finding(s))`}`,
    `Invariants:   ${invStatus}`,
    `Summary: ${payload.turns} turns across ${payload.sessions} sessions (${duration(payload.agentMs)}), harnesses: ${payload.harnesses.join(", ") || "none"}${costHidden ? ", cost: hidden" : `, cost: ${formatMoney(totalCost)}`}`,
    `Signals: ${payload.tools.totalCalls} tool calls · ${payload.tools.mcpServers.length} MCP servers · ${payload.skills.length} skills (${payload.skills.filter((s) => s.githubRepo).length} linked to GitHub repos)`,
  ]
  if (!scan.ok) {
    lines.push("", "Scan findings:")
    for (const f of scan.findings) lines.push(`  - [${f.code}] ${f.message}`)
  }
  if (inv.findings.length > 0) {
    lines.push("", "Invariant findings:")
    for (const f of inv.findings) lines.push(`  - [${f.severity}:${f.code}] ${f.message}`)
  }
  lines.push("", "Exact JSON payload:", JSON.stringify(payload, null, 2))
  return `${lines.join("\n")}\n`
}

export interface WeeklyBackfillEntry {
  readonly week: string
  readonly startMs: number
  readonly endMs: number
  readonly payload: PublicStatsUploadPayload
  readonly scan: ScanResult
  readonly invariants: InvariantValidationResult
}

export interface BackfillProgressEvent {
  readonly week: string
  readonly completed: number
  readonly total: number
  readonly activeWeeks: number
  readonly turns: number
}

export interface BuildBackfillOptions extends BuildUploadOptions {
  /** Number of UTC ISO weeks to slice (1-16, default 12). */
  readonly weeks?: number
  readonly nowMs?: number
  readonly checkDiffKept?: boolean
  readonly gitRunner?: StatsGitRunner
  readonly onProgress?: (event: BackfillProgressEvent) => void
}

/** Returns the Monday 00:00:00.000 UTC timestamp of the ISO week containing `epochMs`. */
export function startOfIsoWeekUtc(epochMs: number): number {
  const d = new Date(epochMs)
  const utcDay = d.getUTCDay() || 7 // Monday = 1 ... Sunday = 7
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - (utcDay - 1))
}

/** Parses a `--backfill` / `--weeks` window string (e.g. "12w", "8", "90d") into clamped ISO weeks (1..16). */
export function parseBackfillWeeks(raw?: string): number {
  if (!raw || !raw.trim()) return DEFAULT_BACKFILL_WEEKS
  const cleaned = raw.trim().toLowerCase()
  const wMatch = /^(\d+)w?$/.exec(cleaned)
  if (wMatch?.[1]) {
    return Math.max(1, Math.min(MAX_BACKFILL_WEEKS, Number(wMatch[1])))
  }
  const dMatch = /^(\d+)d$/.exec(cleaned)
  if (dMatch?.[1]) {
    return Math.max(1, Math.min(MAX_BACKFILL_WEEKS, Math.ceil(Number(dMatch[1]) / 7)))
  }
  return DEFAULT_BACKFILL_WEEKS
}

/** Computes accurate UTC active-day streaks up to `asOfMs` across the entire collected dataset. */
function computeDatasetStreakAsOf(
  dataset: CollectorDataset,
  asOfMs: number,
): { readonly currentStreakDays: number; readonly longestStreakDays: number } {
  const dayMs = 86_400_000
  const utcDayNums = new Set<number>()
  for (const session of dataset.sessions) {
    if (session.utility) continue
    for (const turn of session.turns) {
      if (turn.startedAt <= asOfMs) {
        utcDayNums.add(Math.floor(turn.startedAt / dayMs))
      }
    }
  }
  for (const lost of dataset.lostTurns) {
    if (lost.startedAt <= asOfMs) {
      utcDayNums.add(Math.floor(lost.startedAt / dayMs))
    }
  }
  if (utcDayNums.size === 0) return { currentStreakDays: 0, longestStreakDays: 0 }

  const sorted = [...utcDayNums].sort((a, b) => a - b)
  let longestStreakDays = 0
  let run = 0
  let prev: number | undefined
  for (const d of sorted) {
    run = prev !== undefined && d === prev + 1 ? run + 1 : 1
    if (run > longestStreakDays) longestStreakDays = run
    prev = d
  }

  const todayDay = Math.floor(asOfMs / dayMs)
  let cursor = utcDayNums.has(todayDay) ? todayDay : todayDay - 1
  let currentStreakDays = 0
  while (utcDayNums.has(cursor)) {
    currentStreakDays++
    cursor--
  }

  return { currentStreakDays, longestStreakDays }
}

/**
 * Builds a single strictly ISO-week-bounded upload payload (UTC Monday 00:00 -> next Monday 00:00)
 * for either the current week or a specified `YYYY-Www` week.
 */
export function buildIsoWeekUploadPayload(
  dataset: CollectorDataset,
  inventory: LocalSkillInventory | undefined,
  options: BuildUploadOptions & {
    readonly week?: string
    readonly nowMs?: number
    readonly checkDiffKept?: boolean
    readonly gitRunner?: StatsGitRunner
  } = { mode: "anonymous" },
): WeeklyBackfillEntry {
  const nowMs = options.nowMs ?? Date.now()
  const WEEK_MS = 7 * 86_400_000
  let startMs: number
  let week: string
  if (options.week) {
    const parsed = parseIsoWeekMondayMs(options.week)
    if (parsed === null) {
      throw new Error(`Invalid ISO week "${options.week}". Expected YYYY-Www (e.g. ${isoWeekFromDate(new Date(nowMs))}).`)
    }
    startMs = parsed
    week = options.week.trim()
  } else {
    startMs = startOfIsoWeekUtc(nowMs)
    week = isoWeekFromDate(new Date(startMs))
  }
  const endMs = startMs + WEEK_MS
  const asOfMs = Math.min(nowMs, endMs - 1)
  const rawStats = computeStats(dataset, {
    since: startMs,
    until: endMs,
    now: asOfMs,
    checkDiffKept: options.checkDiffKept,
    gitRunner: options.gitRunner,
  })
  const streaks = computeDatasetStreakAsOf(dataset, asOfMs)
  const weekStats: Stats = {
    ...rawStats,
    activity: {
      ...rawStats.activity,
      activeDays: Math.min(7, rawStats.activity.activeDays),
      currentStreakDays: Math.max(rawStats.activity.currentStreakDays, streaks.currentStreakDays),
      longestStreakDays: Math.max(rawStats.activity.longestStreakDays, streaks.longestStreakDays),
    },
  }
  const currentWeek = isoWeekFromDate(new Date(nowMs))
  const { payload, scan, invariants } = buildUploadPayload(weekStats, inventory, {
    ...options,
    week,
    ingestSource: options.ingestSource ?? (week === currentWeek ? "live" : "backfill"),
  })
  return { week, startMs, endMs, payload, scan, invariants }
}

function createCachedGitRunner(baseRunner?: StatsGitRunner): StatsGitRunner {
  const runner: StatsGitRunner =
    baseRunner ??
    ((cwd, args) => {
      if (!cwd || !existsSync(cwd)) return undefined
      try {
        const proc = Bun.spawnSync(["git", ...args], {
          cwd,
          stdout: "pipe",
          stderr: "pipe",
          env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
        })
        if (proc.exitCode !== 0) return undefined
        return proc.stdout.toString()
      } catch {
        return undefined
      }
    })
  const cache = new Map<string, string | undefined>()
  return (cwd, args) => {
    const key = `${cwd}\0${args.join("\0")}`
    if (!cache.has(key)) {
      cache.set(key, runner(cwd, args))
    }
    return cache.get(key)
  }
}

/**
 * Slices a single collected multi-harness `CollectorDataset` into chronological UTC ISO-week
 * upload payloads (oldest -> newest) for `skills share` backfill. Skips empty weeks.
 */
export function buildWeeklyBackfillPayloads(
  dataset: CollectorDataset,
  inventory: LocalSkillInventory | undefined,
  options: BuildBackfillOptions = { mode: "anonymous" },
): ReadonlyArray<WeeklyBackfillEntry> {
  const weekCount = Math.max(1, Math.min(MAX_BACKFILL_WEEKS, Math.floor(options.weeks ?? DEFAULT_BACKFILL_WEEKS)))
  const nowMs = options.nowMs ?? Date.now()
  const currentWeekStart = startOfIsoWeekUtc(nowMs)
  const WEEK_MS = 7 * 86_400_000
  const cachedGitRunner = options.checkDiffKept === false ? undefined : createCachedGitRunner(options.gitRunner)

  const entries: WeeklyBackfillEntry[] = []
  let totalTurns = 0
  for (let offset = weekCount - 1; offset >= 0; offset--) {
    const stepIndex = weekCount - offset
    const startMs = currentWeekStart - offset * WEEK_MS
    const endMs = startMs + WEEK_MS
    const asOfMs = Math.min(nowMs, endMs - 1)
    const week = isoWeekFromDate(new Date(startMs))
    const rawStats = computeStats(dataset, {
      since: startMs,
      until: endMs,
      now: asOfMs,
      checkDiffKept: options.checkDiffKept,
      ...(cachedGitRunner ? { gitRunner: cachedGitRunner } : {}),
    })
    if (rawStats.turns <= 0) {
      options.onProgress?.({
        week,
        completed: stepIndex,
        total: weekCount,
        activeWeeks: entries.length,
        turns: totalTurns,
      })
      continue
    }

    const streaks = computeDatasetStreakAsOf(dataset, asOfMs)
    const weekStats: Stats = {
      ...rawStats,
      activity: {
        ...rawStats.activity,
        activeDays: Math.min(7, rawStats.activity.activeDays),
        currentStreakDays: Math.max(rawStats.activity.currentStreakDays, streaks.currentStreakDays),
        longestStreakDays: Math.max(rawStats.activity.longestStreakDays, streaks.longestStreakDays),
      },
    }

    const { payload, scan, invariants } = buildUploadPayload(weekStats, inventory, {
      ...options,
      week,
      ingestSource: options.ingestSource ?? (offset === 0 ? "live" : "backfill"),
    })
    entries.push({ week, startMs, endMs, payload, scan, invariants })
    totalTurns += payload.turns
    options.onProgress?.({
      week,
      completed: stepIndex,
      total: weekCount,
      activeWeeks: entries.length,
      turns: totalTurns,
    })
  }

  return entries
}

export function formatBackfillPreview(
  entries: ReadonlyArray<WeeklyBackfillEntry>,
  meta: { readonly weeksRequested: number; readonly mode: "attributed" | "anonymous"; readonly hideCost?: boolean },
): string {
  const lines = [
    `skills share preview (${meta.weeksRequested}w window · ${meta.mode}${meta.hideCost ? " · cost hidden" : ""})`,
    "Week      Sessions   Turns  Harnesses                  Skills  Checks",
  ]
  let totalSessions = 0
  let totalTurns = 0
  const uniqueSkills = new Set<string>()
  const linkedSkills = new Set<string>()
  for (const e of entries) {
    totalSessions += e.payload.sessions
    totalTurns += e.payload.turns
    for (const sk of e.payload.skills) {
      uniqueSkills.add(sk.slug)
      if (sk.githubRepo) linkedSkills.add(sk.slug)
    }
    const harnesses = e.payload.harnesses.join(", ").slice(0, 24).padEnd(24)
    const status = !e.scan.ok
      ? `PRIVACY_FAIL(${e.scan.findings.length})`
      : e.invariants.action === "reject"
        ? `INVARIANT_FAIL(${e.invariants.findings.length})`
        : e.invariants.action === "quarantine"
          ? `WARN(${e.invariants.findings.length})`
          : "PASS"
    lines.push(
      `${e.week}  ${String(e.payload.sessions).padStart(8)}  ${String(e.payload.turns).padStart(6)}  ${harnesses}  ${String(e.payload.skills.length).padStart(6)}  ${status}`,
    )
  }
  lines.push(
    `Total: ${entries.length} active week(s) · ${totalSessions} sessions · ${totalTurns} turns · ${uniqueSkills.size} skills (${linkedSkills.size} GitHub-linked)`,
  )
  return `${lines.join("\n")}\n`
}
