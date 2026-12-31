import path from "node:path"
import { parseArgs } from "node:util"
import {
  ALL_COLLECTOR_SOURCES,
  analyzeImprove,
  applyImproveProposal,
  auditLocalSetup,
  buildBenchmarkImproveProposals,
  buildInvestigationPrompt,
  checkRemoteDrift,
  collectAllHarnesses,
  compareStatsToBenchmarks,
  computeStats,
  discoverLocalSkills,
  evaluateJournalImpact,
  fetchPeerRecommendations,
  formatBenchmarkComparison,
  formatImproveReport,
  formatJournalImpact,
  launchInteractiveAgent,
  parsePeriod,
  recordSetupChange,
  weeksFromPeriod,
  type BenchmarkComparison,
  type BenchmarkFormat,
  type ImproveFormat,
  type ImproveReport,
  type ImproveScope,
  type SetupAuditReport,
} from "@mi-share/core"
import type { PeerRecommendation } from "@mi-share/shared"
import { loadConfig, resolveServerUrl } from "./config"
import { supportsColor } from "./logo"
import {
  createCollectProgressUpdater,
  createProgressTracker,
  formatCount,
  shortServerLabel,
  summarizeCollectorDataset,
  type ProgressStep,
} from "./progress"
import { fetchCommunityBenchmarks, type CliFetchOptions } from "./stats"

const FORMATS = ["text", "md", "json"] as const
const SCOPES = ["project", "developer"] as const

export const IMPROVE_HELP = `skills improve [options]

Mine your local sessions across all installed harnesses (plus optional merged PR reviews via \`gh\`)
for concrete improvements to AGENTS.md, permissions, skills, subagents, and model routing.

Runs fast local mining by default without calling any LLM. On-demand AI options:
  --ai                      Refine findings via an auto-detected installed harness CLI
  --agent                   Launch an interactive investigation in an installed harness CLI

Options:
      --period <period>        7d, 30d, 4w, … or all (default: 30d)
      --project [dir]          Only sessions in this project (default: cwd)
      --pr                     Also mine human review comments from recent merged PRs via \`gh\`
      --scope <scope>          project | developer (default: project)
      --sources <list>         Comma-separated sources (${ALL_COLLECTOR_SOURCES.join(",")})
      --compare                Augment proposals with community skill upgrade & model-fit benchmarks
      --server <url>           Override Skills server URL for --compare
      --format <format>        text | md | json (default: text)
      --json                   Shortcut for --format json
      --apply <id|all>         Apply one proposal by id, or all proposals
      --ai                     Run one-shot LLM synthesis via an installed harness CLI
      --agent                  Launch an interactive investigation session
      --harness <harness[/m]>  Harness (or harness/model) for --ai or --agent
  -h, --help                   Show this help`

