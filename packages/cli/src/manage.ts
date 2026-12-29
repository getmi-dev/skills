// Server-parity management commands: `skills claim`, `skills orgs`, and `skills config`.
import { parseArgs } from "node:util"
import { isValidMachineLabel, type CatalogItem, type ClaimableItemSummary } from "@mi-share/shared"
import {
  configDir,
  DEFAULT_SERVER_URL,
  loadConfig,
  resolveAuthToken,
  resolveEnvServer,
  resolveServerUrl,
  saveConfig,
} from "./config"
import { createProgressTracker, formatCount, shortServerLabel } from "./progress"

export const CLAIM_HELP = `skills claim <subcommand|slug> [options]

Discover, claim, or opt out indexed GitHub repositories and skills/agents/rules you own.

Subcommands:
  list                      List unclaimed indexed items matching your GitHub account
  repo <owner/repo>         Claim all indexed items from a GitHub repository you own
  <slug|id>                 Claim a single indexed catalog item
  opt-out <slug|id>         Permanently opt out a repository you own from indexing

Options:
      --server <url>        Override Skills API server URL
      --format <fmt>        text | json (default: text)
      --json                Shortcut for --format json
  -h, --help                Show this help`

export const ORGS_HELP = `skills orgs <subcommand> [options]

List and sync private GitHub Organization workspaces connected to Skills.

Subcommands:
  list                      List your accessible private GitHub Organizations (default)
  sync <org-slug>           Trigger a repository sync for a connected organization

Options:
      --server <url>        Override Skills API server URL
      --format <fmt>        text | json (default: text)
      --json                Shortcut for --format json
  -h, --help                Show this help`

export const CONFIG_HELP = `skills config <subcommand> [options]

View or update local CLI configuration (~/.config/mi-skills/config.json).

Subcommands:
  show                      Print current configuration (default)
  get <key>                 Print a single setting (server|defaultMode|hideCost|leaderboardOptIn|machineLabel)
  set <key> <value>         Update a setting
  reset-server              Reset server URL to https://skills.getmi.dev

Options:
      --format <fmt>        text | json (default: text)
      --json                Shortcut for --format json
  -h, --help                Show this help`

export interface ManageCliOptions {
  readonly homeDir?: string
  readonly fetchFn?: typeof fetch
}

