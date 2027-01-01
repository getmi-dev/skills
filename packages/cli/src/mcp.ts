// Zero-dependency local MCP server over stdio JSON-RPC 2.0 (`skills mcp`).
// Exposes local cross-harness stats, deterministic improvement mining, local skill overlaps,
// and offline-resilient community catalog search to any MCP-compatible editor or agent.
import path from "node:path"
import { createInterface } from "node:readline"
import { parseArgs } from "node:util"
import {
  auditLocalSetup,
  checkRemoteDrift,
  discoverLocalSkills,
  fetchPeerRecommendations,
  parsePeriod,
  readImprove,
  readStats,
  weeksFromPeriod,
  type AuditArtifactEntry,
  type AuditRuleEntry,
  type LocalSkillInventory,
} from "@skills/core"
import { computeDocSimilarity, computeLineDiff, slugify, type CatalogItem, type DiffLine } from "@skills/shared"
import pkg from "../package.json"
import { loadConfig, resolveServerUrl } from "./config"

export const MCP_PROTOCOL_VERSION = "2024-11-05"
export const MCP_SERVER_INFO = {
  name: "skills",
  version: pkg.version,
} as const

const MAX_AUDIT_ITEMS = 30
const MAX_DIFF_LINE_CHARS = 240

export const MCP_HELP = `skills mcp [options]

Start a local zero-dependency MCP server over stdio (JSON-RPC 2.0) exposing Skills tools:
  - stats_summary           Local cross-harness analytics summary via @skills/core
  - improve_mine            Local deterministic workflow improvement proposals via @skills/core
  - skills_local_overlaps   Local discovered skills, agents, rules, MCP servers & overlap clusters
  - skills_search           Search the Skills community catalog (with graceful offline handling)
  - setup_audit             Audit unused skills/agents, rule bloat, parity gaps, security & drift
  - skills_recommend        Fetch privacy-sanitized peer workflow recommendations (offline-safe)
  - skills_diff             Line-by-line Myers diff & similarity between local/remote items

Options:
      --project <dir>    Default project directory for local tools (default: cwd)
      --server <url>     Override Skills server URL for remote catalog/recommend/drift tools
  -h, --help             Show this help`

export interface JsonRpcError {
  readonly code: number
  readonly message: string
  readonly data?: unknown
}

export interface JsonRpcResponse {
  readonly jsonrpc: "2.0"
  readonly id: string | number | null
  readonly result?: unknown
  readonly error?: JsonRpcError
}

export interface McpToolDefinition {
  readonly name: string
  readonly description: string
  readonly inputSchema: Record<string, unknown>
}

export interface McpContext {
  readonly cwd?: string
  readonly homeDir?: string
  readonly server?: string
  readonly fetchFn?: typeof fetch
}

