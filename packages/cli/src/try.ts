import { spawn } from "node:child_process"
import { parseArgs } from "node:util"
import {
  auditLocalSetup,
  collectAllHarnesses,
  computeStats,
  discoverLocalSkills,
  parsePeriod,
  type LocalSkillInventory,
  type Stats,
} from "@mi-share/core"
import {
  sanitizeCommandPrefix,
  scanIngestPayload,
  slugify,
  type CompareSnapshotRequest,
  type CompareSnapshotResponse,
} from "@mi-share/shared"
import pkg from "../package.json"
import {
  configDir,
  DEFAULT_SERVER_URL,
  loadConfig,
  resolveAuthToken,
  resolveEnvServer,
  resolveServerUrl,
} from "./config"
import {
  createCollectProgressUpdater,
  createProgressTracker,
  formatCount,
  shortServerLabel,
  summarizeCollectorDataset,
  summarizeInventory,
} from "./progress"

export const TRY_HELP = `skills try [options]

Scan your local coding agent logs, strip all prompts/code/paths/secrets, upload a strictly
sanitized aggregate snapshot, and open your personal comparison & insights page on Skills.

Options:
      --period <period>     Window to scan: 7d, 4w, 30d, 12w (default: 4w)
      --server <url>        Override Skills server URL
      --no-open             Print the comparison URL without opening a browser
      --no-diff-kept        Skip git diff-kept survival checks
      --dry-run             Print the sanitized snapshot JSON without uploading
      --json                Output machine-readable JSON
  -h, --help                Show this help`

export interface RunTryOptions {
  readonly homeDir?: string
  readonly fetchFn?: typeof fetch
  readonly nowMs?: number
  readonly openUrlFn?: (url: string) => void
  readonly statsOverride?: Stats
  readonly inventoryOverride?: LocalSkillInventory
}

function round1(n: number): number {
  return Math.round(n * 10) / 10
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000
}

function openBrowserUrl(url: string): boolean {
  if (process.env.CI || process.env.SSH_CONNECTION) return false
  if (process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) return false
  try {
    const cmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open"
    const args = process.platform === "win32" ? ["/c", "start", "", url] : [url]
    const child = spawn(cmd, args, { stdio: "ignore", detached: true })
    child.unref()
    return true
  } catch {
    return false
  }
}

