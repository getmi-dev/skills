import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { parseArgs } from "node:util"
import { discoverLocalSkills, type LocalSkillRecord } from "@mi-share/core"
import { computeLineDiff, scanCatalogContent, type CatalogItem } from "@mi-share/shared"
import { loadAuth, loadConfig } from "./config"

export const SKILLS_HELP = `skills <subcommand> [options]

Inspect local skills, agents, rules, and MCPs across all harnesses, detect overlapping skills/agents,
check secret-safety, browse the GitHub-first community index, and submit/install repos.

Subcommands:
  list                   List discovered local skills, agents, rules, and MCP servers
  overlaps               Find overlapping or similar skills & agents installed locally
  inspect <slug>         Show local details, GitHub provenance, secret scan, and similar skills/agents
  diff <slugA> <slugB>   Show a line-by-line diff between two local skills or agents
  check <path>           Scan a local SKILL.md / agent / rule file for secrets before sharing
  browse                 Browse indexed community skills & agents from Mi Skills
  submit <owner/repo>    Submit a public GitHub repository to be crawled & indexed
  install <owner/repo>   Install skills from a GitHub repo via \`npx skills add\`
  publish <path>         Secret-scan a local skill/agent and show GitHub publish + index steps

Options:
      --q <query>        Search query for \`browse\` (matches name, description, repo, tags)
      --kind <kind>      Filter kind for \`browse\` (skill|agent|rule|mcp|plugin|tool|permission)
      --harness <name>   Filter \`browse\` by preferred harness (claude|codex|opencode|antigravity|...)
      --tag <tag>        Filter \`browse\` by tag
      --skill <slug>     Install a specific skill from the repo
      --agent <slug>     Install a specific agent from the repo
      --sort <mode>      popular | quality | stars | recent (default: popular)
      --drifted          Only show forked items whose upstream has updated
      --server <url>     Override Mi Skills API server URL
      --format <fmt>     text | json (default: text)
  -h, --help             Show this help`

export const AGENTS_HELP = `skills agents <subcommand> [options]

Inspect local custom agents across all harnesses (.agents/agents, .claude/agents, .mi/agents,
.codex/agents, .opencode/agents, .cursor/agents, .github/agents), detect overlapping agents,
check secret-safety, browse indexed community agents, and submit/publish GitHub repos.

Subcommands:
  list                   List discovered local custom agents across all harnesses
  overlaps               Find overlapping or similar custom agents installed locally
  inspect <slug>         Show local agent details, GitHub provenance, secret scan, and similar agents
  diff <slugA> <slugB>   Show a line-by-line diff between two local custom agents
  check <path>           Scan a local agent markdown file for secrets before sharing
  browse                 Browse indexed community agents on Mi Skills (defaults to --kind agent)
  submit <owner/repo>    Submit a public GitHub repository containing agents/*.md to be indexed
  install <owner/repo>   Install agents/skills from a GitHub repo via \`npx skills add\`
  publish <path>         Secret-scan a local agent file and show GitHub publish + index steps

Options:
      --q <query>        Search query for \`browse\`
      --harness <name>   Filter \`browse\` by preferred harness
      --tag <tag>        Filter \`browse\` by tag
      --skill <slug>     Install a specific skill from the repo
      --agent <slug>     Install a specific agent from the repo
      --sort <mode>      popular | quality | stars | recent (default: popular)
      --drifted          Only show forked agents whose upstream has updated
      --server <url>     Override Mi Skills API server URL
      --format <fmt>     text | json (default: text)
  -h, --help             Show this help`

export const RULES_HELP = `skills rules <subcommand> [options]

Inspect local rule files across all harnesses (AGENTS.md, CLAUDE.md, .cursorrules, .cursor/rules/*,
.github/copilot-instructions.md, .agents/rules/*), detect overlapping rules, check secret-safety,
browse indexed community rules, and submit/publish GitHub repos.

Subcommands:
  list                   List discovered local rules across all harnesses
  overlaps               Find overlapping or similar rules installed locally
  inspect <slug>         Show local rule details, GitHub provenance, secret scan, and similar rules
  diff <slugA> <slugB>   Show a line-by-line diff between two local rules
  check <path>           Scan a local rule file for secrets before sharing
  browse                 Browse indexed community rules on Mi Skills (defaults to --kind rule)
  submit <owner/repo>    Submit a public GitHub repository containing AGENTS.md / rules to be indexed
  install <owner/repo>   Append an indexed rule to AGENTS.md (use --rule <slug>, --target <file>)
  publish <path>         Secret-scan a local rule file and show GitHub publish + index steps

Options:
      --q <query>        Search query for \`browse\`
      --harness <name>   Filter \`browse\` by preferred harness
      --tag <tag>        Filter \`browse\` by tag
      --rule <slug>      Install a specific rule from the repo
      --target <file>    Target file for \`install\` (default: AGENTS.md)
      --skill <slug>     Install a specific skill from the repo
      --agent <slug>     Install a specific agent from the repo
      --sort <mode>      popular | quality | stars | recent (default: popular)
      --drifted          Only show forked rules whose upstream has updated
      --server <url>     Override Mi Skills API server URL
      --format <fmt>     text | json (default: text)
  -h, --help             Show this help`