export async function runImprove(argv: string[], cwd = process.cwd(), options: CliFetchOptions = {}): Promise<number> {
  let values: ReturnType<typeof parseImprove>["values"]
  let positionals: string[]
  try {
    const parsed = parseImprove(argv)
    values = parsed.values
    positionals = parsed.positionals
  } catch (error) {
    console.error(`mi-share improve: ${error instanceof Error ? error.message : String(error)}`)
    console.error("Run `mi-share improve --help` for usage.")
    return 2
  }

  if (values.help) {
    console.log(IMPROVE_HELP)
    return 0
  }

  const nowMs = options.nowMs ?? Date.now()
  let since: number | undefined
  try {
    since = parsePeriod(values.period, nowMs)
  } catch (error) {
    console.error(`mi-share improve: ${error instanceof Error ? error.message : String(error)}`)
    return 2
  }

  const directory = values.project ? path.resolve(cwd, positionals[0] ?? ".") : undefined
  const baseDir = directory ?? cwd
  const scope = values.scope as ImproveScope
  const sources = values.sources
    ? values.sources
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : undefined

  const format = values.json ? "json" : values.format
  const progress = createProgressTracker({ enabled: format !== "json" })

  const collectStep = progress.start("Scanning harnesses")
  const dataset = collectAllHarnesses({
    ...(since !== undefined ? { since } : {}),
    ...(directory ? { directory } : {}),
    ...(sources?.length ? { sources } : {}),
    ...(options.homeDir ? { homeDir: options.homeDir } : {}),
    onProgress: createCollectProgressUpdater(collectStep),
  })
  collectStep.succeed(summarizeCollectorDataset(dataset), "Scanned harnesses")

  const inventory = discoverLocalSkills({
    directory: baseDir,
    ...(options.homeDir ? { homeDir: options.homeDir } : {}),
  })
  const stats = computeStats(dataset, {
    ...(since !== undefined ? { since } : {}),
    ...(directory ? { directory } : {}),
    ...(sources?.length ? { sources } : {}),
    ...(options.homeDir ? { homeDir: options.homeDir } : {}),
    now: nowMs,
    checkDiffKept: true,
  })
  const needsDossier = values.agent || values.ai
  let recommendations: ReadonlyArray<PeerRecommendation> = []
  let drift = null
  if (values.compare && needsDossier) {
    const cfg = loadConfig(options.homeDir)
    const server = resolveServerUrl(cfg, values.server)
    const weeks = weeksFromPeriod(since, nowMs, { maxWeeks: 12 })
    const fetchFn = options.fetchFn ?? fetch
    const dossierStep = progress.start("Fetching peer recommendations & drift", shortServerLabel(server))
    const [recRes, driftRes] = await Promise.all([
      fetchPeerRecommendations(stats, inventory, { server, weeks, limit: 6, fetchFn }),
      checkRemoteDrift(inventory, { server, fetchFn }),
    ])
    if (recRes.ok) recommendations = recRes.data.items
    drift = driftRes
    if (!recRes.ok && driftRes.offline) {
      dossierStep.warn("offline — continuing with local data", "Peer signals unavailable")
    } else {
      dossierStep.succeed(
        `${recommendations.length} recommendations · ${driftRes.checked} drift checks`,
        "Fetched peer signals",
      )
    }
  }

  const audit: SetupAuditReport = auditLocalSetup({
    directory: baseDir,
    ...(options.homeDir ? { homeDir: options.homeDir } : {}),
    period: values.period,
    now: nowMs,
    stats,
    inventory,
    drift,
    scanBrokenSymlinks: needsDossier,
    scanSecurity: needsDossier,
  })

  let analyzeStep: ProgressStep | null = null
  let prStep: ProgressStep | null = null
  let aiStep: ProgressStep | null = null

  let report: ImproveReport = await analyzeImprove(dataset, {
    ...(since !== undefined ? { since } : {}),
    until: nowMs,
    ...(directory ? { directory } : {}),
    baseDir,
    scope,
    ...(sources?.length ? { sources } : {}),
    ...(options.homeDir ? { homeDir: options.homeDir } : {}),
    stats,
    inventory,
    audit,
    ...(recommendations.length > 0 ? { recommendations } : {}),
    includePr: values.pr,
    includeApplied: Boolean(values.apply),
    ai: values.ai,
    ...(values.harness ? { harnessSpec: values.harness } : {}),
    onImproveProgress: (ev) => {
      if (ev.phase === "analyze_start") {
        analyzeStep = progress.start("Mining workflow patterns", values.period)
      } else if (ev.phase === "analyze_done") {
        analyzeStep?.succeed(
          `${formatCount(ev.sessions ?? 0)} sessions, ${formatCount(ev.proposals ?? 0)} proposals`,
          "Mined workflow patterns",
        )
        analyzeStep = null
      } else if (ev.phase === "pr_start") {
        prStep = progress.start("Fetching merged PR review comments", "gh")
      } else if (ev.phase === "pr_done") {
        prStep?.succeed(
          ev.prComments ? `${formatCount(ev.prComments)} human review comments` : (ev.detail ?? "0 comments"),
          "Mined PR reviews",
        )
        prStep = null
      } else if (ev.phase === "ai_start") {
        aiStep = progress.start("Synthesizing improvements with AI", ev.harness ?? "auto harness")
      } else if (ev.phase === "ai_done") {
        if (ev.detail) {
          aiStep?.warn(ev.detail, "AI synthesis")
        } else {
          aiStep?.succeed(
            `${ev.harness ?? "harness"} · ${formatCount(ev.proposals ?? 0)} proposals`,
            "Synthesized with AI",
          )
        }
        aiStep = null
      }
    },
  })

  let comparison: BenchmarkComparison | null = null
  let benchmarkError: string | null = null

  if (values.compare) {
    const cfg = loadConfig(options.homeDir)
    const server = resolveServerUrl(cfg, values.server)
    const weeks = weeksFromPeriod(since, report.until)
    const benchStep = progress.start("Fetching community benchmarks", shortServerLabel(server))
    const fetched = await fetchCommunityBenchmarks(server, weeks, options.fetchFn ?? fetch)
    if (fetched.ok) {
      comparison = compareStatsToBenchmarks(stats, fetched.data, inventory)
      const communityProposals = buildBenchmarkImproveProposals(comparison, scope, {
        inventory,
        baseDir,
        ...(options.homeDir ? { homeDir: options.homeDir } : {}),
      })
      if (communityProposals.length > 0) {
        const existingIds = new Set(report.proposals.map((p) => p.id))
        const added = communityProposals.filter((p) => !existingIds.has(p.id))
        if (added.length > 0) {
          report = { ...report, proposals: [...report.proposals, ...added] }
        }
      }
      benchStep.succeed(`${weeks}w window · ${shortServerLabel(server)}`, "Fetched community benchmarks")
    } else {
      benchmarkError = fetched.message
      benchStep.warn("showing local results only", "Community benchmarks unavailable")
    }
  }

  progress.finish()

  if (values.agent) {
    const prompt = buildInvestigationPrompt(report, {
      scope,
      directory: baseDir,
      audit,
      ...(recommendations.length > 0 ? { recommendations } : {}),
    })
    try {
      const res = launchInteractiveAgent({
        prompt,
        cwd: baseDir,
        ...(values.harness ? { harnessSpec: values.harness } : {}),
      })
      return res.exitCode
    } catch (error) {
      console.error(`mi-share improve: ${error instanceof Error ? error.message : String(error)}`)
      return 1
    }
  }

  if (values.apply) {
    const selected =
      values.apply === "all"
        ? report.proposals
        : report.proposals.filter((p) => p.id === values.apply)
    if (values.apply !== "all" && selected.length === 0) {
      const available = report.proposals.map((p) => p.id).join(", ")
      console.error(
        `mi-share improve: unknown proposal id "${values.apply}"${available ? ` (available: ${available})` : " (no proposals available)"}`,
      )
      return 2
    }

    const applicable = selected.filter((p) => p.autoApply !== false)
    const advisory = selected.filter((p) => p.autoApply === false)

    const applied = applicable.map((p) => ({
      id: p.id,
      kind: p.kind,
      title: p.title,
      targetPath: p.targetPath,
      ...applyImproveProposal(p, baseDir, { ...(options.homeDir ? { homeDir: options.homeDir } : {}) }),
    }))
    const changed = applied.filter((item) => item.action === "created" || item.action === "updated")
    if (changed.length > 0) {
      try {
        const targets = [...new Set(changed.map((c) => c.targetPath))]
        recordSetupChange(
          {
            action: "improve_apply",
            target: targets.slice(0, 3).join(", "),
            summary:
              changed.length === 1
                ? `${changed[0]!.id}: ${changed[0]!.title}`
                : `Applied ${changed.length} proposals: ${changed.map((c) => c.id).slice(0, 5).join(", ")}`,
            stats,
          },
          {
            ...(options.homeDir ? { homeDir: options.homeDir } : {}),
            now: nowMs,
          },
        )
      } catch {}
    }

    const appliedOutput = applied.map(({ id, kind, path: destPath, action }) => ({ id, kind, path: destPath, action }))
    const skippedAdvisory = advisory.map((p) => ({
      id: p.id,
      kind: p.kind,
      title: p.title,
      action: p.actionHint ?? "skills improve --agent",
    }))

    if (format === "json") {
      process.stdout.write(
        `${JSON.stringify({ applied: appliedOutput, ...(skippedAdvisory.length > 0 ? { skippedAdvisory } : {}) }, null, 2)}\n`,
      )
      return 0
    }

    if (values.apply !== "all" && skippedAdvisory.length > 0) {
      const adv = skippedAdvisory[0]!
      process.stdout.write(
        `Advisory proposal "${adv.id}" is not auto-applied to live prompt/skill files.\nRun: ${adv.action}\n`,
      )
      return 0
    }

    if (appliedOutput.length === 0 && skippedAdvisory.length === 0) {
      process.stdout.write("No proposals to apply.\n")
    } else {
      for (const item of appliedOutput) {
        process.stdout.write(`${item.action.padEnd(9)} ${item.id} -> ${item.path}\n`)
      }
      if (skippedAdvisory.length > 0) {
        process.stdout.write(
          `\nSkipped ${skippedAdvisory.length} advisory proposal${skippedAdvisory.length === 1 ? "" : "s"} (not written into live prompt/skill files):\n`,
        )
        for (const adv of skippedAdvisory) {
          process.stdout.write(`  • ${adv.id} — run: ${adv.action}\n`)
        }
      }
    }
    return 0
  }

  const recentImpact = evaluateJournalImpact(stats, {
    ...(options.homeDir ? { homeDir: options.homeDir } : {}),
    now: nowMs,
  })

  if (format === "json") {
    const output = {
      ...report,
      ...(values.compare
        ? {
            benchmarks: comparison,
            ...(benchmarkError ? { benchmarkError } : {}),
          }
        : {}),
      ...(recentImpact.length > 0 ? { recentImpact } : {}),
    }
    process.stdout.write(`${JSON.stringify(output, null, 2)}\n`)
    return 0
  }

  const color = format === "text" && supportsColor(process.stdout)
  process.stdout.write(formatImproveReport(report, format as ImproveFormat, { color }))

  if (recentImpact.length > 0) {
    process.stdout.write(`\n${formatJournalImpact(recentImpact, format as ImproveFormat, { color })}`)
  }

  if (comparison) {
    process.stdout.write(`\n${formatBenchmarkComparison(comparison, format as BenchmarkFormat)}`)
  } else if (benchmarkError) {
    process.stderr.write(`\nskills improve --compare: ${benchmarkError}\n`)
  }

  return 0
}

function parseImprove(argv: string[]) {
  const res = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      period: { type: "string", default: "30d" },
      format: { type: "string", default: "text" },
      json: { type: "boolean", default: false },
      scope: { type: "string", default: "project" },
      project: { type: "boolean", default: false },
      pr: { type: "boolean", default: false },
      sources: { type: "string" },
      compare: { type: "boolean", default: false },
      server: { type: "string" },
      apply: { type: "string" },
      ai: { type: "boolean", default: false },
      agent: { type: "boolean", default: false },
      harness: { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
  })
  if (!FORMATS.includes(res.values.format as (typeof FORMATS)[number])) {
    throw new Error(`unknown format: ${res.values.format}`)
  }
  if (!SCOPES.includes(res.values.scope as (typeof SCOPES)[number])) {
    throw new Error(`unknown scope: ${res.values.scope}`)
  }
  if (res.values.ai && res.values.agent) {
    throw new Error("--ai and --agent cannot be combined")
  }
  if (res.values.apply && res.values.agent) {
    throw new Error("--apply and --agent cannot be combined")
  }
  if (res.positionals.length > (res.values.project ? 1 : 0)) {
    throw new Error(`unexpected argument: ${res.positionals.at(-1)}`)
  }
  return res
}