export async function runClaim(argv: string[], options: ManageCliOptions = {}): Promise<number> {
  let values: { server?: string; format: string; json: boolean; help: boolean }
  let positionals: string[]
  try {
    const parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        server: { type: "string" },
        format: { type: "string", default: "text" },
        json: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    })
    values = parsed.values as typeof values
    positionals = parsed.positionals
  } catch (error) {
    console.error(`skills claim: ${error instanceof Error ? error.message : String(error)}`)
    console.error("Run `skills claim --help` for usage.")
    return 2
  }

  if (values.help || positionals.length === 0) {
    console.log(CLAIM_HELP)
    return 0
  }

  const format = values.json ? "json" : values.format
  if (format !== "text" && format !== "json") {
    console.error(`skills claim: unknown format "${format}" (use text or json).`)
    return 2
  }

  const cfg = loadConfig(options.homeDir)
  const token = resolveAuthToken(options.homeDir)
  const server = resolveServerUrl(cfg, values.server)
  const fetchFn = options.fetchFn ?? fetch

  if (!token) {
    console.error("skills claim: GitHub login required. Run `skills login` first.")
    return 1
  }

  const headers: Record<string, string> = {
    accept: "application/json",
    authorization: `Bearer ${token}`,
  }

  const sub = positionals[0]!
  const progress = createProgressTracker({ enabled: format === "text" })

  if (sub === "list") {
    const step = progress.start("Fetching claimable items", shortServerLabel(server))
    try {
      const res = await fetchFn(`${server}/api/v1/auth/claimable`, { headers })
      const data = (await res.json()) as { items?: ClaimableItemSummary[]; error?: string }
      if (!res.ok) {
        step.fail(data.error || `HTTP ${res.status}`)
        progress.finish()
        console.error(`skills claim list: ${data.error || `HTTP ${res.status}`}`)
        return 1
      }
      const items = data.items ?? []
      step.succeed(`${formatCount(items.length)} item${items.length === 1 ? "" : "s"}`, "Fetched claimable items")
      progress.finish()
      if (format === "json") {
        process.stdout.write(`${JSON.stringify({ items }, null, 2)}\n`)
        return 0
      }
      if (items.length === 0) {
        console.log("No unclaimed indexed items found for your GitHub account.")
        return 0
      }
      console.log(`Claimable items (${items.length}):\n`)
      for (const item of items) {
        console.log(
          `  ${item.slug.padEnd(26)} ${item.kind.padEnd(7)} ${String(item.invocations).padStart(5)} runs  ★ ${String(item.stars).padStart(4)}  ${item.githubRepo}`,
        )
      }
      console.log("\nClaim a repo with `skills claim repo <owner/repo>` or a single item with `skills claim <slug>`.")
      return 0
    } catch (error) {
      step.fail(error instanceof Error ? error.message : String(error))
      progress.finish()
      console.error(`skills claim list: could not reach ${server} (${error instanceof Error ? error.message : String(error)})`)
      return 1
    }
  }

  if (sub === "repo") {
    const repo = positionals[1]?.trim()
    if (!repo) {
      console.error("skills claim repo: provide a GitHub repository (`skills claim repo owner/repo`).")
      return 2
    }
    const step = progress.start(`Claiming ${repo}`, shortServerLabel(server))
    try {
      const res = await fetchFn(`${server}/api/v1/catalog/claim-repo`, {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ repo }),
      })
      const data = (await res.json()) as {
        ok?: boolean
        repo?: string
        claimedCount?: number
        items?: CatalogItem[]
        method?: string
        error?: string
      }
      if (!res.ok) {
        step.fail(data.error || `HTTP ${res.status}`)
        progress.finish()
        console.error(`skills claim repo: ${data.error || `HTTP ${res.status}`}`)
        return 1
      }
      step.succeed(`${formatCount(data.claimedCount ?? data.items?.length ?? 0)} claimed`, `Claimed ${data.repo ?? repo}`)
      progress.finish()
      if (format === "json") {
        process.stdout.write(`${JSON.stringify(data, null, 2)}\n`)
        return 0
      }
      console.log(`Claimed ${data.claimedCount ?? data.items?.length ?? 0} item(s) in ${data.repo ?? repo} (${data.method ?? "verified"}).`)
      for (const item of data.items ?? []) {
        console.log(`  + [${item.kind}] ${item.slug}`)
      }
      return 0
    } catch (error) {
      step.fail(error instanceof Error ? error.message : String(error))
      progress.finish()
      console.error(`skills claim repo: could not reach ${server} (${error instanceof Error ? error.message : String(error)})`)
      return 1
    }
  }

  if (sub === "opt-out") {
    const target = positionals[1]?.trim()
    if (!target) {
      console.error("skills claim opt-out: provide an item slug or ID (`skills claim opt-out <slug>`).")
      return 2
    }
    const step = progress.start(`Opting out ${target}`, shortServerLabel(server))
    try {
      const res = await fetchFn(`${server}/api/v1/catalog/${encodeURIComponent(target)}/opt-out`, {
        method: "POST",
        headers,
      })
      const data = (await res.json()) as { ok?: boolean; repo?: string; optedOutCount?: number; error?: string }
      if (!res.ok) {
        step.fail(data.error || `HTTP ${res.status}`)
        progress.finish()
        console.error(`skills claim opt-out: ${data.error || `HTTP ${res.status}`}`)
        return 1
      }
      step.succeed(`${formatCount(data.optedOutCount ?? 0)} removed`, `Opted out ${data.repo ?? target}`)
      progress.finish()
      if (format === "json") {
        process.stdout.write(`${JSON.stringify(data, null, 2)}\n`)
        return 0
      }
      console.log(`Opted out ${data.repo ?? target} (${data.optedOutCount ?? 0} item(s) removed from public index).`)
      return 0
    } catch (error) {
      step.fail(error instanceof Error ? error.message : String(error))
      progress.finish()
      console.error(`skills claim opt-out: could not reach ${server} (${error instanceof Error ? error.message : String(error)})`)
      return 1
    }
  }

  // Default: `skills claim <slug|id>`
  const claimStep = progress.start(`Claiming ${sub}`, shortServerLabel(server))
  try {
    const res = await fetchFn(`${server}/api/v1/catalog/${encodeURIComponent(sub)}/claim`, {
      method: "POST",
      headers,
    })
    const data = (await res.json()) as { ok?: boolean; item?: CatalogItem; method?: string; error?: string }
    if (!res.ok) {
      claimStep.fail(data.error || `HTTP ${res.status}`)
      progress.finish()
      console.error(`skills claim: ${data.error || `HTTP ${res.status}`}`)
      return 1
    }
    claimStep.succeed(data.method ?? "verified", `Claimed ${data.item?.slug ?? sub}`)
    progress.finish()
    if (format === "json") {
      process.stdout.write(`${JSON.stringify(data, null, 2)}\n`)
      return 0
    }
    console.log(`Claimed [${data.item?.kind ?? "item"}] ${data.item?.slug ?? sub} (${data.item?.githubRepo ?? ""}) via ${data.method ?? "verified"}.`)
    return 0
  } catch (error) {
    claimStep.fail(error instanceof Error ? error.message : String(error))
    progress.finish()
    console.error(`skills claim: could not reach ${server} (${error instanceof Error ? error.message : String(error)})`)
    return 1
  }
}

