// Standalone, harness-agnostic analytics engine (`mi-share stats`).
// Works purely from native harness logs (Claude Code, Codex, OpenCode, Antigravity, Pi, Cursor, Copilot)
// and unlocks extra signals (undos, snapshots, permission waits, cross-harness switches) when `mi.db` is present.
import { existsSync } from "node:fs"
import path from "node:path"
import {
  duration,
  formatMoney,
  formatTokens,
  normalizeCommand,
  sanitizeCommandPrefix,
  unwrapShellCommand,
} from "@mi-share/shared"
import { collectAllHarnesses } from "./collectors/index"
import type {
  CollectOptions,
  CollectorDataset,
  CollectorSourceSummary,
  NormalizedLostTurn,
  NormalizedSession,
  NormalizedTurn,
} from "./model"

export type StatsGitRunner = (cwd: string, args: ReadonlyArray<string>) => string | undefined

export interface StatsOptions extends CollectOptions {
  readonly now?: number
  /** Exclusive upper-bound epoch ms for bounded historical slices (e.g. weekly backfill). */
  readonly until?: number
  /** Check whether file-changing turns still survive in their git repositories (default true). */
  readonly checkDiffKept?: boolean
  readonly gitRunner?: StatsGitRunner
  /** Optional progress callback invoked while checking git diff-kept status across repos. */
  readonly onDiffKeptProgress?: (completedRepos: number, totalRepos: number) => void
}

export interface Counted {
  readonly key: string
  readonly count: number
  readonly sessions: number
}

export interface ToolStat {
  readonly name: string
  readonly calls: number
  readonly errors: number
  readonly ms: number
  readonly timed: number
  readonly sessions: number
}

export interface McpServerStat {
  readonly server: string
  readonly calls: number
  readonly errors: number
  readonly ms: number
  readonly tools: number
  readonly sessions: number
}

export interface BashCommandStat {
  readonly prefix: string
  readonly calls: number
  readonly errors: number
  readonly sessions: number
}

export interface SkillHarnessStat {
  readonly harness: string
  readonly invocations: number
  readonly steered: number
  readonly undone: number
}

export interface SkillStat {
  readonly name: string
  readonly uses: number
  readonly sessions: number
  readonly harnesses: ReadonlyArray<string>
  readonly steered?: number
  readonly undone?: number
  readonly byHarness?: ReadonlyArray<SkillHarnessStat>
}

export interface AgentModeStat {
  readonly name: string
  readonly sessions: number
  readonly turns: number
  readonly ms: number
  readonly cost: number
}

export interface SubagentRoleStat {
  readonly name: string
  readonly runs: number
  readonly succeeded: number
  readonly failed: number
  readonly turns: number
  readonly ms: number
  readonly cost: number
  readonly harnesses: ReadonlyArray<string>
}

export interface ProjectStat {
  readonly directory: string
  readonly name: string
  readonly sessions: number
  readonly turns: number
  readonly agentMs: number
  readonly cost: number
}

export interface CacheHarnessStat {
  readonly harness: string
  readonly turns: number
  readonly hitRate: number
  readonly readTokens: number
  readonly writeTokens: number
  readonly uncachedTokens: number
  readonly estimated: boolean
}

export interface CacheModelStat extends CacheHarnessStat {
  readonly model: string
}

export interface Stats {
  readonly since?: number
  readonly until: number
  readonly directory?: string
  readonly hasMiEnrichment: boolean
  readonly collectorSources: ReadonlyArray<CollectorSourceSummary>
  readonly sessions: number
  readonly turns: number
  readonly agentMs: number
  readonly usage: ReadonlyArray<{
    readonly harness: string
    readonly model: string
    readonly turns: number
    readonly input: number
    readonly output: number
    readonly cost: number
    readonly estimated: boolean
    readonly cacheHitRate?: number
  }>
  readonly switches: ReadonlyArray<{
    readonly from: string
    readonly to: string
    readonly by: "agent" | "you"
    readonly count: number
  }>
  readonly tools: {
    readonly total: number
    readonly errors: number
    readonly totalMs: number
    readonly avgPerTurn: number
    readonly byTool: ReadonlyArray<ToolStat>
    readonly mcpServers: ReadonlyArray<McpServerStat>
    readonly topBash: ReadonlyArray<BashCommandStat>
  }
  readonly skills: {
    readonly total: number
    readonly unique: number
    readonly bySkill: ReadonlyArray<SkillStat>
  }
  readonly agents: {
    readonly modes: ReadonlyArray<AgentModeStat>
    readonly subagents: ReadonlyArray<SubagentRoleStat>
  }
  readonly projects: ReadonlyArray<ProjectStat>
  readonly activity: {
    readonly activeDays: number
    readonly totalDays: number
    readonly currentStreakDays: number
    readonly longestStreakDays: number
    readonly busiestDay?: { readonly date: string; readonly turns: number }
    readonly peakHour?: { readonly hour: number; readonly turns: number }
    readonly byWeekday: ReadonlyArray<number>
    readonly byHour: ReadonlyArray<number>
    readonly recentDays: ReadonlyArray<{ readonly date: string; readonly turns: number }>
  }
  readonly efficiency: {
    readonly avgTurnMs: number
    readonly avgToolsPerTurn: number
    readonly cacheHitRate?: number
    readonly cacheReadTokens: number
    readonly cacheWriteTokens: number
    readonly uncachedInputTokens: number
    readonly cacheByHarness?: ReadonlyArray<CacheHarnessStat>
    readonly cacheByModel?: ReadonlyArray<CacheModelStat>
    readonly reasoningTokens: number
    readonly editedFiles: ReadonlyArray<Counted>
  }
  readonly quality: {
    readonly undone?: number
    readonly undoBase?: number
    readonly undoneByModel?: ReadonlyArray<{ readonly harness: string; readonly model: string; readonly undone: number }>
    readonly steered: number
    readonly turnsPerSession: number
    readonly changedFiles: number
    readonly diffKept?: {
      readonly kept: number
      readonly checked: number
      readonly byModel: ReadonlyArray<{
        readonly harness: string
        readonly model: string
        readonly kept: number
        readonly checked: number
      }>
    }
  }
  readonly time: {
    readonly prompts: number
    readonly promptWaitMs: number
    readonly promptsTimed: number
    readonly questions: number
    readonly questionWaitMs: number
    readonly interrupted: { readonly turns: number; readonly ms: number }
    readonly failed: { readonly turns: number; readonly ms: number }
    readonly looping: number
  }
  readonly friction: {
    readonly denied: ReadonlyArray<Counted>
    readonly approved: ReadonlyArray<Counted & { readonly asked: number }>
    readonly failedCommands: ReadonlyArray<Counted>
    readonly rereadFiles: ReadonlyArray<Counted>
  }
  readonly subagents: {
    readonly total: number
    readonly crossHarness: number
    readonly targets: ReadonlyArray<{ readonly harness: string; readonly model: string; readonly count: number; readonly failed: number }>
    readonly byAgent?: ReadonlyArray<{ readonly name: string; readonly harness: string; readonly model: string; readonly runs: number; readonly succeeded: number }>
  }
  readonly insights: ReadonlyArray<string>
}

const TOP = 5
const LOOP_RUN = 3
const DAY = 86_400_000
const NO_COST_HARNESSES = new Set(["codex", "antigravity", "muse", "copilot", "cursor"])

