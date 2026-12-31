// CLI commands for `skills audit`, `skills prune`, and `skills remove` (`uninstall`).
import os from "node:os"
import path from "node:path"
import { parseArgs } from "node:util"
import {
  auditLocalSetup,
  checkRemoteDrift,
  collectAllHarnesses,
  computeStats,
  discoverLocalSkills,
  evaluateJournalImpact,
  formatAuditReport,
  formatJournalImpact,
  parseGraceDays,
  parsePeriod,
  pruneLocalSetup,
  readStats,
  recordSetupChange,
  removeLocalArtifact,
  type AuditFormat,
  type LocalSkillInventory,
  type Stats,
} from "@mi-share/core"
import { formatTokens } from "@mi-share/shared"
import { loadConfig, resolveServerUrl } from "./config"
import {
  createCollectProgressUpdater,
  createProgressTracker,
  shortServerLabel,
  summarizeCollectorDataset,
  summarizeInventory,
} from "./progress"

export const AUDIT_HELP = `skills audit [options]

Audit your local skills, custom agents, and rules for unused items, rule bloat,
cross-harness parity gaps, overlaps, security findings, broken symlinks, and upstream drift.

Options:
      --period <period>     Usage lookback window: 7d, 30d, 90d, 4w, or all (default: 30d)
      --grace <window>      Skip items modified within this window (default: 14d)
      --project [dir]       Scope session analytics and inventory to this project (default: cwd)
      --offline             Skip remote upstream & fork drift checks
      --server <url>        Override Skills server URL for remote drift checks
      --format <format>     text | md | json (default: text)
      --json                Shortcut for --format json
  -h, --help                Show this help`

export const PRUNE_HELP = `skills prune [options]

Safely archive or delete unused local skills, custom agents, and broken symlinks.
Defaults to dry-run; pass --apply to modify disk. Archives to ~/.agents/.archive/ by default.

Options:
      --period <period>     Usage lookback window (default: 90d)
      --grace <window>      Skip items modified within this window (default: 14d)
      --project [dir]       Scope session analytics and inventory to this project (default: cwd)
      --apply               Apply changes (default is dry-run preview)
      --delete              Permanently delete instead of archiving under ~/.agents/.archive/
      --broken-links        Also remove dangling symlinks in skill & agent directories
      --force               Allow removing git-tracked project files
      --format <format>     text | json (default: text)
      --json                Shortcut for --format json
  -h, --help                Show this help`

export const REMOVE_HELP = `skills remove <slug> [options]   (alias: uninstall)

Safely remove a local skill, custom agent, or rule, clean up dangling harness symlinks,
and remove matching entries from skill lockfiles. Archives to ~/.agents/.archive/ by default.

Options:
      --global              Only remove global (~/.agents or harness) artifacts
      --project             Only remove project-scoped artifacts
      --dry-run             Preview what would be removed without modifying disk
      --delete              Permanently delete instead of archiving
      --force               Allow removing git-tracked project files
      --format <format>     text | json (default: text)
      --json                Shortcut for --format json
  -h, --help                Show this help`

export interface RunAuditOptions {
  readonly homeDir?: string
  readonly fetchFn?: (input: string | URL, init?: RequestInit) => Promise<Response>
  readonly nowMs?: number
  readonly statsOverride?: Stats
  readonly inventoryOverride?: LocalSkillInventory
}

export interface RunPruneOptions {
  readonly homeDir?: string
  readonly nowMs?: number
  readonly statsOverride?: Stats
  readonly inventoryOverride?: LocalSkillInventory
}

export interface RunRemoveOptions {
  readonly homeDir?: string
  readonly nowMs?: number
  readonly statsOverride?: Stats
  readonly inventoryOverride?: LocalSkillInventory
  readonly commandName?: string
}