export interface CatalogCommandOptions {
  readonly scope?: "all" | "agent" | "rule"
  readonly homeDir?: string
  readonly fetchFn?: typeof fetch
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

  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      project: { type: "boolean", default: false },
      q: { type: "string" },
      kind: { type: "string" },
      harness: { type: "string" },
      tag: { type: "string" },
      skill: { type: "string" },
      agent: { type: "string" },
      rule: { type: "string" },
      target: { type: "string" },
      sort: { type: "string" },
      drifted: { type: "boolean", default: false },
      org: { type: "string" },
      server: { type: "string" },
      format: { type: "string", default: "text" },
      help: { type: "boolean", short: "h", default: false },
    },
  })

  if (values.help) {
    console.log(helpText)
    return 0
  }

  const sub = positionals[0] ?? "list"
  const cfg = loadConfig(opts.homeDir)
  const auth = loadAuth(opts.homeDir)
  const server = (values.server ?? cfg.server).replace(/\/$/, "")
  const orgSlug = values.org?.trim().toLowerCase() || null
  const catalogBase = orgSlug
    ? `${server}/api/v1/orgs/${encodeURIComponent(orgSlug)}/catalog`
    : `${server}/api/v1/catalog`
  const catalogHeaders: Record<string, string> = auth.accessToken
    ? { authorization: `Bearer ${auth.accessToken}` }
    : {}

  // ── Remote community / private org catalog subcommands ─────────────────────

  if (sub === "browse") {
    if (orgSlug && !auth.accessToken) {
      console.error(`${cmdLabel} browse --org ${orgSlug}: GitHub login required. Run \`skills login\` first.`)
      return 1
    }
    const sp = new URLSearchParams()
    if (values.q) sp.set("q", values.q)
    const effectiveKind = values.kind ?? (agentOnly ? "agent" : ruleOnly ? "rule" : undefined)
    if (effectiveKind) sp.set("kind", effectiveKind)
    if (values.harness) sp.set("harness", values.harness)
    if (values.tag) sp.set("tag", values.tag)
    if (values.sort) sp.set("sort", values.sort)
    if (values.drifted) sp.set("drifted", "true")
    const qs = sp.toString()
    try {
      const res = await fetchFn(`${catalogBase}${qs ? `?${qs}` : ""}`, { headers: catalogHeaders })
      if (!res.ok) {
        console.error(`${cmdLabel} browse: server returned ${res.status}`)
        return 1
      }
      const data = (await res.json()) as { items: CatalogItem[]; counts: { total: number; repos: number } }
      if (values.format === "json") {
        process.stdout.write(`${JSON.stringify(data, null, 2)}\n`)
        return 0
      }
      const scopePrefix = orgSlug ? `Org ${orgSlug}` : "Community"
      const heading = agentOnly ? `${scopePrefix} agents` : ruleOnly ? `${scopePrefix} rules` : `${scopePrefix} catalog`
      console.log(`${heading} (${data.items.length} shown, ${data.counts.total} total across ${data.counts.repos} GitHub repos):\n`)
      for (const item of data.items.slice(0, 30)) {
        const repo = item.githubRepo ?? "community"
        const steer = `${Math.round(item.steeredRate * 100)}% steer`
        const undo = `${Math.round(item.undoRate * 100)}% undo`
        const harnessCol = (item.preferredHarness ?? "-").padEnd(11)
        console.log(
          `  ${item.slug.padEnd(24)} ${item.kind.padEnd(7)} ${harnessCol} ${String(item.invocations).padStart(5)} runs  ${steer.padEnd(10)} ${undo.padEnd(9)} ${repo}`,
        )
      }
      return 0
    } catch (error) {
      console.error(`${cmdLabel} browse: could not reach ${server} (${error instanceof Error ? error.message : String(error)})`)
      return 1
    }
  }

  if (sub === "submit") {
    const repo = positionals[1]
    if (!repo) {
      console.error(`${cmdLabel} submit: provide a public GitHub repo (e.g. \`${cmdLabel} submit owner/repo\`).`)
      return 2
    }
    try {
      const res = await fetchFn(`${server}/api/v1/catalog/submit`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(auth.accessToken ? { authorization: `Bearer ${auth.accessToken}` } : {}),
        },
        body: JSON.stringify({ repo }),
      })
      const data = (await res.json()) as {
        ok?: boolean
        error?: string
        repo?: string
        indexed?: CatalogItem[]
        skipped?: Array<{ path: string; reason: string }>
      }
      if (!res.ok) {
        console.error(`${cmdLabel} submit: ${data.error || `HTTP ${res.status}`}`)
        return 1
      }
      console.log(`Indexed ${data.indexed?.length ?? 0} item(s) from ${data.repo}:`)
      for (const item of data.indexed ?? []) {
        console.log(`  + [${item.kind}] ${item.slug} (${item.githubPath})`)
      }
      for (const skip of data.skipped ?? []) {
        console.log(`  ! skipped ${skip.path}: ${skip.reason}`)
      }
      return 0
    } catch (error) {
      console.error(`${cmdLabel} submit: could not reach ${server} (${error instanceof Error ? error.message : String(error)})`)
      return 1
    }
  }

  if (sub === "install") {
    const repo = positionals[1]
    if (!repo) {
      console.error(`${cmdLabel} install: provide a GitHub repo (e.g. \`${cmdLabel} install owner/repo\`).`)
      return 2
    }
    if (orgSlug && !auth.accessToken) {
      console.error(`${cmdLabel} install --org ${orgSlug}: GitHub login required. Run \`skills login\` first.`)
      return 1
    }
    if (ruleOnly || typeof values.rule === "string") {
      const ruleSlug = typeof values.rule === "string" && values.rule.trim() ? values.rule.trim() : null
      const params = new URLSearchParams({ kind: "rule", repo })
      if (ruleSlug) params.set("q", ruleSlug)
      try {
        const res = await fetchFn(`${catalogBase}?${params.toString()}`, { headers: catalogHeaders })
        const data = (await res.json()) as { items?: CatalogItem[]; error?: string }
        if (!res.ok) {
          console.error(`${cmdLabel} install: ${data.error || `HTTP ${res.status}`}`)
          return 1
        }
        const candidates = (data.items ?? []).filter(
          (i) => i.kind === "rule" && (i.githubRepo ?? "").toLowerCase() === repo.toLowerCase(),
        )
        const matched = ruleSlug
          ? candidates.find((i) => i.slug.toLowerCase() === ruleSlug.toLowerCase()) ?? candidates[0]
          : candidates[0]
        if (!matched) {
          console.error(
            `${cmdLabel} install: rule ${ruleSlug ? `"${ruleSlug}" ` : ""}not found in ${repo}.`,
          )
          return 1
        }
        const scan = scanCatalogContent({ content: matched.content, path: matched.githubPath ?? "AGENTS.md" })
        if (!scan.ok) {
          console.error(`BLOCKED: secret scanner rejected rule ${matched.slug} (${scan.findings.length} finding(s)).`)
          return 1
        }
        const targetRel = typeof values.target === "string" && values.target.trim() ? values.target.trim() : "AGENTS.md"
        const targetPath = path.resolve(cwd, targetRel)
        const markerKey = `${repo}#${matched.slug}`
        const startMarker = `<!-- skills-rule: ${markerKey} -->`
        const endMarker = `<!-- /skills-rule: ${markerKey} -->`
        const block = `${startMarker}\n${matched.content.trim()}\n${endMarker}`

        let nextContent: string
        let action: "created" | "updated" | "appended"
        if (existsSync(targetPath)) {
          const existing = readFileSync(targetPath, "utf8")
          const startIdx = existing.indexOf(startMarker)
          const endIdx = existing.indexOf(endMarker)
          if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
            nextContent =
              existing.slice(0, startIdx) + block + existing.slice(endIdx + endMarker.length)
            action = "updated"
          } else {
            const sep = existing.endsWith("\n\n") ? "" : existing.endsWith("\n") ? "\n" : "\n\n"
            nextContent = `${existing}${sep}${block}\n`
            action = "appended"
          }
        } else {
          mkdirSync(path.dirname(targetPath), { recursive: true })
          nextContent = `${block}\n`
          action = "created"
        }
        writeFileSync(targetPath, nextContent, "utf8")
        console.log(`${action === "updated" ? "Updated" : action === "created" ? "Created" : "Appended"} rule ${markerKey} in ${targetRel}.`)
        return 0
      } catch (error) {
        console.error(
          `${cmdLabel} install: could not reach ${server} (${error instanceof Error ? error.message : String(error)})`,
        )
        return 1
      }
    }
    if (orgSlug) {
      // Private org skill/agent install via authenticated org catalog API (never requires public GitHub access)
      const isAgent = agentOnly || typeof values.agent === "string"
      const targetSlug =
        (isAgent ? values.agent : values.skill)?.trim() ||
        (typeof values.skill === "string" ? values.skill.trim() : null)
      const params = new URLSearchParams({ kind: isAgent ? "agent" : "skill", repo })
      if (targetSlug) params.set("q", targetSlug)
      try {
        const res = await fetchFn(`${catalogBase}?${params.toString()}`, { headers: catalogHeaders })
        const data = (await res.json()) as { items?: CatalogItem[]; error?: string }
        if (!res.ok) {
          console.error(`${cmdLabel} install: ${data.error || `HTTP ${res.status}`}`)
          return 1
        }
        const candidates = (data.items ?? []).filter(
          (i) => i.kind === (isAgent ? "agent" : "skill") && (i.githubRepo ?? "").toLowerCase() === repo.toLowerCase(),
        )
        const matched = targetSlug
          ? candidates.find((i) => i.slug.toLowerCase() === targetSlug.toLowerCase()) ?? candidates[0]
          : candidates[0]
        if (!matched || !matched.content) {
          console.error(`${cmdLabel} install: ${isAgent ? "agent" : "skill"} not found in private org ${orgSlug} (${repo}).`)
          return 1
        }
        const scan = scanCatalogContent({ content: matched.content, path: matched.githubPath ?? matched.slug })
        if (!scan.ok) {
          console.error(`BLOCKED: secret scanner rejected ${matched.slug} (${scan.findings.length} finding(s)).`)
          return 1
        }
        const safeSlug = matched.slug.replace(/[^a-z0-9_-]/gi, "-")
        const destRel =
          typeof values.target === "string" && values.target.trim()
            ? values.target.trim()
            : isAgent
              ? path.join(".claude", "agents", `${safeSlug}.md`)
              : path.join(".agents", "skills", safeSlug, "SKILL.md")
        const destPath = path.resolve(cwd, destRel)
        mkdirSync(path.dirname(destPath), { recursive: true })
        writeFileSync(destPath, matched.content, "utf8")
        console.log(`Installed ${matched.kind} ${repo}#${matched.slug} from org ${orgSlug} to ${destRel}.`)
        return 0
      } catch (error) {
        console.error(
          `${cmdLabel} install: could not reach ${server} (${error instanceof Error ? error.message : String(error)})`,
        )
        return 1
      }
    }
    const npx = Bun.which("npx") ?? Bun.which("bunx")
    if (!npx) {
      console.error(`${cmdLabel} install: neither \`npx\` nor \`bunx\` found on PATH.`)
      return 1
    }
    const targetItem =
      typeof values.skill === "string" && values.skill.trim()
        ? values.skill.trim()
        : typeof values.agent === "string" && values.agent.trim()
          ? values.agent.trim()
          : null
    const args = targetItem ? ["skills", "add", repo, "--skill", targetItem] : ["skills", "add", repo]
    const proc = spawnSync(npx, args, { cwd, stdio: "inherit" })
    return proc.status ?? 0
  }

  if (sub === "publish") {
    const target = positionals[1]
    if (!target) {
      console.error(`${cmdLabel} publish: path to a local SKILL.md / agent / rule file is required.`)
      return 2
    }
    const resolved = path.resolve(cwd, target)
    if (!existsSync(resolved)) {
      console.error(`${cmdLabel} publish: file not found: ${resolved}`)
      return 1
    }
    const content = readFileSync(resolved, "utf8")
    const scan = scanCatalogContent({ content, path: target })
    if (!scan.ok) {
      console.error(`BLOCKED: secret scanner found ${scan.findings.length} issue(s) in ${resolved}:`)
      for (const f of scan.findings) console.error(`  - [${f.code}] ${f.message}`)
      return 1
    }
    const inventory = discoverLocalSkills({ directory: cwd, ...(opts.homeDir ? { homeDir: opts.homeDir } : {}) })
    const matched = [...inventory.skills, ...inventory.agents, ...inventory.rules].find(
      (i) => i.filePath === resolved || i.realPath === resolved,
    )
    console.log(`Secret scan PASSED for ${resolved}.`)
    if (matched?.githubRepo) {
      console.log(`Detected GitHub repo: ${matched.githubRepo} (${matched.githubPath})`)
      console.log(`Index it now with:\n  ${cmdLabel} submit ${matched.githubRepo}`)
    } else {
      console.log("This file is local-only (not inside a GitHub repo yet).")
      console.log("Publish it to GitHub with `gh`, then index it:")
      console.log(
        agentOnly
          ? "  1. Push this agent under `agents/<name>.md` in your public GitHub repo (e.g. `<you>/agent-skills`)"
          : ruleOnly
            ? "  1. Push this rule as `AGENTS.md`, `CLAUDE.md`, or `rules/<name>.md` in your public GitHub repo"
            : "  1. Push this skill, agent, or rule to your public GitHub repo (e.g. `<you>/agent-skills`)",
      )
      console.log(`  2. Run \`${cmdLabel} submit <you>/agent-skills\``)
    }
    return 0
  }

  // ── Local inventory subcommands ────────────────────────────────────────────

  const inventory = discoverLocalSkills({ directory: cwd, ...(opts.homeDir ? { homeDir: opts.homeDir } : {}) })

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
    const scan = scanCatalogContent({ content, path: target })
    if (values.format === "json") {
      process.stdout.write(`${JSON.stringify(scan, null, 2)}\n`)
    } else if (scan.ok) {
      console.log(`PASSED secret scan: ${resolved} (0 findings)`)
    } else {
      console.log(`FAILED secret scan: ${resolved} (${scan.findings.length} finding(s))`)
      for (const f of scan.findings) console.log(`  - [${f.code}] ${f.message}`)
    }
    return scan.ok ? 0 : 1
  }

  if (sub === "list") {
    if (agentOnly) {
      if (values.format === "json") {
        process.stdout.write(
          `${JSON.stringify(
            {
              agents: inventory.agents.map(stripContent),
              overlaps: inventory.agentOverlaps.length,
            },
            null,
            2,
          )}\n`,
        )
        return 0
      }
      const linkedAgents = inventory.agents.filter((a) => a.githubRepo).length
      console.log(`Discovered ${inventory.agents.length} custom agents (${linkedAgents} linked to GitHub).`)
      if (inventory.agents.length > 0) {
        console.log("\nAGENTS")
        for (const a of inventory.agents) {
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
      if (values.format === "json") {
        process.stdout.write(
          `${JSON.stringify(
            {
              rules: inventory.rules.map(stripContent),
              overlaps: inventory.ruleOverlaps.length,
            },
            null,
            2,
          )}\n`,
        )
        return 0
      }
      const linkedRules = inventory.rules.filter((r) => r.githubRepo).length
      console.log(`Discovered ${inventory.rules.length} rule files (${linkedRules} linked to GitHub).`)
      if (inventory.rules.length > 0) {
        console.log("\nRULES")
        for (const r of inventory.rules) {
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

    if (values.format === "json") {
      process.stdout.write(
        `${JSON.stringify(
          {
            skills: inventory.skills.map(stripContent),
            agents: inventory.agents.map(stripContent),
            rules: inventory.rules.map(stripContent),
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
    const linked = inventory.skills.filter((s) => s.githubRepo).length
    const linkedAgents = inventory.agents.filter((a) => a.githubRepo).length
    const linkedRules = inventory.rules.filter((r) => r.githubRepo).length
    console.log(
      `Discovered ${inventory.skills.length} skills (${linked} linked to GitHub), ${inventory.agents.length} custom agents (${linkedAgents} linked), ${inventory.rules.length} rule files (${linkedRules} linked), ${inventory.mcpServers.length} configured MCP servers.`,
    )
    if (inventory.skills.length > 0) {
      console.log("\nSKILLS")
      for (const s of inventory.skills) {
        const origin = s.harness ? `${s.origin}:${s.harness}` : s.origin
        const gh = s.githubRepo ? `  [${s.githubRepo}]` : ""
        console.log(`  ${s.slug.padEnd(28)} ${origin.padEnd(20)}${gh}`)
      }
    }
    if (inventory.agents.length > 0) {
      console.log("\nAGENTS")
      for (const a of inventory.agents) {
        const origin = a.harness ? `${a.origin}:${a.harness}` : a.origin
        const gh = a.githubRepo ? `  [${a.githubRepo}]` : ""
        console.log(`  ${a.slug.padEnd(28)} ${origin.padEnd(20)}${gh}`)
      }
    }
    if (inventory.rules.length > 0) {
      console.log("\nRULES")
      for (const r of inventory.rules) {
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
    if (values.format === "json") {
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
      console.error(`${cmdLabel} inspect: ${agentOnly ? "agent" : ruleOnly ? "rule" : "skill/agent/rule"} slug is required.`)
      return 2
    }
    const found = agentOnly
      ? inventory.agentsBySlug.get(slug) ?? inventory.agents.find((a) => a.name === slug)
      : ruleOnly
        ? inventory.rulesBySlug.get(slug) ?? inventory.rules.find((r) => r.name === slug)
        : inventory.bySlug.get(slug) ??
          inventory.skills.find((s) => s.name === slug) ??
          inventory.agentsBySlug.get(slug) ??
          inventory.agents.find((a) => a.name === slug) ??
          inventory.rulesBySlug.get(slug) ??
          inventory.rules.find((r) => r.name === slug)
    if (!found) {
      console.error(`${cmdLabel} inspect: ${agentOnly ? "agent" : ruleOnly ? "rule" : "skill, agent, or rule"} "${slug}" not found locally.`)
      return 1
    }
    const scan = scanCatalogContent({ name: found.name, description: found.description, content: found.content })
    const overlapPool =
      found.kind === "agent"
        ? inventory.agentOverlaps
        : found.kind === "rule"
          ? inventory.ruleOverlaps
          : inventory.overlaps
    const overlap = overlapPool.find((o) => o.skill.id === found.id)
    if (values.format === "json") {
      const key = found.kind === "agent" ? "agent" : found.kind === "rule" ? "rule" : "skill"
      process.stdout.write(`${JSON.stringify({ [key]: stripContent(found), item: stripContent(found), scan, matches: overlap?.matches ?? [] }, null, 2)}\n`)
      return 0
    }
    console.log(`${found.name} (${found.slug}) [${found.kind}]`)
    console.log(`  Origin:  ${found.origin}${found.harness ? ` (${found.harness})` : ""}`)
    console.log(`  Path:    ${found.filePath}`)
    console.log(`  Hash:    ${found.contentHash}`)
    console.log(`  GitHub:  ${found.githubUrl ?? "local-only (not in a GitHub repo yet)"}`)
    console.log(`  Secrets: ${scan.ok ? "CLEAN" : `BLOCKED (${scan.findings.length} finding(s))`}`)
    if (found.description) console.log(`  Desc:    ${found.description}`)
    if (overlap && overlap.matches.length > 0) {
      const plural = found.kind === "agent" ? "agents" : found.kind === "rule" ? "rules" : "skills"
      console.log(`  Similar local ${plural}:`)
      for (const m of overlap.matches) {
        console.log(`    - ${m.targetSlug} (${(m.score * 100).toFixed(0)}%: ${m.sharedTokens.slice(0, 6).join(", ")})`)
      }
    }
    return 0
  }

  if (sub === "diff") {
    const slugA = positionals[1]
    const slugB = positionals[2]
    if (!slugA || !slugB) {
      console.error(`${cmdLabel} diff: provide two local slugs: ${cmdLabel} diff <slugA> <slugB>`)
      return 2
    }
    const resolveSlug = (slug: string) =>
      agentOnly
        ? inventory.agentsBySlug.get(slug) ?? inventory.agents.find((a) => a.name === slug)
        : ruleOnly
          ? inventory.rulesBySlug.get(slug) ?? inventory.rules.find((r) => r.name === slug)
          : inventory.bySlug.get(slug) ?? inventory.agentsBySlug.get(slug) ?? inventory.rulesBySlug.get(slug)
    const a = resolveSlug(slugA)
    const b = resolveSlug(slugB)
    if (!a || !b) {
      console.error(`${cmdLabel} diff: could not find ${!a ? slugA : slugB} locally.`)
      return 1
    }
    const diff = computeLineDiff(a.content, b.content)
    for (const line of diff) {
      const prefix = line.type === "add" ? "+" : line.type === "remove" ? "-" : " "
      console.log(`${prefix} ${line.text}`)
    }
    return 0
  }

  console.error(`${cmdLabel}: unknown subcommand "${sub}". Run \`${cmdLabel} --help\`.`)
  return 2
}

function stripContent(s: LocalSkillRecord) {
  const { content: _content, ...rest } = s
  return rest
}
