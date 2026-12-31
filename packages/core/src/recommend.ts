// Sanitized peer workflow recommendations client (`skills recommend`, `improve`, and `skills mcp`).
// Extracts strictly non-PII behavioral signals from local Stats + LocalSkillInventory,
// validates them with scanIngestPayload(), and queries POST /api/v1/recommendations.
import {
  sanitizeCommandPrefix,
  scanIngestPayload,
  slugify,
  type PeerRecommendation,
  type RecommendationReasonKind,
  type RecommendationsRequest,
  type RecommendationsResponse,
} from "@mi-share/shared"
import type { LocalSkillInventory } from "./skills"
import { weeksFromPeriod, type Stats } from "./stats"

export type RecommendFormat = "text" | "md"

export interface FormatRecommendOptions {
  readonly color?: boolean
}

export function formatInstallCommand(item: {
  readonly slug: string
  readonly kind: string
  readonly githubRepo?: string | null
}): string {
  if (item.githubRepo) {
    if (item.kind === "agent") return `skills agents install ${item.githubRepo} --agent ${item.slug}`
    if (item.kind === "rule") return `skills rules install ${item.githubRepo} --rule ${item.slug}`
    return `skills add ${item.githubRepo} --skill ${item.slug}`
  }
  if (item.kind === "agent") return `skills agents install ${item.slug}`
  if (item.kind === "rule") return `skills rules install ${item.slug}`
  return `skills add ${item.slug}`
}

export interface FetchPeerRecommendationsOptions {
  readonly server: string
  readonly weeks?: number
  readonly limit?: number
  readonly fetchFn?: (input: string | URL, init?: RequestInit) => Promise<Response>
  readonly timeoutMs?: number
}

export interface FetchPeerRecommendationsResult {
  readonly ok: boolean
  readonly offline?: boolean
  readonly error?: string
  readonly request: RecommendationsRequest
  readonly data: RecommendationsResponse
}

const REASON_LABELS: Record<RecommendationReasonKind, string> = {
  peer_pattern: "peer pattern",
  friction_match: "friction match",
  harness_fit: "harness fit",
}

function uniquePush(target: string[], seen: Set<string>, value: string, max: number): void {
  if (!value || seen.has(value) || target.length >= max) return
  seen.add(value)
  target.push(value)
}

function inferWeeks(stats: Stats, override?: number): number {
  if (typeof override === "number" && Number.isFinite(override)) {
    return Math.max(1, Math.min(12, Math.floor(override)))
  }
  return weeksFromPeriod(stats.since, stats.until, { maxWeeks: 12, defaultWeeks: 4 })
}

export function buildRecommendationsRequest(
  stats: Stats,
  inventory?: LocalSkillInventory,
  options: { readonly weeks?: number; readonly limit?: number } = {},
): RecommendationsRequest {
  const weeks = inferWeeks(stats, options.weeks)
  const limit = Math.max(1, Math.min(20, Math.floor(options.limit ?? 8)))

  // Harnesses ordered by turn volume
  const harnessTurns = new Map<string, number>()
  for (const row of stats.usage) {
    const h = slugify(row.harness)
    if (!h || h === "unknown") continue
    harnessTurns.set(h, (harnessTurns.get(h) ?? 0) + row.turns)
  }
  const harnesses = [...harnessTurns.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 12)
    .map(([h]) => h)

  // Installed / observed slugs (never paths or file names with PII)
  const installedSlugs: string[] = []
  const seenSlugs = new Set<string>()
  if (inventory) {
    for (const item of [...inventory.skills, ...inventory.agents, ...inventory.rules]) {
      uniquePush(installedSlugs, seenSlugs, slugify(item.slug || item.name), 100)
    }
  }
  for (const used of stats.skills.bySkill) {
    uniquePush(installedSlugs, seenSlugs, slugify(used.name), 100)
  }

  // Sanitized bash prefixes
  const topBashPrefixes: string[] = []
  const seenBash = new Set<string>()
  for (const b of stats.tools.topBash) {
    const prefix = sanitizeCommandPrefix(b.prefix)
    if (prefix === "other" || prefix === "script") continue
    uniquePush(topBashPrefixes, seenBash, prefix, 15)
  }

  // Sanitized MCP server names from usage and local config
  const mcpServers: string[] = []
  const seenMcp = new Set<string>()
  for (const m of stats.tools.mcpServers) {
    uniquePush(mcpServers, seenMcp, slugify(m.server), 20)
  }
  for (const m of inventory?.mcpServers ?? []) {
    uniquePush(mcpServers, seenMcp, slugify(m.server), 20)
  }

  // Sanitized failed command prefixes
  const failedCommands: string[] = []
  const seenFailed = new Set<string>()
  for (const fc of stats.friction.failedCommands) {
    const prefix = sanitizeCommandPrefix(fc.key)
    if (prefix === "other" || prefix === "script") continue
    uniquePush(failedCommands, seenFailed, prefix, 15)
  }

  return {
    weeks,
    limit,
    harnesses,
    installedSlugs,
    topBashPrefixes,
    mcpServers,
    failedCommands,
  }
}

