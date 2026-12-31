// CLI command for `skills recommend`: privacy-sanitized peer workflow recommendations.
import os from "node:os"
import { parseArgs } from "node:util"
import {
  fetchPeerRecommendations,
  formatRecommendations,
  parsePeriod,
  weeksFromPeriod,
  type LocalSkillInventory,
  type RecommendFormat,
  type Stats,
} from "@mi-share/core"
import { loadLocalInputs } from "./audit"
import { loadConfig, resolveServerUrl } from "./config"
import { supportsColor } from "./logo"
import { shortServerLabel } from "./progress"

export const RECOMMEND_HELP = `skills recommend [options]

Get privacy-sanitized peer skill, agent, and rule recommendations matched to your
harnesses, command prefixes, MCP servers, and friction signals (zero prompts/paths/secrets sent).

Options:
      --period <period>     Usage lookback window: 7d, 30d, 90d, 4w, or all (default: 30d)
      --limit <n>           Maximum recommendations to return (1-20, default: 8)
      --project [dir]       Scope session analytics and inventory to this project (default: cwd)
      --server <url>        Override Skills server URL
      --format <format>     text | md | json (default: text)
      --json                Shortcut for --format json
  -h, --help                Show this help`

export interface RunRecommendOptions {
  readonly homeDir?: string
  readonly fetchFn?: (input: string | URL, init?: RequestInit) => Promise<Response>
  readonly nowMs?: number
  readonly statsOverride?: Stats
  readonly inventoryOverride?: LocalSkillInventory
}

export async function runRecommend(
  argv: string[],
  cwd = process.cwd(),
  options: RunRecommendOptions = {},
): Promise<number> {
  let values: {
    period: string
    limit: string
    project: boolean
    server?: string
    format: string
    json: boolean
    help: boolean
  }
  let positionals: string[]
  try {
    const parsed = parseArgs({
      args: argv,
      strict: true,
      allowPositionals: true,
      options: {
        period: { type: "string", default: "30d" },
        limit: { type: "string", default: "8" },
        project: { type: "boolean", default: false },
        server: { type: "string" },
        format: { type: "string", default: "text" },
        json: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    })
    values = parsed.values as typeof values
    positionals = parsed.positionals
  } catch (error) {
    console.error(`skills recommend: ${error instanceof Error ? error.message : String(error)}`)
    console.error("Run `skills recommend --help` for usage.")
    return 2
  }

  if (values.help) {
    console.log(RECOMMEND_HELP)
    return 0
  }

  const format = values.json ? "json" : values.format
  if (format !== "text" && format !== "md" && format !== "json") {
    console.error(`skills recommend: unknown format "${format}" (use text, md, or json).`)
    return 2
  }
  if (positionals.length > (values.project ? 1 : 0)) {
    console.error(`skills recommend: unexpected argument "${positionals.at(-1)}".`)
    return 2
  }

  const limit = Number(values.limit)
  if (!Number.isInteger(limit) || limit < 1 || limit > 20) {
    console.error(`skills recommend: --limit must be an integer between 1 and 20 (got "${values.limit}").`)
    return 2
  }

  const nowMs = options.nowMs ?? Date.now()
  const homeDir = options.homeDir ?? os.homedir()
  let since: number | undefined
  try {
    since = parsePeriod(values.period, nowMs)
  } catch (error) {
    console.error(`skills recommend: ${error instanceof Error ? error.message : String(error)}`)
    return 2
  }

  const { stats, inventory, progress } = loadLocalInputs({
    cwd,
    projectFlag: values.project,
    projectArg: positionals[0],
    period: values.period,
    nowMs,
    homeDir,
    showProgress: format !== "json",
    statsOverride: options.statsOverride,
    inventoryOverride: options.inventoryOverride,
  })

  const cfg = loadConfig(homeDir)
  const server = resolveServerUrl(cfg, values.server)
  const weeks = weeksFromPeriod(since, nowMs, { maxWeeks: 12, defaultWeeks: 12 })
  const fetchStep = progress.start("Fetching peer recommendations", shortServerLabel(server))
  const res = await fetchPeerRecommendations(stats, inventory, {
    server,
    weeks,
    limit,
    ...(options.fetchFn ? { fetchFn: options.fetchFn } : {}),
  })
  if (res.ok) {
    fetchStep.succeed(
      `${res.data.items.length} recommendation${res.data.items.length === 1 ? "" : "s"} · ${res.data.peerPoolSize} peer${res.data.peerPoolSize === 1 ? "" : "s"}`,
      "Fetched peer recommendations",
    )
  } else if (res.offline) {
    fetchStep.warn(res.error ?? "offline", "Recommendations unavailable offline")
  } else {
    fetchStep.fail(res.error ?? "blocked")
  }
  progress.finish()

  if (format === "json") {
    process.stdout.write(
      `${JSON.stringify(
        {
          ok: res.ok,
          offline: Boolean(res.offline),
          ...(res.error ? { error: res.error } : {}),
          server,
          period: values.period,
          weeks: res.data.weeks,
          peerPoolSize: res.data.peerPoolSize,
          signals: res.request,
          items: res.data.items,
        },
        null,
        2,
      )}\n`,
    )
    return !res.ok && !res.offline ? 1 : 0
  }

  const color = format === "text" && supportsColor(process.stdout)
  process.stdout.write(formatRecommendations(res, format as RecommendFormat, { color }))
  return !res.ok && !res.offline ? 1 : 0
}