const STEERING_RE =
  /(?:^\s*(?:no[,!.\s]|nope\b|wait[,!.\s]|stop\b|actually[,!.\s]|wrong\b)|\b(?:don'?t|do not|never|always)\s+(?:use|edit|touch|run|add|change|modify|write|delete|remove|commit|push|create)\b|\b(?:use\s+\S+\s+instead|instead\s+of|not\s+like\s+that|you\s+broke|still\s+(?:fail|broken|error)|why\s+did\s+you|forgot\s+to|should\s+have)\b)/i

/** Collects all installed harnesses and computes standalone cross-harness stats. */
export function readStats(options: StatsOptions = {}): Stats {
  const dataset = collectAllHarnesses(options)
  return computeStats(dataset, options)
}

export function computeStats(dataset: CollectorDataset, options: StatsOptions = {}): Stats {
  const now = options.now ?? Date.now()
  const since = options.since ?? 0
  const until = options.until ?? Infinity

  const sessionById = new Map(dataset.sessions.map((s) => [s.id, s]))
  const turns: Array<{ readonly session: NormalizedSession; readonly turn: NormalizedTurn }> = []
  for (const session of dataset.sessions) {
    if (session.utility) continue
    for (const turn of session.turns) {
      if (turn.startedAt >= since && turn.startedAt < until) turns.push({ session, turn })
    }
  }
  const lost = dataset.lostTurns.filter((t) => t.startedAt >= since && t.startedAt < until)

  // Usage by harness + model
  const usageMap = new Map<
    string,
    { harness: string; model: string; turns: number; input: number; output: number; cost: number; estimated: boolean }
  >()
  const addUsage = (
    harness: string,
    model: string,
    item: { cost: number; input: number; output: number; estimated: boolean },
  ) => {
    const key = `${harness}\0${model}`
    const row = usageMap.get(key) ?? { harness, model, turns: 0, input: 0, output: 0, cost: 0, estimated: false }
    row.turns++
    row.input += item.input
    row.output += item.output
    row.cost += item.cost
    row.estimated ||= item.estimated
    usageMap.set(key, row)
  }
  for (const { turn } of turns) {
    addUsage(turn.harness, turn.model, {
      cost: turn.costUsd,
      input: turn.tokens.input,
      output: turn.tokens.output,
      estimated: turn.costEstimated,
    })
  }
  for (const item of lost) {
    addUsage(item.harness, item.model, {
      cost: item.costUsd,
      input: item.tokens.input,
      output: item.tokens.output,
      estimated: false,
    })
  }

  const turnsBySession = new Map<string, Array<{ session: NormalizedSession; turn: NormalizedTurn }>>()
  for (const item of turns) {
    const list = turnsBySession.get(item.session.id) ?? []
    list.push(item)
    turnsBySession.set(item.session.id, list)
  }

  // Cross-harness switches inside a single session
  const switchesMap = new Map<string, { from: string; to: string; by: "agent" | "you"; count: number }>()
  for (const list of turnsBySession.values()) {
    for (let i = 1; i < list.length; i++) {
      const before = list[i - 1]!.turn
      const after = list[i]!.turn
      if (before.harness === after.harness) continue
      const by = before.tools.some((t) => t.name.includes("switch_harness") && t.status === "completed") ? "agent" : "you"
      const key = `${before.harness}\0${after.harness}\0${by}`
      const row = switchesMap.get(key) ?? { from: before.harness, to: after.harness, by, count: 0 }
      row.count++
      switchesMap.set(key, row)
    }
  }

  // Steering count (local prompt analysis; never uploaded as text)
  // Also tracks which prior turn triggered a steering correction so per-skill steering rates can be computed.
  let steered = 0
  const steeredTurnRefs = new Set<NormalizedTurn>()
  for (const list of turnsBySession.values()) {
    const ordered = [...list].sort((a, b) => a.turn.startedAt - b.turn.startedAt)
    for (let i = 1; i < ordered.length; i++) {
      const prompt = ordered[i]!.turn.promptText?.trim()
      if (prompt && STEERING_RE.test(prompt)) {
        steered++
        steeredTurnRefs.add(ordered[i - 1]!.turn)
      }
    }
  }

  // Undo metrics (when mi.db events are present)
  const undoEvents = dataset.undoEvents.filter((ev) => ev.time >= since && ev.time < until)
  const undoneSessions = new Set(undoEvents.filter((ev) => ev.turns > 0).map((ev) => ev.sessionId))
  const undoRecordingSince = dataset.undoRecordingSince
  const undoFrom = Math.max(since, undoRecordingSince ?? Infinity)
  const undone = undoRecordingSince === undefined ? undefined : undoEvents.reduce((sum, ev) => sum + ev.turns, 0)
  const undoBase =
    undoRecordingSince === undefined
      ? undefined
      : turns.filter((t) => t.turn.startedAt >= undoFrom).length + lost.filter((t) => t.startedAt >= undoFrom).length

  const undoneByModelMap = new Map<string, { harness: string; model: string; undone: number }>()
  for (const ev of undoEvents) {
    if (ev.turns <= 0) continue
    const model = ev.model ?? sessionById.get(ev.sessionId)?.model ?? ""
    const key = `${ev.harness}\0${model}`
    const row = undoneByModelMap.get(key) ?? { harness: ev.harness, model, undone: 0 }
    row.undone += ev.turns
    undoneByModelMap.set(key, row)
  }
  const undoneByModel = undoneByModelMap.size ? [...undoneByModelMap.values()] : undefined

  const topLevel = [...turnsBySession.values()].filter((list) => !list[0]!.session.isSubagent && !list[0]!.session.parentId)
  const changedFiles = turns.filter((item) => item.turn.editedFiles.length > 0).length
  const diffKept =
    options.checkDiffKept === false
      ? undefined
      : computeDiffKept(turnsBySession, options.gitRunner ?? defaultGitRunner, options.onDiffKeptProgress)

  // Discover explicit MCP servers first
  const knownMcpServers = new Set<string>()
  for (const { turn } of turns) {
    for (const tool of turn.tools) {
      const explicit = parseExplicitMcp(tool.name)
      if (explicit) knownMcpServers.add(explicit.server)
    }
  }
  const sortedMcpServers = [...knownMcpServers].sort((a, b) => b.length - a.length)

  // Tool, skill, permission, friction & timing tallies
  let prompts = 0
  let promptWaitMs = 0
  let promptsTimed = 0
  let questions = 0
  let questionWaitMs = 0
  let looping = 0
  let totalToolCalls = 0
  let totalToolErrors = 0
  let totalToolMs = 0

  const denied = new Tally()
  const asked = new Tally()
  const approved = new Tally()
  const failedCommands = new Tally()
  const reads = new Tally()
  const editedFiles = new Tally()
  const toolStats = new Map<string, { name: string; calls: number; errors: number; ms: number; timed: number; sessions: Set<string> }>()
  const mcpServerStats = new Map<string, { server: string; calls: number; errors: number; ms: number; tools: Set<string>; sessions: Set<string> }>()
  const bashPrefixStats = new Map<string, { prefix: string; calls: number; errors: number; sessions: Set<string> }>()
  const skillStats = new Map<
    string,
    {
      name: string
      uses: number
      sessions: Set<string>
      harnesses: Set<string>
      steered: number
      undone: number
      byHarness: Map<string, { harness: string; invocations: number; steered: number; undone: number }>
    }
  >()

  for (const { session, turn } of turns) {
    const directory = session.directory
    let run = 0
    let prevName: string | undefined
    let prevSig: string | undefined
    let loops = false
    const turnSkills = new Set<string>()
    const turnWasSteered = steeredTurnRefs.has(turn)
    const sessionWasUndone = undoneSessions.has(session.id)

    const recordSkill = (skillName: string) => {
      const cleaned = skillName.trim().replace(/^\/+/, "")
      if (!cleaned || cleaned === "*" || turnSkills.has(cleaned)) return
      turnSkills.add(cleaned)
      const row = skillStats.get(cleaned) ?? {
        name: cleaned,
        uses: 0,
        sessions: new Set<string>(),
        harnesses: new Set<string>(),
        steered: 0,
        undone: 0,
        byHarness: new Map<string, { harness: string; invocations: number; steered: number; undone: number }>(),
      }
      row.uses++
      const isNewSessionForSkill = !row.sessions.has(session.id)
      row.sessions.add(session.id)
      row.harnesses.add(turn.harness)
      if (turnWasSteered) row.steered++
      if (sessionWasUndone && isNewSessionForSkill) row.undone++
      const hRow = row.byHarness.get(turn.harness) ?? {
        harness: turn.harness,
        invocations: 0,
        steered: 0,
        undone: 0,
      }
      hRow.invocations++
      if (turnWasSteered) hRow.steered++
      if (sessionWasUndone && isNewSessionForSkill) hRow.undone++
      row.byHarness.set(turn.harness, hRow)
      skillStats.set(cleaned, row)
    }

    for (const tool of turn.tools) {
      const info = classifyTool(tool.name, sortedMcpServers)
      const isError = tool.status === "error"
      const rawMs = tool.completedAt && tool.createdAt && tool.completedAt > tool.createdAt ? tool.completedAt - tool.createdAt : 0
      const execMs = info.canonical === "question" || info.canonical === "todowrite" ? 0 : rawMs

      totalToolCalls++
      if (isError) totalToolErrors++
      totalToolMs += execMs

      const tRow = toolStats.get(info.display) ?? { name: info.display, calls: 0, errors: 0, ms: 0, timed: 0, sessions: new Set<string>() }
      tRow.calls++
      if (isError) tRow.errors++
      if (execMs > 0) {
        tRow.ms += execMs
        tRow.timed++
      }
      tRow.sessions.add(session.id)
      toolStats.set(info.display, tRow)

      if (info.mcpServer && info.mcpTool) {
        const sRow = mcpServerStats.get(info.mcpServer) ?? {
          server: info.mcpServer,
          calls: 0,
          errors: 0,
          ms: 0,
          tools: new Set<string>(),
          sessions: new Set<string>(),
        }
        sRow.calls++
        if (isError) sRow.errors++
        sRow.ms += execMs
        sRow.tools.add(info.mcpTool)
        sRow.sessions.add(session.id)
        mcpServerStats.set(info.mcpServer, sRow)
      }

      const sig = `${tool.name}\0${JSON.stringify(tool.input)}`
      if (tool.name === prevName && sig === prevSig) {
        run++
      } else {
        run = 1
        prevName = tool.name
        prevSig = sig
      }
      if (run >= LOOP_RUN) loops = true

      const label = toolLabel(info.canonical, tool.name, tool.input, directory)
      if (tool.permission?.effect === "deny" || (tool.status === "error" && tool.errorType === "permission")) {
        denied.add(label, session.id)
      }
      if (tool.permission && !tool.permission.rule) {
        prompts++
        asked.add(label, session.id)
        if (tool.permission.effect === "allow") approved.add(label, session.id)
        if (typeof tool.permission.waitedMs === "number") {
          promptsTimed++
          promptWaitMs += tool.permission.waitedMs
        }
      }
      if (info.canonical === "question" && tool.completedAt && tool.createdAt) {
        questions++
        questionWaitMs += Math.max(0, tool.completedAt - tool.createdAt)
      }
      if (info.canonical === "skill") {
        const skillName = extractSkillFromInput(tool.input)
        if (skillName) recordSkill(skillName)
      }
      if (info.canonical === "bash") {
        const cmdRaw = tool.input.command ?? tool.input.CommandLine ?? tool.input.cmd
        if (typeof cmdRaw === "string" && cmdRaw.trim()) {
          const normalized = normalizeCommand(cmdRaw)
          const prefix = sanitizeCommandPrefix(unwrapShellCommand(normalized))
          const nonPermError = tool.status === "error" && tool.errorType !== "permission"
          if (prefix && prefix !== "other") {
            const bRow = bashPrefixStats.get(prefix) ?? { prefix, calls: 0, errors: 0, sessions: new Set<string>() }
            bRow.calls++
            if (nonPermError) bRow.errors++
            bRow.sessions.add(session.id)
            bashPrefixStats.set(prefix, bRow)
          }
          if (nonPermError && normalized) {
            failedCommands.add(normalized, session.id)
          }
        }
      }
      if (info.canonical === "read") {
        const file = extractFilePath(tool.input)
        if (file) {
          const skillFromPath = extractSkillFromPath(file)
          if (skillFromPath) recordSkill(skillFromPath)
          else reads.add(relative(file, directory), session.id)
        }
      }
    }

    for (const file of turn.editedFiles) {
      editedFiles.add(relative(file, directory), session.id)
    }
    if (loops) looping++
  }

  const span = (outcome: "interrupted" | "failed") => {
    const list = turns.filter((item) => item.turn.outcome === outcome)
    return {
      turns: list.length,
      ms: list.reduce((sum, item) => sum + Math.max(0, item.turn.endedAt - item.turn.startedAt), 0),
    }
  }

  // Primary modes / agents
  const modeMap = new Map<string, { name: string; sessions: Set<string>; turns: number; ms: number; cost: number }>()
  for (const list of topLevel) {
    for (const { session, turn } of list) {
      const name = turn.agent || session.customAgent || session.agent || "build"
      const row = modeMap.get(name) ?? { name, sessions: new Set<string>(), turns: 0, ms: 0, cost: 0 }
      row.sessions.add(session.id)
      row.turns++
      row.ms += Math.max(0, turn.endedAt - turn.startedAt)
      row.cost += turn.costUsd
      modeMap.set(name, row)
    }
  }

  // Subagents
  const targets = new Map<string, { harness: string; model: string; count: number; failed: number }>()
  const byAgent = new Map<string, { name: string; harness: string; model: string; runs: number; succeeded: number }>()
  const roleMap = new Map<
    string,
    { name: string; runs: number; succeeded: number; failed: number; turns: number; ms: number; cost: number; harnesses: Set<string> }
  >()
  let crossHarness = 0
  const children = [...turnsBySession.values()].filter((list) => list[0]!.session.isSubagent || Boolean(list[0]!.session.parentId))
  for (const list of children) {
    const session = list[0]!.session
    const last = list.at(-1)!.turn
    const succeeded = last.outcome === "succeeded"
    const key = `${last.harness}\0${last.model}`
    const row = targets.get(key) ?? { harness: last.harness, model: last.model, count: 0, failed: 0 }
    row.count++
    if (!succeeded) row.failed++
    targets.set(key, row)

    const roleName = session.subagentRole || session.customAgent || "subagent"
    if (roleName !== "subagent") {
      const aKey = `${roleName}\0${last.harness}\0${last.model}`
      const aRow = byAgent.get(aKey) ?? { name: roleName, harness: last.harness, model: last.model, runs: 0, succeeded: 0 }
      aRow.runs++
      if (succeeded) aRow.succeeded++
      byAgent.set(aKey, aRow)
    }
    const rRow = roleMap.get(roleName) ?? {
      name: roleName,
      runs: 0,
      succeeded: 0,
      failed: 0,
      turns: 0,
      ms: 0,
      cost: 0,
      harnesses: new Set<string>(),
    }
    rRow.runs++
    if (succeeded) rRow.succeeded++
    else rRow.failed++
    rRow.turns += list.length
    rRow.ms += list.reduce((sum, item) => sum + Math.max(0, item.turn.endedAt - item.turn.startedAt), 0)
    rRow.cost += list.reduce((sum, item) => sum + item.turn.costUsd, 0)
    rRow.harnesses.add(last.harness)
    roleMap.set(roleName, rRow)

    if (session.parentId) {
      const parent = sessionById.get(session.parentId)
      if (parent && parent.harness !== last.harness) crossHarness++
    }
  }

  // Projects, activity, and cache metrics
  const projects = computeProjects(turns)
  const activity = computeActivity(turns, lost, options.since, now)

  const cacheStreams = new Set<string>()
  for (const { session, turn } of turns) {
    if (turn.tokens.cacheRead > 0 || turn.tokens.cacheWrite > 0) cacheStreams.add(`${session.id}\0${turn.harness}`)
  }
  for (const item of lost) {
    if ((item.tokens.cacheRead ?? 0) > 0 || (item.tokens.cacheWrite ?? 0) > 0) cacheStreams.add(`${item.sessionId}\0${item.harness}`)
  }
  const cacheByModelMap = new Map<
    string,
    { harness: string; model: string; turns: number; readTokens: number; writeTokens: number; uncachedTokens: number; estimated: boolean }
  >()
  const addCache = (
    sessionId: string,
    harness: string,
    model: string,
    item: { cacheRead: number; cacheWrite: number; uncachedInput: number; estimated: boolean },
  ) => {
    if (!cacheStreams.has(`${sessionId}\0${harness}`)) return
    if (item.cacheRead + item.cacheWrite + item.uncachedInput <= 0) return
    const key = `${harness}\0${model}`
    const row = cacheByModelMap.get(key) ?? { harness, model, turns: 0, readTokens: 0, writeTokens: 0, uncachedTokens: 0, estimated: false }
    row.turns++
    row.readTokens += item.cacheRead
    row.writeTokens += item.cacheWrite
    row.uncachedTokens += item.uncachedInput
    row.estimated ||= item.estimated
    cacheByModelMap.set(key, row)
  }
  for (const { session, turn } of turns) {
    addCache(session.id, turn.harness, turn.model, {
      cacheRead: turn.tokens.cacheRead,
      cacheWrite: turn.tokens.cacheWrite,
      uncachedInput: turn.tokens.uncachedInput,
      estimated: turn.cacheEstimated,
    })
  }
  for (const item of lost) {
    if (item.tokens.cacheRead !== undefined || item.tokens.cacheWrite !== undefined || item.tokens.uncachedInput !== undefined) {
      addCache(item.sessionId, item.harness, item.model, {
        cacheRead: item.tokens.cacheRead ?? 0,
        cacheWrite: item.tokens.cacheWrite ?? 0,
        uncachedInput: item.tokens.uncachedInput ?? 0,
        estimated: false,
      })
    }
  }

  const cacheByModel: CacheModelStat[] = [...cacheByModelMap.values()]
    .filter((r) => r.readTokens > 0 || r.writeTokens > 0)
    .map((r) => {
      const prompt = r.readTokens + r.writeTokens + r.uncachedTokens
      return { ...r, hitRate: prompt > 0 ? r.readTokens / prompt : 0 }
    })
    .sort((a, b) => b.readTokens + b.writeTokens + b.uncachedTokens - (a.readTokens + a.writeTokens + a.uncachedTokens))

  const cacheByHarnessMap = new Map<
    string,
    { harness: string; turns: number; readTokens: number; writeTokens: number; uncachedTokens: number; estimated: boolean }
  >()
  for (const r of cacheByModel) {
    const row = cacheByHarnessMap.get(r.harness) ?? { harness: r.harness, turns: 0, readTokens: 0, writeTokens: 0, uncachedTokens: 0, estimated: false }
    row.turns += r.turns
    row.readTokens += r.readTokens
    row.writeTokens += r.writeTokens
    row.uncachedTokens += r.uncachedTokens
    row.estimated ||= r.estimated
    cacheByHarnessMap.set(r.harness, row)
  }
  const cacheByHarness: CacheHarnessStat[] = [...cacheByHarnessMap.values()]
    .map((r) => {
      const prompt = r.readTokens + r.writeTokens + r.uncachedTokens
      return { ...r, hitRate: prompt > 0 ? r.readTokens / prompt : 0 }
    })
    .sort((a, b) => b.readTokens + b.writeTokens + b.uncachedTokens - (a.readTokens + a.writeTokens + a.uncachedTokens))

  const cacheHitByKey = new Map(cacheByModel.map((r) => [`${r.harness}\0${r.model}`, r.hitRate]))
  const cacheReadTokens = cacheByModel.reduce((s, r) => s + r.readTokens, 0)
  const cacheWriteTokens = cacheByModel.reduce((s, r) => s + r.writeTokens, 0)
  const uncachedInputTokens = cacheByModel.reduce((s, r) => s + r.uncachedTokens, 0)
  const reasoningTokens =
    turns.reduce((s, item) => s + item.turn.tokens.reasoning, 0) +
    lost.reduce((s, item) => s + (item.tokens.reasoning ?? 0), 0)
  const totalPromptParts = cacheReadTokens + cacheWriteTokens + uncachedInputTokens
  const cacheHitRate = cacheByModel.length > 0 && totalPromptParts > 0 ? cacheReadTokens / totalPromptParts : undefined

  const totalTurns = turns.length + lost.length
  const totalAgentMs =
    turns.reduce((s, item) => s + Math.max(0, item.turn.endedAt - item.turn.startedAt), 0) +
    lost.reduce((s, item) => s + Math.max(0, item.endedAt - item.startedAt), 0)
  const avgToolsPerTurn = turns.length ? totalToolCalls / turns.length : 0

  const approvedTop = approved.top().map((item) => ({ ...item, asked: asked.count(item.key) }))

  const stats: Stats = {
    ...(options.since !== undefined ? { since: options.since } : {}),
    until: now,
    ...(options.directory ? { directory: options.directory } : {}),
    hasMiEnrichment: dataset.hasMiEnrichment,
    collectorSources: dataset.sources,
    sessions: turnsBySession.size,
    turns: totalTurns,
    agentMs: totalAgentMs,
    usage: [...usageMap.values()]
      .map((row) => {
        const hitRate = cacheHitByKey.get(`${row.harness}\0${row.model}`)
        return hitRate !== undefined ? { ...row, cacheHitRate: hitRate } : row
      })
      .sort((a, b) => b.cost - a.cost || b.turns - a.turns),
    switches: [...switchesMap.values()].sort((a, b) => b.count - a.count),
    tools: {
      total: totalToolCalls,
      errors: totalToolErrors,
      totalMs: totalToolMs,
      avgPerTurn: avgToolsPerTurn,
      byTool: [...toolStats.values()]
        .map((item) => ({ ...item, sessions: item.sessions.size }))
        .sort((a, b) => b.calls - a.calls || b.ms - a.ms || a.name.localeCompare(b.name)),
      mcpServers: [...mcpServerStats.values()]
        .map((item) => ({
          server: item.server,
          calls: item.calls,
          errors: item.errors,
          ms: item.ms,
          tools: item.tools.size,
          sessions: item.sessions.size,
        }))
        .sort((a, b) => b.calls - a.calls || a.server.localeCompare(b.server)),
      topBash: [...bashPrefixStats.values()]
        .map((item) => ({ prefix: item.prefix, calls: item.calls, errors: item.errors, sessions: item.sessions.size }))
        .sort((a, b) => b.calls - a.calls || a.prefix.localeCompare(b.prefix))
        .slice(0, 10),
    },
    skills: {
      total: [...skillStats.values()].reduce((s, item) => s + item.uses, 0),
      unique: skillStats.size,
      bySkill: [...skillStats.values()]
        .map((item) => ({
          name: item.name,
          uses: item.uses,
          sessions: item.sessions.size,
          harnesses: [...item.harnesses].sort(),
          ...(item.steered > 0 ? { steered: item.steered } : {}),
          ...(item.undone > 0 ? { undone: item.undone } : {}),
          byHarness: [...item.byHarness.values()].sort((a, b) => b.invocations - a.invocations),
        }))
        .sort((a, b) => b.uses - a.uses || b.sessions - a.sessions || a.name.localeCompare(b.name)),
    },
    agents: {
      modes: [...modeMap.values()]
        .map((item) => ({ name: item.name, sessions: item.sessions.size, turns: item.turns, ms: item.ms, cost: item.cost }))
        .sort((a, b) => b.turns - a.turns || a.name.localeCompare(b.name)),
      subagents: [...roleMap.values()]
        .map((item) => ({
          name: item.name,
          runs: item.runs,
          succeeded: item.succeeded,
          failed: item.failed,
          turns: item.turns,
          ms: item.ms,
          cost: item.cost,
          harnesses: [...item.harnesses].sort(),
        }))
        .sort((a, b) => b.runs - a.runs || a.name.localeCompare(b.name)),
    },
    projects,
    activity,
    efficiency: {
      avgTurnMs: totalTurns ? Math.round(totalAgentMs / totalTurns) : 0,
      avgToolsPerTurn,
      ...(cacheHitRate !== undefined ? { cacheHitRate } : {}),
      cacheReadTokens,
      cacheWriteTokens,
      uncachedInputTokens,
      ...(cacheByHarness.length ? { cacheByHarness } : {}),
      ...(cacheByModel.length ? { cacheByModel } : {}),
      reasoningTokens,
      editedFiles: editedFiles.top(),
    },
    quality: {
      ...(undone !== undefined ? { undone, undoBase: undoBase! } : {}),
      ...(undoneByModel ? { undoneByModel } : {}),
      steered,
      turnsPerSession: topLevel.length ? topLevel.reduce((s, list) => s + list.length, 0) / topLevel.length : 0,
      changedFiles,
      ...(diffKept ? { diffKept } : {}),
    },
    time: {
      prompts,
      promptWaitMs,
      promptsTimed,
      questions,
      questionWaitMs,
      interrupted: span("interrupted"),
      failed: span("failed"),
      looping,
    },
    friction: {
      denied: denied.top(),
      approved: approvedTop,
      failedCommands: failedCommands.top(),
      rereadFiles: reads.top((item) => item.count > item.sessions),
    },
    subagents: {
      total: children.length,
      crossHarness,
      targets: [...targets.values()].sort((a, b) => b.count - a.count),
      ...(byAgent.size ? { byAgent: [...byAgent.values()].sort((a, b) => b.runs - a.runs || a.name.localeCompare(b.name)) } : {}),
    },
    insights: [],
  }

  return { ...stats, insights: buildInsights(stats, denied) }
}

// ── Tool & skill classification ──────────────────────────────────────────────

const TOOL_ALIASES: Record<string, string> = {
  bash: "bash",
  shell: "bash",
  run_command: "bash",
  exec_command: "bash",
  shell_command: "bash",
  read: "read",
  read_file: "read",
  readfile: "read",
  edit: "edit",
  edit_file: "edit",
  multiedit: "edit",
  notebookedit: "edit",
  patch: "edit",
  apply_patch: "edit",
  write: "write",
  write_file: "write",
  writefile: "write",
  glob: "glob",
  find_by_name: "glob",
  grep: "grep",
  grep_search: "grep",
  webfetch: "webfetch",
  read_url_content: "webfetch",
  websearch: "websearch",
  search_web: "websearch",
  task: "task",
  agent: "task",
  invoke_subagent: "task",
  question: "question",
  ask_question: "question",
  askuserquestion: "question",
  skill: "skill",
  load_skill: "skill",
  loadskill: "skill",
  use_skill: "skill",
  useskill: "skill",
  todowrite: "todowrite",
  update_steps: "todowrite",
  sendmessage: "send_message",
  send_message: "send_message",
  schedulewakeup: "schedule",
  schedule: "schedule",
  toolsearch: "tool_search",
}

function parseExplicitMcp(name: string): { server: string; tool: string } | undefined {
  const double = /^mcp__(.+?)__(.+)$/.exec(name)
  if (double) return { server: double[1]!, tool: double[2]! }
  const colon = /^mcp:([^:]+):(.+)$/.exec(name)
  if (colon) return { server: colon[1]!, tool: colon[2]! }
  return undefined
}

export function classifyTool(
  name: string,
  knownMcpServers: ReadonlyArray<string> = [],
): { canonical: string; display: string; mcpServer?: string; mcpTool?: string } {
  const explicit = parseExplicitMcp(name)
  if (explicit) {
    return {
      canonical: `${explicit.server}:${explicit.tool}`,
      display: `${explicit.server}:${explicit.tool}`,
      mcpServer: explicit.server,
      mcpTool: explicit.tool,
    }
  }
  const lower = name.toLowerCase()
  const alias = TOOL_ALIASES[lower]
  if (alias) return { canonical: alias, display: alias }
  for (const server of knownMcpServers) {
    if (name.startsWith(`${server}_`) && name.length > server.length + 1) {
      const mcpTool = name.slice(server.length + 1)
      return { canonical: `${server}:${mcpTool}`, display: `${server}:${mcpTool}`, mcpServer: server, mcpTool }
    }
  }
  return { canonical: lower, display: name }
}

function extractSkillFromInput(input: Record<string, unknown>): string | undefined {
  for (const key of ["skill", "id", "name", "skill_name", "command"]) {
    const val = input[key]
    if (typeof val === "string" && val.trim()) return val.trim()
  }
  return undefined
}

function extractSkillFromPath(file: string): string | undefined {
  const normalized = file.replaceAll("\\", "/")
  const match = /(?:^|\/)skills\/([^/]+)\/SKILL\.md$/i.exec(normalized) ?? /(?:^|\/)([^/]+)\/SKILL\.md$/i.exec(normalized)
  return match?.[1]
}

function extractFilePath(input: Record<string, unknown>): string | undefined {
  const val = input.path ?? input.filePath ?? input.file_path ?? input.Path
  if (typeof val !== "string") return undefined
  const clean = val.trim().replace(/^"(.*)"$/, "$1")
  return clean || undefined
}

function relative(file: string, directory: string): string {
  if (!directory || !path.isAbsolute(file)) return file
  const inside = path.relative(directory, file)
  return inside && !inside.startsWith("..") && !path.isAbsolute(inside) ? inside : file
}

function toolLabel(canonical: string, rawName: string, input: Record<string, unknown>, directory: string): string {
  if (canonical === "bash") {
    const cmd = input.command ?? input.CommandLine ?? input.cmd
    if (typeof cmd === "string") return normalizeCommand(cmd)
  }
  const file = extractFilePath(input)
  return file ? `${canonical} ${relative(file, directory)}` : rawName
}

class Tally {
  private readonly items = new Map<string, { count: number; sessions: Set<string> }>()

  add(key: string, session: string) {
    const item = this.items.get(key) ?? { count: 0, sessions: new Set<string>() }
    item.count++
    item.sessions.add(session)
    this.items.set(key, item)
  }

  count(key: string): number {
    return this.items.get(key)?.count ?? 0
  }

  top(keep: (item: Counted) => boolean = () => true): Counted[] {
    return [...this.items]
      .map(([key, item]) => ({ key, count: item.count, sessions: item.sessions.size }))
      .filter(keep)
      .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key))
      .slice(0, TOP)
  }
}