export async function runOrgs(argv: string[], options: ManageCliOptions = {}): Promise<number> {
  let values: { server?: string; format: string; json: boolean; help: boolean }
  let positionals: string[]
  try {
    const parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        server: { type: "string" },
        format: { type: "string", default: "text" },
        json: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    })
    values = parsed.values as typeof values
    positionals = parsed.positionals
  } catch (error) {
    console.error(`skills orgs: ${error instanceof Error ? error.message : String(error)}`)
    console.error("Run `skills orgs --help` for usage.")
    return 2
  }

  if (values.help) {
    console.log(ORGS_HELP)
    return 0
  }

  const format = values.json ? "json" : values.format
  if (format !== "text" && format !== "json") {
    console.error(`skills orgs: unknown format "${format}" (use text or json).`)
    return 2
  }

  const cfg = loadConfig(options.homeDir)
  const token = resolveAuthToken(options.homeDir)
  const server = resolveServerUrl(cfg, values.server)
  const fetchFn = options.fetchFn ?? fetch

  if (!token) {
    console.error("skills orgs: GitHub login required. Run `skills login` first.")
    return 1
  }

  const headers: Record<string, string> = {
    accept: "application/json",
    authorization: `Bearer ${token}`,
  }

  const sub = positionals[0] ?? "list"
  const progress = createProgressTracker({ enabled: format === "text" })

  if (sub === "list") {
    const step = progress.start("Fetching connected organizations", shortServerLabel(server))
    try {
      const res = await fetchFn(`${server}/api/v1/orgs`, { headers })
      const data = (await res.json()) as {
        orgs?: Array<{
          slug: string
          name: string
          role?: string
          repoCount?: number
          itemCount?: number
          lastSyncedAt?: string | null
        }>
        githubAppInstallUrl?: string | null
        error?: string
      }
      if (!res.ok) {
        step.fail(data.error || `HTTP ${res.status}`)
        progress.finish()
        console.error(`skills orgs list: ${data.error || `HTTP ${res.status}`}`)
        return 1
      }
      const orgs = data.orgs ?? []
      step.succeed(`${formatCount(orgs.length)} org${orgs.length === 1 ? "" : "s"}`, "Fetched organizations")
      progress.finish()
      if (format === "json") {
        process.stdout.write(`${JSON.stringify(data, null, 2)}\n`)
        return 0
      }
      if (orgs.length === 0) {
        console.log("No private GitHub Organizations connected yet.")
        if (data.githubAppInstallUrl) {
          console.log(`Install the GitHub App: ${data.githubAppInstallUrl}`)
        }
        return 0
      }
      console.log(`Connected organizations (${orgs.length}):\n`)
      for (const o of orgs) {
        console.log(
          `  ${o.slug.padEnd(24)} ${(o.role ?? "member").padEnd(10)} ${String(o.repoCount ?? 0).padStart(3)} repos  ${String(o.itemCount ?? 0).padStart(4)} items  ${server}/org/${o.slug}`,
        )
      }
      console.log("\nUse `--org <slug>` with `skills search`, `skills install`, or `skills share`.")
      return 0
    } catch (error) {
      step.fail(error instanceof Error ? error.message : String(error))
      progress.finish()
      console.error(`skills orgs list: could not reach ${server} (${error instanceof Error ? error.message : String(error)})`)
      return 1
    }
  }

  if (sub === "sync") {
    const orgSlug = positionals[1]?.trim().toLowerCase()
    if (!orgSlug) {
      console.error("skills orgs sync: provide an organization slug (`skills orgs sync <org-slug>`).")
      return 2
    }
    const step = progress.start(`Triggering org sync (${orgSlug})`, shortServerLabel(server))
    try {
      const res = await fetchFn(`${server}/api/v1/orgs/${encodeURIComponent(orgSlug)}/sync`, {
        method: "POST",
        headers,
      })
      const data = (await res.json()) as { ok?: boolean; queuedRepos?: number; message?: string; error?: string }
      if (!res.ok) {
        step.fail(data.error || `HTTP ${res.status}`)
        progress.finish()
        console.error(`skills orgs sync: ${data.error || `HTTP ${res.status}`}`)
        return 1
      }
      step.succeed(`${formatCount(data.queuedRepos ?? 0)} repos queued`, `Synced org ${orgSlug}`)
      progress.finish()
      if (format === "json") {
        process.stdout.write(`${JSON.stringify(data, null, 2)}\n`)
        return 0
      }
      console.log(data.message ?? `Queued ${data.queuedRepos ?? 0} repo(s) for org ${orgSlug}.`)
      return 0
    } catch (error) {
      step.fail(error instanceof Error ? error.message : String(error))
      progress.finish()
      console.error(`skills orgs sync: could not reach ${server} (${error instanceof Error ? error.message : String(error)})`)
      return 1
    }
  }

  console.error(`skills orgs: unknown subcommand "${sub}". Run \`skills orgs --help\`.`)
  return 2
}