export async function fetchPeerRecommendations(
  stats: Stats,
  inventory: LocalSkillInventory | undefined,
  options: FetchPeerRecommendationsOptions,
): Promise<FetchPeerRecommendationsResult> {
  const request = buildRecommendationsRequest(stats, inventory, {
    weeks: options.weeks,
    limit: options.limit,
  })
  const weeks = request.weeks ?? 4
  const emptyData: RecommendationsResponse = { weeks, peerPoolSize: 0, items: [] }

  const scan = scanIngestPayload(request)
  if (!scan.ok) {
    return {
      ok: false,
      offline: false,
      error: `Privacy scanner rejected recommendations payload: ${scan.findings[0]?.message ?? "invalid payload"}`,
      request,
      data: emptyData,
    }
  }

  const cleanServer = options.server.replace(/\/$/, "")
  const fetchImpl = options.fetchFn ?? fetch
  const timeoutMs = options.timeoutMs ?? 8_000

  try {
    const res = await fetchImpl(`${cleanServer}/api/v1/recommendations`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify(request),
      ...(typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
        ? { signal: AbortSignal.timeout(timeoutMs) }
        : {}),
    })
    if (!res.ok) {
      return {
        ok: false,
        offline: true,
        error: `Skills recommendations returned HTTP ${res.status}.`,
        request,
        data: emptyData,
      }
    }
    const body = (await res.json()) as Partial<RecommendationsResponse>
    if (!body || typeof body !== "object" || !Array.isArray(body.items)) {
      return {
        ok: false,
        offline: true,
        error: "Invalid recommendations response from server.",
        request,
        data: emptyData,
      }
    }
    return {
      ok: true,
      request,
      data: {
        weeks: typeof body.weeks === "number" ? body.weeks : weeks,
        peerPoolSize: typeof body.peerPoolSize === "number" ? body.peerPoolSize : 0,
        items: body.items as ReadonlyArray<PeerRecommendation>,
      },
    }
  } catch (error) {
    return {
      ok: false,
      offline: true,
      error: `Could not reach ${cleanServer}: ${error instanceof Error ? error.message : String(error)}`,
      request,
      data: emptyData,
    }
  }
}

export function formatRecommendations(
  res: FetchPeerRecommendationsResult | RecommendationsResponse,
  format: RecommendFormat = "text",
  options: FormatRecommendOptions = {},
): string {
  const isResult = "data" in res && "ok" in res
  const data = isResult ? res.data : res
  const md = format === "md"
  const c = !md && Boolean(options.color)
  const paint = (code: string, text: string) => (c ? `\x1b[${code}m${text}\x1b[0m` : text)
  const bold = (t: string) => paint("1", t)
  const dim = (t: string) => paint("2", t)
  const cyan = (t: string) => paint("36", t)
  const green = (t: string) => paint("32", t)
  const yellow = (t: string) => paint("33", t)
  const blue = (t: string) => paint("38;2;92;158;255", t)
  const red = (t: string) => paint("31", t)

  const out: string[] = []

  const headerMeta = `${data.weeks}w · ${data.peerPoolSize} peer${data.peerPoolSize === 1 ? "" : "s"}`
  out.push(
    md
      ? `# Peer Recommendations (${headerMeta})`
      : `${bold("Peer Recommendations")} ${dim(`(${headerMeta})`)}`,
  )

  if (isResult && !res.ok) {
    out.push(
      res.offline
        ? yellow(`Recommendations unavailable offline (${res.error ?? "server unreachable"}).`)
        : red(`Recommendations blocked: ${res.error ?? "unknown error"}`),
    )
    return `${out.join("\n")}\n`
  }

  if (data.items.length === 0) {
    out.push(dim("No peer recommendations matched your current stack in this window."))
    return `${out.join("\n")}\n`
  }

  const paintReason = (kind: RecommendationReasonKind, label: string) => {
    if (!c) return `(${label})`
    if (kind === "friction_match") return yellow(`(${label})`)
    if (kind === "harness_fit") return green(`(${label})`)
    return blue(`(${label})`)
  }

  for (const rec of data.items) {
    const { item } = rec
    const reasonTag = REASON_LABELS[rec.reasonKind] ?? rec.reasonKind
    const repoPart = item.githubRepo ? ` (${item.githubRepo})` : ""
    const metrics: string[] = []
    if (item.invocations > 0) {
      metrics.push(`${item.invocations} runs`, `${Math.round(item.steeredRate * 100)}% steer`)
    }
    if (item.diffKeptRate !== null) metrics.push(`${Math.round(item.diffKeptRate * 100)}% diff-kept`)
    if (rec.matchingPeers > 0) {
      metrics.push(`${rec.matchingPeers} peer${rec.matchingPeers === 1 ? "" : "s"}`)
    }
    const installCmd = formatInstallCommand(item)
    const prefix = md ? "- " : "    "

    out.push("")
    out.push(
      md
        ? `## \`${item.slug}\` [${item.kind}] — ${reasonTag}`
        : `  ${blue("•")} ${bold(item.slug)} ${cyan(`[${item.kind}]`)}${repoPart ? dim(repoPart) : ""}  ${paintReason(rec.reasonKind, reasonTag)}`,
    )
    out.push(`${prefix}${rec.reason}`)
    if (metrics.length > 0) {
      out.push(
        `${prefix}${md ? `Telemetry: ${metrics.join(" · ")}${repoPart}` : dim(metrics.join(" · "))}`,
      )
    }
    if (rec.matchedSignals.length > 0) {
      out.push(`${prefix}${dim("Matched signals:")} ${rec.matchedSignals.join(", ")}`)
    }
    out.push(`${prefix}${dim("Install:")} ${md ? `\`${installCmd}\`` : green(installCmd)}`)
  }

  return `${out.join("\n")}\n`
}