// ── Projects & Activity ──────────────────────────────────────────────────────

function computeProjects(turns: ReadonlyArray<{ session: NormalizedSession; turn: NormalizedTurn }>): ProjectStat[] {
  const map = new Map<string, { directory: string; sessions: Set<string>; turns: number; agentMs: number; cost: number }>()
  for (const { session, turn } of turns) {
    const directory = session.project ?? session.directory
    if (!directory) continue
    const row = map.get(directory) ?? { directory, sessions: new Set<string>(), turns: 0, agentMs: 0, cost: 0 }
    row.sessions.add(session.id)
    row.turns++
    row.agentMs += Math.max(0, turn.endedAt - turn.startedAt)
    row.cost += turn.costUsd
    map.set(directory, row)
  }
  const baseCounts = new Map<string, number>()
  for (const dir of map.keys()) {
    const base = path.basename(dir) || dir
    baseCounts.set(base, (baseCounts.get(base) ?? 0) + 1)
  }
  return [...map.values()]
    .map((item) => {
      const base = path.basename(item.directory) || item.directory
      const parent = path.basename(path.dirname(item.directory))
      const name = (baseCounts.get(base) ?? 0) > 1 && parent ? `${parent}/${base}` : base
      return { directory: item.directory, name, sessions: item.sessions.size, turns: item.turns, agentMs: item.agentMs, cost: item.cost }
    })
    .sort((a, b) => b.turns - a.turns || b.agentMs - a.agentMs || a.name.localeCompare(b.name))
}

