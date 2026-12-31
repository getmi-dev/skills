// Standalone, harness-agnostic workflow improvement engine (`mi-share improve`).
// Stage 1: Fast deterministic mining across all installed harness logs (plus optional `gh` merged PR reviews)
// covering 7 analyzers: permissions, failed commands + recovery, rereads/loops, steering/corrections,
// repeated workflows, model routing, and human PR review comments.
// Stage 2: Optional `--ai` synthesis via any auto-detected installed harness CLI, or `--agent` dossier handoff.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { duration, formatTokens, normalizeCommand, sanitizeCommandPrefix, slugify, type PeerRecommendation } from "@mi-share/shared"
import { auditLocalSetup, type SetupAuditReport } from "./audit"
import { collectAllHarnesses } from "./collectors/index"
import { runOneShotSynthesis } from "./harness-cli"
import type { CollectOptions, CollectorDataset, NormalizedSession, NormalizedTurn } from "./model"
import { formatInstallCommand } from "./recommend"
import type { LocalSkillInventory } from "./skills"
import { classifyTool, computeStats, type Stats, type StatsGitRunner } from "./stats"

export type ImproveProposalKind = "agents_md" | "skill" | "agent" | "permission" | "routing"
export type ImproveScope = "developer" | "project"
export type ImproveConfidence = "measured" | "hypothesis"
export type ImproveProposalSource = "heuristic" | "synthesized"
export type ImproveMode = "deterministic" | "hybrid"
export type ImproveFormat = "text" | "md"

export interface ImproveProposal {
  readonly id: string
  readonly kind: ImproveProposalKind
  readonly scope: ImproveScope
  readonly confidence: ImproveConfidence
  readonly title: string
  readonly summary: string
  readonly evidence: ReadonlyArray<string>
  readonly targetPath: string
  readonly content: string
  readonly impactEstimate?: string
  readonly source?: ImproveProposalSource
  readonly sessionIds?: ReadonlyArray<string>
  /** Set to false for advisory/manual proposals that should not be auto-appended into live prompt/skill files. */
  readonly autoApply?: boolean
  /** Optional CLI command hint for advisory proposals. */
  readonly actionHint?: string
}

export interface SteeringSample {
  readonly sessionId: string
  readonly kind: "correction" | "undo" | "interrupted"
  readonly prompt: string
  readonly previousContext?: string
  readonly time: number
}

export interface PrReviewCommentRecord {
  readonly prNumber: number
  readonly prTitle: string
  readonly prUrl?: string
  readonly author: string
  readonly body: string
  readonly path?: string
  readonly diffHunk?: string
  readonly kind?: "inline" | "review"
  readonly isResolved?: boolean
  readonly isBot?: boolean
}

export interface PrFetchResult {
  readonly comments: ReadonlyArray<PrReviewCommentRecord>
  readonly note?: string
}

export type PrCommentFetcher = (directory: string, options?: { readonly limit?: number }) => Promise<PrFetchResult>

export interface ImproveSynthesizerResult {
  readonly reply: string
  readonly harness: string
  readonly model?: string
}

export type ImproveSynthesizer = (input: {
  readonly prompt: string
  readonly cwd: string
  readonly harnessSpec?: string
  readonly signal?: AbortSignal
}) => Promise<ImproveSynthesizerResult>

export interface ImproveProgressEvent {
  readonly phase: "analyze_start" | "analyze_done" | "pr_start" | "pr_done" | "ai_start" | "ai_done"
  readonly detail?: string
  readonly sessions?: number
  readonly turns?: number
  readonly proposals?: number
  readonly prComments?: number
  readonly harness?: string
}

export interface ImproveOptions extends CollectOptions {
  readonly until?: number
  readonly baseDir?: string
  readonly scope?: ImproveScope
  readonly includePr?: boolean
  readonly prLimit?: number
  readonly prFetcher?: PrCommentFetcher
  readonly checkDiffKept?: boolean
  readonly gitRunner?: StatsGitRunner
  readonly includeApplied?: boolean
  /** Precomputed stats to avoid re-scanning and recomputing metrics when caller already ran computeStats(). */
  readonly stats?: Stats
  /** Precomputed local setup audit to mine hygiene proposals and enrich --ai prompts without re-scanning. */
  readonly audit?: SetupAuditReport
  /** Precomputed local inventory for lightweight audit hygiene checks. */
  readonly inventory?: LocalSkillInventory
  /** Include local setup hygiene proposals (bloated rules, parity gaps, dormant skills); default true. */
  readonly includeAudit?: boolean
  /** Optional peer workflow recommendations to include in --ai synthesis prompts. */
  readonly recommendations?: ReadonlyArray<PeerRecommendation>
  /** Enable Stage 2 LLM synthesis via an installed harness CLI (default false for fast offline mining). */
  readonly ai?: boolean
  /** Optional `harness[/model]` override for `--ai`. */
  readonly harnessSpec?: string
  readonly synthesizer?: ImproveSynthesizer
  readonly signal?: AbortSignal
  readonly onImproveProgress?: (event: ImproveProgressEvent) => void
}

export interface ImproveReport {
  readonly since?: number
  readonly until: number
  readonly directory?: string
  readonly mode: ImproveMode
  readonly sessionsAnalyzed: number
  readonly turnsAnalyzed: number
  readonly steeringTurnsAnalyzed: number
  readonly prCommentsAnalyzed: number
  readonly proposals: ReadonlyArray<ImproveProposal>
  readonly synthesizedBy?: { readonly harness: string; readonly model?: string }
  readonly synthesisNote?: string
  readonly prSourceNote?: string
  readonly skippedApplied?: number
}

export interface ApplyProposalResult {
  readonly path: string
  readonly action: "created" | "updated" | "unchanged"
}

interface MinedTurn {
  readonly session: NormalizedSession
  readonly turn: NormalizedTurn
}

interface FailedCommandSummary {
  readonly command: string
  count: number
  readonly sessions: Set<string>
  readonly recoveries: Map<string, number>
  sampleError?: string
}

const DAY = 86_400_000
const MONTH_MS = 30 * DAY
const VALID_KINDS: ReadonlyArray<ImproveProposalKind> = ["agents_md", "skill", "agent", "permission", "routing"]
const VALID_CONFIDENCES: ReadonlyArray<ImproveConfidence> = ["measured", "hypothesis"]

/** Collects local harness sessions and runs the standalone improve engine. */
export async function readImprove(options: ImproveOptions = {}): Promise<ImproveReport> {
  const dataset = collectAllHarnesses(options)
  return analyzeImprove(dataset, options)
}

