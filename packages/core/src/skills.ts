// Cross-harness local skill, agent, rule, and MCP inventory scanner with GitHub provenance resolution.
// Walks project ancestors, ~/.agents/skills, and harness-specific directories; resolves symlinks,
// git remotes, and skills-lock.json / .skill-lock.json to attribute local skills to canonical GitHub repos.
import { createHash } from "node:crypto"
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import ini from "ini"
import {
  findSimilarDocs,
  normalizeContentForHash,
  parseFrontmatter,
  slugify,
  type CatalogItemKind,
  type SimilarityMatch,
} from "@mi-share/shared"

export type LocalArtifactOrigin = "project" | "shared" | "harness"

export interface LocalSkillRecord {
  readonly id: string
  readonly slug: string
  readonly name: string
  readonly kind: CatalogItemKind
  readonly description: string
  readonly origin: LocalArtifactOrigin
  readonly harness?: string
  readonly builtin?: boolean
  readonly filePath: string
  readonly realPath: string
  readonly contentHash: string
  readonly normalizedContentHash?: string
  readonly content: string
  readonly githubRepo?: string
  readonly githubPath?: string
  readonly githubUrl?: string
  readonly tags: ReadonlyArray<string>
}

export interface LocalSkillOverlap {
  readonly skill: LocalSkillRecord
  readonly matches: ReadonlyArray<SimilarityMatch & { readonly targetSlug: string; readonly targetOrigin: LocalArtifactOrigin }>
}

export interface LocalSkillInventory {
  readonly skills: ReadonlyArray<LocalSkillRecord>
  readonly agents: ReadonlyArray<LocalSkillRecord>
  readonly rules: ReadonlyArray<LocalSkillRecord>
  readonly mcpServers: ReadonlyArray<{ readonly server: string; readonly source: string }>
  readonly bySlug: ReadonlyMap<string, LocalSkillRecord>
  readonly agentsBySlug: ReadonlyMap<string, LocalSkillRecord>
  readonly rulesBySlug: ReadonlyMap<string, LocalSkillRecord>
  readonly overlaps: ReadonlyArray<LocalSkillOverlap>
  readonly agentOverlaps: ReadonlyArray<LocalSkillOverlap>
  readonly ruleOverlaps: ReadonlyArray<LocalSkillOverlap>
}

export interface DiscoverSkillsOptions {
  readonly directory?: string
  readonly homeDir?: string
}

export const HARNESS_SKILL_DIRS: ReadonlyArray<{ readonly harness: string; readonly rel: string; readonly builtin?: boolean }> = [
  { harness: "claude", rel: ".claude/skills" },
  { harness: "codex", rel: ".codex/skills" },
  { harness: "opencode", rel: ".config/opencode/skills" },
  { harness: "antigravity", rel: ".gemini/config/skills" },
  { harness: "antigravity", rel: ".gemini/antigravity-cli/builtin/skills", builtin: true },
  { harness: "pi", rel: ".pi/agent/skills" },
  { harness: "cursor", rel: ".cursor/skills" },
  { harness: "copilot", rel: ".copilot/skills" },
]

export const PROJECT_SKILL_DIRS = [
  ".agents/skills",
  ".agent/skills",
  ".claude/skills",
  ".codex/skills",
  ".opencode/skills",
  ".cursor/skills",
  ".github/skills",
]

export const HARNESS_AGENT_DIRS: ReadonlyArray<{ readonly harness: string; readonly rel: string }> = [
  { harness: "mi", rel: ".config/mi/agents" },
  { harness: "claude", rel: ".claude/agents" },
  { harness: "codex", rel: ".codex/agents" },
  { harness: "opencode", rel: ".config/opencode/agents" },
  { harness: "antigravity", rel: ".gemini/config/agents" },
  { harness: "pi", rel: ".pi/agent/agents" },
  { harness: "cursor", rel: ".cursor/agents" },
  { harness: "copilot", rel: ".copilot/agents" },
]

export const PROJECT_AGENT_DIRS: ReadonlyArray<{ readonly rel: string; readonly harness?: string }> = [
  { rel: ".agents/agents" },
  { rel: ".agent/agents" },
  { rel: ".mi/agents", harness: "mi" },
  { rel: ".claude/agents", harness: "claude" },
  { rel: ".codex/agents", harness: "codex" },
  { rel: ".opencode/agents", harness: "opencode" },
  { rel: ".cursor/agents", harness: "cursor" },
  { rel: ".github/agents", harness: "copilot" },
]