function localDateKey(ms: number): string {
  const d = new Date(ms)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`
}

function parseDateKey(key: string): Date {
  const [y, m, d] = key.split("-").map(Number)
  return new Date(y!, m! - 1, d!)
}

function addDays(date: Date, days: number): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + days)
}

function computeActivity(
  turns: ReadonlyArray<{ turn: NormalizedTurn }>,
  lost: ReadonlyArray<NormalizedLostTurn>,
  since: number | undefined,
  until: number,
): Stats["activity"] {
  const byDate = new Map<string, number>()
  const byWeekday = Array.from({ length: 7 }, () => 0)
  const byHour = Array.from({ length: 24 }, () => 0)
  let earliest = Infinity

  const add = (ts: number) => {
    if (!Number.isFinite(ts) || ts <= 0) return
    if (ts < earliest) earliest = ts
    const d = new Date(ts)
    const key = localDateKey(ts)
    byDate.set(key, (byDate.get(key) ?? 0) + 1)
    byWeekday[d.getDay()]!++
    byHour[d.getHours()]!++
  }
  for (const item of turns) add(item.turn.startedAt)
  for (const item of lost) add(item.startedAt)

  const dates = [...byDate.keys()].sort()
  const activeDays = dates.length

  let busiestDay: { date: string; turns: number } | undefined
  for (const [date, count] of byDate) {
    if (!busiestDay || count > busiestDay.turns || (count === busiestDay.turns && date > busiestDay.date)) {
      busiestDay = { date, turns: count }
    }
  }

  let peakHour: { hour: number; turns: number } | undefined
  for (let hour = 0; hour < 24; hour++) {
    const count = byHour[hour]!
    if (count > 0 && (!peakHour || count > peakHour.turns)) peakHour = { hour, turns: count }
  }

  let longestStreakDays = 0
  let run = 0
  let prev: Date | undefined
  for (const key of dates) {
    const cur = parseDateKey(key)
    run = prev && Math.round((cur.getTime() - prev.getTime()) / DAY) === 1 ? run + 1 : 1
    if (run > longestStreakDays) longestStreakDays = run
    prev = cur
  }

  let currentStreakDays = 0
  const today = new Date(until)
  const todayAnchor = new Date(today.getFullYear(), today.getMonth(), today.getDate())
  let cursor = byDate.has(localDateKey(todayAnchor.getTime())) ? todayAnchor : addDays(todayAnchor, -1)
  while (byDate.has(localDateKey(cursor.getTime()))) {
    currentStreakDays++
    cursor = addDays(cursor, -1)
  }

  const recentDays: Array<{ date: string; turns: number }> = []
  for (let offset = 13; offset >= 0; offset--) {
    const key = localDateKey(addDays(todayAnchor, -offset).getTime())
    recentDays.push({ date: key, turns: byDate.get(key) ?? 0 })
  }

  const earliestAnchor = earliest < Infinity ? parseDateKey(localDateKey(earliest)) : undefined
  const totalDays =
    since !== undefined
      ? Math.max(activeDays, Math.round((until - since) / DAY))
      : earliestAnchor
        ? Math.max(activeDays, Math.round((todayAnchor.getTime() - earliestAnchor.getTime()) / DAY) + 1)
        : 0

  return {
    activeDays,
    totalDays,
    currentStreakDays,
    longestStreakDays,
    ...(busiestDay ? { busiestDay } : {}),
    ...(peakHour ? { peakHour } : {}),
    byWeekday,
    byHour,
    recentDays,
  }
}

// ── Git diff-kept check ──────────────────────────────────────────────────────

interface GitRepoSnapshot {
  readonly prefix: string
  readonly dirty: ReadonlySet<string>
  readonly deletedWorking: ReadonlySet<string>
  readonly commits: ReadonlyArray<{ readonly timeMs: number; readonly isRevert: boolean; readonly files: ReadonlyMap<string, string> }>
}

function defaultGitRunner(cwd: string, args: ReadonlyArray<string>): string | undefined {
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
}

function normalizeGitPath(file: string): string {
  return file.replaceAll("\\", "/").replace(/^\.\//, "").replace(/^"(.*)"$/, "$1")
}

function loadGitRepoSnapshot(directory: string, gitRunner: StatsGitRunner): GitRepoSnapshot | undefined {
  const inside = gitRunner(directory, ["rev-parse", "--is-inside-work-tree"])
  if (!inside || inside.trim() !== "true") return undefined
  const prefixRaw = gitRunner(directory, ["rev-parse", "--show-prefix"])
  const prefix = prefixRaw ? normalizeGitPath(prefixRaw.trim()) : ""
  const statusOut = gitRunner(directory, ["status", "--porcelain=v1", "--untracked-files=all"])
  if (statusOut === undefined) return undefined

  const dirty = new Set<string>()
  const deletedWorking = new Set<string>()
  for (const rawLine of statusOut.split(/\r?\n/)) {
    if (rawLine.length < 4) continue
    const x = rawLine[0]!
    const y = rawLine[1]!
    const rest = rawLine.slice(3)
    const file = normalizeGitPath(rest.includes(" -> ") ? rest.slice(rest.indexOf(" -> ") + 4) : rest)
    if (!file) continue
    if (x === "D" || y === "D") deletedWorking.add(file)
    else dirty.add(file)
  }

  const logOut = gitRunner(directory, ["log", "--name-status", "--format=MI_COMMIT:%ct:%s", "-n", "200"])
  const commits: Array<{ timeMs: number; isRevert: boolean; files: Map<string, string> }> = []
  let current: { timeMs: number; isRevert: boolean; files: Map<string, string> } | undefined
  for (const rawLine of (logOut ?? "").split(/\r?\n/)) {
    const line = rawLine.trimEnd()
    if (!line) continue
    if (line.startsWith("MI_COMMIT:")) {
      const rest = line.slice("MI_COMMIT:".length)
      const sep = rest.indexOf(":")
      const sec = sep >= 0 ? Number(rest.slice(0, sep)) : Number(rest)
      const subject = sep >= 0 ? rest.slice(sep + 1).trim() : ""
      current = { timeMs: Number.isFinite(sec) ? sec * 1000 : 0, isRevert: /^revert\b/i.test(subject), files: new Map() }
      commits.push(current)
      continue
    }
    if (!current) continue
    const parts = line.split("\t")
    if (parts.length < 2) continue
    const status = parts[0]!.trim()
    const file = normalizeGitPath(parts.length >= 3 ? parts[2]! : parts[1]!)
    if (file) current.files.set(file, status)
  }
  return { prefix, dirty, deletedWorking, commits }
}

function isFileDiffKept(snapshot: GitRepoSnapshot, rawFile: string, turnStartedMs: number): boolean {
  const normalized = normalizeGitPath(rawFile)
  const candidates = snapshot.prefix && !normalized.startsWith(snapshot.prefix) ? [snapshot.prefix + normalized, normalized] : [normalized]
  for (const commit of snapshot.commits) {
    if (commit.timeMs < turnStartedMs - 5_000) break
    for (const c of candidates) {
      const status = commit.files.get(c)
      if (!status) continue
      if (commit.isRevert) return false
      if (status === "D") return candidates.some((cand) => snapshot.dirty.has(cand))
      return !candidates.some((cand) => snapshot.deletedWorking.has(cand))
    }
  }
  if (candidates.some((c) => snapshot.deletedWorking.has(c))) return false
  return candidates.some((c) => snapshot.dirty.has(c))
}

function computeDiffKept(
  turnsBySession: Map<string, Array<{ session: NormalizedSession; turn: NormalizedTurn }>>,
  gitRunner: StatsGitRunner,
  onProgress?: (completedRepos: number, totalRepos: number) => void,
): NonNullable<Stats["quality"]["diffKept"]> | undefined {
  let totalRepos = 0
  if (onProgress) {
    const uniqueDirs = new Set<string>()
    for (const list of turnsBySession.values()) {
      for (const { session, turn } of list) {
        if (turn.editedFiles.length > 0 && session.directory) uniqueDirs.add(session.directory)
      }
    }
    totalRepos = uniqueDirs.size
  }

  const repoCache = new Map<string, GitRepoSnapshot | undefined>()
  const snapshotFor = (dir: string) => {
    if (!repoCache.has(dir)) {
      repoCache.set(dir, loadGitRepoSnapshot(dir, gitRunner))
      if (onProgress && totalRepos > 0) onProgress(repoCache.size, totalRepos)
    }
    return repoCache.get(dir)
  }

  let kept = 0
  let checked = 0
  const byModel = new Map<string, { harness: string; model: string; kept: number; checked: number }>()

  for (const list of turnsBySession.values()) {
    for (const { session, turn } of list) {
      if (turn.editedFiles.length === 0 || !session.directory) continue
      const snapshot = snapshotFor(session.directory)
      if (!snapshot) continue
      let keptFiles = 0
      for (const file of turn.editedFiles) {
        const rel = relative(file, session.directory)
        if (isFileDiffKept(snapshot, rel, turn.startedAt)) keptFiles++
      }
      const turnKept = keptFiles * 2 >= turn.editedFiles.length
      checked++
      if (turnKept) kept++
      const key = `${turn.harness}\0${turn.model}`
      const row = byModel.get(key) ?? { harness: turn.harness, model: turn.model, kept: 0, checked: 0 }
      row.checked++
      if (turnKept) row.kept++
      byModel.set(key, row)
    }
  }

  if (checked === 0) return undefined
  return {
    kept,
    checked,
    byModel: [...byModel.values()].sort((a, b) => b.checked - a.checked || b.kept - a.kept),
  }
}

// ── Insights ─────────────────────────────────────────────────────────────────

function buildInsights(stats: Stats, denied: Tally): string[] {
  const found: string[] = []
  const cmd = stats.friction.failedCommands[0]
  if (cmd && cmd.count >= 3) {
    found.push(`\`${cmd.key}\` failed ${times(cmd.count)} in ${plural(cmd.sessions, "session")}: add a skill or AGENTS.md note on how to run it.`)
  }
  for (const item of stats.friction.approved) {
    if (item.count >= 3 && item.count === item.asked && denied.count(item.key) === 0) {
      found.push(`You approved \`${item.key}\` ${item.count} of ${item.asked} times: allow it in your permissions config.`)
      break
    }
  }
  const file = stats.friction.rereadFiles[0]
  if (file && file.count >= 5 && file.sessions >= 3) {
    found.push(`${file.key} was read ${times(file.count)} in ${plural(file.sessions, "session")}: summarize key entrypoints in AGENTS.md.`)
  }
  if (stats.time.looping > 0) {
    found.push(`${plural(stats.time.looping, "turn")} repeated the same tool call ${LOOP_RUN}+ times in a row: check for a flaky command or missing instruction.`)
  }
  const flakyTool = stats.tools.byTool.find((item) => item.name !== "bash" && item.calls >= 10 && item.errors / item.calls >= 0.25)
  if (flakyTool) {
    found.push(`\`${flakyTool.name}\` errored on ${percent(flakyTool.errors, flakyTool.calls)} of calls (${flakyTool.errors}/${flakyTool.calls}): check config or inputs.`)
  }
  const flakyAgent = stats.agents.subagents.find((item) => item.runs >= 5 && item.failed / item.runs >= 0.3)
  if (flakyAgent) {
    found.push(`Subagent \`${flakyAgent.name}\` failed ${flakyAgent.failed} of ${flakyAgent.runs} runs (${percent(flakyAgent.failed, flakyAgent.runs)}): review its prompt or permissions.`)
  }
  return found
}

