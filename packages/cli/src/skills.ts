import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { parseArgs } from "node:util"
import { discoverLocalSkills, type LocalSkillRecord } from "@skills/core"
import {
  computeLineDiff,
  scanSkillSecurity,
  type CatalogItem,
  type DiffLine,
  type SimilarCatalogItem,
  type SkillSecurityScanResult,
} from "@skills/shared"
import { loadConfig, resolveAuthToken, resolveServerUrl } from "./config"
import { runInstallCommand } from "./install"
import { createProgressTracker, formatCount, shortServerLabel, summarizeInventory } from "./progress"
import type { InstallPromptAdapter } from "./prompt"

export const SKILLS_HELP = `skills <subcommand> [options]

Search, discover, inspect, check, publish, and install skills, custom agents, and rules across
all harnesses and the Skills community/org catalog.

Subcommands:
  add <target>              Install a skill, agent, or rule (GitHub owner/repo, local path, or slug; alias: \`install\`)
  install <target>          Install a skill, agent, or rule from GitHub, local path, or Skills catalog
  search [query]            Search & filter community/org skills, agents & rules (alias: \`browse\`)
  browse [query]            Browse indexed community/org skills, agents & rules
  list                      List discovered local skills, agents, rules, and MCP servers
  overlaps                  Find overlapping or similar local skills, agents & rules
  inspect <slug|id>         Inspect a local or remote skill/agent/rule (auto-falls back to catalog)
  diff <aSlug> <bSlug>      Show a line-by-line diff between two local or remote items
  check <path>              Run the 4-layer security & secret scanner on a local file (+ sibling scripts)
  submit <owner/repo>       Submit a public GitHub repository to be crawled & indexed
  publish <path|slug>       Run 4-layer security scan and publish/index a local item (or share to --org)

Options:
  -s, --skill <slug>        Install specific skill(s) from a repo/path (repeatable, or "*" for all)
      --agent <slug>        Install a specific custom agent from an owner/repo
      --rule <slug>         Install a specific rule from an owner/repo
  -g, --global              Install into user home (~/.agents/skills) without prompting
      --project             Install into project (./.agents/skills) or filter local \`list\` to project
      --harness <name>      Filter \`search\`/\`browse\` or link installed skill into harness(es) (repeatable, or "*")
      --copy                Copy files instead of symlinking when linking into harness directories
  -y, --yes                 Skip interactive prompts (defaults to project scope + canonical .agents/skills)
      --all                 Install all skills discovered in the target repo/path
  -l, --list                List available skills in a target repo/path without installing
      --target <path>       Custom destination path for \`add\` / \`install\`
      --q <query>           Search query (or pass positional query to \`search\` / \`browse\`)
      --kind <kind>         Filter kind (skill|agent|rule|mcp|plugin|tool|permission)
      --tag <tag>           Filter by tag
      --repo <owner/repo>   Filter by GitHub repository
      --author <handle>     Filter by author handle
      --claimed <status>    Filter claim status (claimed|unclaimed)
      --has-telemetry       Only show items with live runtime telemetry
      --drifted             Only show forked items whose upstream has updated
      --source <src>        Filter org catalog source (org_repo|shared)
      --sort <mode>         featured | popular | quality | ecosystem | stars | recent
      --limit <n>           Max results to show (default: 25, max: 100)
      --local               Search local inventory only (for \`search\`)
      --remote              Force remote catalog lookup (for \`inspect\` and \`diff\`)
      --content             Print full markdown content (for \`inspect\`)
      --via-npx             Force third-party \`npx skills add\` when installing a GitHub repo
      --allow-quarantined   Allow installing a quarantined item after review
      --submit              Immediately index the detected GitHub repo (for \`publish\`)
      --strict              Treat quarantined findings as exit code 1 (for \`check\`)
      --org <slug>          Scope \`search\`/\`browse\`/\`inspect\`/\`diff\`/\`install\`/\`publish\` to a private org
      --server <url>        Override Skills API server URL
      --format <fmt>        text | json (default: text)
      --json                Shortcut for --format json
  -h, --help                Show this help`

export const AGENTS_HELP = `skills agents <subcommand> [options]

Discover, inspect, verify, publish, and install custom agents across all harnesses
(.agents/agents, .claude/agents, .mi/agents, .codex/agents, .opencode/agents, .cursor/agents, .github/agents).

Subcommands:
  search [query]            Search indexed community/org custom agents (alias: \`browse\`)
  browse [query]            Browse indexed community/org custom agents (defaults to --kind agent)
  list                      List discovered local custom agents across all harnesses
  overlaps                  Find overlapping or similar custom agents installed locally
  inspect <slug|id>         Show local or remote custom agent details, security scan, and similar agents
  diff <aSlug> <bSlug>      Show a line-by-line diff between two local or remote custom agents
  check <path>              Run 4-layer security & secret scan on a local agent markdown file
  submit <owner/repo>       Submit a public GitHub repository containing agents/*.md to be indexed
  install <slug|owner/repo> Install a custom agent directly into your project or harness agents dir
  publish <path>            Run 4-layer security scan and publish/index a local agent file

Run \`skills --help\` or \`skills skills --help\` for all shared filter & install options.`

export const RULES_HELP = `skills rules <subcommand> [options]

Discover, inspect, verify, publish, and install rule files across all harnesses
(AGENTS.md, CLAUDE.md, .cursorrules, .cursor/rules/*, .github/copilot-instructions.md, .agents/rules/*).

Subcommands:
  search [query]            Search indexed community/org rules (alias: \`browse\`)
  browse [query]            Browse indexed community/org rules (defaults to --kind rule)
  list                      List discovered local rules across all harnesses
  overlaps                  Find overlapping or similar rules installed locally
  inspect <slug|id>         Show local or remote rule details, security scan, and similar rules
  diff <aSlug> <bSlug>      Show a line-by-line diff between two local or remote rules
  check <path>              Run 4-layer security & secret scan on a local rule file
  submit <owner/repo>       Submit a public GitHub repository containing AGENTS.md / rules to be indexed
  install <slug|owner/repo> Install an indexed rule into AGENTS.md (or --target / --harness)
  publish <path>            Run 4-layer security scan and publish/index a local rule file

Run \`skills --help\` or \`skills skills --help\` for all shared filter & install options.`

export interface CatalogCommandOptions {
  readonly scope?: "all" | "agent" | "rule"
  readonly homeDir?: string
  readonly fetchFn?: typeof fetch
  readonly promptAdapter?: InstallPromptAdapter
  readonly interactiveOverride?: boolean
  readonly cloneRepoFn?: (repo: string, ref: string | undefined, destDir: string) => boolean
}

