import path from "node:path"
import { parseArgs } from "node:util"
import type { CommunityBenchmarksResponse } from "@mi-share/shared"
import {
  ALL_COLLECTOR_SOURCES,
  buildUploadPayload,
  collectAllHarnesses,
  compareStatsToBenchmarks,
  computeStats,
  discoverLocalSkills,
  formatBenchmarkComparison,
  formatStats,
  formatStatsTab,
  formatUploadPreview,
  parsePeriod,
  type BenchmarkComparison,
  type BenchmarkFormat,
  type StatsFormat,
  type StatsTab,
} from "@mi-share/core"
import pkg from "../package.json"
import { loadConfig, resolveServerUrl } from "./config"
import { collectOfflineNotices, formatTerminalNotices } from "./notify"
import {
  createCollectProgressUpdater,
  createProgressTracker,
  formatCount,
  shortServerLabel,
  summarizeCollectorDataset,
  summarizeInventory,
} from "./progress"

const FORMATS = ["text", "md", "json"] as const
type Format = (typeof FORMATS)[number]
const SECTIONS = ["all", "overview", "tools", "agents", "quality"] as const
type Section = (typeof SECTIONS)[number]

export const STATS_HELP = `mi-share stats [options]

Cross-harness agentic analytics from your local logs (Claude Code, Codex, OpenCode,
Antigravity, Pi, Cursor, Copilot). Sends nothing unless you share.

Options:
      --period <period>     7d, 30d, 4w, … or all (default: 30d)
      --format <format>     text | md | json (default: text)
      --section <section>   all | overview | tools | agents | quality (default: all)
      --project [dir]       Only sessions in this project (default: cwd)
      --sources <list>      Comma-separated sources (${ALL_COLLECTOR_SOURCES.join(",")})
      --no-diff-kept        Skip git diff-kept checks
      --compare             Compare local stats against community benchmarks (GET /api/v1/benchmarks)
      --server <url>        Override Skills server URL for --compare
      --upload-preview      Print the exact sanitized public upload payload (sends nothing)
      --attributed          Preview upload in attributed (/u/<handle>) mode
      --anonymous           Preview upload in anonymous aggregate-only mode
      --hide-cost           Omit USD spend from --upload-preview
      --leaderboard         Opt into community leaderboards in --upload-preview
  -h, --help                Show this help`

export type BenchmarkFetchFn = (input: string | URL, init?: RequestInit) => Promise<Response>

export interface CliFetchOptions {
  readonly fetchFn?: BenchmarkFetchFn
  readonly homeDir?: string
  readonly currentVersion?: string
}

export async function fetchCommunityBenchmarks(
  server: string,
  weeks = 4,
  fetchFn: BenchmarkFetchFn = fetch,
): Promise<{ readonly ok: true; readonly data: CommunityBenchmarksResponse } | { readonly ok: false; readonly message: string }> {
  const cleanServer = server.replace(/\/$/, "")
  const clampedWeeks = Math.max(1, Math.min(52, Math.floor(weeks) || 4))
  const url = `${cleanServer}/api/v1/benchmarks?weeks=${clampedWeeks}`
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
        message: `Community benchmarks server (${cleanServer}) returned HTTP ${res.status}. Showing local results only — verify --server or retry later.`,
      }
    }
    const data = (await res.json()) as CommunityBenchmarksResponse
    if (!data || typeof data !== "object" || !data.percentiles || !data.sample) {
      return {
        ok: false,
        message: `Unexpected benchmarks response from ${cleanServer}. Showing local results only.`,
      }
    }
    return { ok: true, data }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    return {
      ok: false,
      message: `Could not reach community benchmarks at ${cleanServer} (${reason}). Showing local results only — you appear offline or the server is unreachable (retry later or pass --server <url>).`,
    }
  }
}

function weeksFromSince(since: number | undefined, until: number): number {
  if (since === undefined) return 4
  const days = Math.max(1, (until - since) / 86_400_000)
  return Math.max(1, Math.min(52, Math.round(days / 7) || 1))
}