export function loadLocalInputs(options: {
  readonly cwd: string
  readonly projectFlag: boolean
  readonly projectArg?: string
  readonly period: string
  readonly nowMs: number
  readonly homeDir: string
  readonly showProgress: boolean
  readonly statsOverride?: Stats
  readonly inventoryOverride?: LocalSkillInventory
}): {
  readonly stats: Stats
  readonly inventory: LocalSkillInventory
  readonly directory: string
  readonly progress: ReturnType<typeof createProgressTracker>
} {
  const since = parsePeriod(options.period, options.nowMs)
  const directory = options.projectFlag ? path.resolve(options.cwd, options.projectArg ?? ".") : options.cwd
  const statsDir = options.projectFlag ? directory : undefined
  const progress = createProgressTracker({ enabled: options.showProgress })

  let stats: Stats
  if (options.statsOverride) {
    stats = options.statsOverride
  } else {
    const collectStep = progress.start(`Scanning harnesses (${options.period})`)
    const dataset = collectAllHarnesses({
      ...(since !== undefined ? { since } : {}),
      ...(statsDir ? { directory: statsDir } : {}),
      homeDir: options.homeDir,
      onProgress: createCollectProgressUpdater(collectStep),
    })
    collectStep.succeed(summarizeCollectorDataset(dataset), "Scanned harnesses")

    const computeStep = progress.start("Computing usage")
    stats = computeStats(dataset, {
      ...(since !== undefined ? { since } : {}),
      ...(statsDir ? { directory: statsDir } : {}),
      homeDir: options.homeDir,
      now: options.nowMs,
      checkDiffKept: false,
    })
    computeStep.succeed(`${stats.turns} turns across ${stats.sessions} sessions`, "Computed usage")
  }

  let inventory: LocalSkillInventory
  if (options.inventoryOverride) {
    inventory = options.inventoryOverride
  } else {
    const invStep = progress.start("Scanning local inventory")
    inventory = discoverLocalSkills({
      directory,
      homeDir: options.homeDir,
    })
    invStep.succeed(summarizeInventory(inventory), "Local inventory")
  }

  return { stats, inventory, directory, progress }
}

type ParseOptionsConfig = NonNullable<Parameters<typeof parseArgs>[0]>["options"]

function parseCommandArgs<T extends Record<string, unknown>>(config: {
  readonly cmd: string
  readonly help: string
  readonly argv: string[]
  readonly options: ParseOptionsConfig
  readonly formats: ReadonlyArray<string>
}):
  | { readonly ok: true; readonly values: T; readonly positionals: string[]; readonly format: string }
  | { readonly ok: false; readonly exitCode: number } {
  let values: T
  let positionals: string[]
  try {
    const parsed = parseArgs({
      args: config.argv,
      strict: true,
      allowPositionals: true,
      options: {
        format: { type: "string", default: "text" },
        json: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
        ...config.options,
      },
    })
    values = parsed.values as unknown as T
    positionals = parsed.positionals
  } catch (error) {
    console.error(`skills ${config.cmd}: ${error instanceof Error ? error.message : String(error)}`)
    console.error(`Run \`skills ${config.cmd} --help\` for usage.`)
    return { ok: false, exitCode: 2 }
  }

  if (values.help) {
    console.log(config.help)
    return { ok: false, exitCode: 0 }
  }

  const format = values.json ? "json" : String(values.format)
  if (!config.formats.includes(format)) {
    console.error(`skills ${config.cmd}: unknown format "${format}" (use ${config.formats.join(", ")}).`)
    return { ok: false, exitCode: 2 }
  }

  return { ok: true, values, positionals, format }
}

function validateWindowArgs(
  cmd: string,
  period: string,
  grace: string,
  project: boolean,
  positionals: string[],
  nowMs: number,
): number | null {
  if (positionals.length > (project ? 1 : 0)) {
    console.error(`skills ${cmd}: unexpected argument "${positionals.at(-1)}".`)
    return null
  }
  try {
    parsePeriod(period, nowMs)
    return parseGraceDays(grace)
  } catch (error) {
    console.error(`skills ${cmd}: ${error instanceof Error ? error.message : String(error)}`)
    return null
  }
}