export const MCP_TOOLS: ReadonlyArray<McpToolDefinition> = [
  {
    name: "stats_summary",
    description:
      "Compute local cross-harness agentic coding stats (sessions, turns, tokens, cost, cache hit rate, quality, tools, skills) via @skills/core.",
    inputSchema: {
      type: "object",
      properties: {
        period: { type: "string", description: "Time window such as '7d', '30d', '4w', or 'all' (default: '30d')." },
        directory: { type: "string", description: "Optional project directory filter." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "improve_mine",
    description:
      "Run fast local deterministic workflow improvement mining across installed harnesses for AGENTS.md, permission, skill, agent, and routing proposals.",
    inputSchema: {
      type: "object",
      properties: {
        period: { type: "string", description: "Time window such as '7d', '30d', '4w', or 'all' (default: '30d')." },
        directory: { type: "string", description: "Optional project directory to scope analysis." },
        scope: {
          type: "string",
          enum: ["project", "developer"],
          description: "Target scope for proposals (default: 'project').",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "skills_local_overlaps",
    description:
      "Discover local skills, agents, rules, and MCP servers across all installed harnesses and identify overlapping/similar local skill clusters.",
    inputSchema: {
      type: "object",
      properties: {
        directory: { type: "string", description: "Optional project directory to scan alongside user-level skills." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "skills_search",
    description:
      "Search the Skills public skill/agent/rule/MCP catalog (GET /api/v1/catalog) with graceful offline fallback.",
    inputSchema: {
      type: "object",
      properties: {
        q: { type: "string", description: "Search query text." },
        kind: {
          type: "string",
          enum: ["skill", "agent", "plugin", "tool", "rule", "permission", "mcp"],
          description: "Optional catalog item kind filter.",
        },
        harness: { type: "string", description: "Optional harness filter (e.g. 'claude', 'codex', 'cursor')." },
        tag: { type: "string", description: "Optional tag filter." },
        drifted: { type: "boolean", description: "Filter to forked items whose upstream has changed." },
        sort: {
          type: "string",
          enum: ["popular", "recent", "quality", "stars"],
          description: "Sort order (default: 'popular').",
        },
        limit: { type: "integer", minimum: 1, maximum: 50, description: "Max results to return (default: 10)." },
        server: { type: "string", description: "Optional Skills server URL override." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "setup_audit",
    description:
      "Audit local skills, custom agents, and rules for unused items, rule bloat, cross-harness parity gaps, overlaps, security findings, broken symlinks, and optional remote drift.",
    inputSchema: {
      type: "object",
      properties: {
        period: { type: "string", description: "Usage lookback window such as '30d', '90d', or 'all' (default: '30d')." },
        graceDays: {
          type: "integer",
          minimum: 0,
          maximum: 365,
          description: "Grace window in days for recently modified items (default: 14).",
        },
        directory: { type: "string", description: "Optional project directory to scan alongside user-level skills." },
        includeRemoteDrift: {
          type: "boolean",
          description: "Check remote upstream/fork drift with graceful offline fallback (default: true).",
        },
        server: { type: "string", description: "Optional Skills server URL override for drift checks." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "skills_recommend",
    description:
      "Fetch privacy-sanitized peer workflow recommendations matched to local harnesses, bash prefixes, MCP servers, and command failures (with graceful offline fallback).",
    inputSchema: {
      type: "object",
      properties: {
        period: { type: "string", description: "Usage lookback window such as '7d', '30d', '90d', or 'all' (default: '30d')." },
        limit: { type: "integer", minimum: 1, maximum: 20, description: "Max recommendations to return (default: 8)." },
        directory: { type: "string", description: "Optional project directory to scope local stats and inventory." },
        server: { type: "string", description: "Optional Skills server URL override." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "skills_diff",
    description:
      "Compare two local or remote skills, agents, or rules line-by-line (Myers diff + lexical similarity) and return compact diff stats and hunks.",
    inputSchema: {
      type: "object",
      properties: {
        a: { type: "string", description: "Base local slug/name or remote catalog slug/ID." },
        b: { type: "string", description: "Target local slug/name or remote catalog slug/ID." },
        remoteA: { type: "boolean", description: "Force resolving `a` from the remote catalog instead of locally." },
        remoteB: { type: "boolean", description: "Force resolving `b` from the remote catalog instead of locally." },
        directory: { type: "string", description: "Optional project directory for local discovery." },
        server: { type: "string", description: "Optional Skills server URL override for remote catalog lookups." },
      },
      required: ["a", "b"],
      additionalProperties: false,
    },
  },
]

function jsonRpcResult(id: string | number | null, result: unknown): JsonRpcResponse {
  return { jsonrpc: "2.0", id, result }
}

function jsonRpcError(id: string | number | null, code: number, message: string, data?: unknown): JsonRpcResponse {
  return {
    jsonrpc: "2.0",
    id,
    error: { code, message, ...(data !== undefined ? { data } : {}) },
  }
}

function toolResult(data: unknown, isError = false) {
  return {
    content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
    structuredContent: data,
    isError,
  }
}

async function callStatsSummary(args: Record<string, unknown>, ctx: McpContext) {
  const period = typeof args.period === "string" && args.period.trim() ? args.period.trim() : "30d"
  let since: number | undefined
  try {
    since = parsePeriod(period)
  } catch (error) {
    return toolResult({ error: error instanceof Error ? error.message : String(error) }, true)
  }
  const directory =
    typeof args.directory === "string" && args.directory.trim()
      ? path.resolve(ctx.cwd ?? process.cwd(), args.directory.trim())
      : undefined
  const stats = readStats({
    ...(since !== undefined ? { since } : {}),
    ...(directory ? { directory } : {}),
    ...(ctx.homeDir ? { homeDir: ctx.homeDir } : {}),
    checkDiffKept: false,
  })

  return toolResult({
    period,
    ...(directory ? { directory } : {}),
    sessions: stats.sessions,
    turns: stats.turns,
    agentMs: stats.agentMs,
    hasMiEnrichment: stats.hasMiEnrichment,
    activity: stats.activity,
    harnesses: [...new Set(stats.usage.map((u) => u.harness))].sort(),
    usage: stats.usage,
    quality: stats.quality,
    efficiency: stats.efficiency,
    tools: {
      total: stats.tools.total,
      errors: stats.tools.errors,
      topTools: stats.tools.byTool.slice(0, 10),
      mcpServers: stats.tools.mcpServers.slice(0, 10),
    },
    skills: stats.skills.bySkill.slice(0, 15),
    insights: stats.insights,
  })
}

async function callImproveMine(args: Record<string, unknown>, ctx: McpContext) {
  const period = typeof args.period === "string" && args.period.trim() ? args.period.trim() : "30d"
  let since: number | undefined
  try {
    since = parsePeriod(period)
  } catch (error) {
    return toolResult({ error: error instanceof Error ? error.message : String(error) }, true)
  }
  const baseDir =
    typeof args.directory === "string" && args.directory.trim()
      ? path.resolve(ctx.cwd ?? process.cwd(), args.directory.trim())
      : ctx.cwd ?? process.cwd()
  const scope = args.scope === "developer" ? "developer" : "project"

  const report = await readImprove({
    ...(since !== undefined ? { since } : {}),
    ...(typeof args.directory === "string" && args.directory.trim() ? { directory: baseDir } : {}),
    baseDir,
    scope,
    ...(ctx.homeDir ? { homeDir: ctx.homeDir } : {}),
    includePr: false,
    checkDiffKept: false,
    ai: false,
  })

  return toolResult({
    period,
    scope,
    mode: report.mode,
    sessionsAnalyzed: report.sessionsAnalyzed,
    turnsAnalyzed: report.turnsAnalyzed,
    steeringTurnsAnalyzed: report.steeringTurnsAnalyzed,
    proposalCount: report.proposals.length,
    proposals: report.proposals,
  })
}

function callSkillsLocalOverlaps(args: Record<string, unknown>, ctx: McpContext) {
  const directory =
    typeof args.directory === "string" && args.directory.trim()
      ? path.resolve(ctx.cwd ?? process.cwd(), args.directory.trim())
      : ctx.cwd ?? process.cwd()

  const inventory = discoverLocalSkills({
    directory,
    ...(ctx.homeDir ? { homeDir: ctx.homeDir } : {}),
  })

  return toolResult({
    directory,
    counts: {
      skills: inventory.skills.length,
      agents: inventory.agents.length,
      rules: inventory.rules.length,
      mcpServers: inventory.mcpServers.length,
      overlaps: inventory.overlaps.length,
      agentOverlaps: inventory.agentOverlaps.length,
      ruleOverlaps: inventory.ruleOverlaps.length,
    },
    skills: inventory.skills.map(({ content: _content, ...rest }) => rest),
    agents: inventory.agents.map(({ content: _content, ...rest }) => rest),
    rules: inventory.rules.map(({ content: _content, ...rest }) => rest),
    mcpServers: inventory.mcpServers,
    overlaps: inventory.overlaps.map((o) => ({
      slug: o.skill.slug,
      name: o.skill.name,
      origin: o.skill.origin,
      harness: o.skill.harness ?? null,
      matches: o.matches,
    })),
    agentOverlaps: inventory.agentOverlaps.map((o) => ({
      slug: o.skill.slug,
      name: o.skill.name,
      origin: o.skill.origin,
      harness: o.skill.harness ?? null,
      matches: o.matches,
    })),
    ruleOverlaps: inventory.ruleOverlaps.map((o) => ({
      slug: o.skill.slug,
      name: o.skill.name,
      origin: o.skill.origin,
      harness: o.skill.harness ?? null,
      matches: o.matches,
    })),
  })
}

async function callSkillsSearch(args: Record<string, unknown>, ctx: McpContext) {
  const cfg = loadConfig(ctx.homeDir)
  const server = resolveServerUrl(
    cfg,
    typeof args.server === "string" && args.server.trim() ? args.server.trim() : ctx.server,
  )
  const q = typeof args.q === "string" ? args.q.trim() : ""
  const kind = typeof args.kind === "string" ? args.kind.trim() : ""
  const harness = typeof args.harness === "string" ? args.harness.trim() : ""
  const tag = typeof args.tag === "string" ? args.tag.trim() : ""
  const drifted = args.drifted === true
  const sort =
    args.sort === "recent" || args.sort === "quality" || args.sort === "stars" ? args.sort : "popular"
  const rawLimit = typeof args.limit === "number" && Number.isFinite(args.limit) ? Math.floor(args.limit) : 10
  const limit = Math.max(1, Math.min(50, rawLimit))
  const fetchFn = ctx.fetchFn ?? fetch

  const sp = new URLSearchParams()
  if (q) sp.set("q", q)
  if (kind) sp.set("kind", kind)
  if (harness) sp.set("harness", harness)
  if (tag) sp.set("tag", tag)
  if (drifted) sp.set("drifted", "true")
  if (sort !== "popular") sp.set("sort", sort)
  const qs = sp.toString()
  const url = `${server}/api/v1/catalog${qs ? `?${qs}` : ""}`

  try {
    const res = await fetchFn(url, {
      headers: { accept: "application/json" },
      ...(typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
        ? { signal: AbortSignal.timeout(8_000) }
        : {}),
    })
    if (!res.ok) {
      return toolResult({
        ok: false,
        offline: true,
        server,
        query: q,
        error: `Skills catalog returned HTTP ${res.status}.`,
        items: [],
      })
    }
    const data = (await res.json()) as {
      items?: CatalogItem[]
      counts?: { total: number; repos: number }
    }
    const items = Array.isArray(data.items) ? data.items : []
    return toolResult({
      ok: true,
      offline: false,
      server,
      query: q,
      counts: data.counts ?? { total: items.length, repos: 0 },
      items: items.slice(0, limit).map((item) => ({
        id: item.id,
        slug: item.slug,
        name: item.name,
        kind: item.kind,
        description: item.description,
        githubRepo: item.githubRepo,
        githubUrl: item.githubUrl,
        authorHandle: item.authorHandle,
        invocations: item.invocations,
        uniqueUsers: item.uniqueUsers,
        steeredRate: item.steeredRate,
        ...(typeof item.undoRate === "number" && Number.isFinite(item.undoRate) ? { undoRate: item.undoRate } : {}),
        diffKeptRate: item.diffKeptRate ?? null,
      })),
    })
  } catch (error) {
    return toolResult({
      ok: false,
      offline: true,
      server,
      query: q,
      error: `Could not reach Skills at ${server}: ${error instanceof Error ? error.message : String(error)}`,
      items: [],
    })
  }
}

function stripAuditArtifact(entry: AuditArtifactEntry) {
  const { content: _content, ...record } = entry.record
  return {
    ...record,
    status: entry.status,
    uses: entry.uses,
    sessions: entry.sessions,
    ...(entry.steered !== undefined ? { steered: entry.steered } : {}),
    ageDays: entry.ageDays,
    estimatedTokens: entry.estimatedTokens,
    lines: entry.lines,
  }
}

function stripAuditRule(entry: AuditRuleEntry) {
  const { content: _content, ...record } = entry.record
  return {
    ...record,
    lines: entry.lines,
    estimatedTokens: entry.estimatedTokens,
    bloated: entry.bloated,
  }
}

async function callSetupAudit(args: Record<string, unknown>, ctx: McpContext) {
  const period = typeof args.period === "string" && args.period.trim() ? args.period.trim() : "30d"
  let since: number | undefined
  try {
    since = parsePeriod(period)
  } catch (error) {
    return toolResult({ error: error instanceof Error ? error.message : String(error) }, true)
  }
  const rawGrace = typeof args.graceDays === "number" && Number.isFinite(args.graceDays) ? Math.floor(args.graceDays) : 14
  const graceDays = Math.max(0, Math.min(365, rawGrace))
  const hasDirArg = typeof args.directory === "string" && args.directory.trim().length > 0
  const directory = hasDirArg ? path.resolve(ctx.cwd ?? process.cwd(), (args.directory as string).trim()) : ctx.cwd ?? process.cwd()
  const includeRemoteDrift = args.includeRemoteDrift !== false

  const inventory = discoverLocalSkills({
    directory,
    ...(ctx.homeDir ? { homeDir: ctx.homeDir } : {}),
  })
  const stats = readStats({
    ...(since !== undefined ? { since } : {}),
    ...(hasDirArg ? { directory } : {}),
    ...(ctx.homeDir ? { homeDir: ctx.homeDir } : {}),
    checkDiffKept: false,
  })

  let drift = null
  if (includeRemoteDrift) {
    const cfg = loadConfig(ctx.homeDir)
    const server = resolveServerUrl(
      cfg,
      typeof args.server === "string" && args.server.trim() ? args.server.trim() : ctx.server,
    )
    drift = await checkRemoteDrift(inventory, {
      server,
      ...(ctx.fetchFn ? { fetchFn: ctx.fetchFn } : {}),
    })
  }

  const report = auditLocalSetup({
    directory,
    ...(ctx.homeDir ? { homeDir: ctx.homeDir } : {}),
    period,
    graceDays,
    stats,
    inventory,
    drift,
  })

  const allArtifacts = [...report.skills, ...report.agents]
  return toolResult({
    period: report.period,
    graceDays: report.graceDays,
    directory,
    activeHarnesses: report.activeHarnesses,
    summary: report.summary,
    active: allArtifacts.filter((a) => a.status === "active").slice(0, MAX_AUDIT_ITEMS).map(stripAuditArtifact),
    recent: allArtifacts.filter((a) => a.status === "recent").slice(0, MAX_AUDIT_ITEMS).map(stripAuditArtifact),
    unused: allArtifacts.filter((a) => a.status === "unused").slice(0, MAX_AUDIT_ITEMS).map(stripAuditArtifact),
    rules: {
      totalLines: report.rules.totalLines,
      totalTokens: report.rules.totalTokens,
      items: report.rules.items.slice(0, MAX_AUDIT_ITEMS).map(stripAuditRule),
    },
    parityGaps: report.parityGaps.slice(0, MAX_AUDIT_ITEMS),
    overlaps: report.overlaps.slice(0, MAX_AUDIT_ITEMS),
    securityIssues: report.securityIssues.slice(0, MAX_AUDIT_ITEMS),
    brokenSymlinks: report.brokenSymlinks.slice(0, MAX_AUDIT_ITEMS),
    drift: report.drift ? { ...report.drift, items: report.drift.items.slice(0, MAX_AUDIT_ITEMS) } : null,
  })
}

async function callSkillsRecommend(args: Record<string, unknown>, ctx: McpContext) {
  const period = typeof args.period === "string" && args.period.trim() ? args.period.trim() : "30d"
  let since: number | undefined
  try {
    since = parsePeriod(period)
  } catch (error) {
    return toolResult({ error: error instanceof Error ? error.message : String(error) }, true)
  }
  const rawLimit = typeof args.limit === "number" && Number.isFinite(args.limit) ? Math.floor(args.limit) : 8
  const limit = Math.max(1, Math.min(20, rawLimit))
  const hasDirArg = typeof args.directory === "string" && args.directory.trim().length > 0
  const directory = hasDirArg ? path.resolve(ctx.cwd ?? process.cwd(), (args.directory as string).trim()) : ctx.cwd ?? process.cwd()
  const cfg = loadConfig(ctx.homeDir)
  const server = resolveServerUrl(
    cfg,
    typeof args.server === "string" && args.server.trim() ? args.server.trim() : ctx.server,
  )

  const stats = readStats({
    ...(since !== undefined ? { since } : {}),
    ...(hasDirArg ? { directory } : {}),
    ...(ctx.homeDir ? { homeDir: ctx.homeDir } : {}),
    checkDiffKept: false,
  })
  const inventory = discoverLocalSkills({
    directory,
    ...(ctx.homeDir ? { homeDir: ctx.homeDir } : {}),
  })

  const weeks = weeksFromPeriod(since, stats.until, { maxWeeks: 12, defaultWeeks: 12 })
  const res = await fetchPeerRecommendations(stats, inventory, {
    server,
    weeks,
    limit,
    ...(ctx.fetchFn ? { fetchFn: ctx.fetchFn } : {}),
  })

  return toolResult({
    ok: res.ok,
    offline: Boolean(res.offline),
    ...(res.error ? { error: res.error } : {}),
    server,
    period,
    weeks: res.data.weeks,
    peerPoolSize: res.data.peerPoolSize,
    signals: res.request,
    items: res.data.items,
  })
}

interface ResolvedDiffDoc {
  readonly source: "local" | "remote"
  readonly id: string
  readonly slug: string
  readonly name: string
  readonly kind: string
  readonly description: string
  readonly tags: ReadonlyArray<string>
  readonly content: string
  readonly filePath?: string
  readonly githubRepo?: string | null
  readonly githubUrl?: string | null
}

function findLocalDiffDoc(ref: string, inventory: LocalSkillInventory): ResolvedDiffDoc | null {
  const norm = slugify(ref)
  const all = [...inventory.skills, ...inventory.agents, ...inventory.rules]
  const match =
    inventory.bySlug.get(ref) ??
    inventory.agentsBySlug.get(ref) ??
    inventory.rulesBySlug.get(ref) ??
    inventory.bySlug.get(norm) ??
    inventory.agentsBySlug.get(norm) ??
    inventory.rulesBySlug.get(norm) ??
    all.find((r) => r.slug.toLowerCase() === ref.toLowerCase() || r.name.toLowerCase() === ref.toLowerCase())
  if (!match) return null
  return {
    source: "local",
    id: match.id,
    slug: match.slug,
    name: match.name,
    kind: match.kind,
    description: match.description,
    tags: match.tags,
    content: match.content,
    filePath: match.filePath,
    ...(match.githubRepo ? { githubRepo: match.githubRepo } : {}),
  }
}

async function resolveDiffDoc(
  ref: string,
  inventory: LocalSkillInventory,
  server: string,
  fetchFn: typeof fetch,
  mode: "auto" | "local" | "remote" = "auto",
): Promise<{ readonly ok: true; readonly doc: ResolvedDiffDoc } | { readonly ok: false; readonly offline: boolean; readonly error: string }> {
  if (mode !== "remote") {
    const local = findLocalDiffDoc(ref, inventory)
    if (local) return { ok: true, doc: local }
    if (mode === "local") {
      return { ok: false, offline: false, error: `"${ref}" not found locally.` }
    }
  }

  const url = `${server}/api/v1/catalog/${encodeURIComponent(ref)}`
  try {
    const res = await fetchFn(url, {
      headers: { accept: "application/json" },
      ...(typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
        ? { signal: AbortSignal.timeout(8_000) }
        : {}),
    })
    if (!res.ok) {
      return {
        ok: false,
        offline: res.status >= 500,
        error: `"${ref}" not found ${mode === "remote" ? "in catalog" : "locally or in catalog"} at ${server} (HTTP ${res.status}).`,
      }
    }
    const body = (await res.json()) as { item?: CatalogItem } | CatalogItem
    const item = "item" in body && body.item ? body.item : (body as CatalogItem)
    if (!item || typeof item.content !== "string") {
      return { ok: false, offline: false, error: `Catalog response for "${ref}" did not include content.` }
    }
    return {
      ok: true,
      doc: {
        source: "remote",
        id: item.id,
        slug: item.slug,
        name: item.name,
        kind: item.kind,
        description: item.description ?? "",
        tags: item.tags ?? [],
        content: item.content,
        githubRepo: item.githubRepo,
        githubUrl: item.githubUrl,
      },
    }
  } catch (error) {
    return {
      ok: false,
      offline: true,
      error: `"${ref}" could not be fetched from ${server}: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
}

interface CompactDiffHunk {
  readonly oldStart: number
  readonly newStart: number
  readonly lines: ReadonlyArray<string>
}

function buildCompactDiffHunks(
  diff: ReadonlyArray<DiffLine>,
  contextRadius = 3,
  maxLines = 120,
): { readonly hunks: CompactDiffHunk[]; readonly truncated: boolean } {
  const changeIndices: number[] = []
  for (let i = 0; i < diff.length; i++) {
    if (diff[i]!.type !== "context") changeIndices.push(i)
  }
  if (changeIndices.length === 0) return { hunks: [], truncated: false }

  const ranges: Array<[number, number]> = []
  for (const idx of changeIndices) {
    const start = Math.max(0, idx - contextRadius)
    const end = Math.min(diff.length - 1, idx + contextRadius)
    const prev = ranges.at(-1)
    if (prev && start <= prev[1] + 1) {
      prev[1] = Math.max(prev[1], end)
    } else {
      ranges.push([start, end])
    }
  }

  const hunks: CompactDiffHunk[] = []
  let emitted = 0
  let truncated = false
  for (const [start, end] of ranges) {
    if (emitted >= maxLines) {
      truncated = true
      break
    }
    const slice = diff.slice(start, end + 1)
    const firstOld = slice.find((l) => l.oldLine !== null)?.oldLine ?? 1
    const firstNew = slice.find((l) => l.newLine !== null)?.newLine ?? 1
    const lines: string[] = []
    for (const line of slice) {
      if (emitted >= maxLines) {
        truncated = true
        break
      }
      const prefix = line.type === "add" ? "+" : line.type === "remove" ? "-" : " "
      const text = line.text.length > MAX_DIFF_LINE_CHARS ? `${line.text.slice(0, MAX_DIFF_LINE_CHARS - 1)}…` : line.text
      lines.push(`${prefix} ${text}`)
      emitted++
    }
    hunks.push({ oldStart: firstOld, newStart: firstNew, lines })
  }
  return { hunks, truncated }
}

async function callSkillsDiff(args: Record<string, unknown>, ctx: McpContext) {
  const refA = typeof args.a === "string" ? args.a.trim() : ""
  const refB = typeof args.b === "string" ? args.b.trim() : ""
  if (!refA || !refB) {
    return toolResult({ ok: false, error: "Both `a` and `b` slugs or IDs are required." }, true)
  }

  const directory =
    typeof args.directory === "string" && args.directory.trim()
      ? path.resolve(ctx.cwd ?? process.cwd(), args.directory.trim())
      : ctx.cwd ?? process.cwd()
  const cfg = loadConfig(ctx.homeDir)
  const server = resolveServerUrl(
    cfg,
    typeof args.server === "string" && args.server.trim() ? args.server.trim() : ctx.server,
  )
  const fetchFn = ctx.fetchFn ?? fetch

  const inventory = discoverLocalSkills({
    directory,
    ...(ctx.homeDir ? { homeDir: ctx.homeDir } : {}),
  })

  const explicitRemoteA = args.remoteA === true
  const explicitRemoteB = args.remoteB === true
  const sameSlug = slugify(refA) === slugify(refB) || refA.toLowerCase() === refB.toLowerCase()
  const modeA = explicitRemoteA ? "remote" : sameSlug && !explicitRemoteB ? "local" : "auto"
  const modeB = explicitRemoteB || (sameSlug && !explicitRemoteA) ? "remote" : "auto"

  const [resA, resB] = await Promise.all([
    resolveDiffDoc(refA, inventory, server, fetchFn, modeA),
    resolveDiffDoc(refB, inventory, server, fetchFn, modeB),
  ])
  if (!resA.ok) {
    return toolResult({ ok: false, offline: resA.offline, error: resA.error, a: refA, b: refB }, true)
  }
  if (!resB.ok) {
    return toolResult({ ok: false, offline: resB.offline, error: resB.error, a: refA, b: refB }, true)
  }

  const diff = computeLineDiff(resA.doc.content, resB.doc.content)
  const similarity = computeDocSimilarity(resA.doc, resB.doc)
  let addedLines = 0
  let removedLines = 0
  let contextLines = 0
  for (const line of diff) {
    if (line.type === "add") addedLines++
    else if (line.type === "remove") removedLines++
    else contextLines++
  }
  const { hunks, truncated } = buildCompactDiffHunks(diff)
  const stripDoc = ({ content: _content, ...meta }: ResolvedDiffDoc) => meta

  return toolResult({
    ok: true,
    a: stripDoc(resA.doc),
    b: stripDoc(resB.doc),
    similarity,
    stats: {
      addedLines,
      removedLines,
      contextLines,
      totalChanges: addedLines + removedLines,
      identical: addedLines === 0 && removedLines === 0,
    },
    hunks,
    truncated,
  })
}

export async function handleMcpMessage(raw: unknown, ctx: McpContext = {}): Promise<JsonRpcResponse | null> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return jsonRpcError(null, -32600, "Invalid Request: expected JSON-RPC 2.0 object.")
  }

  const req = raw as Record<string, unknown>
  const hasId = "id" in req && req.id !== undefined
  const id = hasId && (typeof req.id === "string" || typeof req.id === "number" || req.id === null) ? req.id : null

  if (req.jsonrpc !== "2.0" || typeof req.method !== "string" || !req.method) {
    return jsonRpcError(id, -32600, "Invalid Request: missing jsonrpc '2.0' or method.")
  }

  const method = req.method
  const params =
    req.params && typeof req.params === "object" && !Array.isArray(req.params)
      ? (req.params as Record<string, unknown>)
      : {}

  // JSON-RPC notifications (lacking id, or notifications/*) receive no response
  if (!hasId || method === "notifications/initialized" || method === "notifications/cancelled") {
    return null
  }

  switch (method) {
    case "initialize": {
      const requestedVersion =
        typeof params.protocolVersion === "string" && params.protocolVersion.trim()
          ? params.protocolVersion.trim()
          : MCP_PROTOCOL_VERSION
      return jsonRpcResult(id, {
        protocolVersion: requestedVersion,
        capabilities: {
          tools: { listChanged: false },
        },
        serverInfo: MCP_SERVER_INFO,
      })
    }

    case "ping": {
      return jsonRpcResult(id, {})
    }

    case "tools/list": {
      return jsonRpcResult(id, { tools: MCP_TOOLS })
    }

    case "tools/call": {
      const toolName = typeof params.name === "string" ? params.name : ""
      const toolArgs =
        params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments)
          ? (params.arguments as Record<string, unknown>)
          : {}

      try {
        switch (toolName) {
          case "stats_summary":
            return jsonRpcResult(id, await callStatsSummary(toolArgs, ctx))
          case "improve_mine":
            return jsonRpcResult(id, await callImproveMine(toolArgs, ctx))
          case "skills_local_overlaps":
            return jsonRpcResult(id, callSkillsLocalOverlaps(toolArgs, ctx))
          case "skills_search":
            return jsonRpcResult(id, await callSkillsSearch(toolArgs, ctx))
          case "setup_audit":
            return jsonRpcResult(id, await callSetupAudit(toolArgs, ctx))
          case "skills_recommend":
            return jsonRpcResult(id, await callSkillsRecommend(toolArgs, ctx))
          case "skills_diff":
            return jsonRpcResult(id, await callSkillsDiff(toolArgs, ctx))
          default:
            return jsonRpcError(id, -32602, `Unknown tool: ${toolName || "(missing)"}`)
        }
      } catch (error) {
        return jsonRpcError(id, -32603, error instanceof Error ? error.message : String(error))
      }
    }

    default: {
      return jsonRpcError(id, -32601, `Method not found: ${method}`)
    }
  }
}

export async function runMcp(argv: string[], cwd = process.cwd(), options: McpContext = {}): Promise<number> {
  let values: {
    project?: string
    server?: string
    help: boolean
  }
  try {
    const parsed = parseArgs({
      args: argv,
      allowPositionals: false,
      options: {
        project: { type: "string" },
        server: { type: "string" },
        help: { type: "boolean", short: "h", default: false },
      },
    })
    values = parsed.values as typeof values
  } catch (error) {
    console.error(`skills mcp: ${error instanceof Error ? error.message : String(error)}`)
    console.error("Run `skills mcp --help` for usage.")
    return 2
  }

  if (values.help) {
    console.log(MCP_HELP)
    return 0
  }

  const ctx: McpContext = {
    cwd: values.project ? path.resolve(cwd, values.project) : options.cwd ?? cwd,
    ...(options.homeDir ? { homeDir: options.homeDir } : {}),
    ...(values.server ? { server: values.server } : options.server ? { server: options.server } : {}),
    ...(options.fetchFn ? { fetchFn: options.fetchFn } : {}),
  }

  const rl = createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  })

  for await (const rawLine of rl) {
    const line = rawLine.trim()
    if (!line) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      const errResp = jsonRpcError(null, -32700, "Parse error: invalid JSON.")
      process.stdout.write(`${JSON.stringify(errResp)}\n`)
      continue
    }
    const response = await handleMcpMessage(parsed, ctx)
    if (response !== null) {
      process.stdout.write(`${JSON.stringify(response)}\n`)
    }
  }

  return 0
}