// ── Formatting ───────────────────────────────────────────────────────────────

export type StatsFormat = "text" | "md"
export type StatsTab = "overview" | "tools" | "agents" | "quality"

export function weeksFromPeriod(
  since: number | undefined,
  until: number,
  options: { readonly maxWeeks?: number; readonly defaultWeeks?: number } = {},
): number {
  const maxWeeks = options.maxWeeks ?? 52
  const defaultWeeks = options.defaultWeeks ?? 4
  if (since === undefined) return Math.min(maxWeeks, defaultWeeks)
  const days = Math.max(1, (until - since) / DAY)
  return Math.max(1, Math.min(maxWeeks, Math.round(days / 7) || 1))
}

export function parsePeriod(period: string, now = Date.now()): number | undefined {
  if (period === "all") return undefined
  const match = /^(\d+)([dw])$/.exec(period)
  if (!match || Number(match[1]) === 0) throw new Error(`unknown period: ${period} (use 7d, 30d, 4w or all)`)
  return now - Number(match[1]) * (match[2] === "w" ? 7 : 1) * DAY
}

interface Formatter {
  readonly out: string[]
  readonly md: boolean
  heading(text: string): void
  line(text: string): void
  table(headers: string[], rows: string[][], right?: number[]): void
  code(text: string): string
}