export async function analyzeImprove(dataset: CollectorDataset, options: ImproveOptions = {}): Promise<ImproveReport> {
  const until = options.until ?? Date.now()
  const since = options.since ?? 0
  const scope: ImproveScope = options.scope ?? "project"
  const homeDir = options.homeDir ?? os.homedir()

  options.onImproveProgress?.({ phase: "analyze_start" })
  const stats =
    options.stats ??
    computeStats(dataset, {
      ...options,
      now: until,
      checkDiffKept: options.checkDiffKept ?? true,
    })

  const minedTurns: MinedTurn[] = []
  const seenSessions = new Set<string>()
  for (const session of dataset.sessions) {
    if (session.utility) continue
    for (const turn of session.turns) {
      if (turn.startedAt < since) continue
      seenSessions.add(session.id)
      minedTurns.push({ session, turn })
    }
  }

  const undoSessions = new Map<string, number>()
  for (const ev of dataset.undoEvents) {
    if (ev.time < since) continue
    undoSessions.set(ev.sessionId, (undoSessions.get(ev.sessionId) ?? 0) + ev.turns)
  }

  const periodMs = options.since !== undefined ? Math.max(DAY, until - options.since) : inferPeriodMs(minedTurns, until)
  const baseDir = options.baseDir ?? options.directory ?? inferMostCommonDirectory(minedTurns)

  const failedCommands = collectFailedCommands(minedTurns)
  const steeringSamples = collectSteeringSamples(minedTurns, undoSessions)
  const workflows = summarizeSessionWorkflows(minedTurns)

  const audit =
    options.audit ??
    (options.includeAudit !== false
      ? auditLocalSetup({
          ...(baseDir ? { directory: baseDir } : {}),
          homeDir,
          now: until,
          stats,
          ...(options.inventory ? { inventory: options.inventory } : {}),
          scanBrokenSymlinks: false,
          scanSecurity: false,
        })
      : undefined)

  const proposals: ImproveProposal[] = [
    ...minePermissionProposals(minedTurns, scope, periodMs),
    ...mineFailedCommandProposals(failedCommands, scope),
    ...mineRereadAndLoopProposals(stats, minedTurns, scope, baseDir),
    ...mineSteeringProposals(steeringSamples, scope),
    ...mineWorkflowProposals(workflows, scope),
    ...mineRoutingProposals(stats, minedTurns, scope),
    ...(audit ? mineSetupHygieneProposals(audit, scope, baseDir, homeDir) : []),
  ]

  options.onImproveProgress?.({
    phase: "analyze_done",
    sessions: seenSessions.size,
    turns: minedTurns.length,
    proposals: proposals.length,
  })

  let humanPrComments: PrReviewCommentRecord[] = []
  let prSourceNote: string | undefined
  if (options.includePr) {
    options.onImproveProgress?.({ phase: "pr_start" })
    const targetDir = baseDir ?? process.cwd()
    const fetcher = options.prFetcher ?? fetchPrReviewComments
    const fetched = await fetcher(targetDir, { limit: options.prLimit ?? 20 })
    humanPrComments = fetched.comments.filter((c) => !isBotComment(c))
    prSourceNote = fetched.note
    if (humanPrComments.length === 0 && !prSourceNote) {
      prSourceNote = "No human review comments found on recent merged PRs."
    }
    proposals.push(...minePrReviewProposals(humanPrComments, scope))
    options.onImproveProgress?.({
      phase: "pr_done",
      prComments: humanPrComments.length,
      ...(prSourceNote ? { detail: prSourceNote } : {}),
    })
  }

  const deduped = dedupeProposals(proposals)
  const filtered = filterAppliedProposals(deduped, baseDir, homeDir, options.includeApplied)
  let finalProposals = filtered.proposals
  let skippedApplied = filtered.skipped
  let mode: ImproveMode = "deterministic"
  let synthesizedBy: ImproveReport["synthesizedBy"]
  let synthesisNote: string | undefined

  const hasSignal =
    finalProposals.length > 0 || steeringSamples.length >= 2 || humanPrComments.length >= 2 || seenSessions.size >= 3

  if (options.ai && hasSignal) {
    options.onImproveProgress?.({
      phase: "ai_start",
      ...(options.harnessSpec ? { harness: options.harnessSpec } : {}),
    })
    const synthBaseDir = baseDir ?? process.cwd()
    const prompt = buildSynthesisPrompt({
      scope,
      baseDir: synthBaseDir,
      homeDir,
      stats,
      sessionCount: seenSessions.size,
      turnCount: minedTurns.length,
      failedCommands,
      steeringSamples,
      workflows,
      prComments: humanPrComments,
      baselineProposals: finalProposals,
      audit,
      recommendations: options.recommendations,
    })
    const synth = options.synthesizer ?? runOneShotSynthesis
    try {
      const result = await synth({
        prompt,
        cwd: synthBaseDir,
        ...(options.harnessSpec ? { harnessSpec: options.harnessSpec } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
      })
      const parsed = parseImproveSynthesisReply(result.reply)
      const validated = validateSynthesizedProposals(parsed, scope, synthBaseDir, homeDir)
      if (validated.length > 0) {
        const postFilter = filterAppliedProposals(dedupeProposals(validated), baseDir, homeDir, options.includeApplied)
        finalProposals = postFilter.proposals
        skippedApplied = Math.max(skippedApplied, postFilter.skipped)
        mode = "hybrid"
        synthesizedBy = { harness: result.harness, ...(result.model ? { model: result.model } : {}) }
        options.onImproveProgress?.({
          phase: "ai_done",
          harness: result.harness,
          proposals: finalProposals.length,
        })
      } else {
        synthesisNote = "LLM synthesis returned no valid proposals; showing deterministic findings."
        options.onImproveProgress?.({
          phase: "ai_done",
          harness: result.harness,
          detail: "no valid proposals; using deterministic findings",
        })
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      synthesisNote = `LLM synthesis unavailable (${clipOneLine(msg, 120)}); showing deterministic findings.`
      options.onImproveProgress?.({
        phase: "ai_done",
        detail: "unavailable; using deterministic findings",
      })
    }
  }

  return {
    ...(options.since !== undefined ? { since: options.since } : {}),
    until,
    ...(options.directory ? { directory: options.directory } : {}),
    mode,
    sessionsAnalyzed: seenSessions.size,
    turnsAnalyzed: minedTurns.length,
    steeringTurnsAnalyzed: steeringSamples.length,
    prCommentsAnalyzed: humanPrComments.length,
    proposals: finalProposals,
    ...(synthesizedBy ? { synthesizedBy } : {}),
    ...(synthesisNote ? { synthesisNote } : {}),
    ...(prSourceNote ? { prSourceNote } : {}),
    ...(skippedApplied > 0 ? { skippedApplied } : {}),
  }
}

// ── Analyzer 1: Repeatedly approved permissions ──────────────────────────────

const DANGEROUS_SHELL_PREFIXES = [
  /^rm\b/i,
  /^sudo\b/i,
  /^dd\b/i,
  /^mkfs\b/i,
  /^chmod\b/i,
  /^chown\b/i,
  /^git\s+push\b.*(?:--force|-f\b)/i,
  /^git\s+reset\b.*--hard/i,
  /^git\s+clean\b.*-[a-z]*f/i,
  /\|\s*(?:sh|bash|zsh)\b/i,
]

function isDangerousCommand(command: string): boolean {
  return DANGEROUS_SHELL_PREFIXES.some((p) => p.test(command.trim()))
}

function minePermissionProposals(turns: ReadonlyArray<MinedTurn>, scope: ImproveScope, periodMs: number): ImproveProposal[] {
  const stats = new Map<
    string,
    { action: string; resource: string; display: string; approved: number; asked: number; denied: number; waitMs: number; timed: number; sessions: Set<string> }
  >()

  for (const { session, turn } of turns) {
    for (const tool of turn.tools) {
      if (!tool.permission) continue
      const canonical = classifyTool(tool.name).canonical
      let target: { action: string; resource: string; display: string } | undefined
      if (canonical === "bash") {
        const cmdRaw = tool.input.command ?? tool.input.CommandLine ?? tool.input.cmd
        if (typeof cmdRaw !== "string") continue
        const norm = normalizeCommand(cmdRaw)
        if (!norm || isDangerousCommand(norm)) continue
        const prefix = sanitizeCommandPrefix(norm)
        if (prefix === "other" || prefix === "script") continue
        target = { action: "shell", resource: `${prefix}*`, display: prefix }
      } else {
        target = { action: canonical, resource: "*", display: canonical }
      }

      const key = `${target.action}\0${target.resource}`
      const row = stats.get(key) ?? {
        ...target,
        approved: 0,
        asked: 0,
        denied: 0,
        waitMs: 0,
        timed: 0,
        sessions: new Set<string>(),
      }
      if (tool.permission.effect === "deny") row.denied++
      if (!tool.permission.rule) {
        row.asked++
        row.sessions.add(session.id)
        if (tool.permission.effect === "allow") row.approved++
        if (typeof tool.permission.waitedMs === "number" && tool.permission.waitedMs >= 0) {
          row.waitMs += tool.permission.waitedMs
          row.timed++
        }
      }
      stats.set(key, row)
    }
  }

  const proposals: ImproveProposal[] = []
  const sorted = [...stats.values()].sort((a, b) => b.approved - a.approved || a.display.localeCompare(b.display))

  for (const row of sorted) {
    if (row.approved < 3 || row.denied > 0) continue
    const ratio = row.asked > 0 ? row.approved / row.asked : 0
    if (ratio < 0.85) continue
    const slug = slugify(row.action === "shell" ? row.display : row.action)
    const id = `perm-allow-${slug}`
    const avgWaitMs = row.timed > 0 ? row.waitMs / row.timed : 5_000
    const monthlyPrompts = Math.max(row.approved, Math.round((row.approved * MONTH_MS) / periodMs))
    const monthlySavedMs = Math.round(monthlyPrompts * avgWaitMs)
    const ruleJson =
      row.resource === "*"
        ? JSON.stringify({ [row.action]: "allow" }, null, 2)
        : JSON.stringify({ [row.action]: { [row.resource]: "allow" } }, null, 2)

    proposals.push({
      id,
      kind: "permission",
      scope,
      confidence: "measured",
      title: `Allow \`${row.display}\` without prompting`,
      summary: `Add a permission allow rule for ${row.action} "${row.resource}" so repeated safe runs don't block turns.`,
      evidence: [
        `Approved ${row.approved} of ${row.asked} prompts (${Math.round(ratio * 100)}%) across ${plural(row.sessions.size, "session")}`,
        "0 denials recorded for this pattern",
        ...(row.timed > 0 ? [`Measured prompt wait: ${duration(row.waitMs)} across ${plural(row.timed, "timed prompt")}`] : []),
      ],
      targetPath: targetPathFor(scope, "permission", slug),
      content: `${ruleJson}\n`,
      impactEstimate: `Saves ~${duration(monthlySavedMs)}/month of permission waits`,
      source: "heuristic",
      sessionIds: [...row.sessions].slice(0, 5),
    })
    if (proposals.length >= 3) break
  }

  return proposals
}

// ── Analyzer 2: Recurring command failures + recovery ────────────────────────

const READONLY_INSPECTION_CMD_RE =
  /^(?:git\s+(?:status|diff|log|show|branch|rev-parse|remote|tag|stash\s+list)\b|ls\b|ll\b|pwd\b|cat\b|head\b|tail\b|sed\s+-n\b|wc\b|rg\b|grep\b|find\b|fd\b|which\b|type\b|echo\b|stat\b|tree\b)/i

const TEST_RUNNER_PREFIX_RE = /^(?:vitest|jest|pytest|mocha|ava|tap|rspec|phpunit|bun test|npm test|pnpm test|yarn test|cargo test|go test)\b/i

function isRelatedRecoveryCommand(failedCmd: string, candidateCmd: string): boolean {
  const unwrappedCandidate = candidateCmd.trim().replace(/^cd\s+(?:"[^"]*"|'[^']*'|[^\s;&|]+)\s*(?:&&|;)\s*/, "").trim()
  if (READONLY_INSPECTION_CMD_RE.test(unwrappedCandidate)) return false
  const failedPrefix = sanitizeCommandPrefix(failedCmd)
  const candidatePrefix = sanitizeCommandPrefix(unwrappedCandidate)
  if (TEST_RUNNER_PREFIX_RE.test(failedPrefix) && TEST_RUNNER_PREFIX_RE.test(candidatePrefix)) return true
  const tokens = (cmd: string) =>
    cmd
      .toLowerCase()
      .split(/\s+/)
      .map((t) => t.replace(/^["'`]|["'`]$/g, ""))
      .filter((t) => t.length >= 2 && !t.startsWith("-") && !["run", "exec", "npx", "bunx", "uv", "yarn", "pnpm", "npm", "bun"].includes(t))
  const failedTokens = new Set(tokens(failedCmd))
  if (tokens(unwrappedCandidate).some((t) => failedTokens.has(t))) return true
  const failedBase = failedCmd.trim().split(/\s+/)[0]?.toLowerCase() ?? ""
  const candidateBase = unwrappedCandidate.split(/\s+/)[0]?.toLowerCase() ?? ""
  return failedBase.length > 0 && failedBase === candidateBase
}

function collectFailedCommands(turns: ReadonlyArray<MinedTurn>): FailedCommandSummary[] {
  const failures = new Map<string, FailedCommandSummary>()

  for (const { session, turn } of turns) {
    for (let i = 0; i < turn.tools.length; i++) {
      const tool = turn.tools[i]!
      if (classifyTool(tool.name).canonical !== "bash") continue
      if (tool.status !== "error" || tool.errorType === "permission") continue
      const cmdRaw = tool.input.command ?? tool.input.CommandLine ?? tool.input.cmd
      if (typeof cmdRaw !== "string") continue
      const normalized = normalizeCommand(cmdRaw)
      const prefix = sanitizeCommandPrefix(normalized)
      const key = prefix !== "other" && prefix !== "script" ? prefix : normalized
      if (!key) continue

      let row = failures.get(key)
      if (!row) {
        row = { command: key, count: 0, sessions: new Set<string>(), recoveries: new Map<string, number>() }
        failures.set(key, row)
      }
      row.count++
      row.sessions.add(session.id)
      if (!row.sampleError && tool.errorMessage) row.sampleError = clipOneLine(tool.errorMessage, 160)

      for (let j = i + 1; j < Math.min(turn.tools.length, i + 5); j++) {
        const next = turn.tools[j]!
        if (classifyTool(next.name).canonical !== "bash" || next.status !== "completed") continue
        const nextRaw = next.input.command ?? next.input.CommandLine ?? next.input.cmd
        if (typeof nextRaw !== "string") continue
        const nextCmd = normalizeCommand(nextRaw)
        const nextPrefix = sanitizeCommandPrefix(nextCmd)
        const recKey = nextPrefix !== "other" && nextPrefix !== "script" ? nextPrefix : nextCmd
        if (recKey && recKey !== key && isRelatedRecoveryCommand(normalized, nextCmd)) {
          row.recoveries.set(nextCmd, (row.recoveries.get(nextCmd) ?? 0) + 1)
          break
        }
      }
    }
  }

  return [...failures.values()].sort((a, b) => b.count - a.count || b.sessions.size - a.sessions.size || a.command.localeCompare(b.command))
}

function mineFailedCommandProposals(failures: ReadonlyArray<FailedCommandSummary>, scope: ImproveScope): ImproveProposal[] {
  const proposals: ImproveProposal[] = []
  const recurring = failures.filter((row) => row.count >= 3 && row.sessions.size >= 2)

  for (const row of recurring.slice(0, 3)) {
    const slug = slugify(row.command)
    const id = `agents-md-failed-cmd-${slug}`
    const topRecovery = [...row.recoveries.entries()].sort((a, b) => b[1] - a[1])[0]
    const lines = [
      `<!-- mi-improve:${id} -->`,
      `## Running \`${row.command}\``,
      "",
      ...(topRecovery
        ? [`- Prefer \`${topRecovery[0]}\` instead of bare \`${row.command}\` (observed succeeding after repeated failures).`]
        : [
            `- \`${row.command}\` repeatedly failed across sessions${row.sampleError ? ` (e.g. \`${row.sampleError}\`)` : ""}; verify environment, working directory, and runner first.`,
          ]),
      "- Check project scripts and setup prerequisites before retrying a failed command verbatim.",
    ]

    proposals.push({
      id,
      kind: "agents_md",
      scope,
      confidence: "measured",
      title: `Document how to run \`${row.command}\` reliably`,
      summary: topRecovery
        ? `Add an AGENTS.md note pointing agents to \`${topRecovery[0]}\` after ${row.count} failed \`${row.command}\` runs.`
        : `Add an AGENTS.md troubleshooting note for \`${row.command}\` after ${row.count} failures across ${row.sessions.size} sessions.`,
      evidence: [
        `\`${row.command}\` failed ${plural(row.count, "time")} across ${plural(row.sessions.size, "session")}`,
        ...(topRecovery ? [`Observed recovery: \`${topRecovery[0]}\` succeeded after failure (${plural(topRecovery[1], "time")})`] : []),
        ...(row.sampleError ? [`Sample error: ${row.sampleError}`] : []),
      ],
      targetPath: targetPathFor(scope, "agents_md", slug),
      content: `${lines.join("\n")}\n`,
      impactEstimate: `Prevents ~${row.count} failed command retries per period`,
      source: "heuristic",
      sessionIds: [...row.sessions].slice(0, 5),
    })
  }
  return proposals
}

// ── Analyzer 3: Repeatedly re-read files & tool loops ────────────────────────

function summarizeHotFileFromDisk(relPath: string, baseDir?: string): string | undefined {
  if (!baseDir) return undefined
  const full = path.resolve(baseDir, relPath)
  const resolvedBase = path.resolve(baseDir)
  if (!full.startsWith(resolvedBase + path.sep) || !existsSync(full)) return undefined
  try {
    const lines = readFileSync(full, "utf8").split(/\r?\n/).slice(0, 35)
    const comments: string[] = []
    for (const line of lines) {
      const trimmed = line.trim()
      if (trimmed.startsWith("#!")) continue
      if (trimmed.startsWith("//")) {
        const text = trimmed.replace(/^\/\/+\s*/, "")
        if (text) comments.push(text)
      } else if (comments.length > 0 || trimmed !== "") {
        break
      }
    }
    if (comments.length > 0) return clipOneLine(comments.join(" "), 140)
  } catch {}
  return undefined
}

function mineRereadAndLoopProposals(
  stats: Stats,
  turns: ReadonlyArray<MinedTurn>,
  scope: ImproveScope,
  baseDir?: string,
): ImproveProposal[] {
  const proposals: ImproveProposal[] = []

  const hotFiles = stats.friction.rereadFiles.filter((item) => item.count >= 4 && item.sessions >= 2)
  if (hotFiles.some((i) => i.count >= 5 && i.sessions >= 3) || hotFiles.length >= 2) {
    const id = "agents-md-codebase-map"
    const lines = [
      `<!-- mi-improve:${id} -->`,
      "## Key files & codebase map",
      "",
      "Agents repeatedly re-read these entrypoints across sessions. Consult this summary before re-scanning them:",
      "",
      ...hotFiles.map((file) => {
        const hint = summarizeHotFileFromDisk(file.key, baseDir)
        return hint
          ? `- \`${file.key}\` — ${hint} (${file.count} reads across ${plural(file.sessions, "session")}).`
          : `- \`${file.key}\` — frequently referenced entrypoint (${file.count} reads across ${plural(file.sessions, "session")}).`
      }),
    ]
    proposals.push({
      id,
      kind: "agents_md",
      scope,
      confidence: "measured",
      title: "Add a codebase map for frequently re-read files",
      summary: `Summarize ${plural(hotFiles.length, "hot file")} in AGENTS.md so agents stop re-discovering the same entrypoints every session.`,
      evidence: hotFiles.map((f) => `\`${f.key}\` read ${f.count} times across ${plural(f.sessions, "session")}`),
      targetPath: targetPathFor(scope, "agents_md", "codebase-map"),
      content: `${lines.join("\n")}\n`,
      impactEstimate: `Cuts redundant file reads (${hotFiles.reduce((s, f) => s + f.count, 0)} observed)`,
      source: "heuristic",
    })
  }

  if (stats.time.looping >= 2) {
    const loopedTools = new Map<string, number>()
    const loopSessions = new Set<string>()
    for (const { session, turn } of turns) {
      let runLen = 0
      let prevSig = ""
      let prevLabel = ""
      let recorded = false
      for (const tool of turn.tools) {
        const canonical = classifyTool(tool.name).canonical
        const sig = `${tool.name}\0${JSON.stringify(tool.input)}`
        const cmd = tool.input.command ?? tool.input.CommandLine ?? tool.input.cmd
        const label = canonical === "bash" && typeof cmd === "string" ? `bash (${sanitizeCommandPrefix(cmd)})` : canonical
        if (sig === prevSig) {
          runLen++
          if (runLen >= 3 && !recorded) {
            loopedTools.set(prevLabel, (loopedTools.get(prevLabel) ?? 0) + 1)
            loopSessions.add(session.id)
            recorded = true
          }
        } else {
          runLen = 1
          prevSig = sig
          prevLabel = label
          recorded = false
        }
      }
    }
    const topLooped = [...loopedTools.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3)
    const id = "agents-md-avoid-tool-loops"
    const lines = [
      `<!-- mi-improve:${id} -->`,
      "## Avoid repeating identical failing tool calls",
      "",
      "- Never invoke the exact same tool call or command 3+ times in a row without changing inputs or fixing the root cause.",
      "- After 2 identical failures, inspect the error output, verify assumptions, or report the blocker concisely.",
      ...(topLooped.length > 0 ? [`- Historically prone to loops: ${topLooped.map(([n]) => `\`${n}\``).join(", ")}.`] : []),
    ]
    proposals.push({
      id,
      kind: "agents_md",
      scope,
      confidence: "measured",
      title: "Add loop-breaking guidance for repeated tool calls",
      summary: `${plural(stats.time.looping, "turn")} repeated identical tool calls 3+ times in a row; add an AGENTS.md guardrail.`,
      evidence: [
        `${plural(stats.time.looping, "turn")} executed the same tool call 3+ times consecutively`,
        ...topLooped.map(([name, count]) => `Looped tool: ${name} (${plural(count, "turn")})`),
      ],
      targetPath: targetPathFor(scope, "agents_md", "avoid-tool-loops"),
      content: `${lines.join("\n")}\n`,
      impactEstimate: `Eliminates wasted turns from tool-retry loops (${stats.time.looping} observed)`,
      source: "heuristic",
      ...(loopSessions.size > 0 ? { sessionIds: [...loopSessions].slice(0, 5) } : {}),
    })
  }

  return proposals
}

// ── Analyzer 4: User steering, corrections, undos & interruptions ────────────

const STEERING_CORRECTION_RE =
  /(?:^\s*(?:no[,!.\s]|nope\b|wait[,!.\s]|stop\b|actually[,!.\s]|wrong\b)|\b(?:don'?t|do not|never|always)\s+(?:use|edit|touch|run|add|change|modify|write|delete|remove|commit|push|create)\b|\b(?:use\s+\S+\s+instead|instead\s+of|not\s+like\s+that|you\s+broke|still\s+(?:fail|broken|error)|why\s+did\s+you|forgot\s+to|should\s+have)\b)/i

function collectSteeringSamples(turns: ReadonlyArray<MinedTurn>, undoSessions: ReadonlyMap<string, number>): SteeringSample[] {
  const samples: SteeringSample[] = []
  const bySession = new Map<string, MinedTurn[]>()
  for (const item of turns) {
    const list = bySession.get(item.session.id) ?? []
    list.push(item)
    bySession.set(item.session.id, list)
  }

  for (const [sessionId, list] of bySession) {
    const ordered = [...list].sort((a, b) => a.turn.startedAt - b.turn.startedAt)
    for (let i = 0; i < ordered.length; i++) {
      const { turn } = ordered[i]!
      const prompt = turn.promptText?.trim() ?? ""
      if (turn.outcome === "interrupted" && prompt) {
        samples.push({ sessionId, kind: "interrupted", prompt: clipOneLine(prompt, 180), time: turn.startedAt })
      }
      if (i === 0 || !prompt) continue
      if (STEERING_CORRECTION_RE.test(prompt)) {
        const prev = ordered[i - 1]!.turn
        const prevCtx = prev.editedFiles.length > 0 ? `edited ${plural(prev.editedFiles.length, "file")}` : undefined
        samples.push({
          sessionId,
          kind: "correction",
          prompt: clipOneLine(prompt, 180),
          ...(prevCtx ? { previousContext: prevCtx } : {}),
          time: turn.startedAt,
        })
      }
    }
    const undone = undoSessions.get(sessionId) ?? 0
    if (undone > 0) {
      const last = [...ordered].reverse().find((t) => t.turn.promptText?.trim())
      if (last?.turn.promptText) {
        samples.push({
          sessionId,
          kind: "undo",
          prompt: clipOneLine(last.turn.promptText, 180),
          previousContext: `${plural(undone, "turn")} undone in session`,
          time: last.turn.startedAt,
        })
      }
    }
  }

  return samples.sort((a, b) => b.time - a.time)
}

function mineSteeringProposals(samples: ReadonlyArray<SteeringSample>, scope: ImproveScope): ImproveProposal[] {
  const corrections = samples.filter((s) => s.kind === "correction")
  const sessions = new Set(corrections.map((s) => s.sessionId))
  if (corrections.length < 3 || sessions.size < 2) return []

  const id = "agents-md-steering-patterns"
  const lines = [
    `<!-- mi-improve:${id} -->`,
    "## Recurring user steering & constraints",
    "",
    "Users repeatedly stepped in to steer or correct agent turns across recent sessions. Keep these observed corrections in mind:",
    "",
    ...corrections.slice(0, 5).map((s) => `- ${clipOneLine(s.prompt, 140)}`),
  ]
  return [
    {
      id,
      kind: "agents_md",
      scope,
      confidence: "measured",
      title: "Capture recurring user steering corrections in AGENTS.md",
      summary: `Users stepped in to correct agents ${plural(corrections.length, "time")} across ${plural(sessions.size, "session")}; codify these constraints so agents get them right on the first try.`,
      evidence: [
        `${plural(corrections.length, "correction follow-up")} across ${plural(sessions.size, "session")}`,
        ...corrections.slice(0, 4).map((s) => `"${clipOneLine(s.prompt, 100)}" (${s.sessionId})`),
      ],
      targetPath: targetPathFor(scope, "agents_md", "steering-patterns"),
      content: `${lines.join("\n")}\n`,
      impactEstimate: `Reduces repeated steering turns (${corrections.length} observed)`,
      source: "heuristic",
      sessionIds: [...sessions].slice(0, 5),
    },
  ]
}

// ── Analyzer 5: Repeated workflows -> skills & agents ────────────────────────

const STOPWORDS = new Set([
  "the", "and", "for", "with", "from", "into", "this", "that", "these", "those", "are", "was", "were",
  "can", "could", "please", "help", "now", "just", "also", "all", "some", "any", "new", "make", "get",
  "set", "use", "using", "have", "has", "had", "not", "but", "then", "when", "where", "how", "what",
  "why", "about", "after", "before", "file", "files", "code", "here", "there", "repo", "project", "change", "update",
])
const REVIEW_AUDIT_PATTERN = /\b(review|audit|inspect|critique|check\s+(?:this\s+)?(?:diff|pr|pull\s+request|branch)|security\s+check|code\s+review)\b/i

interface SessionWorkflowSummary {
  readonly sessionId: string
  readonly prompt: string
  readonly tokens: ReadonlyArray<string>
  readonly toolSeq: ReadonlyArray<string>
  readonly isReadOnly: boolean
  readonly commands: ReadonlyArray<string>
}

function tokenizeIntent(prompt: string): string[] {
  const cleaned = prompt
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/[a-z0-9_.-]+\/[a-z0-9_./-]+/g, " ")
    .replace(/`[^`]+`/g, " ")
    .replace(/[^a-z\s-]/g, " ")
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of cleaned.split(/\s+/)) {
    const word = raw.replace(/^-+|-+$/g, "")
    if (word.length < 3 || STOPWORDS.has(word)) continue
    const stem = word.length > 6 && word.endsWith("ing") ? word.slice(0, -3) : word.length > 4 && word.endsWith("s") && !word.endsWith("ss") ? word.slice(0, -1) : word
    if (stem.length < 3 || STOPWORDS.has(stem) || seen.has(stem)) continue
    seen.add(stem)
    out.push(stem)
    if (out.length >= 6) break
  }
  return out
}

function summarizeSessionWorkflows(turns: ReadonlyArray<MinedTurn>): SessionWorkflowSummary[] {
  const bySession = new Map<string, MinedTurn[]>()
  for (const item of turns) {
    if (item.session.isSubagent || item.session.parentId) continue
    const list = bySession.get(item.session.id) ?? []
    list.push(item)
    bySession.set(item.session.id, list)
  }

  const summaries: SessionWorkflowSummary[] = []
  for (const [sessionId, list] of bySession) {
    const firstPrompt = list.find((i) => i.turn.promptText?.trim())?.turn.promptText?.trim() ?? ""
    if (!firstPrompt) continue
    const edited = list.some((i) => i.turn.editedFiles.length > 0)
    const toolSeq: string[] = []
    const commands: string[] = []
    for (const { turn } of list) {
      for (const tool of turn.tools) {
        const canonical = classifyTool(tool.name).canonical
        if (toolSeq.at(-1) !== canonical) toolSeq.push(canonical)
        if (canonical === "bash") {
          const cmdRaw = tool.input.command ?? tool.input.CommandLine ?? tool.input.cmd
          if (typeof cmdRaw === "string") {
            const p = sanitizeCommandPrefix(cmdRaw)
            if (p !== "other" && p !== "script" && !commands.includes(p)) commands.push(p)
          }
        }
      }
    }
    summaries.push({
      sessionId,
      prompt: firstPrompt,
      tokens: tokenizeIntent(firstPrompt),
      toolSeq: toolSeq.slice(0, 8),
      isReadOnly: !edited,
      commands: commands.slice(0, 5),
    })
  }
  return summaries
}

function mineWorkflowProposals(summaries: ReadonlyArray<SessionWorkflowSummary>, scope: ImproveScope): ImproveProposal[] {
  if (summaries.length < 3) return []
  const proposals: ImproveProposal[] = []
  const claimed = new Set<string>()

  const reviewSessions = summaries.filter((s) => s.isReadOnly && REVIEW_AUDIT_PATTERN.test(s.prompt))
  if (reviewSessions.length >= 3) {
    for (const s of reviewSessions) claimed.add(s.sessionId)
    const content = [
      "---",
      "name: reviewer",
      "description: Read-only code review and audit specialist derived from repeated review sessions",
      "mode: plan",
      "---",
      "",
      "You are a focused, read-only code reviewer and auditor.",
      "Inspect diffs, surrounding code, and git history without modifying any files.",
      "Prioritize concrete bugs, regressions, edge cases, security flaws, and missing tests with exact file paths and line numbers.",
      "",
    ].join("\n")
    proposals.push({
      id: "agent-repeat-reviewer",
      kind: "agent",
      scope,
      confidence: "measured",
      title: "Create a read-only `reviewer` subagent preset",
      summary: `${reviewSessions.length} sessions ran read-only code reviews; codify a dedicated \`reviewer\` agent.`,
      evidence: [`${reviewSessions.length} top-level sessions matched read-only review/audit patterns (0 file edits)`],
      targetPath: targetPathFor(scope, "agent", "reviewer"),
      content,
      impactEstimate: `Standardizes ${reviewSessions.length}+ recurring review sessions`,
      source: "heuristic",
      sessionIds: reviewSessions.slice(0, 5).map((s) => s.sessionId),
    })
  }

  const clusters = new Map<string, { label: string; sessions: SessionWorkflowSummary[] }>()
  for (const s of summaries) {
    if (claimed.has(s.sessionId) || s.tokens.length < 2) continue
    const keyTokens = [...s.tokens.slice(0, 2)].sort()
    const key = keyTokens.join("-")
    const bucket = clusters.get(key) ?? { label: keyTokens.join(" "), sessions: [] }
    bucket.sessions.push(s)
    clusters.set(key, bucket)
  }

  const ranked = [...clusters.entries()]
    .filter(([, b]) => b.sessions.length >= 3)
    .sort((a, b) => b[1].sessions.length - a[1].sessions.length || a[0].localeCompare(b[0]))

  for (const [key, bucket] of ranked.slice(0, 2)) {
    const slug = slugify(key)
    const id = `skill-repeat-${slug}`
    const commands = topStrings(bucket.sessions.flatMap((s) => s.commands), 3)
    const content = [
      "---",
      `name: ${slug}`,
      `description: Reusable workflow for recurring "${bucket.label}" tasks (${bucket.sessions.length} sessions observed)`,
      "---",
      "",
      `# ${capitalize(bucket.label)} workflow`,
      "",
      "## When to use",
      `Use this skill when performing a "${bucket.label}" task.`,
      "",
      "## Steps",
      "1. Inspect the relevant files before making edits.",
      "2. Keep changes scoped and consistent with repository conventions.",
      ...(commands.length > 0
        ? [`3. Verify with: ${commands.map((c) => `\`${c}\``).join(", ")}.`]
        : ["3. Run the relevant project checks and tests before finishing."]),
      "",
    ].join("\n")

    proposals.push({
      id,
      kind: "skill",
      scope,
      confidence: "measured",
      title: `Extract a reusable \`${slug}\` skill`,
      summary: `${bucket.sessions.length} sessions repeated a similar "${bucket.label}" workflow; save it as a skill.`,
      evidence: [
        `${bucket.sessions.length} distinct sessions shared normalized intent "${bucket.label}"`,
        ...(commands.length > 0 ? [`Recurring verification commands: ${commands.join(", ")}`] : []),
      ],
      targetPath: targetPathFor(scope, "skill", slug),
      content,
      impactEstimate: `Saves setup prompts across ${bucket.sessions.length}+ recurring sessions`,
      source: "heuristic",
      sessionIds: bucket.sessions.slice(0, 5).map((s) => s.sessionId),
    })
  }

  return proposals
}

// ── Analyzer 6: Model routing & cost optimization ────────────────────────────

const FRONTIER_MODEL_RE = /\b(opus|gpt-5|o1|o3|pro)\b/i

function mineRoutingProposals(stats: Stats, turns: ReadonlyArray<MinedTurn>, scope: ImproveScope): ImproveProposal[] {
  const proposals: ImproveProposal[] = []

  const diffKept = stats.quality.diffKept
  if (diffKept && diffKept.byModel.length >= 2) {
    const costPerTurn = new Map<string, number>()
    for (const row of stats.usage) {
      if (row.turns > 0 && row.cost > 0) costPerTurn.set(`${row.harness}\0${row.model}`, row.cost / row.turns)
    }
    const candidates = diffKept.byModel
      .filter((r) => r.checked >= 3)
      .map((r) => ({ ...r, rate: r.kept / r.checked, costPerTurn: costPerTurn.get(`${r.harness}\0${r.model}`) }))
      .filter((r): r is typeof r & { costPerTurn: number } => r.costPerTurn !== undefined && r.costPerTurn > 0)
      .sort((a, b) => b.costPerTurn - a.costPerTurn)

    if (candidates.length >= 2) {
      const frontier = candidates[0]!
      const cheaper = [...candidates.slice(1)]
        .reverse()
        .find((c) => c.costPerTurn <= frontier.costPerTurn * 0.7 && c.rate >= frontier.rate - 0.05 && c.rate >= 0.6)
      if (cheaper) {
        const savingsPct = Math.round((1 - cheaper.costPerTurn / frontier.costPerTurn) * 100)
        const slug = slugify(cheaper.model || cheaper.harness)
        const id = `routing-cheaper-model-${slug}`
        const content = [
          `<!-- mi-improve:${id} -->`,
          `## Model routing: prefer \`${cheaper.harness}/${cheaper.model}\` for routine implementation`,
          "",
          `- \`${cheaper.harness}/${cheaper.model}\` achieved ${Math.round(cheaper.rate * 100)}% diff-kept at $${cheaper.costPerTurn.toFixed(2)}/turn vs \`${frontier.harness}/${frontier.model}\` at $${frontier.costPerTurn.toFixed(2)}/turn (~${savingsPct}% cheaper).`,
          "- Reserve frontier models for architecture and tricky debugging; route routine edits and tests to the faster tier.",
        ].join("\n")
        proposals.push({
          id,
          kind: "routing",
          scope,
          confidence: "measured",
          title: `Route routine turns to \`${cheaper.model || cheaper.harness}\` (~${savingsPct}% cheaper)`,
          summary: `${cheaper.harness}/${cheaper.model} matched ${frontier.harness}/${frontier.model}'s diff-kept rate at ~${savingsPct}% lower cost per turn.`,
          evidence: [
            `${cheaper.harness}/${cheaper.model}: ${cheaper.kept}/${cheaper.checked} diff-kept at $${cheaper.costPerTurn.toFixed(2)}/turn`,
            `${frontier.harness}/${frontier.model}: ${frontier.kept}/${frontier.checked} diff-kept at $${frontier.costPerTurn.toFixed(2)}/turn`,
          ],
          targetPath: targetPathFor(scope, "agents_md", id),
          content: `${content}\n`,
          impactEstimate: `~${savingsPct}% lower cost on routine implementation turns`,
          source: "heuristic",
        })
      }
    }
  }

  // Heavy frontier spend on zero-edit turns
  const byModel = new Map<string, MinedTurn[]>()
  for (const item of turns) {
    const key = `${item.turn.harness}\0${item.turn.model}`
    const list = byModel.get(key) ?? []
    list.push(item)
    byModel.set(key, list)
  }
  for (const [key, list] of byModel) {
    if (list.length < 4) continue
    const [harness, model] = key.split("\0") as [string, string]
    const totalCost = list.reduce((s, i) => s + i.turn.costUsd, 0)
    const avgCost = totalCost / list.length
    if (!FRONTIER_MODEL_RE.test(model) && avgCost < 0.25) continue
    const readOnly = list.filter((i) => i.turn.editedFiles.length === 0)
    const readOnlyCost = readOnly.reduce((s, i) => s + i.turn.costUsd, 0)
    if (readOnly.length >= 4 && readOnly.length / list.length >= 0.5 && readOnlyCost >= 1) {
      const id = "routing-readonly-scout"
      const content = [
        "---",
        "name: scout",
        "description: Fast read-only codebase explorer to offload zero-edit lookup turns from frontier models",
        "mode: plan",
        "---",
        "",
        "You are a fast, read-only codebase scout. Locate relevant files, symbols, and logs without editing files.",
        "",
      ].join("\n")
      proposals.push({
        id,
        kind: "routing",
        scope,
        confidence: "measured",
        title: `Offload read-only exploration from \`${model || harness}\` to \`scout\``,
        summary: `${readOnly.length} of ${list.length} turns on ${harness}/${model} made 0 file edits ($${readOnlyCost.toFixed(2)}).`,
        evidence: [
          `${readOnly.length}/${list.length} turns on ${harness}/${model} had 0 file edits`,
          `Zero-edit spend: $${readOnlyCost.toFixed(2)} of $${totalCost.toFixed(2)}`,
        ],
        targetPath: targetPathFor(scope, "agent", "scout"),
        content,
        impactEstimate: `Could reduce ~$${(readOnlyCost * 0.6).toFixed(2)} in exploration spend`,
        source: "heuristic",
        sessionIds: [...new Set(readOnly.map((r) => r.session.id))].slice(0, 5),
      })
      break
    }
  }

  return proposals
}

// ── Analyzer 7: Human PR review comment mining via `gh` ──────────────────────

const KNOWN_BOT_ACCOUNTS = new Set([
  "dependabot", "dependabot-preview", "renovate", "codecov", "github-actions", "coderabbitai",
  "copilot", "copilot-pull-request-reviewer", "vercel", "netlify", "sonarcloud", "linear",
  "graphite-app", "greptile-apps", "cursor", "mergify", "snyk-bot", "changeset-bot",
])

export function isBotComment(comment: Pick<PrReviewCommentRecord, "author" | "isBot">): boolean {
  if (comment.isBot) return true
  const login = comment.author.trim().toLowerCase()
  if (!login) return true
  if (login.endsWith("[bot]") || login.endsWith("-bot") || login.endsWith("_bot")) return true
  return KNOWN_BOT_ACCOUNTS.has(login)
}

const PR_THEMES: ReadonlyArray<{ readonly id: string; readonly title: string; readonly pattern: RegExp; readonly rule: string }> = [
  {
    id: "error-handling",
    title: "Handle errors and edge cases explicitly",
    pattern: /\b(error\s+handl|catch|throw|fallback|null|undefined|edge\s+case|guard|unwrap|panic|fail\s+gracefully)\b/i,
    rule: "Handle failure paths, null/undefined values, and boundary inputs explicitly instead of assuming the happy path.",
  },
  {
    id: "tests-missing",
    title: "Include targeted tests for behavior changes",
    pattern: /\b(add\s+(?:a\s+)?test|missing\s+test|unit\s+test|regression\s+test|test\s+coverage|test\s+case)\b/i,
    rule: "Add focused unit or regression tests whenever adding behavior, fixing a bug, or changing edge-case handling.",
  },
  {
    id: "security-validation",
    title: "Validate and sanitize untrusted inputs",
    pattern: /\b(security|sanitiz|escap|validat|inject|xss|csrf|path\s+traversal|permission|secret|token\s+leak|redac)\b/i,
    rule: "Validate inputs at boundaries, prevent path traversal/injection, and never leak secrets, tokens, or PII.",
  },
  {
    id: "naming-types",
    title: "Tighten types and clarify naming",
    pattern: /\b(rename|naming|unclear\s+name|type\s+safe|strict\s+type|avoid\s+any|narrow\s+type)\b/i,
    rule: "Use precise types (avoid loose `any`/casts) and descriptive, domain-accurate names.",
  },
  {
    id: "docs-changelog",
    title: "Keep documentation and comments in sync",
    pattern: /\b(document|docstring|jsdoc|readme|changelog|help\s+text|comment\s+why|update\s+docs)\b/i,
    rule: "Update docs, CLI help text, and 'why' comments whenever public behavior or options change.",
  },
  {
    id: "performance-concurrency",
    title: "Watch async correctness and performance",
    pattern: /\b(race\s+condition|await|promise|memory\s+leak|timeout|n\+1|performance|cache|concurren|cleanup)\b/i,
    rule: "Handle async errors/cancellation cleanly, avoid N+1 loops, and release resources on all paths.",
  },
  {
    id: "formatting-style",
    title: "Keep diffs clean and avoid dead code",
    pattern: /\b(unused|dead\s+code|duplicat|simplify|extract\s+helper|refactor|format|lint)\b/i,
    rule: "Remove unused code, avoid unnecessary duplication, and run the project's formatter/linter before PRs.",
  },
]

const PR_REVIEWS_GRAPHQL = `
query($owner: String!, $name: String!, $limit: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequests(states: MERGED, first: $limit, orderBy: { field: UPDATED_AT, direction: DESC }) {
      nodes {
        number
        title
        url
        reviews(first: 25) {
          nodes {
            body
            author { __typename login }
          }
        }
        reviewThreads(first: 40) {
          nodes {
            isResolved
            path
            comments(first: 10) {
              nodes {
                body
                diffHunk
                author { __typename login }
              }
            }
          }
        }
      }
    }
  }
}`.trim()

function runGh(cwd: string, args: ReadonlyArray<string>): string {
  const proc = Bun.spawnSync(["gh", ...args], { cwd, stdout: "pipe", stderr: "pipe" })
  if (proc.exitCode !== 0) {
    throw new Error(proc.stderr.toString().trim() || `gh exited with status ${proc.exitCode}`)
  }
  return proc.stdout.toString()
}

export async function fetchPrReviewComments(
  directory: string,
  options?: { readonly limit?: number },
): Promise<PrFetchResult> {
  const limit = options?.limit ?? 20
  try {
    const repo = JSON.parse(runGh(directory, ["repo", "view", "--json", "owner,name"])) as {
      owner?: { login?: string }
      name?: string
    }
    const owner = repo.owner?.login
    const name = repo.name
    if (!owner || !name) return { comments: [], note: "Could not resolve GitHub repo via `gh`." }

    const gql = JSON.parse(
      runGh(directory, [
        "api",
        "graphql",
        "-f",
        `query=${PR_REVIEWS_GRAPHQL}`,
        "-F",
        `owner=${owner}`,
        "-F",
        `name=${name}`,
        "-F",
        `limit=${limit}`,
      ]),
    ) as {
      data?: {
        repository?: {
          pullRequests?: {
            nodes?: Array<{
              number?: number
              title?: string
              url?: string
              reviews?: { nodes?: Array<{ body?: string; author?: { __typename?: string; login?: string } | null }> }
              reviewThreads?: {
                nodes?: Array<{
                  isResolved?: boolean
                  path?: string
                  comments?: { nodes?: Array<{ body?: string; diffHunk?: string; author?: { __typename?: string; login?: string } | null }> }
                }>
              }
            }>
          }
        }
      }
    }

    const prs = gql.data?.repository?.pullRequests?.nodes ?? []
    if (prs.length === 0) return { comments: [], note: "No merged pull requests found via `gh`." }
    const comments: PrReviewCommentRecord[] = []
    for (const pr of prs) {
      if (typeof pr.number !== "number") continue
      const prTitle = pr.title ?? ""
      for (const thread of pr.reviewThreads?.nodes ?? []) {
        for (const item of thread.comments?.nodes ?? []) {
          const body = item.body?.trim() ?? ""
          const author = item.author?.login ?? ""
          if (!body || !author) continue
          if (item.author?.__typename === "Bot" || isBotComment({ author })) continue
          comments.push({
            prNumber: pr.number,
            prTitle,
            ...(pr.url ? { prUrl: pr.url } : {}),
            author,
            body,
            ...(thread.path ? { path: thread.path } : {}),
            ...(item.diffHunk ? { diffHunk: item.diffHunk } : {}),
            kind: "inline",
            ...(typeof thread.isResolved === "boolean" ? { isResolved: thread.isResolved } : {}),
            isBot: false,
          })
        }
      }
      for (const review of pr.reviews?.nodes ?? []) {
        const body = review.body?.trim() ?? ""
        const author = review.author?.login ?? ""
        if (!body || !author) continue
        if (review.author?.__typename === "Bot" || isBotComment({ author })) continue
        comments.push({
          prNumber: pr.number,
          prTitle,
          ...(pr.url ? { prUrl: pr.url } : {}),
          author,
          body,
          kind: "review",
          isBot: false,
        })
      }
    }
    return { comments }
  } catch (error) {
    return { comments: [], note: `Skipped PR review mining: ${error instanceof Error ? error.message : String(error)}` }
  }
}

function minePrReviewProposals(comments: ReadonlyArray<PrReviewCommentRecord>, scope: ImproveScope): ImproveProposal[] {
  if (comments.length === 0) return []
  const proposals: ImproveProposal[] = []
  const matched = PR_THEMES.map((theme) => {
    const hits = comments.filter((c) => theme.pattern.test(c.body))
    const prs = [...new Set(hits.map((c) => c.prNumber))].sort((a, b) => a - b)
    return { theme, hits, prs }
  })
    .filter((m) => m.hits.length >= 2)
    .sort((a, b) => b.prs.length - a.prs.length || b.hits.length - a.hits.length)

  for (const { theme, hits, prs } of matched.slice(0, 4)) {
    const id = `pr-review-${theme.id}`
    const prRefs = prs.map((n) => `#${n}`).join(", ")
    const lines = [
      `<!-- mi-improve:${id} -->`,
      `## PR review convention: ${theme.title}`,
      "",
      `- ${theme.rule}`,
      `- Recurring reviewer feedback observed in ${plural(hits.length, "comment")} across PRs ${prRefs}.`,
    ]
    proposals.push({
      id,
      kind: "agents_md",
      scope,
      confidence: prs.length >= 2 ? "measured" : "hypothesis",
      title: `Encode PR review theme: ${theme.title}`,
      summary: `Human reviewers repeatedly flagged ${theme.id.replaceAll("-", " ")} (${hits.length} comments across ${plural(prs.length, "PR")}: ${prRefs}).`,
      evidence: [
        `${plural(hits.length, "human review comment")} across ${plural(prs.length, "merged PR")} (${prRefs})`,
        ...hits.slice(0, 3).map((h) => `"${clipOneLine(h.body, 90)}" (PR #${h.prNumber})`),
      ],
      targetPath: targetPathFor(scope, "agents_md", id),
      content: `${lines.join("\n")}\n`,
      impactEstimate: `Prevents recurring review round-trips on ${theme.id.replaceAll("-", " ")}`,
      source: "heuristic",
    })
  }
  return proposals
}

// ── Analyzer 8: Local setup hygiene (bloated rules, parity gaps, dormant items) ─

export function portablePath(filePath: string, baseDir: string | undefined, homeDir: string, fallback: string): string {
  const resolved = path.resolve(filePath)
  if (baseDir) {
    const resolvedBase = path.resolve(baseDir)
    if (resolved.startsWith(resolvedBase + path.sep)) {
      return path.relative(resolvedBase, resolved).split(path.sep).join("/")
    }
  }
  const resolvedHome = path.resolve(homeDir)
  if (resolved.startsWith(resolvedHome + path.sep)) {
    return `~/${path.relative(resolvedHome, resolved).split(path.sep).join("/")}`
  }
  return fallback
}

function mineSetupHygieneProposals(
  audit: SetupAuditReport,
  scope: ImproveScope,
  baseDir: string | undefined,
  homeDir: string,
): ImproveProposal[] {
  const proposals: ImproveProposal[] = []
  const agentsMdTarget = targetPathFor(scope, "agents_md", "setup-hygiene")

  for (const rule of audit.rules.bloated.slice(0, 2)) {
    const slug = slugify(rule.record.slug || rule.record.name)
    const id = `hygiene-bloated-rule-${slug}`
    const ruleTarget = portablePath(rule.record.filePath, baseDir, homeDir, agentsMdTarget)
    const content = [
      `<!-- mi-improve:${id} -->`,
      `## Rule hygiene: trim or split \`${rule.record.name}\``,
      "",
      `- \`${ruleTarget}\` is ${rule.lines} lines (~${formatTokens(rule.estimatedTokens)} tokens), which bloats every turn's prompt context.`,
      "- Move task-specific procedures into on-demand skills under `~/.agents/skills/` and keep always-loaded rules crisp (< 300 lines, < 2.5k tokens).",
    ].join("\n")

    proposals.push({
      id,
      kind: "agents_md",
      scope,
      confidence: "measured",
      title: `Trim or split bloated rule \`${rule.record.name}\` (${rule.lines} lines, ~${formatTokens(rule.estimatedTokens)} tokens)`,
      summary: `${ruleTarget} has ${rule.lines} lines (~${formatTokens(rule.estimatedTokens)} tokens); split task-specific instructions into on-demand skills.`,
      evidence: [
        `${rule.record.name} (${rule.record.origin}): ${rule.lines} lines (~${formatTokens(rule.estimatedTokens)} tokens)`,
      ],
      targetPath: ruleTarget,
      content: `${content}\n`,
      impactEstimate: `Saves up to ~${formatTokens(Math.round(rule.estimatedTokens * 0.4))} prompt tokens per turn`,
      source: "heuristic",
      autoApply: false,
      actionHint: "skills improve --agent",
    })
  }

  if (audit.parityGaps.length > 0) {
    const id = "hygiene-harness-parity"
    const sample = audit.parityGaps.slice(0, 5)
    const content = [
      `<!-- mi-improve:${id} -->`,
      "## Cross-harness parity: consolidate into `~/.agents/`",
      "",
      "- Keep shared skills, custom agents, and rules in `~/.agents/` so every active harness loads the same setup:",
      ...sample.map(
        (g) => `  - \`${g.slug}\` (${g.kind}) only in ${g.presentHarness} (missing in ${g.missingHarnesses.join(", ")}) -> \`${g.suggestedTarget}\``,
      ),
    ].join("\n")

    const parityCount = audit.parityGaps.length
    proposals.push({
      id,
      kind: "agents_md",
      scope,
      confidence: "measured",
      title: `Consolidate ${plural(parityCount, "harness-only item")} into \`~/.agents/\``,
      summary: `${parityCount} ${parityCount === 1 ? "skill, agent, or rule exists" : "skills, agents, or rules exist"} in only a subset of active harnesses (${audit.activeHarnesses.join(", ")}); move them to canonical \`~/.agents/\` paths.`,
      evidence: sample.map(
        (g) => `${g.slug} (${g.kind}) only in ${g.presentHarness}, missing in ${g.missingHarnesses.join(", ")} -> ${g.suggestedTarget}`,
      ),
      targetPath: agentsMdTarget,
      content: `${content}\n`,
      impactEstimate: `Restores consistent tooling across ${audit.activeHarnesses.length} active harnesses`,
      source: "heuristic",
      autoApply: false,
      actionHint: "skills audit",
    })
  }

  const unusedItems = [
    ...audit.skills.filter((s) => s.status === "unused"),
    ...audit.agents.filter((a) => a.status === "unused"),
  ]
  if (unusedItems.length > 0) {
    const id = "hygiene-prune-dormant"
    const sample = unusedItems.slice(0, 5)
    const unusedLabel = unusedItems.length === 1 ? "1 dormant skill/agent" : `${unusedItems.length} dormant skills/agents`
    const content = [
      `<!-- mi-improve:${id} -->`,
      "## Dormant skills & agents cleanup",
      "",
      `- ${unusedLabel} (~${formatTokens(audit.summary.unusedTokens)} tokens) saw 0 uses in ${audit.period}.`,
      "- Preview safe archival with `skills prune`, or archive to `~/.agents/.archive/` with `skills prune --apply`.",
    ].join("\n")

    proposals.push({
      id,
      kind: "agents_md",
      scope,
      confidence: "measured",
      title: `Archive ${unusedLabel} (~${formatTokens(audit.summary.unusedTokens)} tokens)`,
      summary: `${unusedItems.length} ${unusedItems.length === 1 ? "skill or custom agent" : "skills or custom agents"} had 0 uses in ${audit.period}; run \`skills prune\` to preview archival.`,
      evidence: [
        ...sample.map(
          (u) => `${u.record.slug} (${u.record.kind}, ${u.record.origin}) — 0 uses (~${formatTokens(u.estimatedTokens)} tokens)`,
        ),
        "Preview safely with: skills prune",
      ],
      targetPath: agentsMdTarget,
      content: `${content}\n`,
      impactEstimate: `Reclaims ~${formatTokens(audit.summary.unusedTokens)} tokens of dormant setup context`,
      source: "heuristic",
      autoApply: false,
      actionHint: "skills prune --apply",
    })
  }

  return proposals
}

// ── Stage 2: Synthesis & Investigation Prompts ───────────────────────────────

function formatAuditDossierLines(audit: SetupAuditReport): string[] {
  const s = audit.summary
  const hasFindings =
    s.unusedSkills + s.unusedAgents > 0 ||
    s.bloatedRules > 0 ||
    s.parityGaps > 0 ||
    s.overlaps > 0 ||
    s.securityIssues > 0 ||
    s.brokenSymlinks > 0 ||
    s.driftedCount > 0
  if (!hasFindings) return []

  const lines = [
    "## Local setup audit summary",
    `- Unused: ${s.unusedSkills} skill(s), ${s.unusedAgents} agent(s) (~${formatTokens(s.unusedTokens)} tokens) | Rules: ${s.totalRules} (${s.ruleLines} lines, ${s.bloatedRules} bloated) | Parity gaps: ${s.parityGaps} | Overlaps: ${s.overlaps} | Security: ${s.securityIssues} | Broken symlinks: ${s.brokenSymlinks}${audit.drift ? ` | Drift: ${s.driftedCount}` : ""}`,
  ]
  for (const r of audit.rules.bloated.slice(0, 3)) {
    lines.push(`- Bloated rule: \`${r.record.name}\` (${r.lines} lines, ~${formatTokens(r.estimatedTokens)} tokens)`)
  }
  for (const g of audit.parityGaps.slice(0, 3)) {
    lines.push(`- Parity gap: \`${g.slug}\` (${g.kind}) only in ${g.presentHarness} -> \`${g.suggestedTarget}\``)
  }
  if (audit.drift) {
    for (const d of audit.drift.items.filter((i) => i.status !== "up_to_date").slice(0, 3)) {
      lines.push(
        d.status === "better_fork_available" && d.betterFork
          ? `- Drift: \`${d.slug}\` has lower-friction fork \`${d.betterFork.githubRepo ?? d.betterFork.slug}\` (${Math.round(d.betterFork.steeredRate * 100)}% steer)`
          : `- Drift: \`${d.slug}\` upstream updated (${d.githubRepo ?? d.catalogItemId})`,
      )
    }
  }
  return lines
}

function formatRecommendationsDossierLines(recommendations: ReadonlyArray<PeerRecommendation>): string[] {
  if (recommendations.length === 0) return []
  return [
    `## Peer workflow recommendations (${recommendations.length})`,
    ...recommendations.slice(0, 5).map(
      (r) =>
        `- \`${r.item.slug}\` [${r.item.kind}] (${r.reasonKind}): ${r.reason} — install: \`${formatInstallCommand(r.item)}\``,
    ),
  ]
}

function buildSynthesisPrompt(input: {
  scope: ImproveScope
  baseDir: string
  homeDir: string
  stats: Stats
  sessionCount: number
  turnCount: number
  failedCommands: ReadonlyArray<FailedCommandSummary>
  steeringSamples: ReadonlyArray<SteeringSample>
  workflows: ReadonlyArray<SessionWorkflowSummary>
  prComments: ReadonlyArray<PrReviewCommentRecord>
  baselineProposals: ReadonlyArray<ImproveProposal>
  audit?: SetupAuditReport
  recommendations?: ReadonlyArray<PeerRecommendation>
}): string {
  const existingAgents = readSnippet(
    input.scope === "developer" ? path.join(input.homeDir, ".agents/AGENTS.md") : path.join(input.baseDir, "AGENTS.md"),
    2_500,
  )
  const auditLines = input.audit ? formatAuditDossierLines(input.audit) : []
  const recLines = input.recommendations ? formatRecommendationsDossierLines(input.recommendations) : []
  const sections = [
    "You are an expert agentic-workflow engineer analyzing real coding-agent telemetry.",
    'Return ONLY a JSON object of the form: { "proposals": [ { "id": "...", "kind": "agents_md|skill|agent|permission|routing", "confidence": "measured|hypothesis", "title": "...", "summary": "...", "evidence": ["..."], "targetPath": "...", "content": "...", "impactEstimate": "..." } ] }',
    "Synthesize at most 6 concrete, non-duplicative, repo-specific improvements grounded strictly in the measured evidence below.",
    "",
    `Scope: ${input.scope} | BaseDir: ${input.baseDir} | Sessions: ${input.sessionCount} | Turns: ${input.turnCount}`,
    ...(existingAgents ? ["", "## Existing AGENTS.md", existingAgents] : []),
    ...(auditLines.length ? ["", ...auditLines] : []),
    ...(recLines.length ? ["", ...recLines] : []),
    ...(input.failedCommands.length
      ? [
          "",
          "## Failed commands",
          ...input.failedCommands.slice(0, 6).map((f) => `- ${f.command}: ${f.count} failures across ${f.sessions.size} sessions`),
        ]
      : []),
    ...(input.steeringSamples.length
      ? [
          "",
          "## Steering & undo samples",
          ...input.steeringSamples.slice(0, 10).map((s) => `- [${s.kind}] "${s.prompt}"`),
        ]
      : []),
    ...(input.prComments.length
      ? [
          "",
          "## Human PR review comments",
          ...input.prComments.slice(0, 15).map((c) => `- PR #${c.prNumber} (${c.author}): ${clipOneLine(c.body, 200)}`),
        ]
      : []),
    ...(input.baselineProposals.length
      ? ["", "## Deterministic baseline proposals", JSON.stringify(input.baselineProposals, null, 2)]
      : []),
  ]
  return sections.join("\n")
}

export function parseImproveSynthesisReply(reply: string): ReadonlyArray<Record<string, unknown>> {
  const text = reply.trim()
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text)?.[1]
  const start = text.indexOf("{")
  const end = text.lastIndexOf("}")
  const sliced = start >= 0 && end > start ? text.slice(start, end + 1) : undefined
  for (const candidate of [text, fenced, sliced].filter((s): s is string => Boolean(s?.trim()))) {
    try {
      const parsed = JSON.parse(candidate) as { proposals?: unknown }
      if (parsed && typeof parsed === "object" && Array.isArray(parsed.proposals)) {
        return parsed.proposals.filter(
          (item): item is Record<string, unknown> => Boolean(item) && typeof item === "object" && !Array.isArray(item),
        )
      }
    } catch {}
  }
  throw new Error("Synthesizer reply did not contain a valid { proposals: [...] } JSON object")
}

function validateSynthesizedProposals(
  rawList: ReadonlyArray<Record<string, unknown>>,
  scope: ImproveScope,
  baseDir: string,
  homeDir: string,
): ImproveProposal[] {
  const out: ImproveProposal[] = []
  const seen = new Set<string>()
  for (const item of rawList.slice(0, 8)) {
    const kind =
      typeof item.kind === "string" && VALID_KINDS.includes(item.kind as ImproveProposalKind)
        ? (item.kind as ImproveProposalKind)
        : undefined
    const title = typeof item.title === "string" ? item.title.trim() : ""
    const summary = typeof item.summary === "string" ? item.summary.trim() : ""
    const content = typeof item.content === "string" ? item.content : ""
    if (!kind || !title || !summary || !content.trim()) continue
    const id = slugify(typeof item.id === "string" && item.id.trim() ? item.id : `${kind}-${title}`)
    if (!id || seen.has(id)) continue

    const targetPath = targetPathFor(scope, kind, id)
    try {
      resolveDestination(targetPath, baseDir, homeDir)
    } catch {
      continue
    }

    const confidence: ImproveConfidence =
      typeof item.confidence === "string" && VALID_CONFIDENCES.includes(item.confidence as ImproveConfidence)
        ? (item.confidence as ImproveConfidence)
        : "measured"
    const evidence = Array.isArray(item.evidence)
      ? item.evidence.filter((e): e is string => typeof e === "string" && Boolean(e.trim()))
      : [summary]

    seen.add(id)
    out.push({
      id,
      kind,
      scope,
      confidence,
      title,
      summary,
      evidence: evidence.length ? evidence : [summary],
      targetPath,
      content: content.endsWith("\n") ? content : `${content}\n`,
      ...(typeof item.impactEstimate === "string" && item.impactEstimate.trim() ? { impactEstimate: item.impactEstimate.trim() } : {}),
      source: "synthesized",
    })
  }
  return out
}

export interface ImproveInvestigationOptions {
  readonly scope?: ImproveScope
  readonly directory?: string
  readonly audit?: SetupAuditReport | null
  readonly recommendations?: ReadonlyArray<PeerRecommendation>
}

export function buildInvestigationPrompt(report: ImproveReport, options: ImproveInvestigationOptions = {}): string {
  const scope = options.scope ?? "project"
  const auditLines = options.audit ? formatAuditDossierLines(options.audit) : []
  const recLines = options.recommendations ? formatRecommendationsDossierLines(options.recommendations) : []
  const lines = [
    `Investigate the measured cross-harness workflow friction below and propose or apply clean, high-signal improvements (${scope} scope).`,
    "",
    "## Mined telemetry summary",
    `- Sessions analyzed: ${report.sessionsAnalyzed} | Turns analyzed: ${report.turnsAnalyzed} | Steering/undo signals: ${report.steeringTurnsAnalyzed}${report.prCommentsAnalyzed ? ` | Human PR review comments: ${report.prCommentsAnalyzed}` : ""}`,
    ...(options.directory ? [`- Target directory: \`${options.directory}\``] : []),
    ...(auditLines.length ? ["", ...auditLines] : []),
    ...(recLines.length ? ["", ...recLines] : []),
    "",
  ]
  if (report.proposals.length > 0) {
    lines.push(`## Deterministic findings (${report.proposals.length})`)
    for (const p of report.proposals) {
      lines.push(
        "",
        `### [${p.kind}] ${p.title} (\`${p.id}\`)`,
        `- Target: \`${p.targetPath}\` | Confidence: ${p.confidence}${p.impactEstimate ? ` | Impact: ${p.impactEstimate}` : ""}`,
        `- Summary: ${p.summary}`,
        "- Evidence:",
        ...p.evidence.map((e) => `  - ${e}`),
      )
    }
  } else {
    lines.push("No threshold-crossing heuristic proposals fired automatically. Review existing AGENTS.md, skills, and project scripts for quick wins.")
  }
  return lines.join("\n")
}

// ── Idempotent applying & duplicate filtering ────────────────────────────────

function isAppendableMarkdownProposal(proposal: ImproveProposal, dest: string, existed: boolean): boolean {
  if (proposal.kind === "agents_md" || path.basename(dest).toUpperCase() === "AGENTS.MD") return true
  return existed && dest.toLowerCase().endsWith(".md") && proposal.content.includes(`<!-- mi-improve:${proposal.id} -->`)
}

function resolveDestination(targetPath: string, baseDir: string, homeDir: string): string {
  if (targetPath.startsWith("~/")) return path.resolve(homeDir, targetPath.slice(2))
  const resolvedBase = path.resolve(baseDir)
  const resolvedDest = path.resolve(resolvedBase, targetPath)
  if (resolvedDest !== resolvedBase && !resolvedDest.startsWith(resolvedBase + path.sep)) {
    throw new Error(`Proposal target path escapes base directory: ${targetPath}`)
  }
  return resolvedDest
}

export function isProposalAlreadyApplied(proposal: ImproveProposal, baseDir?: string, homeDir = os.homedir()): boolean {
  if (!baseDir && !proposal.targetPath.startsWith("~/")) return false
  let dest: string
  try {
    dest = resolveDestination(proposal.targetPath, baseDir ?? process.cwd(), homeDir)
  } catch {
    return false
  }
  if (!existsSync(dest)) return false
  try {
    const existing = readFileSync(dest, "utf8")
    if (isAppendableMarkdownProposal(proposal, dest, true)) {
      const marker = `<!-- mi-improve:${proposal.id} -->`
      return existing.includes(marker) || existing.includes(proposal.content.trim())
    }
    const next = proposal.content.endsWith("\n") ? proposal.content : `${proposal.content}\n`
    return existing === next
  } catch {
    return false
  }
}

function filterAppliedProposals(
  proposals: ReadonlyArray<ImproveProposal>,
  baseDir: string | undefined,
  homeDir: string,
  includeApplied?: boolean,
): { proposals: ImproveProposal[]; skipped: number } {
  if (includeApplied) return { proposals: [...proposals], skipped: 0 }
  const remaining: ImproveProposal[] = []
  let skipped = 0
  for (const p of proposals) {
    if (isProposalAlreadyApplied(p, baseDir, homeDir)) skipped++
    else remaining.push(p)
  }
  return { proposals: remaining, skipped }
}

export function applyImproveProposal(
  proposal: ImproveProposal,
  baseDir: string,
  options: { readonly homeDir?: string } = {},
): ApplyProposalResult {
  const homeDir = options.homeDir ?? os.homedir()
  const dest = resolveDestination(proposal.targetPath, baseDir, homeDir)
  mkdirSync(path.dirname(dest), { recursive: true })
  const existed = existsSync(dest)

  if (proposal.kind === "permission") {
    const incoming = JSON.parse(proposal.content) as Record<string, unknown>
    let current: Record<string, unknown> = {}
    if (existed) {
      try {
        current = JSON.parse(readFileSync(dest, "utf8")) as Record<string, unknown>
      } catch {}
    }
    const merged = deepMergePermissions(current, incoming)
    const nextStr = `${JSON.stringify(merged, null, 2)}\n`
    if (existed && readFileSync(dest, "utf8") === nextStr) return { path: dest, action: "unchanged" }
    writeFileSync(dest, nextStr, "utf8")
    return { path: dest, action: existed ? "updated" : "created" }
  }

  if (isAppendableMarkdownProposal(proposal, dest, existed)) {
    const marker = `<!-- mi-improve:${proposal.id} -->`
    const snippet = proposal.content.includes(marker) ? proposal.content.trim() : `${marker}\n${proposal.content.trim()}`
    const existing = existed ? readFileSync(dest, "utf8") : ""
    if (existing.includes(marker) || existing.includes(snippet)) return { path: dest, action: "unchanged" }
    const next = existing.trim().length > 0 ? `${existing.trimEnd()}\n\n${snippet}\n` : `${snippet}\n`
    writeFileSync(dest, next, "utf8")
    return { path: dest, action: existed ? "updated" : "created" }
  }

  const next = proposal.content.endsWith("\n") ? proposal.content : `${proposal.content}\n`
  if (existed && readFileSync(dest, "utf8") === next) return { path: dest, action: "unchanged" }
  writeFileSync(dest, next, "utf8")
  return { path: dest, action: existed ? "updated" : "created" }
}

function deepMergePermissions(base: Record<string, unknown>, incoming: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base }
  for (const [k, v] of Object.entries(incoming)) {
    const prev = out[k]
    if (prev && typeof prev === "object" && !Array.isArray(prev) && v && typeof v === "object" && !Array.isArray(v)) {
      out[k] = { ...(prev as Record<string, unknown>), ...(v as Record<string, unknown>) }
    } else {
      out[k] = v
    }
  }
  return out
}

// ── Formatting ───────────────────────────────────────────────────────────────

export interface FormatImproveOptions {
  readonly color?: boolean
}

export function formatImproveReport(
  report: ImproveReport,
  format: ImproveFormat = "text",
  options: FormatImproveOptions = {},
): string {
  const md = format === "md"
  const c = !md && Boolean(options.color)
  const paint = (code: string, text: string) => (c ? `\x1b[${code}m${text}\x1b[0m` : text)
  const bold = (t: string) => paint("1", t)
  const dim = (t: string) => paint("2", t)
  const cyan = (t: string) => paint("36", t)
  const green = (t: string) => paint("32", t)
  const yellow = (t: string) => paint("33", t)
  const blue = (t: string) => paint("38;2;92;158;255", t)

  const paintKind = (kind: ImproveProposalKind) => {
    const tag = `[${kind}]`
    if (!c) return tag
    if (kind === "routing") return cyan(tag)
    if (kind === "skill" || kind === "agent") return blue(tag)
    if (kind === "permission") return yellow(tag)
    return green(tag)
  }

  const out: string[] = []
  const period = report.since === undefined ? "all time" : `last ${Math.round((report.until - report.since) / DAY)} days`
  out.push(
    md
      ? `# skills improve: ${period}`
      : `${bold("skills improve:")} ${period}${report.directory ? dim(` in ${report.directory}`) : ""}`,
  )
  out.push(
    dim(
      `Analyzed ${plural(report.sessionsAnalyzed, "session")} (${plural(report.turnsAnalyzed, "turn")}), ${report.steeringTurnsAnalyzed} steering/undo signal(s)${report.prCommentsAnalyzed ? `, ${report.prCommentsAnalyzed} human PR comment(s)` : ""}. Mode: ${report.mode}${report.synthesizedBy ? ` (${report.synthesizedBy.harness}${report.synthesizedBy.model ? `/${report.synthesizedBy.model}` : ""})` : ""}.`,
    ),
  )
  if (report.synthesisNote) out.push(`Note: ${report.synthesisNote}`)
  if (report.prSourceNote) out.push(`PRs: ${report.prSourceNote}`)
  if (report.skippedApplied) out.push(dim(`Skipped ${plural(report.skippedApplied, "already-applied proposal")}.`))

  if (report.proposals.length === 0) {
    out.push("", dim("No threshold-crossing improvement proposals in this window."))
    return `${out.join("\n")}\n`
  }

  let hasAutoApplicable = false
  for (const p of report.proposals) {
    const advisory = p.autoApply === false
    if (!advisory) hasAutoApplicable = true
    out.push("")
    if (md) {
      out.push(`## [${p.kind}] ${p.title}${advisory ? " (advisory)" : ""}`)
    } else {
      const advTag = advisory ? ` ${yellow("[advisory]")}` : ""
      out.push(`${paintKind(p.kind)} ${bold(p.title)}${advTag}  ${dim(`(${p.id})`)}`)
    }
    const impactPart = p.impactEstimate ? ` ${dim("·")} ${green(p.impactEstimate)}` : ""
    out.push(`  ${dim(`Target: ${p.targetPath} · Confidence: ${p.confidence}`)}${impactPart}`)
    out.push(`  ${p.summary}`)
    for (const e of p.evidence) out.push(`  ${dim("-")} ${e}`)
    if (advisory && p.actionHint) {
      out.push(`  ${dim("Run:")} ${md ? `\`${p.actionHint}\`` : cyan(p.actionHint)}`)
    }
  }

  if (hasAutoApplicable) {
    out.push(
      "",
      `${dim("Apply one proposal:")} ${cyan("skills improve --apply <id>")}  ${dim("(or --apply all)")}`,
    )
  }
  return `${out.join("\n")}\n`
}

// ── Helpers ──────────────────────────────────────────────────────────────────

function targetPathFor(scope: ImproveScope, kind: ImproveProposalKind, slug: string): string {
  const clean = slugify(slug) || "item"
  if (scope === "developer") {
    switch (kind) {
      case "agents_md":
      case "routing":
        return "~/.agents/AGENTS.md"
      case "permission":
        return "~/.config/mi/permissions.local.json"
      case "skill":
        return `~/.agents/skills/${clean}/SKILL.md`
      case "agent":
        return `~/.config/mi/agents/${clean}.md`
    }
  }
  switch (kind) {
    case "agents_md":
    case "routing":
      return "AGENTS.md"
    case "permission":
      return ".mi/permissions.json"
    case "skill":
      return `.agents/skills/${clean}/SKILL.md`
    case "agent":
      return `.mi/agents/${clean}.md`
  }
}

function dedupeProposals(proposals: ReadonlyArray<ImproveProposal>): ImproveProposal[] {
  const seen = new Set<string>()
  const out: ImproveProposal[] = []
  for (const p of proposals) {
    if (seen.has(p.id)) continue
    seen.add(p.id)
    out.push(p)
  }
  return out
}

function inferPeriodMs(turns: ReadonlyArray<MinedTurn>, until: number): number {
  if (turns.length === 0) return MONTH_MS
  let earliest = until
  for (const item of turns) if (item.turn.startedAt < earliest) earliest = item.turn.startedAt
  return Math.max(DAY, until - earliest)
}

function inferMostCommonDirectory(turns: ReadonlyArray<MinedTurn>): string | undefined {
  const counts = new Map<string, number>()
  for (const { session } of turns) {
    const dir = session.project ?? session.directory
    if (!dir) continue
    counts.set(dir, (counts.get(dir) ?? 0) + 1)
  }
  let best: string | undefined
  let bestCount = 0
  for (const [dir, count] of counts) {
    if (count > bestCount) {
      best = dir
      bestCount = count
    }
  }
  return best
}

function topStrings(values: ReadonlyArray<string>, limit: number): string[] {
  const counts = new Map<string, number>()
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1)
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([k]) => k)
}

function readSnippet(filePath: string, maxChars: number): string | undefined {
  if (!existsSync(filePath)) return undefined
  try {
    return readFileSync(filePath, "utf8").trim().slice(0, maxChars)
  } catch {
    return undefined
  }
}

function clipOneLine(text: string, max: number): string {
  const line = text.replace(/\s+/g, " ").trim()
  return line.length > max ? `${line.slice(0, max - 1)}…` : line
}

function capitalize(value: string): string {
  return value ? value[0]!.toUpperCase() + value.slice(1) : value
}

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? "" : "s"}`
}