export async function runAgents(
  argv: string[],
  cwd = process.cwd(),
  opts: Omit<CatalogCommandOptions, "scope"> = {},
): Promise<number> {
  return runCatalogCommand(argv, cwd, { ...opts, scope: "agent" })
}

export async function runRules(
  argv: string[],
  cwd = process.cwd(),
  opts: Omit<CatalogCommandOptions, "scope"> = {},
): Promise<number> {
  return runCatalogCommand(argv, cwd, { ...opts, scope: "rule" })
}

export async function runSkills(
  argv: string[],
  cwd = process.cwd(),
  opts: Omit<CatalogCommandOptions, "scope"> = {},
): Promise<number> {
  return runCatalogCommand(argv, cwd, { ...opts, scope: "all" })
}

const SCRIPT_SIBLING_RE = /\.(?:sh|bash|zsh|ps1|bat|cmd|py|js|mjs|cjs|ts|rb|pl)$/i
const BINARY_SIBLING_RE = /\.(?:exe|dll|so|dylib|wasm|bin|msi|dmg|pkg|scr|com)$/i

function collectLocalSiblingFiles(targetFile: string): Array<{ path: string; content?: string }> {
  const base = path.basename(targetFile)
  if (!/^skill\.md$/i.test(base)) return []
  const dir = path.dirname(targetFile)
  const out: Array<{ path: string; content?: string }> = []
  const walk = (cur: string, relPrefix: string, depth: number) => {
    if (depth > 3 || out.length >= 20) return
    let entries
    try {
      entries = readdirSync(cur, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (out.length >= 20) break
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue
      const full = path.join(cur, entry.name)
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        walk(full, rel, depth + 1)
        continue
      }
      if (!entry.isFile() || full === targetFile) continue
      if (BINARY_SIBLING_RE.test(entry.name)) {
        out.push({ path: rel })
      } else if (SCRIPT_SIBLING_RE.test(entry.name)) {
        let content: string | undefined
        try {
          const st = statSync(full)
          if (st.size <= 50_000) content = readFileSync(full, "utf8")
        } catch {}
        out.push({ path: rel, ...(content !== undefined ? { content } : {}) })
      }
    }
  }
  walk(dir, "", 0)
  return out
}

function scanLocalArtifact(filePath: string, content: string, fields?: Record<string, string | undefined>): SkillSecurityScanResult {
  const siblingFiles = collectLocalSiblingFiles(filePath)
  return scanSkillSecurity(content, { fields, siblingFiles })
}

function normalizeRepoArg(input: string): string {
  const clean = input.trim().replace(/\.git$/, "").replace(/\/+$/, "")
  const m = /^https?:\/\/(?:www\.)?github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)$/i.exec(clean)
  return m?.[1] ?? clean
}

function formatCatalogRow(item: CatalogItem): string {
  const repo = item.githubRepo ?? "community"
  const harnessCol = (item.preferredHarness ?? "-").padEnd(11)
  const secondMetric =
    typeof item.diffKeptRate === "number" && Number.isFinite(item.diffKeptRate)
      ? `${Math.round(item.diffKeptRate * 100)}% kept`
      : typeof item.undoRate === "number" && Number.isFinite(item.undoRate)
        ? `${Math.round(item.undoRate * 100)}% undo`
        : "-"
  const metricCol =
    item.invocations > 0
      ? `${String(item.invocations).padStart(5)} runs  ${`${Math.round(item.steeredRate * 100)}% steer`.padEnd(10)} ${secondMetric.padEnd(9)}`
      : `${String(item.stars).padStart(5)} ★     ${`Q${Math.round(item.qualityScore)}`.padEnd(10)} ${"-".padEnd(9)}`
  const secFlag = item.securityStatus === "warn" ? " [warn]" : item.securityStatus === "quarantine" ? " [quarantine]" : ""
  const desc = item.description ? `\n    ${item.description.replace(/\s+/g, " ").slice(0, 108)}` : ""
  return `  ${item.slug.padEnd(26)} ${item.kind.padEnd(7)} ${harnessCol} ${metricCol} ${repo}${secFlag}${desc}`
}

async function submitRepoToCatalog(
  repoInput: string,
  server: string,
  token: string | undefined,
  fetchFn: typeof fetch,
  cmdLabel: string,
  format: string,
): Promise<number> {
  const repo = normalizeRepoArg(repoInput)
  const progress = createProgressTracker({ enabled: format === "text" })
  const step = progress.start(`Submitting & indexing ${repo}`, shortServerLabel(server))
  try {
    const res = await fetchFn(`${server}/api/v1/catalog/submit`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({ repo }),
    })
    let data: {
      ok?: boolean
      error?: string
      repo?: string
      ref?: string
      indexed?: CatalogItem[]
      skipped?: Array<{ path: string; reason: string }>
    }
    try {
      data = (await res.json()) as typeof data
    } catch {
      data = {}
    }
    if (!res.ok) {
      step.fail(data.error || `HTTP ${res.status}`)
      progress.finish()
      if (format === "json") {
        process.stdout.write(`${JSON.stringify({ ok: false, status: res.status, error: data.error || `HTTP ${res.status}` }, null, 2)}\n`)
      } else {
        console.error(`${cmdLabel} submit: ${data.error || `HTTP ${res.status}`}`)
        if (res.status === 401) {
          console.error("Hint: run `skills login` (or set MI_SKILLS_API_KEY) and try again.")
        }
      }
      return 1
    }
    step.succeed(`${formatCount(data.indexed?.length ?? 0)} indexed`, `Indexed ${data.repo ?? repo}`)
    progress.finish()
    if (format === "json") {
      process.stdout.write(`${JSON.stringify(data, null, 2)}\n`)
      return 0
    }
    console.log(`Indexed ${data.indexed?.length ?? 0} item(s) from ${data.repo}${data.ref ? `@${data.ref}` : ""}:`)
    for (const item of data.indexed ?? []) {
      const badges = [
        item.securityStatus && item.securityStatus !== "clean" ? `security=${item.securityStatus}` : null,
        item.qualityScore !== undefined ? `Q${Math.round(item.qualityScore)}` : null,
        item.claimStatus === "claimed" ? "claimed" : null,
      ]
        .filter(Boolean)
        .join(", ")
      console.log(`  + [${item.kind}] ${item.slug} (${item.githubPath})${badges ? `  [${badges}]` : ""}`)
    }
    for (const skip of data.skipped ?? []) {
      console.log(`  ! skipped ${skip.path}: ${skip.reason}`)
    }
    return 0
  } catch (error) {
    step.fail(error instanceof Error ? error.message : String(error))
    progress.finish()
    console.error(`${cmdLabel} submit: could not reach ${server} (${error instanceof Error ? error.message : String(error)})`)
    return 1
  }
}