function createFormatter(format: StatsFormat): Formatter {
  const md = format === "md"
  const out: string[] = []
  return {
    out,
    md,
    heading: (text) => out.push("", ...(md ? [`## ${text}`, ""] : [text.toUpperCase()])),
    line: (text) => out.push(md ? `- ${text}` : `  ${text}`),
    table: (headers, rows, right = []) => {
      if (rows.length === 0) return
      if (md) {
        out.push("", `| ${headers.join(" | ")} |`, `| ${headers.map((_, i) => (right.includes(i) ? "---:" : "---")).join(" | ")} |`)
        for (const row of rows) out.push(`| ${row.map((c) => c.replaceAll("|", "\\|")).join(" | ")} |`)
        out.push("")
        return
      }
      const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i]!.length)))
      const render = (row: string[]) =>
        `  ${row.map((c, i) => (right.includes(i) ? c.padStart(widths[i]!) : c.padEnd(widths[i]!))).join("  ").trimEnd()}`
      out.push(render(headers), ...rows.map(render))
    },
    code: (text) => (md ? `\`${text}\`` : text),
  }
}

function renderHeader(f: Formatter, stats: Stats): boolean {
  const period = stats.since === undefined ? "all time" : `last ${Math.round((stats.until - stats.since) / DAY)} days`
  f.out.push(f.md ? `# mi-share stats: ${period}` : `mi-share stats: ${period}${stats.directory ? ` in ${stats.directory}` : ""}`)
  if (f.md && stats.directory) f.out.push("", `Project: ${f.code(stats.directory)}`)
  const activeSources = stats.collectorSources.filter((s) => s.sessions > 0)
  if (activeSources.length > 0) {
    const srcText = activeSources
      .map((s) => `${s.source} (${s.sessions}${s.skippedDuplicates ? `, ${s.skippedDuplicates} deduped` : ""})`)
      .join(", ")
    f.out.push(`Sources: ${srcText}.`)
  }
  if (stats.turns === 0) {
    f.out.push("", "No agent turns in this period.")
    return false
  }
  const cost = stats.usage.reduce((s, r) => s + r.cost, 0)
  const estimated = stats.usage.some((r) => r.estimated && r.cost > 0)
  const extras = [
    stats.tools.total ? `${stats.tools.total.toLocaleString()} tool calls` : undefined,
    stats.skills.total ? `${plural(stats.skills.total, "skill use")}` : undefined,
    stats.efficiency.cacheHitRate !== undefined ? `${Math.round(stats.efficiency.cacheHitRate * 100)}% cache hit` : undefined,
  ].filter(Boolean)
  f.out.push(
    "",
    `${plural(stats.turns, "turn")} in ${plural(stats.sessions, "session")}, ${duration(stats.agentMs)} of agent time, ${formatMoney(cost)}${estimated ? " (partly estimated)" : ""}.`,
  )
  if (extras.length) f.out.push(extras.join(" · ") + ".")
  return true
}

