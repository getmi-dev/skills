// Hard physical & temporal invariants and anomaly quarantine rules for Skills telemetry ingest.
// Worker-safe (zero Node built-ins) so both CLI and Cloudflare Workers/Bun server enforce identical bounds.
import { isoWeekFromDate } from "./format"
import type { PublicStatsUploadPayload, UsageBucket } from "./types"

/**
 * Extracts validated prompt cache `(read, input)` token counts from a UsageBucket.
 * Prefers `cacheInputTokens` (prompt tokens from cache-reporting turns only) when present
 * so non-cache-reporting turns in the same bucket never dilute cache hit rate.
 */
export function resolveUsageCacheTokens(
  u: Pick<UsageBucket, "inputTokens" | "cacheReadTokens" | "cacheInputTokens">,
): { readonly read: number; readonly input: number } | null {
  const read = u.cacheReadTokens
  if (typeof read !== "number" || !Number.isFinite(read) || read <= 0) return null
  const input =
    typeof u.cacheInputTokens === "number" && Number.isFinite(u.cacheInputTokens) && u.cacheInputTokens > 0
      ? u.cacheInputTokens
      : u.inputTokens
  if (typeof input !== "number" || !Number.isFinite(input) || input <= 0) return null
  if (read > input * 1.1) return null
  return { read: Math.min(read, input), input }
}

export type InvariantAction = "accept" | "quarantine" | "reject"

export interface InvariantFinding {
  readonly code: string
  readonly severity: "reject" | "quarantine"
  readonly message: string
  readonly field?: string
}

export interface InvariantValidationOptions {
  readonly previousRollup?: {
    readonly week: string
    readonly currentStreakDays: number
    readonly payloadHash?: string
  }
  readonly now?: Date
}

export interface InvariantValidationResult {
  readonly ok: boolean
  readonly action: InvariantAction
  readonly findings: ReadonlyArray<InvariantFinding>
}

export const WEEK_MS = 7 * 24 * 60 * 60 * 1000 // 604,800,000 ms
/** Up to 32 parallel agents running continuously for 7 days. */
export const MAX_WEEKLY_AGENT_MS = WEEK_MS * 32 // 19,353,600,000 ms
/** Generous wall-clock upper bound (7d * 100x safety envelope, still catches impossible forged values). */
export const MAX_WEEKLY_WALL_MS = WEEK_MS * 100 // 60,480,000,000 ms
export const QUARANTINE_MAX_WEEKLY_TURNS = 10_000
export const QUARANTINE_MAX_WEEKLY_SESSIONS = 2_500
export const QUARANTINE_MAX_WEEKLY_TOOL_CALLS = 250_000
export const QUARANTINE_MAX_WEEKLY_OUTPUT_TOKENS = 200_000_000
export const QUARANTINE_MAX_WEEKLY_INPUT_TOKENS = 50_000_000_000
export const QUARANTINE_MAX_WEEKLY_SKILL_INVOCATIONS = 1_000
export const QUARANTINE_MAX_WEEKLY_COMMAND_COUNT = 25_000

const ISO_WEEK_PARSE_RE = /^(\d{4})-W(\d{2})$/

/** Number of ISO-8601 weeks in a given calendar year (52 or 53). */
export function isoWeeksInYear(year: number): number {
  const dec28 = new Date(Date.UTC(year, 11, 28))
  const weekStr = isoWeekFromDate(dec28)
  const match = ISO_WEEK_PARSE_RE.exec(weekStr)
  return match ? Number(match[2]) : 52
}

/** Parses an ISO week string (e.g. "2026-W52") into the UTC timestamp of its Monday 00:00:00Z, or null if invalid. */
export function parseIsoWeekMondayMs(weekStr: string): number | null {
  const match = ISO_WEEK_PARSE_RE.exec(weekStr.trim())
  if (!match) return null
  const year = Number(match[1])
  const week = Number(match[2])
  if (!Number.isInteger(year) || year < 2000 || year > 2200) return null
  const maxWeeks = isoWeeksInYear(year)
  if (!Number.isInteger(week) || week < 1 || week > maxWeeks) return null

  // ISO week 1 always contains January 4th
  const jan4 = new Date(Date.UTC(year, 0, 4))
  const jan4IsoDay = jan4.getUTCDay() || 7 // Monday = 1 .. Sunday = 7
  const week1MondayMs = jan4.getTime() - (jan4IsoDay - 1) * 86_400_000
  return week1MondayMs + (week - 1) * WEEK_MS
}