async function runCatalogCommand(
  argv: string[],
  cwd: string,
  opts: CatalogCommandOptions,
): Promise<number> {
  const scope = opts.scope ?? "all"
  const agentOnly = scope === "agent"
  const ruleOnly = scope === "rule"
  const cmdLabel = agentOnly ? "skills agents" : ruleOnly ? "skills rules" : "skills"
  const helpText = agentOnly ? AGENTS_HELP : ruleOnly ? RULES_HELP : SKILLS_HELP
  const fetchFn = opts.fetchFn ?? fetch
  const homeDir = opts.homeDir ?? os.homedir()

  let values: {
    project: boolean
    local: boolean
    remote: boolean
    content: boolean
    q?: string
    kind?: string
    harness?: string[]
    tag?: string
    repo?: string
    author?: string
    claimed?: string
    "has-telemetry": boolean
    source?: string
    skill?: string[]
    agent?: string
    rule?: string
    target?: string
    global: boolean
    yes: boolean
    all: boolean
    list: boolean
    copy: boolean
    "via-npx": boolean
    "allow-quarantined": boolean
    submit: boolean
    strict: boolean
    sort?: string
    limit?: string
    drifted: boolean
    org?: string
    server?: string
    format: string
    json: boolean
    help: boolean
  }
  let positionals: string[]

  try {
    const parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        project: { type: "boolean", default: false },
        local: { type: "boolean", default: false },
        remote: { type: "boolean", default: false },
        content: { type: "boolean", default: false },
        q: { type: "string" },
        kind: { type: "string" },
        harness: { type: "string", multiple: true },
        tag: { type: "string" },
        repo: { type: "string" },
        author: { type: "string" },
        claimed: { type: "string" },
        "has-telemetry": { type: "boolean", default: false },
        source: { type: "string" },
        skill: { type: "string", short: "s", multiple: true },
        agent: { type: "string" },
        rule: { type: "string" },
        target: { type: "string" },
        global: { type: "boolean", short: "g", default: false },
        yes: { type: "boolean", short: "y", default: false },
        all: { type: "boolean", default: false },
        list: { type: "boolean", short: "l", default: false },
        copy: { type: "boolean", default: false },
        "via-npx": { type: "boolean", default: false },
        "allow-quarantined": { type: "boolean", default: false },
        submit: { type: "boolean", default: false },
        strict: { type: "boolean", default: false },
        sort: { type: "string" },
        limit: { type: "string" },
        drifted: { type: "boolean", default: false },
        org: { type: "string" },
        server: { type: "string" },
        format: { type: "string", default: "text" },
        json: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    })
    values = parsed.values as typeof values
    positionals = parsed.positionals
  } catch (error) {
    console.error(`${cmdLabel}: ${error instanceof Error ? error.message : String(error)}`)
    console.error(`Run \`${cmdLabel} --help\` for usage.`)
    return 2
  }

  if (values.help) {
    console.log(helpText)
    return 0
  }

  const format = values.json ? "json" : values.format
  if (format !== "text" && format !== "json") {
    console.error(`${cmdLabel}: unknown format "${format}" (use text or json).`)
    return 2
  }

  const sub = positionals[0] ?? "list"
  const cfg = loadConfig(opts.homeDir)
  const token = resolveAuthToken(opts.homeDir)
  const server = resolveServerUrl(cfg, values.server)
  const orgSlug = values.org?.trim().toLowerCase() || null
  const catalogBase = orgSlug
    ? `${server}/api/v1/orgs/${encodeURIComponent(orgSlug)}/catalog`
    : `${server}/api/v1/catalog`
  const catalogHeaders: Record<string, string> = {
    accept: "application/json",
    ...(token ? { authorization: `Bearer ${token}` } : {}),
  }

  // ── Search & Browse (remote catalog, or `--local` for local inventory) ─────

  if (sub === "browse" || sub === "search") {
    const positionalQuery = positionals.slice(1).join(" ").trim()
    const effectiveQuery = values.q?.trim() || positionalQuery || undefined
    const effectiveKind = values.kind?.trim() || (agentOnly ? "agent" : ruleOnly ? "rule" : undefined)

    const progress = createProgressTracker({ enabled: format === "text" })

    if (values.local) {
      const invStep = progress.start("Scanning local inventory")
      const inventory = discoverLocalSkills({ directory: cwd, ...(opts.homeDir ? { homeDir: opts.homeDir } : {}) })
      invStep.succeed(summarizeInventory(inventory), "Local inventory")
      progress.finish()
      let pool: LocalSkillRecord[] =
        effectiveKind === "agent"
          ? [...inventory.agents]
          : effectiveKind === "rule"
            ? [...inventory.rules]
            : effectiveKind === "skill"
              ? [...inventory.skills]
              : [...inventory.skills, ...inventory.agents, ...inventory.rules]
      if (values.project) pool = pool.filter((i) => i.origin === "project")
      if (values.harness && values.harness.length > 0) {
        const harnessSet = new Set(values.harness.flatMap((x) => x.split(",")).map((x) => x.trim().toLowerCase()).filter(Boolean))
        pool = pool.filter((i) => harnessSet.has((i.harness ?? "").toLowerCase()))
      }
      if (values.tag) {
        const t = values.tag.trim().toLowerCase()
        pool = pool.filter((i) => i.tags.some((x) => x.toLowerCase() === t))
      }
      if (effectiveQuery) {
        const qLower = effectiveQuery.toLowerCase()
        pool = pool.filter((i) =>
          [i.slug, i.name, i.description, i.githubRepo ?? "", i.kind, ...i.tags]
            .join(" ")
            .toLowerCase()
            .includes(qLower),
        )
      }
      if (format === "json") {
        process.stdout.write(`${JSON.stringify({ items: pool.map(stripContent), total: pool.length }, null, 2)}\n`)
        return 0
      }
      console.log(`Local matches (${pool.length}):\n`)
      for (const item of pool) {
        const origin = item.harness ? `${item.origin}:${item.harness}` : item.origin
        const gh = item.githubRepo ? `  [${item.githubRepo}]` : ""
        console.log(`  ${item.slug.padEnd(28)} ${item.kind.padEnd(7)} ${origin.padEnd(20)}${gh}`)
      }
      return 0
    }

    if (orgSlug && !token) {
      console.error(`${cmdLabel} ${sub} --org ${orgSlug}: GitHub login required. Run \`skills login\` first.`)
      return 1
    }

    const limitParsed = values.limit ? Number(values.limit) : 25
    if (!Number.isFinite(limitParsed) || limitParsed < 1 || limitParsed > 100) {
      console.error(`${cmdLabel} ${sub}: --limit must be an integer between 1 and 100.`)
      return 2
    }
    const limit = Math.floor(limitParsed)

    const sp = new URLSearchParams()
    if (effectiveQuery) sp.set("q", effectiveQuery)
    if (effectiveKind) sp.set("kind", effectiveKind)
    const firstHarness = values.harness?.[0]?.trim()
    if (firstHarness) sp.set("harness", firstHarness)
    if (values.tag) sp.set("tag", values.tag)
    if (values.repo) sp.set("repo", normalizeRepoArg(values.repo))
    if (values.author) sp.set("author", values.author.replace(/^@/, ""))
    if (values.claimed) sp.set("claimed", values.claimed)
    if (values["has-telemetry"]) sp.set("hasTelemetry", "true")
    if (values.source) sp.set("source", values.source)
    if (values.sort) sp.set("sort", values.sort)
    if (values.drifted) sp.set("drifted", "true")
    const qs = sp.toString()

    const searchStep = progress.start(
      effectiveQuery ? `Searching catalog for "${effectiveQuery}"` : "Fetching catalog",
      orgSlug ? `org ${orgSlug} on ${shortServerLabel(server)}` : shortServerLabel(server),
    )
    try {
      const res = await fetchFn(`${catalogBase}${qs ? `?${qs}` : ""}`, { headers: catalogHeaders })
      if (!res.ok) {
        const body = await res.text().catch(() => "")
        searchStep.fail(`HTTP ${res.status}`)
        progress.finish()
        console.error(`${cmdLabel} ${sub}: server returned HTTP ${res.status}${body ? `: ${body.slice(0, 180)}` : ""}`)
        return 1
      }
      const data = (await res.json()) as {
        items: CatalogItem[]
        counts: { total: number; repos: number; byKind?: Record<string, number> }
        facets?: { harnesses?: string[]; tags?: Array<{ tag: string; count: number }> }
      }
      searchStep.succeed(`${formatCount(data.items.length)} match${data.items.length === 1 ? "" : "es"}`, "Searched catalog")
      progress.finish()
      if (format === "json") {
        process.stdout.write(`${JSON.stringify({ ...data, items: data.items.slice(0, limit) }, null, 2)}\n`)
        return 0
      }
      const scopePrefix = orgSlug ? `Org ${orgSlug}` : "Community"
      const heading =
        effectiveKind === "agent"
          ? `${scopePrefix} agents`
          : effectiveKind === "rule"
            ? `${scopePrefix} rules`
            : effectiveKind === "skill"
              ? `${scopePrefix} skills`
              : `${scopePrefix} catalog`
      const shown = data.items.slice(0, limit)
      const queryNote = effectiveQuery ? ` matching "${effectiveQuery}"` : ""
      console.log(
        `${heading}${queryNote} (${shown.length} shown of ${data.items.length} matched; ${data.counts.total} indexed across ${data.counts.repos} GitHub repos):\n`,
      )
      if (shown.length === 0) {
        console.log("  No matching items found.")
        if (data.facets?.tags?.length) {
          console.log(
            `\n  Popular tags: ${data.facets.tags.slice(0, 10).map((t) => `${t.tag} (${t.count})`).join(", ")}`,
          )
        }
        return 0
      }
      for (const item of shown) {
        console.log(formatCatalogRow(item))
      }
      console.log(`\nInspect: \`${cmdLabel} inspect <slug> --remote\`  ·  Install: \`${cmdLabel} install <slug>\``)
      return 0
    } catch (error) {
      searchStep.fail(error instanceof Error ? error.message : String(error))
      progress.finish()
      console.error(`${cmdLabel} ${sub}: could not reach ${server} (${error instanceof Error ? error.message : String(error)})`)
      return 1
    }
  }

  // ── Submit GitHub repository to catalog ────────────────────────────────────

  if (sub === "submit") {
    const repo = positionals[1]
    if (!repo) {
      console.error(`${cmdLabel} submit: provide a public GitHub repo (e.g. \`${cmdLabel} submit owner/repo\`).`)
      return 2
    }
    return submitRepoToCatalog(repo, server, token, fetchFn, cmdLabel, format)
  }

  // ── Add / Install skill, agent, or rule (GitHub repo, local path, or catalog slug) ──

  if (sub === "install" || sub === "add") {
    return await runInstallCommand({
      subcommand: sub,
      targetArg: positionals[1]?.trim(),
      cmdLabel,
      scope,
      cwd,
      homeDir,
      server,
      orgSlug,
      token,
      catalogBase,
      catalogHeaders,
      format,
      fetchFn,
      isCustomFetch: opts.fetchFn !== undefined,
      ...(opts.promptAdapter ? { promptAdapter: opts.promptAdapter } : {}),
      ...(opts.interactiveOverride !== undefined ? { interactiveOverride: opts.interactiveOverride } : {}),
      ...(opts.cloneRepoFn ? { cloneRepoFn: opts.cloneRepoFn } : {}),
      flags: {
        kind: values.kind,
        skill: values.skill,
        agent: values.agent,
        rule: values.rule,
        harness: values.harness,
        target: values.target,
        global: values.global,
        project: values.project,
        yes: values.yes,
        all: values.all,
        list: values.list,
        copy: values.copy,
        viaNpx: values["via-npx"],
        allowQuarantined: values["allow-quarantined"],
      },
    })
  }

  // ── Publish local skill / agent / rule ─────────────────────────────────────

  if (sub === "publish") {
    const target = positionals[1]
    if (!target) {
      console.error(`${cmdLabel} publish: path or local slug of a SKILL.md / agent / rule is required.`)
      return 2
    }
    const inventory = discoverLocalSkills({ directory: cwd, ...(opts.homeDir ? { homeDir: opts.homeDir } : {}) })
    const allLocal = [...inventory.skills, ...inventory.agents, ...inventory.rules]
    let resolved = path.resolve(cwd, target)
    let matched: LocalSkillRecord | undefined
    if (existsSync(resolved)) {
      matched = allLocal.find((i) => i.filePath === resolved || i.realPath === resolved)
    } else {
      const targetLower = target.trim().toLowerCase()
      const pool = agentOnly ? inventory.agents : ruleOnly ? inventory.rules : allLocal
      matched = pool.find((i) => i.slug.toLowerCase() === targetLower)
      if (!matched) {
        console.error(`${cmdLabel} publish: file or local slug not found: ${target}`)
        return 1
      }
      resolved = matched.filePath
    }
    const content = readFileSync(resolved, "utf8")
    const siblingFiles = collectLocalSiblingFiles(resolved)
    const scan = scanSkillSecurity(content, { fields: { path: target }, siblingFiles })
    if (!scan.ok) {
      console.error(`BLOCKED: 4-layer security scanner found ${scan.findings.length} issue(s) in ${resolved}:`)
      for (const f of scan.findings) console.error(`  - [${f.severity}:${f.code}] ${f.message}`)
      return 1
    }

    if (format !== "json") {
      console.log(`4-layer security scan PASSED (${scan.status}) for ${resolved}.`)
      for (const f of scan.findings) console.warn(`  ! [${f.severity}:${f.code}] ${f.message}`)
    }

    if (orgSlug) {
      if (!token) {
        console.error(`${cmdLabel} publish --org: GitHub login required. Run \`skills login\` first.`)
        return 1
      }
      const kind = matched?.kind ?? (agentOnly ? "agent" : ruleOnly ? "rule" : "skill")
      const slug =
        matched?.slug ??
        (path.basename(resolved).toLowerCase() === "skill.md"
          ? path.basename(path.dirname(resolved))
          : path.basename(resolved).replace(/\.(?:mdc|md)$/i, ""))
      const publishProgress = createProgressTracker({ enabled: format === "text" })
      const shareStep = publishProgress.start(`Sharing ${slug}`, `org ${orgSlug} on ${shortServerLabel(server)}`)
      try {
        const res = await fetchFn(
          `${server}/api/v1/orgs/${encodeURIComponent(orgSlug)}/catalog/share`,
          {
            method: "POST",
            headers: {
              "content-type": "application/json",
              accept: "application/json",
              authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({
              slug,
              name: matched?.name,
              kind,
              description: matched?.description,
              content,
              tags: matched?.tags,
              siblingFiles,
            }),
          },
        )
        const data = (await res.json().catch(() => ({}))) as { ok?: boolean; item?: CatalogItem; error?: string }
        if (!res.ok) {
          shareStep.fail(data.error || `HTTP ${res.status}`)
          publishProgress.finish()
          console.error(`${cmdLabel} publish --org: ${data.error || `HTTP ${res.status}`}`)
          return 1
        }
        shareStep.succeed(`org ${orgSlug}`, `Shared ${data.item?.slug ?? slug}`)
        publishProgress.finish()
        if (format === "json") {
          process.stdout.write(`${JSON.stringify({ ok: true, scan, org: orgSlug, item: data.item }, null, 2)}\n`)
          return 0
        }
        const sharedSlug = data.item?.slug ?? slug
        console.log(`Shared [${data.item?.kind ?? kind}] ${sharedSlug} privately with org ${orgSlug}.`)
        console.log(`Team members can install it with:\n  skills add --org ${orgSlug} ${sharedSlug}`)
        return 0
      } catch (error) {
        shareStep.fail(error instanceof Error ? error.message : String(error))
        publishProgress.finish()
        console.error(
          `${cmdLabel} publish --org: could not reach ${server} (${error instanceof Error ? error.message : String(error)})`,
        )
        return 1
      }
    }

    const detectedRepo = values.repo ? normalizeRepoArg(values.repo) : matched?.githubRepo

    if (detectedRepo) {
      if (values.submit) {
        return submitRepoToCatalog(detectedRepo, server, token, fetchFn, cmdLabel, format)
      }
      if (format === "json") {
        process.stdout.write(
          `${JSON.stringify({ ok: true, scan, filePath: resolved, githubRepo: detectedRepo, githubPath: matched?.githubPath ?? null }, null, 2)}\n`,
        )
        return 0
      }
      console.log(`Detected GitHub repo: ${detectedRepo}${matched?.githubPath ? ` (${matched.githubPath})` : ""}`)
      console.log(`Index it now with:\n  ${cmdLabel} submit ${detectedRepo}\n  (or re-run \`${cmdLabel} publish ${target} --submit\`)`)
      return 0
    }

    if (format === "json") {
      process.stdout.write(
        `${JSON.stringify({ ok: true, scan, filePath: resolved, githubRepo: null }, null, 2)}\n`,
      )
      return 0
    }
    console.log("This file is local-only (not inside a GitHub repo yet).")
    console.log("Publish it to GitHub, then index it:")
    console.log(
      agentOnly
        ? "  1. Push this agent under `agents/<name>.md` in your public GitHub repo (e.g. `<you>/agent-skills`)"
        : ruleOnly
          ? "  1. Push this rule as `AGENTS.md`, `CLAUDE.md`, or `.cursor/rules/<name>.mdc` in your public GitHub repo"
          : "  1. Push this skill, agent, or rule to your public GitHub repo (e.g. `<you>/agent-skills`)",
    )
    console.log(`  2. Run \`${cmdLabel} submit <you>/agent-skills\``)
    return 0
  }

  // ── Security check on local file (+ sibling scripts) ───────────────────────

  if (sub === "check") {
    const target = positionals[1]
    if (!target) {
      console.error(`${cmdLabel} check: path to a skill/agent/rule file is required.`)
      return 2
    }
    const resolved = path.resolve(cwd, target)
    if (!existsSync(resolved)) {
      console.error(`${cmdLabel} check: file not found: ${resolved}`)
      return 1
    }
    const content = readFileSync(resolved, "utf8")
    const scan = scanLocalArtifact(resolved, content, { path: target })
    const failed = !scan.ok || (values.strict && scan.status === "quarantine")
    if (format === "json") {
      process.stdout.write(`${JSON.stringify(scan, null, 2)}\n`)
    } else if (!failed) {
      console.log(`PASSED 4-layer security scan (${scan.status}): ${resolved} (${scan.findings.length} finding(s))`)
      for (const f of scan.findings) console.log(`  ! [${f.severity}:${f.layer}:${f.code}] ${f.message}`)
    } else {
      console.log(`FAILED 4-layer security scan (${scan.status}): ${resolved} (${scan.findings.length} finding(s))`)
      for (const f of scan.findings) console.log(`  - [${f.severity}:${f.layer}:${f.code}] ${f.message}`)
    }
    return failed ? 1 : 0
  }

  // ── Local inventory subcommands ────────────────────────────────────────────

  const invProgress = createProgressTracker({ enabled: format === "text" && (sub === "list" || sub === "overlaps" || !values.remote) })
  const invStep = invProgress.start("Scanning local inventory")
  const inventory = discoverLocalSkills({ directory: cwd, ...(opts.homeDir ? { homeDir: opts.homeDir } : {}) })
  invStep.succeed(summarizeInventory(inventory), "Local inventory")
  invProgress.finish()

  if (sub === "list") {
    const filterLocal = (items: ReadonlyArray<LocalSkillRecord>) => {
      let out = [...items]
      if (values.project) out = out.filter((i) => i.origin === "project")
      if (values.harness && values.harness.length > 0) {
        const harnessSet = new Set(values.harness.flatMap((x) => x.split(",")).map((x) => x.trim().toLowerCase()).filter(Boolean))
        out = out.filter((i) => harnessSet.has((i.harness ?? "").toLowerCase()))
      }
      if (values.tag) {
        const t = values.tag.trim().toLowerCase()
        out = out.filter((i) => i.tags.some((x) => x.toLowerCase() === t))
      }
      if (values.q?.trim()) {
        const q = values.q.trim().toLowerCase()
        out = out.filter((i) =>
          [i.slug, i.name, i.description, i.githubRepo ?? "", ...i.tags].join(" ").toLowerCase().includes(q),
        )
      }
      return out
    }

    const filteredSkills = filterLocal(inventory.skills)
    const filteredAgents = filterLocal(inventory.agents)
    const filteredRules = filterLocal(inventory.rules)

    if (agentOnly) {
      if (format === "json") {
        process.stdout.write(
          `${JSON.stringify(
            {
              agents: filteredAgents.map(stripContent),
              overlaps: inventory.agentOverlaps.length,
            },
            null,
            2,
          )}\n`,
        )
        return 0
      }
      const linkedAgents = filteredAgents.filter((a) => a.githubRepo).length
      console.log(`Discovered ${filteredAgents.length} custom agents (${linkedAgents} linked to GitHub).`)
      if (filteredAgents.length > 0) {
        console.log("\nAGENTS")
        for (const a of filteredAgents) {
          const origin = a.harness ? `${a.origin}:${a.harness}` : a.origin
          const gh = a.githubRepo ? `  [${a.githubRepo}]` : ""
          console.log(`  ${a.slug.padEnd(28)} ${origin.padEnd(20)}${gh}`)
        }
      }
      if (inventory.agentOverlaps.length > 0) {
        console.log(
          `\nDetected ${inventory.agentOverlaps.length} agent(s) with local overlap. Run \`skills agents overlaps\` to inspect.`,
        )
      }
      return 0
    }

    if (ruleOnly) {
      if (format === "json") {
        process.stdout.write(
          `${JSON.stringify(
            {
              rules: filteredRules.map(stripContent),
              overlaps: inventory.ruleOverlaps.length,
            },
            null,
            2,
          )}\n`,
        )
        return 0
      }
      const linkedRules = filteredRules.filter((r) => r.githubRepo).length
      console.log(`Discovered ${filteredRules.length} rule files (${linkedRules} linked to GitHub).`)
      if (filteredRules.length > 0) {
        console.log("\nRULES")
        for (const r of filteredRules) {
          const origin = r.harness ? `${r.origin}:${r.harness}` : r.origin
          const gh = r.githubRepo ? `  [${r.githubRepo}]` : ""
          console.log(`  ${r.slug.padEnd(28)} ${origin.padEnd(20)}${gh}`)
        }
      }
      if (inventory.ruleOverlaps.length > 0) {
        console.log(
          `\nDetected ${inventory.ruleOverlaps.length} rule(s) with local overlap. Run \`skills rules overlaps\` to inspect.`,
        )
      }
      return 0
    }

    if (format === "json") {
      process.stdout.write(
        `${JSON.stringify(
          {
            skills: filteredSkills.map(stripContent),
            agents: filteredAgents.map(stripContent),
            rules: filteredRules.map(stripContent),
            mcpServers: inventory.mcpServers,
            overlaps: inventory.overlaps.length,
            agentOverlaps: inventory.agentOverlaps.length,
            ruleOverlaps: inventory.ruleOverlaps.length,
          },
          null,
          2,
        )}\n`,
      )
      return 0
    }
    const linked = filteredSkills.filter((s) => s.githubRepo).length
    const linkedAgents = filteredAgents.filter((a) => a.githubRepo).length
    const linkedRules = filteredRules.filter((r) => r.githubRepo).length
    console.log(
      `Discovered ${filteredSkills.length} skills (${linked} linked to GitHub), ${filteredAgents.length} custom agents (${linkedAgents} linked), ${filteredRules.length} rule files (${linkedRules} linked), ${inventory.mcpServers.length} configured MCP servers.`,
    )
    if (filteredSkills.length > 0) {
      console.log("\nSKILLS")
      for (const s of filteredSkills) {
        const origin = s.harness ? `${s.origin}:${s.harness}` : s.origin
        const gh = s.githubRepo ? `  [${s.githubRepo}]` : ""
        console.log(`  ${s.slug.padEnd(28)} ${origin.padEnd(20)}${gh}`)
      }
    }
    if (filteredAgents.length > 0) {
      console.log("\nAGENTS")
      for (const a of filteredAgents) {
        const origin = a.harness ? `${a.origin}:${a.harness}` : a.origin
        const gh = a.githubRepo ? `  [${a.githubRepo}]` : ""
        console.log(`  ${a.slug.padEnd(28)} ${origin.padEnd(20)}${gh}`)
      }
    }
    if (filteredRules.length > 0) {
      console.log("\nRULES")
      for (const r of filteredRules) {
        const origin = r.harness ? `${r.origin}:${r.harness}` : r.origin
        const gh = r.githubRepo ? `  [${r.githubRepo}]` : ""
        console.log(`  ${r.slug.padEnd(28)} ${origin.padEnd(20)}${gh}`)
      }
    }
    if (inventory.mcpServers.length > 0) {
      console.log("\nMCP SERVERS")
      for (const m of inventory.mcpServers) {
        console.log(`  ${m.server.padEnd(28)} (${m.source})`)
      }
    }
    if (inventory.overlaps.length > 0) {
      console.log(`\nDetected ${inventory.overlaps.length} skill(s) with local overlap. Run \`skills overlaps\` to inspect.`)
    }
    if (inventory.agentOverlaps.length > 0) {
      console.log(
        `Detected ${inventory.agentOverlaps.length} agent(s) with local overlap. Run \`skills agents overlaps\` to inspect.`,
      )
    }
    if (inventory.ruleOverlaps.length > 0) {
      console.log(
        `Detected ${inventory.ruleOverlaps.length} rule(s) with local overlap. Run \`skills rules overlaps\` to inspect.`,
      )
    }
    return 0
  }

  if (sub === "overlaps") {
    const activeOverlaps = agentOnly
      ? inventory.agentOverlaps
      : ruleOnly
        ? inventory.ruleOverlaps
        : [...inventory.overlaps, ...inventory.agentOverlaps, ...inventory.ruleOverlaps]
    if (format === "json") {
      process.stdout.write(
        `${JSON.stringify(
          activeOverlaps.map((o) => ({
            slug: o.skill.slug,
            kind: o.skill.kind,
            origin: o.skill.origin,
            matches: o.matches,
          })),
          null,
          2,
        )}\n`,
      )
      return 0
    }
    if (activeOverlaps.length === 0) {
      console.log(
        agentOnly
          ? "No overlapping local agents detected."
          : ruleOnly
            ? "No overlapping local rules detected."
            : "No overlapping local skills, agents, or rules detected.",
      )
      return 0
    }
    console.log(
      agentOnly
        ? `Overlapping / similar local agents (${activeOverlaps.length}):\n`
        : ruleOnly
          ? `Overlapping / similar local rules (${activeOverlaps.length}):\n`
          : `Overlapping / similar local skills, agents & rules (${activeOverlaps.length}):\n`,
    )
    for (const o of activeOverlaps) {
      console.log(`  [${o.skill.kind}] ${o.skill.slug} (${o.skill.origin})`)
      for (const m of o.matches) {
        console.log(`    ~ ${m.targetSlug} (${m.targetOrigin}) · score ${(m.score * 100).toFixed(0)}% · shared: ${m.sharedTokens.slice(0, 6).join(", ")}`)
      }
    }
    return 0
  }

  if (sub === "inspect") {
    const slug = positionals[1]
    if (!slug) {
      console.error(`${cmdLabel} inspect: ${agentOnly ? "agent" : ruleOnly ? "rule" : "skill/agent/rule"} slug or ID is required.`)
      return 2
    }

    const foundLocal = values.remote
      ? undefined
      : agentOnly
        ? inventory.agentsBySlug.get(slug) ?? inventory.agents.find((a) => a.name === slug)
        : ruleOnly
          ? inventory.rulesBySlug.get(slug) ?? inventory.rules.find((r) => r.name === slug)
          : inventory.bySlug.get(slug) ??
            inventory.skills.find((s) => s.name === slug) ??
            inventory.agentsBySlug.get(slug) ??
            inventory.agents.find((a) => a.name === slug) ??
            inventory.rulesBySlug.get(slug) ??
            inventory.rules.find((r) => r.name === slug)

    if (foundLocal) {
      const scan = scanLocalArtifact(foundLocal.filePath, foundLocal.content, {
        name: foundLocal.name,
        description: foundLocal.description,
      })
      const overlapPool =
        foundLocal.kind === "agent"
          ? inventory.agentOverlaps
          : foundLocal.kind === "rule"
            ? inventory.ruleOverlaps
            : inventory.overlaps
      const overlap = overlapPool.find((o) => o.skill.id === foundLocal.id)
      if (format === "json") {
        const key = foundLocal.kind === "agent" ? "agent" : foundLocal.kind === "rule" ? "rule" : "skill"
        process.stdout.write(
          `${JSON.stringify(
            {
              source: "local",
              [key]: values.content ? foundLocal : stripContent(foundLocal),
              item: values.content ? foundLocal : stripContent(foundLocal),
              scan,
              matches: overlap?.matches ?? [],
            },
            null,
            2,
          )}\n`,
        )
        return 0
      }
      console.log(`${foundLocal.name} (${foundLocal.slug}) [${foundLocal.kind}]`)
      console.log(`  Origin:   ${foundLocal.origin}${foundLocal.harness ? ` (${foundLocal.harness})` : ""}`)
      console.log(`  Path:     ${foundLocal.filePath}`)
      console.log(`  Hash:     ${foundLocal.contentHash}`)
      console.log(`  GitHub:   ${foundLocal.githubUrl ?? "local-only (not in a GitHub repo yet)"}`)
      console.log(`  Security: ${scan.status.toUpperCase()}${scan.findings.length > 0 ? ` (${scan.findings.length} finding(s))` : ""}`)
      for (const f of scan.findings) console.log(`    - [${f.severity}:${f.code}] ${f.message}`)
      if (foundLocal.description) console.log(`  Desc:     ${foundLocal.description}`)
      if (foundLocal.tags.length > 0) console.log(`  Tags:     ${foundLocal.tags.join(", ")}`)
      if (overlap && overlap.matches.length > 0) {
        const plural = foundLocal.kind === "agent" ? "agents" : foundLocal.kind === "rule" ? "rules" : "skills"
        console.log(`  Similar local ${plural}:`)
        for (const m of overlap.matches) {
          console.log(`    - ${m.targetSlug} (${(m.score * 100).toFixed(0)}%: ${m.sharedTokens.slice(0, 6).join(", ")})`)
        }
      }
      if (values.content) {
        console.log(`\n---\n${foundLocal.content}`)
      }
      return 0
    }

    // Remote catalog lookup (either forced via --remote or auto-fallback when not installed locally)
    if (orgSlug && !token) {
      console.error(`${cmdLabel} inspect --org ${orgSlug}: GitHub login required. Run \`skills login\` first.`)
      return 1
    }
    const inspectProgress = createProgressTracker({ enabled: format === "text" })
    const inspectStep = inspectProgress.start(`Looking up ${slug}`, shortServerLabel(server))
    try {
      const res = await fetchFn(`${catalogBase}/${encodeURIComponent(slug)}`, { headers: catalogHeaders })
      if (!res.ok) {
        inspectStep.fail(`HTTP ${res.status}`)
        inspectProgress.finish()
        console.error(
          `${cmdLabel} inspect: ${agentOnly ? "agent" : ruleOnly ? "rule" : "skill, agent, or rule"} "${slug}" not found locally or on ${server} (HTTP ${res.status}).`,
        )
        return 1
      }
      const detail = (await res.json()) as {
        item: CatalogItem
        upstreamItem?: CatalogItem | null
        forks?: CatalogItem[]
        similar?: SimilarCatalogItem[]
      }
      inspectStep.succeed(`[${detail.item.kind}] ${detail.item.slug}`, "Loaded catalog item")
      inspectProgress.finish()
      const item = detail.item
      if (format === "json") {
        process.stdout.write(`${JSON.stringify({ source: "remote", ...detail }, null, 2)}\n`)
        return 0
      }
      console.log(`${item.name} (${item.slug}) [${item.kind}] · remote`)
      console.log(`  ID:        ${item.id}`)
      console.log(`  Repo:      ${item.githubRepo ?? "community"}${item.githubPath ? ` (${item.githubPath})` : ""}`)
      if (item.githubUrl) console.log(`  GitHub:    ${item.githubUrl}`)
      if (item.authorHandle) console.log(`  Author:    @${item.authorHandle} (${item.claimStatus})`)
      console.log(`  Quality:   Q${Math.round(item.qualityScore)} · Security: ${item.securityStatus.toUpperCase()} · ★ ${item.stars}`)
      const telemetryParts = [
        `${item.invocations} runs (${item.uniqueUsers} devs, ${item.telemetryConfidence})`,
        `${Math.round(item.steeredRate * 100)}% steer`,
        ...(typeof item.undoRate === "number" && Number.isFinite(item.undoRate)
          ? [`${Math.round(item.undoRate * 100)}% undo`]
          : []),
        ...(typeof item.diffKeptRate === "number" && Number.isFinite(item.diffKeptRate)
          ? [`${Math.round(item.diffKeptRate * 100)}% diff-kept`]
          : []),
      ]
      console.log(`  Telemetry: ${telemetryParts.join(" · ")}`)
      if (item.preferredHarness) console.log(`  Harness:   ${item.preferredHarness}`)
      if (item.tags.length > 0) console.log(`  Tags:      ${item.tags.join(", ")}`)
      if (item.description) console.log(`  Desc:      ${item.description}`)
      if (detail.upstreamItem) {
        console.log(
          `  Upstream:  ${detail.upstreamItem.githubRepo ?? detail.upstreamItem.slug}${item.baseDrifted ? " (DRIFTED — upstream updated)" : ""}`,
        )
      }
      if (detail.forks && detail.forks.length > 0) {
        console.log(`  Forks:     ${detail.forks.length} indexed fork(s)`)
      }
      if (detail.similar && detail.similar.length > 0) {
        console.log("  Similar in catalog:")
        for (const s of detail.similar.slice(0, 5)) {
          console.log(`    - ${s.item.slug} (${(s.score * 100).toFixed(0)}%, ${s.item.githubRepo ?? "community"})`)
        }
      }
      console.log(`  Install:   ${cmdLabel} install ${item.slug}${orgSlug ? ` --org ${orgSlug}` : ""}`)
      if (values.content && item.content) {
        console.log(`\n---\n${item.content}`)
      }
      return 0
    } catch (error) {
      inspectStep.fail(error instanceof Error ? error.message : String(error))
      inspectProgress.finish()
      console.error(
        `${cmdLabel} inspect: "${slug}" not found locally and could not reach ${server} (${error instanceof Error ? error.message : String(error)}).`,
      )
      return 1
    }
  }

  if (sub === "diff") {
    const slugA = positionals[1]
    const slugB = positionals[2]
    if (!slugA || !slugB) {
      console.error(`${cmdLabel} diff: provide two slugs: ${cmdLabel} diff <slugA> <slugB>`)
      return 2
    }
    const resolveSlug = (slug: string) =>
      agentOnly
        ? inventory.agentsBySlug.get(slug) ?? inventory.agents.find((a) => a.name === slug)
        : ruleOnly
          ? inventory.rulesBySlug.get(slug) ?? inventory.rules.find((r) => r.name === slug)
          : inventory.bySlug.get(slug) ?? inventory.agentsBySlug.get(slug) ?? inventory.rulesBySlug.get(slug)
    const a = values.remote ? undefined : resolveSlug(slugA)
    const b = values.remote ? undefined : resolveSlug(slugB)
    if (a && b) {
      const diff = computeLineDiff(a.content, b.content)
      if (format === "json") {
        process.stdout.write(`${JSON.stringify({ source: "local", a: a.slug, b: b.slug, diff }, null, 2)}\n`)
        return 0
      }
      for (const line of diff) {
        const prefix = line.type === "add" ? "+" : line.type === "remove" ? "-" : " "
        console.log(`${prefix} ${line.text}`)
      }
      return 0
    }

    // Remote compare fallback (`GET /api/v1/compare?a=&b=`)
    if (orgSlug && !token) {
      console.error(`${cmdLabel} diff --org ${orgSlug}: GitHub login required. Run \`skills login\` first.`)
      return 1
    }
    const compareUrl = orgSlug
      ? `${server}/api/v1/orgs/${encodeURIComponent(orgSlug)}/compare`
      : `${server}/api/v1/compare`
    const diffProgress = createProgressTracker({ enabled: format === "text" })
    const diffStep = diffProgress.start(`Fetching diff (${slugA} vs ${slugB})`, shortServerLabel(server))
    try {
      const sp = new URLSearchParams({ a: slugA, b: slugB })
      const res = await fetchFn(`${compareUrl}?${sp.toString()}`, { headers: catalogHeaders })
      if (!res.ok) {
        diffStep.fail(`HTTP ${res.status}`)
        diffProgress.finish()
        console.error(`${cmdLabel} diff: could not find ${slugA} and/or ${slugB} locally or on ${server} (HTTP ${res.status}).`)
        return 1
      }
      const cmp = (await res.json()) as {
        a: CatalogItem
        b: CatalogItem
        similarity?: { score: number; sharedTokens: string[] }
        diff: DiffLine[]
      }
      diffStep.succeed(shortServerLabel(server), "Fetched diff")
      diffProgress.finish()
      if (format === "json") {
        process.stdout.write(`${JSON.stringify({ source: "remote", ...cmp }, null, 2)}\n`)
        return 0
      }
      console.log(
        `Comparing ${cmp.a.slug} (${cmp.a.githubRepo ?? "community"}) vs ${cmp.b.slug} (${cmp.b.githubRepo ?? "community"})${cmp.similarity ? ` · similarity ${(cmp.similarity.score * 100).toFixed(0)}%` : ""}\n`,
      )
      for (const line of cmp.diff) {
        const prefix = line.type === "add" ? "+" : line.type === "remove" ? "-" : " "
        console.log(`${prefix} ${line.text}`)
      }
      return 0
    } catch (error) {
      diffStep.fail(error instanceof Error ? error.message : String(error))
      diffProgress.finish()
      console.error(`${cmdLabel} diff: could not reach ${server} (${error instanceof Error ? error.message : String(error)})`)
      return 1
    }
  }

  console.error(`${cmdLabel}: unknown subcommand "${sub}". Run \`${cmdLabel} --help\`.`)
  return 2
}

function stripContent(s: LocalSkillRecord) {
  const { content: _content, ...rest } = s
  return rest
}