function renderOverview(f: Formatter, stats: Stats) {
  f.heading("Usage and spend")
  f.table(
    ["Harness", "Model", "Turns", "Share", "Tokens in", "Tokens out", "Cache", "Cost"],
    stats.usage.slice(0, 18).map((row) => [
      row.harness,
      row.model || "default",
      String(row.turns),
      percent(row.turns, stats.turns),
      formatTokens(row.input),
      formatTokens(row.output),
      row.cacheHitRate !== undefined ? `${Math.round(row.cacheHitRate * 100)}%` : "—",
      row.cost === 0 && NO_COST_HARNESSES.has(row.harness) ? "—" : `${formatMoney(row.cost)}${row.estimated && row.cost > 0 ? "*" : ""}`,
    ]),
    [2, 3, 4, 5, 6, 7],
  )

  if (stats.activity.activeDays > 0) {
    f.heading("Activity")
    const { activity } = stats
    const streakParts = [
      `Active days: ${activity.activeDays}${activity.totalDays ? ` of ${activity.totalDays}` : ""}`,
      activity.currentStreakDays > 0 ? `current streak ${plural(activity.currentStreakDays, "day")}` : undefined,
      activity.longestStreakDays > 1 ? `longest ${plural(activity.longestStreakDays, "day")}` : undefined,
    ].filter(Boolean)
    f.line(streakParts.join(" · ") + ".")
    const peakParts = [
      activity.busiestDay ? `Busiest day: ${activity.busiestDay.date} (${plural(activity.busiestDay.turns, "turn")})` : undefined,
      activity.peakHour ? `Peak hour: ${String(activity.peakHour.hour).padStart(2, "0")}:00 (${plural(activity.peakHour.turns, "turn")})` : undefined,
    ].filter(Boolean)
    if (peakParts.length) f.line(peakParts.join(" · ") + ".")
    const recentTotal = activity.recentDays.reduce((s, d) => s + d.turns, 0)
    if (recentTotal > 0) {
      f.line(`Last 14 days: ${sparkline(activity.recentDays.map((d) => d.turns))} (${plural(recentTotal, "turn")}).`)
    }
  }

  if (!stats.directory && stats.projects.length > 1) {
    f.heading("Projects")
    f.table(
      ["Project", "Sessions", "Turns", "Share", "Agent time", "Cost"],
      stats.projects.slice(0, 8).map((p) => [
        p.name,
        String(p.sessions),
        String(p.turns),
        percent(p.turns, stats.turns),
        duration(p.agentMs),
        formatMoney(p.cost),
      ]),
      [1, 2, 3, 4, 5],
    )
  }
}