export function buildCompareSnapshotRequest(
  stats: Stats,
  inventory: LocalSkillInventory | undefined,
  weeks: number,
  clientVersion = pkg.version,
): CompareSnapshotRequest {
  const totalTurns = Math.max(0, stats.turns)
  const diffKeptRate =
    stats.quality.diffKept && stats.quality.diffKept.checked > 0
      ? round3(stats.quality.diffKept.kept / stats.quality.diffKept.checked)
      : null
  const steeredRate = totalTurns > 0 ? round3(Math.min(1, stats.quality.steered / totalTurns)) : null
  const undoRate =
    stats.quality.undoBase && stats.quality.undoBase > 0 && stats.quality.undone !== undefined
      ? round3(Math.min(1, stats.quality.undone / stats.quality.undoBase))
      : null
  const cacheHitRate =
    stats.efficiency.cacheHitRate !== undefined && Number.isFinite(stats.efficiency.cacheHitRate)
      ? round3(Math.max(0, Math.min(1, stats.efficiency.cacheHitRate)))
      : null

  const diffByModel = new Map<string, { kept: number; checked: number }>()
  for (const m of stats.quality.diffKept?.byModel ?? []) {
    diffByModel.set(`${m.harness}\0${m.model}`, { kept: m.kept, checked: m.checked })
  }
  const cacheByModel = new Map<string, number>()
  for (const m of stats.efficiency.cacheByModel ?? []) {
    cacheByModel.set(`${m.harness}\0${m.model}`, m.hitRate)
  }

  const harnessAgg = new Map<string, { turns: number; kept: number; checked: number }>()
  for (const u of stats.usage) {
    const h = slugify(u.harness) || "unknown"
    const acc = harnessAgg.get(h) ?? { turns: 0, kept: 0, checked: 0 }
    acc.turns += u.turns
    const d = diffByModel.get(`${u.harness}\0${u.model}`)
    if (d) {
      acc.kept += d.kept
      acc.checked += d.checked
    }
    harnessAgg.set(h, acc)
  }

  const harnesses = [...harnessAgg.entries()]
    .sort((a, b) => b[1].turns - a[1].turns)
    .slice(0, 12)
    .map(([harness, v]) => ({
      harness,
      turns: v.turns,
      sharePct: totalTurns > 0 ? round1((v.turns / totalTurns) * 100) : 0,
      diffKeptRate: v.checked > 0 ? round3(v.kept / v.checked) : null,
    }))

  const models = [...stats.usage]
    .sort((a, b) => b.turns - a.turns)
    .slice(0, 15)
    .map((u) => {
      const key = `${u.harness}\0${u.model}`
      const d = diffByModel.get(key)
      const c = cacheByModel.get(key) ?? u.cacheHitRate
      return {
        harness: slugify(u.harness) || "unknown",
        model: u.model || "default",
        turns: u.turns,
        cacheHitRate: c !== undefined && Number.isFinite(c) ? round3(Math.max(0, Math.min(1, c))) : null,
        diffKeptRate: d && d.checked > 0 ? round3(d.kept / d.checked) : null,
      }
    })

  const topTools = [...stats.tools.byTool]
    .sort((a, b) => b.calls - a.calls)
    .slice(0, 10)
    .map((t) => ({
      name: t.name.slice(0, 64),
      calls: t.calls,
      errors: t.errors,
    }))

  const failedMerged = new Map<string, { count: number; sessions: number }>()
  for (const fc of stats.friction.failedCommands) {
    const safePrefix = sanitizeCommandPrefix(fc.key)
    if (!safePrefix) continue
    const prev = failedMerged.get(safePrefix) ?? { count: 0, sessions: 0 }
    prev.count += fc.count
    prev.sessions += fc.sessions
    failedMerged.set(safePrefix, prev)
  }
  const topFailedCommands = [...failedMerged.entries()]
    .sort((a, b) => b[1].count - a[1].count)
    .slice(0, 8)
    .map(([key, v]) => ({ key, count: v.count, sessions: v.sessions }))

  const localBySlug = new Map([
    ...(inventory?.skills ?? []).map((s) => [slugify(s.slug), s] as const),
    ...(inventory?.agents ?? []).map((s) => [slugify(s.slug), s] as const),
    ...(inventory?.rules ?? []).map((s) => [slugify(s.slug), s] as const),
  ])

  const skillsUsed = [...stats.skills.bySkill]
    .sort((a, b) => b.uses - a.uses)
    .slice(0, 15)
    .map((sk) => {
      const slug = slugify(sk.name)
      const local = localBySlug.get(slug)
      return {
        slug,
        name: local?.name ?? sk.name,
        kind: local?.kind ?? ("skill" as const),
        invocations: sk.uses,
        steeredRate: sk.uses > 0 && sk.steered !== undefined ? round3(Math.min(1, sk.steered / sk.uses)) : null,
      }
    })

  const auditSummary = inventory
    ? auditLocalSetup({
        stats,
        inventory,
        now: stats.until,
        scanBrokenSymlinks: false,
        scanSecurity: false,
      }).summary
    : undefined

  const localInventory = {
    skills: inventory?.skills?.length ?? 0,
    agents: inventory?.agents?.length ?? 0,
    rules: inventory?.rules?.length ?? 0,
    mcpServers: inventory?.mcpServers?.length ?? stats.tools.mcpServers.length,
    ...(auditSummary
      ? {
          unusedSkills: auditSummary.unusedSkills,
          unusedAgents: auditSummary.unusedAgents,
          overlaps: auditSummary.overlaps,
          parityGaps: auditSummary.parityGaps,
          ruleTokens: auditSummary.ruleTokens,
        }
      : {}),
  }

  const compareSkills = [...stats.skills.bySkill]
    .sort((a, b) => b.uses - a.uses)
    .slice(0, 15)
    .map((sk) => {
      const slug = slugify(sk.name)
      const local = localBySlug.get(slug)
      return {
        slug,
        name: local?.name ?? sk.name,
        kind: local?.kind ?? ("skill" as const),
        ...(local?.description ? { description: local.description.slice(0, 200) } : {}),
        ...(local?.tags && local.tags.length > 0 ? { tags: local.tags.slice(0, 8) } : {}),
        ...(local?.githubRepo ? { githubRepo: local.githubRepo } : {}),
        invocations: sk.uses,
        steeredRate: sk.uses > 0 && sk.steered !== undefined ? round3(Math.min(1, sk.steered / sk.uses)) : null,
        undoRate: sk.uses > 0 && sk.undone !== undefined ? round3(Math.min(1, sk.undone / sk.uses)) : null,
      }
    })

  const topBashPrefixes: string[] = []
  const seenBash = new Set<string>()
  for (const b of stats.tools.topBash) {
    const prefix = sanitizeCommandPrefix(b.prefix)
    if (!prefix || prefix === "other" || prefix === "script" || seenBash.has(prefix)) continue
    seenBash.add(prefix)
    topBashPrefixes.push(prefix)
    if (topBashPrefixes.length >= 15) break
  }

  const mcpServers: string[] = []
  const seenMcp = new Set<string>()
  for (const m of [...stats.tools.mcpServers, ...(inventory?.mcpServers ?? [])]) {
    const name = slugify(m.server)
    if (!name || seenMcp.has(name)) continue
    seenMcp.add(name)
    mcpServers.push(name)
    if (mcpServers.length >= 15) break
  }

  const failedCommands = topFailedCommands.map((f) => f.key)

  return {
    weeks,
    clientVersion,
    summary: {
      weeks,
      sessions: stats.sessions,
      turns: totalTurns,
      agentHours: round1(stats.agentMs / 3_600_000),
      activeDays: stats.activity.activeDays,
      currentStreakDays: stats.activity.currentStreakDays,
      cacheHitRate,
      diffKeptRate,
      steeredRate,
      undoRate,
      harnesses,
      models,
      topTools,
      topFailedCommands,
      skillsUsed,
      localInventory,
    },
    compareInput: {
      weeks,
      cacheHitRate,
      diffKeptRate,
      steeredRate,
      undoRate,
      turnsPerWeek: weeks > 0 ? round1(totalTurns / weeks) : totalTurns,
      harnesses: harnesses.map((h) => h.harness),
      models: models.map((m) => ({
        harness: m.harness,
        model: m.model,
        turns: m.turns,
        cacheHitRate: m.cacheHitRate,
        diffKeptRate: m.diffKeptRate,
      })),
      skills: compareSkills,
      ...(topBashPrefixes.length > 0 ? { topBashPrefixes } : {}),
      ...(mcpServers.length > 0 ? { mcpServers } : {}),
      ...(failedCommands.length > 0 ? { failedCommands } : {}),
    },
  }
}