const PROJECT_RULE_DIRS: ReadonlyArray<{ readonly rel: string; readonly harness?: string }> = [
  { rel: ".agents/rules" },
  { rel: ".agent/rules" },
  { rel: ".mi/rules", harness: "mi" },
  { rel: ".claude/rules", harness: "claude" },
  { rel: ".codex/rules", harness: "codex" },
  { rel: ".opencode/rules", harness: "opencode" },
  { rel: ".cursor/rules", harness: "cursor" },
  { rel: ".github/instructions", harness: "copilot" },
]

export const HARNESS_RULE_DIRS: ReadonlyArray<{ readonly harness: string; readonly rel: string }> = [
  { harness: "mi", rel: ".config/mi/rules" },
  { harness: "claude", rel: ".claude/rules" },
  { harness: "codex", rel: ".codex/rules" },
  { harness: "opencode", rel: ".config/opencode/rules" },
  { harness: "cursor", rel: ".cursor/rules" },
  { harness: "copilot", rel: ".copilot/rules" },
]

interface LockEntry {
  readonly githubRepo?: string
  readonly githubPath?: string
}

function readSkillLockfiles(homeDir: string, directory?: string): Map<string, LockEntry> {
  const map = new Map<string, LockEntry>()
  const candidates = [
    path.join(homeDir, ".agents", ".skill-lock.json"),
    path.join(homeDir, ".agents", "skills-lock.json"),
    ...(directory
      ? [
          path.join(directory, "skills-lock.json"),
          path.join(directory, ".agents", ".skill-lock.json"),
        ]
      : []),
  ]

  for (const file of candidates) {
    if (!existsSync(file)) continue
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>
      const skillsObj = parsed.skills
      if (skillsObj && typeof skillsObj === "object" && !Array.isArray(skillsObj)) {
        for (const [key, rawVal] of Object.entries(skillsObj as Record<string, unknown>)) {
          if (!rawVal || typeof rawVal !== "object") continue
          const val = rawVal as Record<string, unknown>
          const source = typeof val.source === "string" ? val.source : typeof val.repo === "string" ? val.repo : undefined
          const githubRepo = source ? normalizeGitHubRepo(source) : undefined
          const githubPath = typeof val.skillPath === "string" ? val.skillPath : typeof val.path === "string" ? val.path : undefined
          if (githubRepo) {
            map.set(slugify(key), { githubRepo, ...(githubPath ? { githubPath } : {}) })
          }
        }
      }
    } catch {}
  }
  return map
}