function renderToolsAndSkills(f: Formatter, stats: Stats) {
  const { tools, skills } = stats
  f.heading("Tool usage")
  if (tools.total === 0) {
    f.line("No tool calls recorded in this period.")
  } else {
    f.line(`${tools.total.toLocaleString()} calls (${tools.avgPerTurn.toFixed(1)}/turn), ${tools.errors} errors (${percent(tools.errors, tools.total)}).`)
    f.table(
      ["Tool", "Calls", "Share", "Errors", "Err %", "Sessions"],
      tools.byTool.slice(0, 12).map((t) => [
        f.code(t.name),
        String(t.calls),
        percent(t.calls, tools.total),
        String(t.errors),
        t.errors ? percent(t.errors, t.calls) : "0%",
        String(t.sessions),
      ]),
      [1, 2, 3, 4, 5],
    )
  }

  if (skills.total > 0) {
    f.heading("Skills")
    f.line(`${plural(skills.total, "use")} across ${plural(skills.unique, "unique skill")}.`)
    f.table(
      ["Skill", "Uses", "Sessions", "Harnesses"],
      skills.bySkill.slice(0, 12).map((s) => [f.code(s.name), String(s.uses), String(s.sessions), s.harnesses.join(", ")]),
      [1, 2],
    )
  }

  if (tools.mcpServers.length > 0) {
    f.heading("MCP servers")
    f.table(
      ["Server", "Calls", "Tools", "Errors", "Sessions"],
      tools.mcpServers.slice(0, 10).map((m) => [f.code(m.server), String(m.calls), String(m.tools), String(m.errors), String(m.sessions)]),
      [1, 2, 3, 4],
    )
  }

  if (tools.topBash.length > 0) {
    f.heading("Top shell commands")
    f.table(
      ["Command", "Calls", "Errors", "Err %", "Sessions"],
      tools.topBash.slice(0, 10).map((b) => [
        f.code(b.prefix),
        String(b.calls),
        String(b.errors),
        b.errors ? percent(b.errors, b.calls) : "0%",
        String(b.sessions),
      ]),
      [1, 2, 3, 4],
    )
  }
}

function renderAgents(f: Formatter, stats: Stats) {
  if (stats.subagents.total > 0) {
    f.heading("Subagents")
    f.line(`${plural(stats.subagents.total, "subagent session")}, ${stats.subagents.crossHarness} cross-harness.`)
    f.table(
      ["Role", "Runs", "Success", "Failed", "Time", "Harnesses"],
      stats.agents.subagents.slice(0, 10).map((a) => [
        f.code(a.name),
        String(a.runs),
        percent(a.succeeded, a.runs),
        String(a.failed),
        duration(a.ms),
        a.harnesses.join(", "),
      ]),
      [1, 2, 3, 4],
    )
  }
}

function renderQualityAndFriction(f: Formatter, stats: Stats) {
  f.heading("Quality & friction")
  const { quality, efficiency, time, friction } = stats
  if (quality.undone !== undefined && quality.undoBase) {
    f.line(`Undo rate: ${percent(quality.undone, quality.undoBase)} (${quality.undone}/${quality.undoBase} turns).`)
  }
  f.line(`Steering follow-ups: ${quality.steered} · Turns/session: ${quality.turnsPerSession.toFixed(1)} · Avg turn: ${duration(efficiency.avgTurnMs)}.`)
  if (quality.diffKept && quality.diffKept.checked > 0) {
    f.line(`Diff-kept rate: ${percent(quality.diffKept.kept, quality.diffKept.checked)} (${quality.diffKept.kept}/${quality.diffKept.checked} file-changing turns kept in git).`)
  }
  f.line(`Interrupted: ${time.interrupted.turns} (${duration(time.interrupted.ms)}) · Failed: ${time.failed.turns} (${duration(time.failed.ms)}) · Looping turns: ${time.looping}.`)

  if (friction.failedCommands.length > 0) {
    f.table(
      ["Most-failed commands", "Times", "Sessions"],
      friction.failedCommands.map((i) => [f.code(i.key), String(i.count), String(i.sessions)]),
      [1, 2],
    )
  }
  if (friction.rereadFiles.length > 0) {
    f.table(
      ["Most-reread files", "Times", "Sessions"],
      friction.rereadFiles.map((i) => [f.code(i.key), String(i.count), String(i.sessions)]),
      [1, 2],
    )
  }
}

export function formatStatsTab(stats: Stats, tab: StatsTab, format: StatsFormat = "text"): string {
  const f = createFormatter(format)
  if (!renderHeader(f, stats)) return f.out.join("\n") + "\n"
  if (tab === "overview") renderOverview(f, stats)
  else if (tab === "tools") renderToolsAndSkills(f, stats)
  else if (tab === "agents") renderAgents(f, stats)
  else renderQualityAndFriction(f, stats)
  if (stats.insights.length && (tab === "overview" || tab === "quality")) {
    f.heading("Suggestions")
    for (const insight of stats.insights) f.out.push(f.md ? `- ${insight}` : `  • ${insight.replaceAll("`", "")}`)
  }
  return f.out.join("\n").replace(/\n{3,}/g, "\n\n") + "\n"
}

export function formatStats(stats: Stats, format: StatsFormat = "text"): string {
  const f = createFormatter(format)
  if (!renderHeader(f, stats)) return f.out.join("\n") + "\n"
  renderOverview(f, stats)
  renderToolsAndSkills(f, stats)
  renderAgents(f, stats)
  renderQualityAndFriction(f, stats)
  if (stats.insights.length) {
    f.heading("Suggestions")
    for (const insight of stats.insights) f.out.push(f.md ? `- ${insight}` : `  • ${insight.replaceAll("`", "")}`)
  }
  return f.out.join("\n").replace(/\n{3,}/g, "\n\n") + "\n"
}

const SPARK_BARS = ["▁", "▂", "▃", "▄", "▅", "▆", "▇", "█"] as const
function sparkline(values: ReadonlyArray<number>): string {
  const max = Math.max(0, ...values)
  if (max === 0) return values.map(() => "·").join("")
  return values.map((v) => (v <= 0 ? "·" : SPARK_BARS[Math.min(SPARK_BARS.length - 1, Math.floor((v / max) * (SPARK_BARS.length - 1)))]!)).join("")
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`
const times = (count: number) => (count === 1 ? "once" : `${count} times`)
const percent = (part: number, whole: number) => (whole ? `${Math.round((part / whole) * 100)}%` : "0%")