export async function runStats(argv: string[], cwd = process.cwd(), options: CliFetchOptions = {}): Promise<number> {
  let values: ReturnType<typeof parseStats>["values"]
  let positionals: string[]
  try {
    const parsed = parseStats(argv)
    values = parsed.values
    positionals = parsed.positionals
  } catch (error) {
    console.error(`mi-share stats: ${error instanceof Error ? error.message : String(error)}`)
    console.error("Run `mi-share stats --help` for usage.")
    return 2
  }

  if (values.help) {
    console.log(STATS_HELP)
    return 0
  }

  let since: number | undefined
  try {
    since = parsePeriod(values.period)
  } catch (error) {
    console.error(`mi-share stats: ${error instanceof Error ? error.message : String(error)}`)
    return 2
  }

  const directory = values.project ? path.resolve(cwd, positionals[0] ?? ".") : undefined
  const sources = values.sources
    ? values.sources
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : undefined

  const progress = createProgressTracker({ enabled: values.format !== "json" })

  const collectStep = progress.start("Scanning harnesses")
  const dataset = collectAllHarnesses({
    ...(since !== undefined ? { since } : {}),
    ...(directory ? { directory } : {}),
    ...(sources?.length ? { sources } : {}),
    ...(options.homeDir ? { homeDir: options.homeDir } : {}),
    onProgress: createCollectProgressUpdater(collectStep),
  })
  collectStep.succeed(summarizeCollectorDataset(dataset), "Scanned harnesses")

  const computeStep = progress.start("Computing analytics", values["no-diff-kept"] ? values.period : `${values.period} · git diff-kept`)
  const stats = computeStats(dataset, {
    ...(since !== undefined ? { since } : {}),
    ...(directory ? { directory } : {}),
    ...(sources?.length ? { sources } : {}),
    ...(options.homeDir ? { homeDir: options.homeDir } : {}),
    checkDiffKept: !values["no-diff-kept"],
    onDiffKeptProgress: (done, total) => {
      computeStep.update({ detail: "git diff-kept", completed: done, total, unit: "repos" })
    },
  })
  const diffNote = stats.quality.diffKept
    ? ` · ${formatCount(stats.quality.diffKept.checked)} diff-kept checks`
    : ""
  computeStep.succeed(`${formatCount(stats.turns)} turns${diffNote}`, `Computed ${values.period} analytics`)

  if (values["upload-preview"]) {
    const cfg = loadConfig(options.homeDir)
    const invStep = progress.start("Scanning local inventory")
    const inventory = discoverLocalSkills({
      ...(directory ? { directory } : {}),
      ...(options.homeDir ? { homeDir: options.homeDir } : {}),
    })
    invStep.succeed(summarizeInventory(inventory), "Local inventory")
    const mode = values.attributed ? "attributed" : values.anonymous ? "anonymous" : cfg.defaultMode
    const { payload, scan, invariants } = buildUploadPayload(stats, inventory, {
      mode,
      hideCost: values["hide-cost"] ?? cfg.hideCost,
      leaderboardOptIn: values.leaderboard ?? cfg.leaderboardOptIn,
      localSeed: cfg.localSeed,
      deviceId: cfg.deviceId,
      ...(cfg.machineLabel ? { machineLabel: cfg.machineLabel } : {}),
      clientVersion: pkg.version,
    })
    progress.finish()
    if (values.format === "json") {
      process.stdout.write(`${JSON.stringify({ scan, invariants, payload }, null, 2)}\n`)
    } else {
      process.stdout.write(formatUploadPreview(payload, scan, invariants))
    }
    return scan.ok && invariants.action !== "reject" ? 0 : 1
  }

  let comparison: BenchmarkComparison | null = null
  let benchmarkError: string | null = null

  if (values.compare) {
    const cfg = loadConfig(options.homeDir)
    const server = resolveServerUrl(cfg, values.server)
    const weeks = weeksFromSince(since, stats.until)
    const benchStep = progress.start("Fetching community benchmarks", shortServerLabel(server))
    const fetched = await fetchCommunityBenchmarks(server, weeks, options.fetchFn ?? fetch)
    if (fetched.ok) {
      const inventory = discoverLocalSkills({
        directory: directory ?? cwd,
        ...(options.homeDir ? { homeDir: options.homeDir } : {}),
      })
      comparison = compareStatsToBenchmarks(stats, fetched.data, inventory)
      benchStep.succeed(`${weeks}w window · ${shortServerLabel(server)}`, "Fetched community benchmarks")
    } else {
      benchmarkError = fetched.message
      benchStep.warn("showing local results only", "Community benchmarks unavailable")
    }
  }

  progress.finish()

  if (values.format === "json") {
    const output = values.compare
      ? {
          ...stats,
          benchmarks: comparison,
          ...(benchmarkError ? { benchmarkError } : {}),
        }
      : stats
    process.stdout.write(`${JSON.stringify(output, null, 2)}\n`)
    return 0
  }

  const rendered =
    values.section === "all"
      ? formatStats(stats, values.format as StatsFormat)
      : formatStatsTab(stats, values.section as StatsTab, values.format as StatsFormat)

  process.stdout.write(rendered)

  if (comparison) {
    process.stdout.write(`\n${formatBenchmarkComparison(comparison, values.format as BenchmarkFormat)}`)
  } else if (benchmarkError) {
    process.stderr.write(`\nmi-share stats --compare: ${benchmarkError}\n`)
  }

  if (values.format === "text" && stats.turns > 0) {
    const compareHint = values.compare ? "" : "  ·  Compare: mi-share stats --compare"
    console.log(`\nPreview public upload: mi-share stats --upload-preview${compareHint}  ·  Markdown: mi-share stats --format md`)
  }

  if (values.format === "text") {
    const cfg = loadConfig(options.homeDir)
    const offlineNotices = collectOfflineNotices(cfg, stats, {
      ...(options.currentVersion ? { currentVersion: options.currentVersion } : {}),
    })
    if (offlineNotices.length > 0) {
      process.stdout.write(`\n${formatTerminalNotices(offlineNotices)}`)
    }
  }
  return 0
}

function parseStats(argv: string[]) {
  const res = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      period: { type: "string", default: "30d" },
      format: { type: "string", default: "text" },
      section: { type: "string", default: "all" },
      project: { type: "boolean", default: false },
      sources: { type: "string" },
      "no-diff-kept": { type: "boolean", default: false },
      compare: { type: "boolean", default: false },
      server: { type: "string" },
      "upload-preview": { type: "boolean", default: false },
      attributed: { type: "boolean", default: false },
      anonymous: { type: "boolean", default: false },
      "hide-cost": { type: "boolean" },
      leaderboard: { type: "boolean" },
      help: { type: "boolean", short: "h", default: false },
    },
  })
  if (!FORMATS.includes(res.values.format as Format)) {
    throw new Error(`unknown format: ${res.values.format} (use ${FORMATS.join(", ")})`)
  }
  if (!SECTIONS.includes(res.values.section as Section)) {
    throw new Error(`unknown section: ${res.values.section} (use ${SECTIONS.join(", ")})`)
  }
  if (res.positionals.length > (res.values.project ? 1 : 0)) {
    throw new Error(`unexpected argument: ${res.positionals.at(-1)}`)
  }
  return res
}