export function normalizeGitHubRepo(raw: string): string | undefined {
  const cleaned = raw.trim().replace(/\.git$/, "")
  const ssh = /^(?:ssh:\/\/)?git@github\.com[:/]([^/]+\/[^/\s]+)$/i.exec(cleaned)
  if (ssh?.[1]) return ssh[1]
  const https = /^https?:\/\/(?:www\.)?github\.com\/([^/]+\/[^/\s#?]+)/i.exec(cleaned)
  if (https?.[1]) return https[1]
  const bare = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)$/.exec(cleaned)
  if (bare?.[1]) return bare[1]
  return undefined
}

const gitRemoteCache = new Map<string, { readonly root: string; readonly repo?: string } | null>()

function resolveGitConfigPath(gitEntry: string): string | null {
  try {
    const st = statSync(gitEntry)
    if (st.isDirectory()) {
      const cfg = path.join(gitEntry, "config")
      return existsSync(cfg) ? cfg : null
    }
    if (st.isFile()) {
      // Git worktrees and submodules store `gitdir: <path>` in a `.git` file
      const text = readFileSync(gitEntry, "utf8")
      const match = /^gitdir:\s*(.+)$/im.exec(text)
      if (!match?.[1]) return null
      const resolvedDir = path.resolve(path.dirname(gitEntry), match[1].trim())
      const directCfg = path.join(resolvedDir, "config")
      if (existsSync(directCfg)) return directCfg
      const commondirFile = path.join(resolvedDir, "commondir")
      if (existsSync(commondirFile)) {
        const commonRel = readFileSync(commondirFile, "utf8").trim()
        const commonCfg = path.resolve(resolvedDir, commonRel, "config")
        if (existsSync(commonCfg)) return commonCfg
      }
    }
  } catch {}
  return null
}

function resolveGitHubOriginForFile(realFilePath: string): { githubRepo?: string; githubPath?: string; githubUrl?: string } {
  let cur = path.dirname(realFilePath)
  let gitRoot: string | undefined
  for (let depth = 0; depth < 16; depth++) {
    if (existsSync(path.join(cur, ".git"))) {
      gitRoot = cur
      break
    }
    const parent = path.dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  if (!gitRoot) return {}

  let cached = gitRemoteCache.get(gitRoot)
  if (cached === undefined) {
    let repo: string | undefined
    try {
      const gitConfig = resolveGitConfigPath(path.join(gitRoot, ".git"))
      if (gitConfig) {
        const parsed = ini.parse(readFileSync(gitConfig, "utf8")) as Record<string, unknown>
        const originSection = parsed['remote "origin"']
        const url =
          originSection && typeof originSection === "object" && typeof (originSection as Record<string, unknown>).url === "string"
            ? String((originSection as Record<string, unknown>).url).trim()
            : undefined
        if (url) repo = normalizeGitHubRepo(url)
      }
    } catch {}
    cached = { root: gitRoot, ...(repo ? { repo } : {}) }
    gitRemoteCache.set(gitRoot, cached)
  }

  if (!cached?.repo) return {}
  const rel = path.relative(cached.root, realFilePath).split(path.sep).join("/")
  return {
    githubRepo: cached.repo,
    githubPath: rel,
    githubUrl: `https://github.com/${cached.repo}/blob/main/${rel}`,
  }
}

function parseMarkdownFrontmatter(content: string): { name?: string; description?: string; tags: string[] } {
  const fm = parseFrontmatter(content)
  return {
    ...(fm.name ? { name: fm.name } : {}),
    ...(fm.description ? { description: fm.description } : {}),
    tags: [...fm.tags],
  }
}

export function ancestorDirs(directory: string, relDirs: ReadonlyArray<string>): string[] {
  const out: string[] = []
  let current = path.resolve(directory)
  for (let depth = 0; depth < 24; depth++) {
    for (const rel of relDirs) out.push(path.join(current, rel))
    if (existsSync(path.join(current, ".git"))) break
    const parent = path.dirname(current)
    if (parent === current) break
    current = parent
  }
  return out
}

function hashContent(content: string): string {
  return createHash("sha256").update(content).digest("hex").slice(0, 16)
}

function hashNormalizedContent(content: string): string {
  return createHash("sha256").update(normalizeContentForHash(content)).digest("hex")
}

function scanSkillDir(
  dir: string,
  origin: LocalArtifactOrigin,
  lockMap: ReadonlyMap<string, LockEntry>,
  seenRealPaths: Set<string>,
  harness?: string,
  builtin?: boolean,
): LocalSkillRecord[] {
  if (!existsSync(dir)) return []
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return []
  }

  const out: LocalSkillRecord[] = []
  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
    const skillFile = path.join(dir, entry.name, "SKILL.md")
    if (!existsSync(skillFile)) continue
    let realPath = skillFile
    try {
      realPath = realpathSync(skillFile)
    } catch {}
    if (seenRealPaths.has(realPath)) continue
    seenRealPaths.add(realPath)

    let content: string
    try {
      content = readFileSync(skillFile, "utf8")
    } catch {
      continue
    }

    const fm = parseMarkdownFrontmatter(content)
    const slug = slugify(fm.name || entry.name)
    if (!slug) continue

    const lock = lockMap.get(slug) ?? lockMap.get(slugify(entry.name))
    const gitInfo = resolveGitHubOriginForFile(realPath)
    const githubRepo = lock?.githubRepo ?? gitInfo.githubRepo
    const githubPath = lock?.githubPath ?? gitInfo.githubPath
    const githubUrl =
      gitInfo.githubUrl ??
      (githubRepo
        ? githubPath
          ? `https://github.com/${githubRepo}/blob/main/${githubPath}`
          : `https://github.com/${githubRepo}`
        : undefined)

    out.push({
      id: `${origin}:${harness ?? "shared"}:${slug}:${hashContent(realPath)}`,
      slug,
      name: fm.name || entry.name,
      kind: "skill",
      description: fm.description || "",
      origin,
      ...(harness ? { harness } : {}),
      ...(builtin ? { builtin: true } : {}),
      filePath: skillFile,
      realPath,
      contentHash: hashContent(content),
      normalizedContentHash: hashNormalizedContent(content),
      content,
      ...(githubRepo ? { githubRepo } : {}),
      ...(githubPath ? { githubPath } : {}),
      ...(githubUrl ? { githubUrl } : {}),
      tags: fm.tags,
    })
  }
  return out
}