export function runConfig(argv: string[], options: { readonly homeDir?: string } = {}): number {
  let values: { format: string; json: boolean; help: boolean }
  let positionals: string[]
  try {
    const parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        format: { type: "string", default: "text" },
        json: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    })
    values = parsed.values as typeof values
    positionals = parsed.positionals
  } catch (error) {
    console.error(`skills config: ${error instanceof Error ? error.message : String(error)}`)
    console.error("Run `skills config --help` for usage.")
    return 2
  }

  if (values.help) {
    console.log(CONFIG_HELP)
    return 0
  }

  const format = values.json ? "json" : values.format
  if (format !== "text" && format !== "json") {
    console.error(`skills config: unknown format "${format}" (use text or json).`)
    return 2
  }

  const sub = positionals[0] ?? "show"
  const cfg = loadConfig(options.homeDir)
  const envServer = resolveEnvServer()
  const effectiveServer = resolveServerUrl(cfg)

  const publicView = {
    configPath: `${configDir(options.homeDir)}/config.json`,
    server: effectiveServer,
    defaultMode: cfg.defaultMode,
    hideCost: cfg.hideCost,
    leaderboardOptIn: cfg.leaderboardOptIn,
    deviceId: cfg.deviceId,
    machineLabel: cfg.machineLabel ?? null,
    autoSyncEnabled: Boolean(cfg.autoSync?.enabled),
    autoUpdateEnabled: Boolean(cfg.autoUpdate?.enabled),
    notificationsEnabled: Boolean(cfg.notifications?.enabled),
  }

  if (sub === "show") {
    if (format === "json") {
      process.stdout.write(`${JSON.stringify(publicView, null, 2)}\n`)
      return 0
    }
    const serverNote = envServer && envServer !== cfg.server ? ` (from env; config.json: ${cfg.server})` : ""
    console.log(`skills config (${publicView.configPath})`)
    console.log(`  server:           ${publicView.server}${serverNote}`)
    console.log(`  defaultMode:      ${publicView.defaultMode}`)
    console.log(`  hideCost:         ${publicView.hideCost}`)
    console.log(`  leaderboardOptIn: ${publicView.leaderboardOptIn}`)
    console.log(`  machineLabel:     ${publicView.machineLabel ?? "(unset)"}`)
    console.log(`  deviceId:         ${publicView.deviceId}`)
    return 0
  }

  if (sub === "get") {
    const key = positionals[1]?.trim()
    if (!key || !(key in publicView)) {
      console.error(
        `skills config get: unknown key "${key ?? ""}". Supported: server, defaultMode, hideCost, leaderboardOptIn, machineLabel, deviceId.`,
      )
      return 2
    }
    const val = publicView[key as keyof typeof publicView]
    console.log(val === null ? "" : String(val))
    return 0
  }

  if (sub === "reset-server") {
    saveConfig({ ...cfg, server: DEFAULT_SERVER_URL }, options.homeDir)
    console.log(`Reset server to ${DEFAULT_SERVER_URL}.`)
    return 0
  }

  if (sub === "set") {
    const key = positionals[1]?.trim()
    const rawVal = positionals[2]?.trim()
    if (!key || rawVal === undefined) {
      console.error("skills config set: usage `skills config set <key> <value>`.")
      return 2
    }
    if (key === "server") {
      let normalized: string
      try {
        const parsedUrl = new URL(rawVal)
        if (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") {
          throw new Error("URL must start with http:// or https://")
        }
        normalized = parsedUrl.toString().replace(/\/$/, "")
      } catch {
        console.error(`skills config set: invalid server URL "${rawVal}".`)
        return 2
      }
      saveConfig({ ...cfg, server: normalized }, options.homeDir)
      console.log(`Updated server = ${normalized}`)
      return 0
    }
    if (key === "defaultMode") {
      if (rawVal !== "anonymous" && rawVal !== "attributed") {
        console.error('skills config set: defaultMode must be "anonymous" or "attributed".')
        return 2
      }
      saveConfig({ ...cfg, defaultMode: rawVal }, options.homeDir)
      console.log(`Updated defaultMode = ${rawVal}`)
      return 0
    }
    if (key === "hideCost" || key === "leaderboardOptIn") {
      if (rawVal !== "true" && rawVal !== "false") {
        console.error(`skills config set: ${key} must be "true" or "false".`)
        return 2
      }
      const boolVal = rawVal === "true"
      saveConfig({ ...cfg, [key]: boolVal }, options.homeDir)
      console.log(`Updated ${key} = ${boolVal}`)
      return 0
    }
    if (key === "machineLabel") {
      if (!isValidMachineLabel(rawVal)) {
        console.error("skills config set: invalid machineLabel (1-32 safe chars, no paths/emails/secrets).")
        return 2
      }
      saveConfig({ ...cfg, machineLabel: rawVal }, options.homeDir)
      console.log(`Updated machineLabel = ${rawVal}`)
      return 0
    }
    console.error(
      `skills config set: unknown key "${key}". Supported: server, defaultMode, hideCost, leaderboardOptIn, machineLabel.`,
    )
    return 2
  }

  console.error(`skills config: unknown subcommand "${sub}". Run \`skills config --help\`.`)
  return 2
}
