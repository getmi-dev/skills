// Zero-dependency local MCP server over stdio JSON-RPC 2.0 (`mi-share mcp`).
// Exposes local cross-harness stats, deterministic improvement mining, local skill overlaps,
// and offline-resilient community catalog search to any MCP-compatible editor or agent.
import path from "node:path"
import { createInterface } from "node:readline"
import { parseArgs } from "node:util"
import { discoverLocalSkills, parsePeriod, readImprove, readStats } from "@mi-share/core"
import type { CatalogItem } from "@mi-share/shared"
import { loadConfig } from "./config"

export const MCP_PROTOCOL_VERSION = "2024-11-05"
export const MCP_SERVER_INFO = {
  name: "mi-share",
  version: "0.1.0",
} as const

export const MCP_HELP = `mi-share mcp [options]

Start a local zero-dependency MCP server over stdio (JSON-RPC 2.0) exposing Mi Skills tools:
  - stats_summary           Local cross-harness analytics summary via @mi-share/core
  - improve_mine            Local deterministic workflow improvement proposals via @mi-share/core
  - skills_local_overlaps   Local discovered skills, agents, rules, MCP servers & overlap clusters
  - skills_search           Search the Mi Skills community catalog (with graceful offline handling)

Options:
      --project <dir>    Default project directory for local tools (default: cwd)
      --server <url>     Override Mi Skills server URL for \`skills_search\`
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
      "Compute local cross-harness agentic coding stats (sessions, turns, tokens, cost, cache hit rate, quality, tools, skills) via @mi-share/core.",
    inputSchema: {
      type: "object",
      properties: {
        period: { type: "string", description: "Time window such as '7d', '30d', '4w', or 'all' (default: '30d')." },
        directory: { type: "string", description: "Optional project directory filter." },
        includeMi: { type: "boolean", description: "Include local mi.db enrichment if present (default: true)." },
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
        includeMi: { type: "boolean", description: "Include local mi.db enrichment if present (default: true)." },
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
      "Search the Mi Skills public skill/agent/rule/MCP catalog (GET /api/v1/catalog) with graceful offline fallback.",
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
        server: { type: "string", description: "Optional Mi Skills server URL override." },
      },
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
  const includeMi = typeof args.includeMi === "boolean" ? args.includeMi : true

  const stats = readStats({
    ...(since !== undefined ? { since } : {}),
    ...(directory ? { directory } : {}),
    ...(ctx.homeDir ? { homeDir: ctx.homeDir } : {}),
    includeMi,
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
  const includeMi = typeof args.includeMi === "boolean" ? args.includeMi : true

  const report = await readImprove({
    ...(since !== undefined ? { since } : {}),
    ...(typeof args.directory === "string" && args.directory.trim() ? { directory: baseDir } : {}),
    baseDir,
    scope,
    ...(ctx.homeDir ? { homeDir: ctx.homeDir } : {}),
    includeMi,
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
  const server = (
    typeof args.server === "string" && args.server.trim()
      ? args.server.trim()
      : ctx.server ?? cfg.server
  ).replace(/\/$/, "")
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
        error: `Mi Skills catalog returned HTTP ${res.status}.`,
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
        undoRate: item.undoRate,
        diffKeptRate: item.diffKeptRate,
      })),
    })
  } catch (error) {
    return toolResult({
      ok: false,
      offline: true,
      server,
      query: q,
      error: `Could not reach Mi Skills at ${server}: ${error instanceof Error ? error.message : String(error)}`,
      items: [],
    })
  }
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

  // JSON-RPC notifications (no id, or notifications/*) receive no response
  if (method === "notifications/initialized" || method === "notifications/cancelled") {
    return null
  }
  if (!hasId && method.startsWith("notifications/")) {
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

      switch (toolName) {
        case "stats_summary":
          return jsonRpcResult(id, await callStatsSummary(toolArgs, ctx))
        case "improve_mine":
          return jsonRpcResult(id, await callImproveMine(toolArgs, ctx))
        case "skills_local_overlaps":
          return jsonRpcResult(id, callSkillsLocalOverlaps(toolArgs, ctx))
        case "skills_search":
          return jsonRpcResult(id, await callSkillsSearch(toolArgs, ctx))
        default:
          return jsonRpcError(id, -32602, `Unknown tool: ${toolName || "(missing)"}`)
      }
    }

    default: {
      if (!hasId) return null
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
    console.error(`mi-share mcp: ${error instanceof Error ? error.message : String(error)}`)
    console.error("Run `mi-share mcp --help` for usage.")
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