function scanAgentDir(dir: string, origin: LocalArtifactOrigin, seenRealPaths: Set<string>, harness?: string): LocalSkillRecord[] {
  if (!existsSync(dir)) return []
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return []
  }
  const out: LocalSkillRecord[] = []
  for (const entry of entries) {
    if ((!entry.isFile() && !entry.isSymbolicLink()) || !entry.name.endsWith(".md")) continue
    const file = path.join(dir, entry.name)
    let realPath = file
    try {
      realPath = realpathSync(file)
    } catch {}
    if (seenRealPaths.has(realPath)) continue
    seenRealPaths.add(realPath)
    let content: string
    try {
      content = readFileSync(file, "utf8")
    } catch {
      continue
    }
    const fm = parseMarkdownFrontmatter(content)
    const base = entry.name.slice(0, -3)
    const slug = slugify(fm.name || base)
    const gitInfo = resolveGitHubOriginForFile(realPath)
    out.push({
      id: `agent:${origin}:${slug}:${hashContent(realPath)}`,
      slug,
      name: fm.name || base,
      kind: "agent",
      description: fm.description || "",
      origin,
      ...(harness ? { harness } : {}),
      filePath: file,
      realPath,
      contentHash: hashContent(content),
      normalizedContentHash: hashNormalizedContent(content),
      content,
      ...(gitInfo.githubRepo ? { githubRepo: gitInfo.githubRepo } : {}),
      ...(gitInfo.githubPath ? { githubPath: gitInfo.githubPath } : {}),
      ...(gitInfo.githubUrl ? { githubUrl: gitInfo.githubUrl } : {}),
      tags: fm.tags,
    })
  }
  return out
}

function scanRuleDir(
  dir: string,
  origin: LocalArtifactOrigin,
  seenRealPaths: Set<string>,
  harness?: string,
): LocalSkillRecord[] {
  if (!existsSync(dir)) return []
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return []
  }
  const out: LocalSkillRecord[] = []
  for (const entry of entries) {
    if (!entry.isFile() && !entry.isSymbolicLink()) continue
    if (!/\.(?:md|mdc)$/i.test(entry.name) || /^readme\.md$/i.test(entry.name)) continue
    const file = path.join(dir, entry.name)
    let realPath = file
    try {
      realPath = realpathSync(file)
    } catch {}
    if (seenRealPaths.has(realPath)) continue
    seenRealPaths.add(realPath)
    let content: string
    try {
      content = readFileSync(file, "utf8")
    } catch {
      continue
    }
    const fm = parseMarkdownFrontmatter(content)
    const base = entry.name.replace(/\.(?:instructions\.md|mdc|md)$/i, "")
    const slug = slugify(fm.name || base)
    if (!slug) continue
    const gitInfo = resolveGitHubOriginForFile(realPath)
    out.push({
      id: `rule:${origin}:${slug}:${hashContent(realPath)}`,
      slug,
      name: fm.name || base,
      kind: "rule",
      description: fm.description || `Rule (${origin}${harness ? `:${harness}` : ""})`,
      origin,
      ...(harness ? { harness } : {}),
      filePath: file,
      realPath,
      contentHash: hashContent(content),
      normalizedContentHash: hashNormalizedContent(content),
      content,
      ...(gitInfo.githubRepo ? { githubRepo: gitInfo.githubRepo } : {}),
      ...(gitInfo.githubPath ? { githubPath: gitInfo.githubPath } : {}),
      ...(gitInfo.githubUrl ? { githubUrl: gitInfo.githubUrl } : {}),
      tags: fm.tags,
    })
  }
  return out
}