/** Exact signed week difference `(toWeek - fromWeek)` in integer weeks, or null if either week is invalid. */
export function isoWeekDiff(fromWeek: string, toWeek: string): number | null {
  const fromMs = parseIsoWeekMondayMs(fromWeek)
  const toMs = parseIsoWeekMondayMs(toWeek)
  if (fromMs === null || toMs === null) return null
  return Math.round((toMs - fromMs) / WEEK_MS)
}

/**
 * Validates physical/temporal invariants and detects statistical anomalies on a weekly rollup payload.
 * - `action: "reject"` -> impossible/forged values (server must return HTTP 422).
 * - `action: "quarantine"` -> suspicious outlier/streak jump (server accepts with `quarantined = 1`, excluded from public aggregates).
 * - `action: "accept"` -> passes all invariant checks cleanly.
 */
export function validateStatsInvariants(
  payload: PublicStatsUploadPayload,
  opts: InvariantValidationOptions = {},
): InvariantValidationResult {
  const findings: InvariantFinding[] = []

  const addReject = (code: string, message: string, field?: string) => {
    findings.push({ code, severity: "reject", message, ...(field ? { field } : {}) })
  }
  const addQuarantine = (code: string, message: string, field?: string) => {
    findings.push({ code, severity: "quarantine", message, ...(field ? { field } : {}) })
  }

  const checkNonNegFinite = (value: unknown, field: string, required = true): value is number => {
    if (value === undefined) {
      if (required) addReject("INVALID_METRIC", `Metric '${field}' must be a finite non-negative number.`, field)
      return false
    }
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
      addReject("NEGATIVE_OR_NON_FINITE", `Metric '${field}' must be a finite non-negative number.`, field)
      return false
    }
    return true
  }

  // 1. ISO week format and temporal future bound (> current ISO week + 1)
  const payloadMondayMs = typeof payload.week === "string" ? parseIsoWeekMondayMs(payload.week) : null
  if (payloadMondayMs === null) {
    addReject("INVALID_ISO_WEEK", `Invalid ISO week '${String(payload.week)}'. Expected YYYY-Www.`, "week")
  } else {
    const currentWeek = isoWeekFromDate(opts.now ?? new Date())
    const ahead = isoWeekDiff(currentWeek, payload.week)
    if (ahead !== null && ahead > 1) {
      addReject(
        "FUTURE_ISO_WEEK",
        `Rollup week '${payload.week}' is more than 1 week ahead of current ISO week '${currentWeek}'.`,
        "week",
      )
    }
  }

  // 2. Top-level numeric metrics
  const sessionsValid = checkNonNegFinite(payload.sessions, "sessions", true)
  const turnsValid = checkNonNegFinite(payload.turns, "turns", true)
  const agentMsValid = checkNonNegFinite(payload.agentMs, "agentMs", true)
  const activeDaysValid = checkNonNegFinite(payload.activeDays, "activeDays", true)
  const currentStreakValid = checkNonNegFinite(payload.currentStreakDays, "currentStreakDays", true)
  checkNonNegFinite(payload.longestStreakDays, "longestStreakDays", true)

  const wallMs = payload.wallMs ?? (payload.time as { wallMs?: unknown } | undefined)?.wallMs
  if (wallMs !== undefined) {
    if (checkNonNegFinite(wallMs, "wallMs", false) && wallMs > MAX_WEEKLY_WALL_MS) {
      addReject(
        "IMPOSSIBLE_WALL_TIME",
        `wallMs (${wallMs}) exceeds maximum plausible single-week wall time (${MAX_WEEKLY_WALL_MS}).`,
        "wallMs",
      )
    }
  }

  if (agentMsValid && payload.agentMs > MAX_WEEKLY_AGENT_MS) {
    addReject(
      "IMPOSSIBLE_AGENT_TIME",
      `agentMs (${payload.agentMs}) exceeds maximum plausible single-week agent time (${MAX_WEEKLY_AGENT_MS}).`,
      "agentMs",
    )
  }

  if (activeDaysValid && payload.activeDays > 7) {
    addReject("INVALID_ACTIVE_DAYS", `activeDays (${payload.activeDays}) cannot exceed 7 in a single ISO week.`, "activeDays")
  }

  if (turnsValid && sessionsValid && payload.turns > 0 && payload.sessions === 0) {
    addReject("TURNS_WITHOUT_SESSIONS", `Payload reports ${payload.turns} turns with 0 sessions.`, "sessions")
  }
  if (turnsValid && sessionsValid && payload.turns > 0 && payload.sessions > payload.turns) {
    addReject("SESSIONS_EXCEED_TURNS", `sessions (${payload.sessions}) cannot exceed turns (${payload.turns}).`, "sessions")
  }

  // 3. Usage buckets (non-negative finite checks + token/turn consistency + per-bucket diff bounds)
  let totalOutputTokens = 0
  let totalInputTokens = 0
  let totalUsageTurns = 0
  if (Array.isArray(payload.usage)) {
    payload.usage.forEach((u, idx) => {
      const p = `usage[${idx}]`
      if (checkNonNegFinite(u.turns, `${p}.turns`, true)) {
        totalUsageTurns += u.turns
      }
      const inOk = checkNonNegFinite(u.inputTokens, `${p}.inputTokens`, true)
      if (inOk) totalInputTokens += u.inputTokens
      if (checkNonNegFinite(u.outputTokens, `${p}.outputTokens`, true)) {
        totalOutputTokens += u.outputTokens
      }
      const cacheReadOk = checkNonNegFinite(u.cacheReadTokens, `${p}.cacheReadTokens`, false)
      const cacheInputOk = checkNonNegFinite(u.cacheInputTokens, `${p}.cacheInputTokens`, false)
      if (inOk && cacheInputOk && u.inputTokens > 0 && u.cacheInputTokens! > u.inputTokens * 1.1) {
        addReject(
          "CACHE_INPUT_EXCEEDS_INPUT",
          `${p}.cacheInputTokens (${u.cacheInputTokens}) exceeds inputTokens (${u.inputTokens}).`,
          `${p}.cacheInputTokens`,
        )
      }
      const cacheDenom = cacheInputOk && u.cacheInputTokens! > 0 ? u.cacheInputTokens! : u.inputTokens
      if (inOk && cacheReadOk && cacheDenom > 0 && u.cacheReadTokens! > cacheDenom * 1.1) {
        addReject(
          "CACHE_READ_EXCEEDS_INPUT",
          `${p}.cacheReadTokens (${u.cacheReadTokens}) exceeds cache input denominator (${cacheDenom}).`,
          `${p}.cacheReadTokens`,
        )
      }
      checkNonNegFinite(u.cacheWriteTokens, `${p}.cacheWriteTokens`, false)
      checkNonNegFinite(u.reasoningTokens, `${p}.reasoningTokens`, false)
      checkNonNegFinite(u.costUsd, `${p}.costUsd`, false)
      checkNonNegFinite(u.undoneTurns, `${p}.undoneTurns`, false)
      checkNonNegFinite(u.changedFileTurns, `${p}.changedFileTurns`, false)
      const keptOk = checkNonNegFinite(u.diffKeptTurns, `${p}.diffKeptTurns`, false)
      const checkedOk = checkNonNegFinite(u.diffCheckedTurns, `${p}.diffCheckedTurns`, false)
      if (keptOk && checkedOk && u.diffKeptTurns! > u.diffCheckedTurns!) {
        addReject(
          "DIFF_KEPT_EXCEEDS_CHECKED",
          `${p}.diffKeptTurns (${u.diffKeptTurns}) cannot exceed diffCheckedTurns (${u.diffCheckedTurns}).`,
          `${p}.diffKeptTurns`,
        )
      }
    })
  }
  if (turnsValid && payload.turns > 0 && totalUsageTurns > Math.max(payload.turns * 2, payload.turns + 100)) {
    addReject(
      "USAGE_TURNS_EXCEED_TOTAL",
      `Sum of usage[].turns (${totalUsageTurns}) is inconsistent with top-level turns (${payload.turns}).`,
      "usage",
    )
  }

  // 4. Quality metrics & physical ratios
  if (payload.quality && typeof payload.quality === "object") {
    const steeredOk = checkNonNegFinite(payload.quality.steered, "quality.steered", true)
    checkNonNegFinite(payload.quality.changedFiles, "quality.changedFiles", true)
    const undoneOk = checkNonNegFinite(payload.quality.undone, "quality.undone", false)
    const undoBaseOk = checkNonNegFinite(payload.quality.undoBase, "quality.undoBase", false)
    const diffKeptOk = checkNonNegFinite(payload.quality.diffKept, "quality.diffKept", false)
    const diffCheckedOk = checkNonNegFinite(payload.quality.diffChecked, "quality.diffChecked", false)

    if (steeredOk && turnsValid && payload.turns > 0 && payload.quality.steered > payload.turns) {
      addReject(
        "STEERED_EXCEEDS_TURNS",
        `quality.steered (${payload.quality.steered}) cannot exceed turns (${payload.turns}).`,
        "quality.steered",
      )
    }

    if (undoneOk && undoBaseOk && payload.quality.undone! > payload.quality.undoBase!) {
      addReject(
        "UNDONE_EXCEEDS_UNDO_BASE",
        `quality.undone (${payload.quality.undone}) cannot exceed quality.undoBase (${payload.quality.undoBase}).`,
        "quality.undone",
      )
    }

    if (diffKeptOk && diffCheckedOk && payload.quality.diffKept! > payload.quality.diffChecked!) {
      addReject(
        "DIFF_KEPT_EXCEEDS_CHECKED",
        `quality.diffKept (${payload.quality.diffKept}) cannot exceed quality.diffChecked (${payload.quality.diffChecked}).`,
        "quality.diffKept",
      )
    }

    if (diffCheckedOk && turnsValid && payload.quality.diffChecked! > payload.turns * 5) {
      addReject(
        "DIFF_CHECKED_EXCEEDS_BOUND",
        `quality.diffChecked (${payload.quality.diffChecked}) exceeds plausible upper bound of 5x turns (${payload.turns * 5}).`,
        "quality.diffChecked",
      )
    }
  }

  // 5. Time, tools, friction, subagents
  if (payload.time && typeof payload.time === "object") {
    checkNonNegFinite(payload.time.prompts, "time.prompts", true)
    if (checkNonNegFinite(payload.time.promptWaitMs, "time.promptWaitMs", true) && payload.time.promptWaitMs > MAX_WEEKLY_AGENT_MS) {
      addReject("IMPOSSIBLE_WALL_TIME", `time.promptWaitMs (${payload.time.promptWaitMs}) exceeds weekly bound.`, "time.promptWaitMs")
    }
    checkNonNegFinite(payload.time.questions, "time.questions", true)
    if (checkNonNegFinite(payload.time.questionWaitMs, "time.questionWaitMs", true) && payload.time.questionWaitMs > MAX_WEEKLY_AGENT_MS) {
      addReject("IMPOSSIBLE_WALL_TIME", `time.questionWaitMs (${payload.time.questionWaitMs}) exceeds weekly bound.`, "time.questionWaitMs")
    }
    checkNonNegFinite(payload.time.interruptedTurns, "time.interruptedTurns", true)
    if (checkNonNegFinite(payload.time.interruptedMs, "time.interruptedMs", true) && payload.time.interruptedMs > MAX_WEEKLY_AGENT_MS) {
      addReject("IMPOSSIBLE_AGENT_TIME", `time.interruptedMs (${payload.time.interruptedMs}) exceeds weekly bound.`, "time.interruptedMs")
    }
    checkNonNegFinite(payload.time.failedTurns, "time.failedTurns", true)
    if (checkNonNegFinite(payload.time.failedMs, "time.failedMs", true) && payload.time.failedMs > MAX_WEEKLY_AGENT_MS) {
      addReject("IMPOSSIBLE_AGENT_TIME", `time.failedMs (${payload.time.failedMs}) exceeds weekly bound.`, "time.failedMs")
    }
    checkNonNegFinite(payload.time.loopingTurns, "time.loopingTurns", true)
  }

  let totalToolCalls = 0
  let maxCommandCount = 0
  if (payload.tools && typeof payload.tools === "object") {
    const callsOk = checkNonNegFinite(payload.tools.totalCalls, "tools.totalCalls", true)
    const errorsOk = checkNonNegFinite(payload.tools.totalErrors, "tools.totalErrors", true)
    if (callsOk) totalToolCalls = payload.tools.totalCalls
    if (callsOk && errorsOk && payload.tools.totalErrors > payload.tools.totalCalls) {
      addReject(
        "TOOL_ERRORS_EXCEED_CALLS",
        `tools.totalErrors (${payload.tools.totalErrors}) cannot exceed tools.totalCalls (${payload.tools.totalCalls}).`,
        "tools.totalErrors",
      )
    }
    if (Array.isArray(payload.tools.topTools)) {
      payload.tools.topTools.forEach((t, idx) => {
        const cOk = checkNonNegFinite(t.calls, `tools.topTools[${idx}].calls`, true)
        const eOk = checkNonNegFinite(t.errors, `tools.topTools[${idx}].errors`, true)
        checkNonNegFinite(t.sessions, `tools.topTools[${idx}].sessions`, true)
        if (cOk && eOk && t.errors > t.calls) {
          addReject(
            "TOOL_ERRORS_EXCEED_CALLS",
            `tools.topTools[${idx}].errors (${t.errors}) cannot exceed calls (${t.calls}).`,
            `tools.topTools[${idx}].errors`,
          )
        }
        if (cOk && callsOk && t.calls > payload.tools.totalCalls) {
          addReject(
            "TOOL_BUCKET_EXCEEDS_TOTAL",
            `tools.topTools[${idx}].calls (${t.calls}) cannot exceed tools.totalCalls (${payload.tools.totalCalls}).`,
            `tools.topTools[${idx}].calls`,
          )
        }
      })
    }
    if (Array.isArray(payload.tools.mcpServers)) {
      payload.tools.mcpServers.forEach((m, idx) => {
        const cOk = checkNonNegFinite(m.calls, `tools.mcpServers[${idx}].calls`, true)
        const eOk = checkNonNegFinite(m.errors, `tools.mcpServers[${idx}].errors`, true)
        checkNonNegFinite(m.tools, `tools.mcpServers[${idx}].tools`, true)
        checkNonNegFinite(m.sessions, `tools.mcpServers[${idx}].sessions`, true)
        if (cOk && eOk && m.errors > m.calls) {
          addReject(
            "TOOL_ERRORS_EXCEED_CALLS",
            `tools.mcpServers[${idx}].errors (${m.errors}) cannot exceed calls (${m.calls}).`,
            `tools.mcpServers[${idx}].errors`,
          )
        }
        if (cOk && callsOk && m.calls > payload.tools.totalCalls) {
          addReject(
            "TOOL_BUCKET_EXCEEDS_TOTAL",
            `tools.mcpServers[${idx}].calls (${m.calls}) cannot exceed tools.totalCalls (${payload.tools.totalCalls}).`,
            `tools.mcpServers[${idx}].calls`,
          )
        }
      })
    }
    const maxPlausibleCmd = Math.max(totalToolCalls * 2, (turnsValid ? payload.turns : 0) * 100, 1_000)
    if (Array.isArray(payload.tools.topBashPrefixes)) {
      payload.tools.topBashPrefixes.forEach((b, idx) => {
        const cntOk = checkNonNegFinite(b.count, `tools.topBashPrefixes[${idx}].count`, true)
        checkNonNegFinite(b.sessions, `tools.topBashPrefixes[${idx}].sessions`, true)
        if (cntOk) {
          if (b.count > maxCommandCount) maxCommandCount = b.count
          if (b.count > maxPlausibleCmd) {
            addReject(
              "COMMAND_COUNT_EXCEEDS_BOUND",
              `tools.topBashPrefixes[${idx}].count (${b.count}) exceeds plausible bound (${maxPlausibleCmd}).`,
              `tools.topBashPrefixes[${idx}].count`,
            )
          }
        }
      })
    }
  }

  if (payload.friction && typeof payload.friction === "object") {
    const maxPlausibleCmd = Math.max(totalToolCalls * 2, (turnsValid ? payload.turns : 0) * 100, 1_000)
    if (Array.isArray(payload.friction.denied)) {
      payload.friction.denied.forEach((d, idx) => {
        const cntOk = checkNonNegFinite(d.count, `friction.denied[${idx}].count`, true)
        checkNonNegFinite(d.sessions, `friction.denied[${idx}].sessions`, true)
        if (cntOk) {
          if (d.count > maxCommandCount) maxCommandCount = d.count
          if (d.count > maxPlausibleCmd) {
            addReject(
              "COMMAND_COUNT_EXCEEDS_BOUND",
              `friction.denied[${idx}].count (${d.count}) exceeds plausible bound (${maxPlausibleCmd}).`,
              `friction.denied[${idx}].count`,
            )
          }
        }
      })
    }
    if (Array.isArray(payload.friction.failedCommands)) {
      payload.friction.failedCommands.forEach((fc, idx) => {
        const cntOk = checkNonNegFinite(fc.count, `friction.failedCommands[${idx}].count`, true)
        checkNonNegFinite(fc.sessions, `friction.failedCommands[${idx}].sessions`, true)
        if (cntOk) {
          if (fc.count > maxCommandCount) maxCommandCount = fc.count
          if (fc.count > maxPlausibleCmd) {
            addReject(
              "COMMAND_COUNT_EXCEEDS_BOUND",
              `friction.failedCommands[${idx}].count (${fc.count}) exceeds plausible bound (${maxPlausibleCmd}).`,
              `friction.failedCommands[${idx}].count`,
            )
          }
        }
      })
    }
  }

  if (Array.isArray(payload.subagents)) {
    payload.subagents.forEach((sa, idx) => {
      checkNonNegFinite(sa.runs, `subagents[${idx}].runs`, true)
      checkNonNegFinite(sa.succeeded, `subagents[${idx}].succeeded`, true)
      checkNonNegFinite(sa.failed, `subagents[${idx}].failed`, true)
    })
  }

  // 6. Skills metrics & single-skill outlier volume
  if (Array.isArray(payload.skills)) {
    payload.skills.forEach((sk, idx) => {
      const p = `skills[${idx}]`
      const invOk = checkNonNegFinite(sk.invocations, `${p}.invocations`, true)
      checkNonNegFinite(sk.sessions, `${p}.sessions`, true)
      checkNonNegFinite(sk.steered, `${p}.steered`, false)
      checkNonNegFinite(sk.undone, `${p}.undone`, false)
      const skKeptOk = checkNonNegFinite(sk.diffKept, `${p}.diffKept`, false)
      const skCheckedOk = checkNonNegFinite(sk.diffChecked, `${p}.diffChecked`, false)
      if (skKeptOk && skCheckedOk && sk.diffKept! > sk.diffChecked!) {
        addReject(
          "DIFF_KEPT_EXCEEDS_CHECKED",
          `${p}.diffKept (${sk.diffKept}) cannot exceed diffChecked (${sk.diffChecked}).`,
          `${p}.diffKept`,
        )
      }
      if (invOk && sk.invocations > QUARANTINE_MAX_WEEKLY_SKILL_INVOCATIONS) {
        addQuarantine(
          "EXTREME_SKILL_INVOCATIONS",
          `Skill '${sk.slug}' reports ${sk.invocations} weekly invocations (> ${QUARANTINE_MAX_WEEKLY_SKILL_INVOCATIONS}).`,
          `${p}.invocations`,
        )
      }
      if (sk.byHarness && Array.isArray(sk.byHarness)) {
        for (let hIdx = 0; hIdx < sk.byHarness.length; hIdx++) {
          const bh = sk.byHarness[hIdx]!
          const hp = `${p}.byHarness[${hIdx}]`
          checkNonNegFinite(bh.invocations, `${hp}.invocations`, true)
          checkNonNegFinite(bh.steered, `${hp}.steered`, false)
          checkNonNegFinite(bh.undone, `${hp}.undone`, false)
          const hKeptOk = checkNonNegFinite(bh.diffKept, `${hp}.diffKept`, false)
          const hCheckedOk = checkNonNegFinite(bh.diffChecked, `${hp}.diffChecked`, false)
          if (hKeptOk && hCheckedOk && bh.diffKept! > bh.diffChecked!) {
            addReject(
              "DIFF_KEPT_EXCEEDS_CHECKED",
              `${hp}.diffKept (${bh.diffKept}) cannot exceed diffChecked (${bh.diffChecked}).`,
              `${hp}.diffKept`,
            )
          }
        }
      }
    })
  }

  // 7. Anomaly quarantine checks
  if (turnsValid && payload.turns > QUARANTINE_MAX_WEEKLY_TURNS) {
    addQuarantine(
      "EXTREME_TURNS_VOLUME",
      `Weekly turns (${payload.turns}) exceeds outlier threshold (${QUARANTINE_MAX_WEEKLY_TURNS}).`,
      "turns",
    )
  }

  if (sessionsValid && payload.sessions > QUARANTINE_MAX_WEEKLY_SESSIONS) {
    addQuarantine(
      "EXTREME_SESSIONS_VOLUME",
      `Weekly sessions (${payload.sessions}) exceeds outlier threshold (${QUARANTINE_MAX_WEEKLY_SESSIONS}).`,
      "sessions",
    )
  }

  if (
    totalToolCalls > QUARANTINE_MAX_WEEKLY_TOOL_CALLS ||
    (turnsValid && payload.turns > 0 && totalToolCalls > 5_000 && totalToolCalls > payload.turns * 200)
  ) {
    addQuarantine(
      "EXTREME_TOOL_CALLS_VOLUME",
      `Weekly tool calls (${totalToolCalls}) exceeds outlier threshold (${QUARANTINE_MAX_WEEKLY_TOOL_CALLS} or 200x turns).`,
      "tools.totalCalls",
    )
  }

  if (totalOutputTokens > QUARANTINE_MAX_WEEKLY_OUTPUT_TOKENS) {
    addQuarantine(
      "EXTREME_OUTPUT_TOKENS",
      `Weekly outputTokens (${totalOutputTokens}) exceeds outlier threshold (${QUARANTINE_MAX_WEEKLY_OUTPUT_TOKENS}).`,
      "usage",
    )
  }

  if (totalInputTokens > QUARANTINE_MAX_WEEKLY_INPUT_TOKENS) {
    addQuarantine(
      "EXTREME_INPUT_TOKENS",
      `Weekly inputTokens (${totalInputTokens}) exceeds outlier threshold (${QUARANTINE_MAX_WEEKLY_INPUT_TOKENS}).`,
      "usage",
    )
  }

  if (maxCommandCount > QUARANTINE_MAX_WEEKLY_COMMAND_COUNT) {
    addQuarantine(
      "EXTREME_COMMAND_VOLUME",
      `Weekly command count (${maxCommandCount}) exceeds outlier threshold (${QUARANTINE_MAX_WEEKLY_COMMAND_COUNT}).`,
      "friction",
    )
  }

  if (opts.previousRollup && currentStreakValid && payloadMondayMs !== null) {
    const weekDiff = isoWeekDiff(opts.previousRollup.week, payload.week)
    if (weekDiff !== null && weekDiff >= 1) {
      const streakJump = payload.currentStreakDays - opts.previousRollup.currentStreakDays
      if (streakJump > 7 * weekDiff) {
        addQuarantine(
          "IMPOSSIBLE_STREAK_JUMP",
          `Streak jumped by ${streakJump} days across ${weekDiff} week(s) (prev=${opts.previousRollup.currentStreakDays} in ${opts.previousRollup.week}, curr=${payload.currentStreakDays} in ${payload.week}).`,
          "currentStreakDays",
        )
      }
    }
  }

  const hasReject = findings.some((f) => f.severity === "reject")
  const hasQuarantine = findings.some((f) => f.severity === "quarantine")
  const action: InvariantAction = hasReject ? "reject" : hasQuarantine ? "quarantine" : "accept"

  return {
    ok: action === "accept",
    action,
    findings,
  }
}