export async function runTry(argv: string[], cwd = process.cwd(), options: RunTryOptions = {}): Promise<number> {
  let values: {
    period?: string
    server?: string
    "no-open": boolean
    "no-diff-kept": boolean
    "dry-run": boolean
    json: boolean
    help: boolean
  }
  try {
    const parsed = parseArgs({
      args: argv,
      strict: true,
      allowPositionals: false,
      options: {
        period: { type: "string" },
        server: { type: "string" },
        "no-open": { type: "boolean", default: false },
        "no-diff-kept": { type: "boolean", default: false },
        "dry-run": { type: "boolean", default: false },
        json: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    })
    values = parsed.values as typeof values
  } catch (error) {
    console.error(`skills try: ${error instanceof Error ? error.message : String(error)}`)
    console.error("Run `skills try --help` for usage.")
    return 2
  }

  if (values.help) {
    console.log(TRY_HELP)
    return 0
  }

  const nowMs = options.nowMs ?? Date.now()
  const periodStr = values.period ?? "4w"
  let since: number | undefined
  try {
    since = parsePeriod(periodStr, nowMs)
  } catch (error) {
    console.error(`skills try: ${error instanceof Error ? error.message : String(error)}`)
    return 2
  }
  const weeks = since !== undefined ? Math.max(1, Math.min(52, Math.round((nowMs - since) / (7 * 86_400_000)) || 1)) : 4

  const progress = createProgressTracker({ enabled: !values.json && !values["dry-run"] })
  if (!values.json && !progress.enabled) {
    console.error(`Scanning local coding agent logs (${periodStr})...`)
  }

  let stats: Stats
  if (options.statsOverride) {
    stats = options.statsOverride
  } else {
    const collectStep = progress.start(`Scanning harnesses (${periodStr})`)
    const dataset = collectAllHarnesses({
      since,
      homeDir: options.homeDir,
      onProgress: createCollectProgressUpdater(collectStep, "Scanning harnesses"),
    })
    collectStep.succeed(summarizeCollectorDataset(dataset), "Scanned harnesses")

    const computeStep = progress.start("Computing snapshot metrics", values["no-diff-kept"] ? periodStr : `${periodStr} · git diff-kept`)
    stats = computeStats(dataset, {
      since,
      now: nowMs,
      homeDir: options.homeDir,
      checkDiffKept: !values["no-diff-kept"],
      onDiffKeptProgress: (done, total) => {
        computeStep.update({ detail: "git diff-kept", completed: done, total, unit: "repos" })
      },
    })
    computeStep.succeed(`${formatCount(stats.turns)} turns across ${formatCount(stats.sessions)} sessions`, "Computed metrics")
  }

  let inventory: LocalSkillInventory
  if (options.inventoryOverride) {
    inventory = options.inventoryOverride
  } else {
    const invStep = progress.start("Scanning local inventory")
    inventory = discoverLocalSkills({
      directory: cwd,
      homeDir: options.homeDir,
    })
    invStep.succeed(summarizeInventory(inventory), "Local inventory")
  }

  const requestBody = buildCompareSnapshotRequest(stats, inventory, weeks, pkg.version)
  const scan = scanIngestPayload(requestBody)
  if (!scan.ok) {
    progress.finish()
    console.error("Privacy scanner blocked snapshot upload before sending:")
    for (const f of scan.findings) {
      console.error(`  - [${f.code}] ${f.field ?? "payload"}: ${f.message}`)
    }
    return 1
  }

  if (values["dry-run"]) {
    progress.finish()
    console.log(JSON.stringify(requestBody, null, 2))
    return 0
  }

  const cfg = loadConfig(options.homeDir)
  const server = resolveServerUrl(cfg, values.server)
  const token = resolveAuthToken(options.homeDir)
  const fetchImpl = options.fetchFn ?? fetch

  const uploadStep = progress.start("Uploading sanitized snapshot", shortServerLabel(server))
  let res: Response
  try {
    res = await fetchImpl(`${server}/api/v1/compare/snapshots`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(requestBody),
      ...(typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
        ? { signal: AbortSignal.timeout(15_000) }
        : {}),
    })
  } catch (error) {
    uploadStep.fail(error instanceof Error ? error.message : String(error))
    progress.finish()
    console.error(`Could not reach Skills at ${server}: ${error instanceof Error ? error.message : String(error)}`)
    if (!values.server && !resolveEnvServer() && cfg.server !== DEFAULT_SERVER_URL) {
      console.error(
        `Hint: server is set to ${cfg.server} in ${configDir(options.homeDir)}/config.json. Run \`skills config reset-server\` to reset it to ${DEFAULT_SERVER_URL}.`,
      )
    }
    return 1
  }

  const data = (await res.json().catch(() => ({}))) as Partial<CompareSnapshotResponse> & { error?: string }
  if (!res.ok || !data.url || !data.id) {
    uploadStep.fail(`HTTP ${res.status}`)
    progress.finish()
    console.error(`Upload failed (${res.status}): ${data.error ?? "unexpected response"}`)
    return 1
  }

  uploadStep.succeed(shortServerLabel(server), "Uploaded comparison snapshot")
  progress.finish({ blankLine: false })

  if (values.json) {
    console.log(JSON.stringify(data, null, 2))
    return 0
  }

  const harnessesList = requestBody.summary.harnesses.map((h) => h.harness).join(", ") || "none detected"
  const kept = requestBody.summary.diffKeptRate !== null ? `${Math.round(requestBody.summary.diffKeptRate * 100)}%` : "n/a"
  const cache = requestBody.summary.cacheHitRate !== null ? `${Math.round(requestBody.summary.cacheHitRate * 100)}%` : "n/a"

  console.log("")
  console.log(`Scanned ${requestBody.summary.turns} turns across ${requestBody.summary.sessions} sessions (${harnessesList})`)
  console.log(`Code kept: ${kept}  ·  Cache hit: ${cache}`)
  if (Array.isArray(data.insights) && data.insights.length > 0) {
    console.log("")
    console.log("Top insights:")
    for (const ins of data.insights.slice(0, 3)) {
      console.log(`  • ${ins.title}`)
      console.log(`    ${ins.detail}`)
    }
  }
  console.log("")
  console.log(`Full comparison & insights: ${data.url}`)

  if (!values["no-open"]) {
    if (options.openUrlFn) {
      options.openUrlFn(data.url)
    } else {
      openBrowserUrl(data.url)
    }
  }

  return 0
}