function discoverConfiguredMcpServers(homeDir: string, directory?: string): Array<{ server: string; source: string }> {
  const found = new Map<string, string>()
  const files: Array<{ path: string; source: string }> = [
    { path: path.join(homeDir, ".claude.json"), source: "claude" },
    { path: path.join(homeDir, ".pi", "agent", "mcp.json"), source: "pi" },
    { path: path.join(homeDir, ".config", "mi", "config.json"), source: "mi" },
    { path: path.join(homeDir, ".config", "opencode", "opencode.json"), source: "opencode" },
    ...(directory ? [{ path: path.join(directory, ".mcp.json"), source: "project" }] : []),
  ]
  for (const { path: file, source } of files) {
    if (!existsSync(file)) continue
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>
      const rawMcp = (parsed.mcpServers ?? parsed.mcp) as Record<string, unknown> | undefined
      if (rawMcp && typeof rawMcp === "object" && !Array.isArray(rawMcp)) {
        // OpenCode stores servers under `mcp.servers` (or directly under `mcp.<name>`).
        const nestedServers = rawMcp.servers
        const looksLikeServerDef = (obj: Record<string, unknown>) =>
          typeof obj.command === "string" || typeof obj.url === "string" || typeof obj.type === "string"
        const mcpMap =
          nestedServers &&
          typeof nestedServers === "object" &&
          !Array.isArray(nestedServers) &&
          !looksLikeServerDef(nestedServers as Record<string, unknown>)
            ? (nestedServers as Record<string, unknown>)
            : rawMcp
        for (const name of Object.keys(mcpMap)) {
          if (!found.has(name)) found.set(name, source)
        }
      }
    } catch {}
  }
  return [...found.entries()]
    .map(([server, source]) => ({ server, source }))
    .sort((a, b) => a.server.localeCompare(b.server))
}