export async function runAudit(
  argv: string[],
  cwd = process.cwd(),
  options: RunAuditOptions = {},
): Promise<number> {
  const parsed = parseCommandArgs<{
    period: string
    grace: string
    project: boolean
    offline: boolean
    server?: string
    format: string
    json: boolean
    help: boolean
  }>({
    cmd: "audit",
    help: AUDIT_HELP,
    argv,
    formats: ["text", "md", "json"],
    options: {
      period: { type: "string", default: "30d" },
      grace: { type: "string", default: "14d" },
      project: { type: "boolean", default: false },
      offline: { type: "boolean", default: false },
      server: { type: "string" },
    },
  })
  if (!parsed.ok) return parsed.exitCode
  const { values, positionals, format } = parsed

  const nowMs = options.nowMs ?? Date.now()
  const homeDir = options.homeDir ?? os.homedir()
  const graceDays = validateWindowArgs("audit", values.period, values.grace, values.project, positionals, nowMs)
  if (graceDays === null) return 2

  const { stats, inventory, directory, progress } = loadLocalInputs({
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

  let drift = null
  if (!values.offline) {
    const cfg = loadConfig(homeDir)
    const server = resolveServerUrl(cfg, values.server)
    const driftStep = progress.start("Checking upstream drift", shortServerLabel(server))
    drift = await checkRemoteDrift(inventory, {
      server,
      ...(options.fetchFn ? { fetchFn: options.fetchFn } : {}),
    })
    if (drift.offline) {
      driftStep.warn(drift.error ?? "offline", "Skipped remote drift check")
    } else {
      const driftedCount = drift.items.filter((i) => i.status !== "up_to_date").length
      driftStep.succeed(`${drift.checked} checked · ${driftedCount} drifted`, "Checked upstream drift")
    }
  }

  const report = auditLocalSetup({
    directory,
    homeDir,
    period: values.period,
    graceDays,
    now: nowMs,
    stats,
    inventory,
    drift,
  })

  const recentImpact = evaluateJournalImpact(stats, { homeDir, now: nowMs })

  progress.finish()

  if (format === "json") {
    const output = recentImpact.length > 0 ? { ...report, recentImpact } : report
    process.stdout.write(`${JSON.stringify(output, null, 2)}\n`)
    return 0
  }

  process.stdout.write(formatAuditReport(report, format as AuditFormat))
  if (recentImpact.length > 0) {
    process.stdout.write(`\n${formatJournalImpact(recentImpact, format as AuditFormat)}`)
  }
  return 0
}

export async function runPrune(
  argv: string[],
  cwd = process.cwd(),
  options: RunPruneOptions = {},
): Promise<number> {
  const parsed = parseCommandArgs<{
    period: string
    grace: string
    project: boolean
    apply: boolean
    delete: boolean
    "broken-links": boolean
    force: boolean
    format: string
    json: boolean
    help: boolean
  }>({
    cmd: "prune",
    help: PRUNE_HELP,
    argv,
    formats: ["text", "json"],
    options: {
      period: { type: "string", default: "90d" },
      grace: { type: "string", default: "14d" },
      project: { type: "boolean", default: false },
      apply: { type: "boolean", default: false },
      delete: { type: "boolean", default: false },
      "broken-links": { type: "boolean", default: false },
      force: { type: "boolean", default: false },
    },
  })
  if (!parsed.ok) return parsed.exitCode
  const { values, positionals, format } = parsed

  const nowMs = options.nowMs ?? Date.now()
  const homeDir = options.homeDir ?? os.homedir()
  const graceDays = validateWindowArgs("prune", values.period, values.grace, values.project, positionals, nowMs)
  if (graceDays === null) return 2

  const { stats, inventory, directory, progress } = loadLocalInputs({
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

  const report = auditLocalSetup({
    directory,
    homeDir,
    period: values.period,
    graceDays,
    now: nowMs,
    stats,
    inventory,
    scanSecurity: false,
  })

  const result = pruneLocalSetup(report, {
    directory,
    homeDir,
    apply: values.apply,
    deletePermanently: values.delete,
    brokenLinks: values["broken-links"],
    force: values.force,
    now: nowMs,
  })

  if (result.applied && (result.items.length > 0 || result.brokenLinks.length > 0)) {
    try {
      const slugs = result.items.map((i) => i.slug)
      const target =
        slugs.length > 0 ? slugs.slice(0, 5).join(", ") : `${result.brokenLinks.length} broken symlink(s)`
      const actionLabel = result.mode === "delete" ? "Deleted" : "Archived"
      const parts: string[] = []
      if (result.items.length > 0) {
        parts.push(`${actionLabel} ${result.items.length} unused item${result.items.length === 1 ? "" : "s"}`)
      }
      if (result.brokenLinks.length > 0) {
        parts.push(
          `removed ${result.brokenLinks.length} broken symlink${result.brokenLinks.length === 1 ? "" : "s"}`,
        )
      }
      recordSetupChange(
        {
          action: "prune",
          target,
          summary: parts.join(", "),
          stats,
        },
        { homeDir, now: nowMs },
      )
    } catch {}
  }

  progress.finish()

  if (format === "json") {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    return 0
  }

  if (result.items.length === 0 && result.brokenLinks.length === 0 && result.skipped.length === 0) {
    console.log(`Nothing to prune (period ${values.period}, grace ${values.grace}).`)
    return 0
  }

  const verb = result.applied
    ? result.mode === "delete"
      ? "Deleted"
      : "Archived"
    : result.mode === "delete"
      ? "Would delete"
      : "Would archive"

  console.log(
    `${result.applied ? "Prune complete" : "Prune dry-run"} (${values.period}, grace ${values.grace}): ${result.items.length} item${result.items.length === 1 ? "" : "s"}, ~${formatTokens(result.estimatedTokensFreed)} tokens`,
  )
  for (const item of result.items) {
    const dest = item.archivePath ? ` → ${item.archivePath}` : ""
    console.log(`  • ${verb} ${item.slug} (${item.kind}, ${item.origin})${dest}`)
  }
  for (const skip of result.skipped) {
    console.log(`  • Skipped ${skip.slug} (${skip.origin}): ${skip.reason}`)
  }
  if (result.brokenLinks.length > 0) {
    console.log(
      `  • ${result.applied ? "Removed" : "Would remove"} ${result.brokenLinks.length} broken symlink${result.brokenLinks.length === 1 ? "" : "s"}`,
    )
  }
  if (result.applied && result.cleanedSymlinks.length > 0) {
    console.log(`Cleaned ${result.cleanedSymlinks.length} dangling symlink${result.cleanedSymlinks.length === 1 ? "" : "s"}.`)
  }
  if (result.applied && result.updatedLockfiles.length > 0) {
    console.log(`Updated lockfiles: ${result.updatedLockfiles.join(", ")}`)
  }
  if (!result.applied) {
    console.log("Re-run with --apply to execute (archives under ~/.agents/.archive/ by default).")
  }

  return 0
}

export async function runRemove(
  argv: string[],
  cwd = process.cwd(),
  options: RunRemoveOptions = {},
): Promise<number> {
  const cmdName = options.commandName ?? "remove"
  const parsed = parseCommandArgs<{
    global: boolean
    project: boolean
    "dry-run": boolean
    delete: boolean
    force: boolean
    format: string
    json: boolean
    help: boolean
  }>({
    cmd: cmdName,
    help: REMOVE_HELP,
    argv,
    formats: ["text", "json"],
    options: {
      global: { type: "boolean", default: false },
      project: { type: "boolean", default: false },
      "dry-run": { type: "boolean", default: false },
      delete: { type: "boolean", default: false },
      force: { type: "boolean", default: false },
    },
  })
  if (!parsed.ok) return parsed.exitCode
  const { values, positionals, format } = parsed

  if (values.global && values.project) {
    console.error(`skills ${cmdName}: --global and --project cannot be combined.`)
    return 2
  }
  const slug = positionals[0]
  if (!slug || positionals.length > 1) {
    console.error(`skills ${cmdName}: expected a single <slug> argument.`)
    console.error(`Run \`skills ${cmdName} --help\` for usage.`)
    return 2
  }

  const homeDir = options.homeDir ?? os.homedir()
  const nowMs = options.nowMs ?? Date.now()
  const scope = values.global ? "global" : values.project ? "project" : "all"
  const result = removeLocalArtifact(slug, {
    directory: scope === "global" ? undefined : cwd,
    homeDir,
    scope,
    dryRun: values["dry-run"],
    deletePermanently: values.delete,
    force: values.force,
    now: nowMs,
    inventory: options.inventoryOverride,
  })

  if (!values["dry-run"] && result.removed.length > 0) {
    try {
      const removeStats =
        options.statsOverride ??
        readStats({
          since: parsePeriod("7d", nowMs),
          now: nowMs,
          homeDir,
          checkDiffKept: false,
        })
      const actionLabel = result.mode === "delete" ? "Deleted" : "Archived"
      recordSetupChange(
        {
          action: "remove",
          target: slug,
          summary: `${actionLabel} ${result.removed.map((r) => `${r.slug} (${r.kind})`).join(", ")}`,
          stats: removeStats,
        },
        { homeDir, now: nowMs },
      )
    } catch {}
  }

  if (format === "json") {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    return result.found && (result.removed.length > 0 || result.skipped.length === 0) ? 0 : 1
  }

  if (!result.found) {
    console.error(`No local skill, agent, or rule found matching "${slug}".`)
    return 1
  }

  for (const item of result.removed) {
    const label =
      item.action === "archived"
        ? "Archived"
        : item.action === "deleted"
          ? "Deleted"
          : item.action === "would_archive"
            ? "Would archive"
            : "Would delete"
    const dest = item.archivePath ? ` → ${item.archivePath}` : ""
    console.log(`${label} ${item.slug} (${item.kind}, ${item.origin})${dest}`)
  }
  for (const skip of result.skipped) {
    console.error(`Skipped ${skip.slug} (${skip.origin}): ${skip.reason}`)
  }
  if (result.cleanedSymlinks.length > 0) {
    console.log(`Cleaned ${result.cleanedSymlinks.length} dangling symlink${result.cleanedSymlinks.length === 1 ? "" : "s"}.`)
  }
  if (result.updatedLockfiles.length > 0) {
    console.log(`Updated lockfiles: ${result.updatedLockfiles.join(", ")}`)
  }

  return result.removed.length > 0 ? 0 : 1
}