export function discoverLocalSkills(options: DiscoverSkillsOptions = {}): LocalSkillInventory {
  const homeDir = options.homeDir ?? os.homedir()
  const lockMap = readSkillLockfiles(homeDir, options.directory)
  const seenSkills = new Set<string>()
  const skills: LocalSkillRecord[] = []

  // Priority order: project > shared (~/.agents/skills) > harness-specific
  if (options.directory) {
    for (const dir of ancestorDirs(options.directory, PROJECT_SKILL_DIRS)) {
      skills.push(...scanSkillDir(dir, "project", lockMap, seenSkills))
    }
  }
  for (const rel of [".agents/skills", ".agent/skills"]) {
    skills.push(...scanSkillDir(path.join(homeDir, rel), "shared", lockMap, seenSkills))
  }
  for (const { harness, rel, builtin } of HARNESS_SKILL_DIRS) {
    skills.push(...scanSkillDir(path.join(homeDir, rel), "harness", lockMap, seenSkills, harness, builtin))
  }

  // Custom agents (project ancestors > shared ~/.agents/agents > harness-specific)
  const seenAgents = new Set<string>()
  const agents: LocalSkillRecord[] = []
  if (options.directory) {
    for (const { rel, harness } of PROJECT_AGENT_DIRS) {
      for (const dir of ancestorDirs(options.directory, [rel])) {
        agents.push(...scanAgentDir(dir, "project", seenAgents, harness))
      }
    }
  }
  for (const rel of [".agents/agents", ".agent/agents"]) {
    agents.push(...scanAgentDir(path.join(homeDir, rel), "shared", seenAgents))
  }
  for (const { harness, rel } of HARNESS_AGENT_DIRS) {
    agents.push(...scanAgentDir(path.join(homeDir, rel), "harness", seenAgents, harness))
  }

  // Rules (AGENTS.md, CLAUDE.md, .cursorrules, .cursor/rules/*, .github/copilot-instructions.md, .agents/rules/*, etc.)
  const seenRules = new Set<string>()
  const rules: LocalSkillRecord[] = []
  const ruleFiles: Array<{ file: string; origin: LocalArtifactOrigin; harness?: string; name: string }> = [
    ...(options.directory
      ? [
          { file: path.join(options.directory, "AGENTS.md"), origin: "project" as const, name: "AGENTS.md" },
          { file: path.join(options.directory, "CLAUDE.md"), origin: "project" as const, harness: "claude", name: "CLAUDE.md" },
          { file: path.join(options.directory, ".cursorrules"), origin: "project" as const, harness: "cursor", name: "cursorrules" },
          {
            file: path.join(options.directory, ".github", "copilot-instructions.md"),
            origin: "project" as const,
            harness: "copilot",
            name: "copilot-instructions",
          },
          {
            file: path.join(options.directory, ".codex", "instructions.md"),
            origin: "project" as const,
            harness: "codex",
            name: "codex-instructions",
          },
        ]
      : []),
    { file: path.join(homeDir, ".agents", "AGENTS.md"), origin: "shared", name: "global-agents-md" },
    { file: path.join(homeDir, ".claude", "CLAUDE.md"), origin: "harness", harness: "claude", name: "claude-md" },
    { file: path.join(homeDir, ".codex", "AGENTS.md"), origin: "harness", harness: "codex", name: "codex-agents-md" },
    { file: path.join(homeDir, ".config", "opencode", "AGENTS.md"), origin: "harness", harness: "opencode", name: "opencode-agents-md" },
    { file: path.join(homeDir, ".config", "mi", "AGENTS.md"), origin: "harness", harness: "mi", name: "mi-agents-md" },
  ]
  for (const r of ruleFiles) {
    if (!existsSync(r.file)) continue
    try {
      const realPath = realpathSync(r.file)
      if (seenRules.has(realPath)) continue
      seenRules.add(realPath)
      const content = readFileSync(r.file, "utf8")
      const fm = parseMarkdownFrontmatter(content)
      const gitInfo = resolveGitHubOriginForFile(realPath)
      rules.push({
        id: `rule:${r.origin}:${slugify(fm.name || r.name)}:${hashContent(realPath)}`,
        slug: slugify(fm.name || r.name),
        name: fm.name || r.name,
        kind: "rule",
        description: fm.description || `Rule file (${r.origin}${r.harness ? `:${r.harness}` : ""})`,
        origin: r.origin,
        ...(r.harness ? { harness: r.harness } : {}),
        filePath: r.file,
        realPath,
        contentHash: hashContent(content),
        normalizedContentHash: hashNormalizedContent(content),
        content,
        ...(gitInfo.githubRepo ? { githubRepo: gitInfo.githubRepo } : {}),
        ...(gitInfo.githubPath ? { githubPath: gitInfo.githubPath } : {}),
        ...(gitInfo.githubUrl ? { githubUrl: gitInfo.githubUrl } : {}),
        tags: fm.tags,
      })
    } catch {}
  }
  if (options.directory) {
    for (const { rel, harness } of PROJECT_RULE_DIRS) {
      for (const dir of ancestorDirs(options.directory, [rel])) {
        rules.push(...scanRuleDir(dir, "project", seenRules, harness))
      }
    }
  }
  for (const rel of [".agents/rules", ".agent/rules"]) {
    rules.push(...scanRuleDir(path.join(homeDir, rel), "shared", seenRules))
  }
  for (const { harness, rel } of HARNESS_RULE_DIRS) {
    rules.push(...scanRuleDir(path.join(homeDir, rel), "harness", seenRules, harness))
  }

  const bySlug = new Map<string, LocalSkillRecord>()
  for (const s of skills) {
    if (!bySlug.has(s.slug)) bySlug.set(s.slug, s)
  }

  const agentsBySlug = new Map<string, LocalSkillRecord>()
  for (const a of agents) {
    if (!agentsBySlug.has(a.slug)) agentsBySlug.set(a.slug, a)
  }

  const rulesBySlug = new Map<string, LocalSkillRecord>()
  for (const r of rules) {
    if (!rulesBySlug.has(r.slug)) rulesBySlug.set(r.slug, r)
  }

  // Detect overlapping/similar local skills, agents, and rules (skip harness built-ins)
  const overlaps = computeLocalOverlaps(skills.filter((s) => !s.builtin))
  const agentOverlaps = computeLocalOverlaps(agents)
  const ruleOverlaps = computeLocalOverlaps(rules)

  return {
    skills,
    agents,
    rules,
    mcpServers: discoverConfiguredMcpServers(homeDir, options.directory),
    bySlug,
    agentsBySlug,
    rulesBySlug,
    overlaps,
    agentOverlaps,
    ruleOverlaps,
  }
}

function computeLocalOverlaps(items: ReadonlyArray<LocalSkillRecord>): LocalSkillOverlap[] {
  const byId = new Map(items.map((item) => [item.id, item]))
  const overlaps: LocalSkillOverlap[] = []
  for (const item of items) {
    const matches = findSimilarDocs(item, items, { minScore: 0.25, limit: 3 })
      .map((m) => {
        const target = byId.get(m.id)
        if (!target) return null
        return { ...m, targetSlug: target.slug, targetOrigin: target.origin }
      })
      .filter((x): x is NonNullable<typeof x> => x !== null)
    if (matches.length > 0) {
      overlaps.push({ skill: item, matches })
    }
  }
  return overlaps
}
