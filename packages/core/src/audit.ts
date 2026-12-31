// Local setup audit, cross-harness parity check, remote drift radar, and safe archival pruning.
import { spawnSync } from "node:child_process"
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  formatTokens,
  scanIngestPayload,
  scanSkillSecurity,
  slugify,
  type CatalogItemKind,
  type DriftCheckInput,
  type DriftRadarEntry,
  type DriftRadarResponse,
  type SecurityStatus,
  type SkillSecurityFinding,
} from "@mi-share/shared"
import {
  ancestorDirs,
  discoverLocalSkills,
  HARNESS_AGENT_DIRS,
  HARNESS_RULE_DIRS,
  HARNESS_SKILL_DIRS,
  PROJECT_AGENT_DIRS,
  PROJECT_SKILL_DIRS,
  type LocalArtifactOrigin,
  type LocalSkillInventory,
  type LocalSkillOverlap,
  type LocalSkillRecord,
} from "./skills"
import { parsePeriod, readStats, type Stats } from "./stats"

const DAY_MS = 86_400_000
const BLOATED_RULE_LINES = 300
const BLOATED_RULE_TOKENS = 2500
const MAX_DRIFT_ITEMS = 100

export type AuditItemStatus = "active" | "recent" | "unused"
export type AuditFormat = "text" | "md"

export interface AuditArtifactEntry {
  readonly record: LocalSkillRecord
  readonly status: AuditItemStatus
  readonly uses: number
  readonly sessions: number
  readonly steered?: number
  readonly ageDays: number | null
  readonly estimatedTokens: number
  readonly lines: number
}

export interface AuditRuleEntry {
  readonly record: LocalSkillRecord
  readonly lines: number
  readonly estimatedTokens: number
  readonly bloated: boolean
}

export interface AuditParityGap {
  readonly kind: CatalogItemKind
  readonly slug: string
  readonly name: string
  readonly presentHarness: string
  readonly missingHarnesses: ReadonlyArray<string>
  readonly filePath: string
  readonly suggestedTarget: string
}

export interface AuditOverlapPair {
  readonly kind: CatalogItemKind
  readonly slugA: string
  readonly slugB: string
  readonly originA: LocalArtifactOrigin
  readonly originB: LocalArtifactOrigin
  readonly score: number
  readonly sharedTokens: ReadonlyArray<string>
}

export interface AuditSecurityIssue {
  readonly kind: CatalogItemKind
  readonly slug: string
  readonly name: string
  readonly origin: LocalArtifactOrigin
  readonly filePath: string
  readonly status: Exclude<SecurityStatus, "clean">
  readonly findings: ReadonlyArray<SkillSecurityFinding>
}

export interface BrokenSymlinkEntry {
  readonly path: string
  readonly target: string
  readonly kind: "skill" | "agent"
  readonly scope: LocalArtifactOrigin
  readonly harness?: string
}

export interface DriftRadarResult extends DriftRadarResponse {
  readonly offline?: boolean
  readonly error?: string
}

export interface SetupAuditSummary {
  readonly totalSkills: number
  readonly activeSkills: number
  readonly recentSkills: number
  readonly unusedSkills: number
  readonly totalAgents: number
  readonly activeAgents: number
  readonly recentAgents: number
  readonly unusedAgents: number
  readonly totalRules: number
  readonly ruleLines: number
  readonly ruleTokens: number
  readonly bloatedRules: number
  readonly overlaps: number
  readonly parityGaps: number
  readonly securityIssues: number
  readonly brokenSymlinks: number
  readonly driftedCount: number
  readonly unusedTokens: number
}

export interface SetupAuditReport {
  readonly generatedAt: string
  readonly period: string
  readonly graceDays: number
  readonly activeHarnesses: ReadonlyArray<string>
  readonly skills: ReadonlyArray<AuditArtifactEntry>
  readonly agents: ReadonlyArray<AuditArtifactEntry>
  readonly rules: {
    readonly items: ReadonlyArray<AuditRuleEntry>
    readonly totalLines: number
    readonly totalTokens: number
    readonly bloated: ReadonlyArray<AuditRuleEntry>
  }
  readonly parityGaps: ReadonlyArray<AuditParityGap>
  readonly overlaps: ReadonlyArray<AuditOverlapPair>
  readonly securityIssues: ReadonlyArray<AuditSecurityIssue>
  readonly brokenSymlinks: ReadonlyArray<BrokenSymlinkEntry>
  readonly drift: DriftRadarResult | null
  readonly summary: SetupAuditSummary
}

export interface AuditSetupOptions {
  readonly directory?: string
  readonly homeDir?: string
  /** Usage lookback window like "30d", "90d", "4w", or "all" (default: "30d"). */
  readonly period?: string
  /** Recently modified artifacts within this window are marked "recent" instead of "unused" (default: 14). */
  readonly graceDays?: number
  readonly now?: number
  /** Precomputed stats to avoid re-scanning harness logs. */
  readonly stats?: Stats
  /** Precomputed local inventory. */
  readonly inventory?: LocalSkillInventory
  /** Optional remote drift results from checkRemoteDrift(). */
  readonly drift?: DriftRadarResult | null
  /** Scan standard directories for dangling symlinks (default: true). */
  readonly scanBrokenSymlinks?: boolean
  /** Run scanSkillSecurity on local artifacts (default: true). */
  readonly scanSecurity?: boolean
}

export interface CheckRemoteDriftOptions {
  readonly server: string
  readonly fetchFn?: (input: string | URL, init?: RequestInit) => Promise<Response>
  readonly timeoutMs?: number
}

export interface ArtifactActionResult {
  readonly slug: string
  readonly kind: CatalogItemKind
  readonly origin: LocalArtifactOrigin
  readonly targetPath: string
  readonly action: "archived" | "deleted" | "would_archive" | "would_delete"
  readonly archivePath?: string
  readonly estimatedTokens?: number
}

export interface SkippedArtifactResult {
  readonly slug: string
  readonly kind: CatalogItemKind
  readonly origin: LocalArtifactOrigin
  readonly targetPath: string
  readonly reason: string
}

export interface RemoveArtifactOptions {
  readonly directory?: string
  readonly homeDir?: string
  readonly scope?: "all" | "global" | "project"
  readonly dryRun?: boolean
  readonly deletePermanently?: boolean
  readonly force?: boolean
  readonly now?: number
  readonly inventory?: LocalSkillInventory
}

export interface RemoveArtifactResult {
  readonly slug: string
  readonly found: boolean
  readonly dryRun: boolean
  readonly mode: "archive" | "delete"
  readonly removed: ReadonlyArray<ArtifactActionResult>
  readonly skipped: ReadonlyArray<SkippedArtifactResult>
  readonly cleanedSymlinks: ReadonlyArray<string>
  readonly updatedLockfiles: ReadonlyArray<string>
}

export interface PruneSetupOptions {
  readonly directory?: string
  readonly homeDir?: string
  /** Must be true to modify disk; defaults to false (dry-run). */
  readonly apply?: boolean
  /** Permanently delete instead of archiving under ~/.agents/.archive/<YYYY-MM-DD>/<kind>/<slug>. */
  readonly deletePermanently?: boolean
  /** Also remove dangling symlinks reported in report.brokenSymlinks. */
  readonly brokenLinks?: boolean
  /** Allow removing git-tracked project files. */
  readonly force?: boolean
  readonly now?: number
}

export interface PruneSetupResult {
  readonly applied: boolean
  readonly mode: "archive" | "delete"
  readonly items: ReadonlyArray<ArtifactActionResult>
  readonly skipped: ReadonlyArray<SkippedArtifactResult>
  readonly brokenLinks: ReadonlyArray<string>
  readonly cleanedSymlinks: ReadonlyArray<string>
  readonly updatedLockfiles: ReadonlyArray<string>
  readonly estimatedTokensFreed: number
}

export function estimateTokens(content: string): number {
  return Math.ceil(content.length / 4)
}

export function parseGraceDays(raw: string): number {
  const trimmed = raw.trim().toLowerCase()
  const match = /^(\d+)([dw])?$/.exec(trimmed)
  if (!match) {
    throw new Error(`invalid grace period "${raw}" (use e.g. 14d, 2w, or 0d)`)
  }
  const value = Number(match[1])
  return match[2] === "w" ? value * 7 : value
}

function countLines(content: string): number {
  return content.length === 0 ? 0 : content.split(/\r?\n/).length
}

function readMtimeMs(record: LocalSkillRecord): number | null {
  for (const candidate of [record.realPath, record.filePath]) {
    try {
      const st = statSync(candidate)
      if (Number.isFinite(st.mtimeMs) && st.mtimeMs > 0) return st.mtimeMs
    } catch {}
  }
  return null
}

interface WatchedDir {
  readonly dir: string
  readonly kind: "skill" | "agent"
  readonly scope: LocalArtifactOrigin
  readonly harness?: string
}

function standardArtifactDirs(homeDir: string, directory?: string): WatchedDir[] {
  const dirs: WatchedDir[] = []
  const seen = new Set<string>()
  const add = (entry: WatchedDir) => {
    const resolved = path.resolve(entry.dir)
    if (seen.has(resolved)) return
    seen.add(resolved)
    dirs.push({ ...entry, dir: resolved })
  }

  if (directory) {
    for (const dir of ancestorDirs(directory, PROJECT_SKILL_DIRS)) {
      add({ dir, kind: "skill", scope: "project" })
    }
    for (const { rel, harness } of PROJECT_AGENT_DIRS) {
      for (const dir of ancestorDirs(directory, [rel])) {
        add({ dir, kind: "agent", scope: "project", ...(harness ? { harness } : {}) })
      }
    }
  }

  for (const rel of [".agents/skills", ".agent/skills"]) {
    add({ dir: path.join(homeDir, rel), kind: "skill", scope: "shared" })
  }
  for (const { harness, rel } of HARNESS_SKILL_DIRS) {
    add({ dir: path.join(homeDir, rel), kind: "skill", scope: "harness", harness })
  }
  for (const rel of [".agents/agents", ".agent/agents"]) {
    add({ dir: path.join(homeDir, rel), kind: "agent", scope: "shared" })
  }
  for (const { harness, rel } of HARNESS_AGENT_DIRS) {
    add({ dir: path.join(homeDir, rel), kind: "agent", scope: "harness", harness })
  }

  return dirs
}

export function scanBrokenSymlinks(homeDir: string, directory?: string): BrokenSymlinkEntry[] {
  const broken: BrokenSymlinkEntry[] = []
  const seen = new Set<string>()

  for (const watched of standardArtifactDirs(homeDir, directory)) {
    if (!existsSync(watched.dir)) continue
    let entries
    try {
      entries = readdirSync(watched.dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (!entry.isSymbolicLink()) continue
      const fullPath = path.join(watched.dir, entry.name)
      if (seen.has(fullPath)) continue
      if (existsSync(fullPath)) continue
      seen.add(fullPath)
      let target = ""
      try {
        target = readlinkSync(fullPath)
      } catch {}
      broken.push({
        path: fullPath,
        target,
        kind: watched.kind,
        scope: watched.scope,
        ...(watched.harness ? { harness: watched.harness } : {}),
      })
    }
  }

  return broken
}

function uniqueOverlapPairs(overlaps: ReadonlyArray<LocalSkillOverlap>): AuditOverlapPair[] {
  const seen = new Set<string>()
  const pairs: AuditOverlapPair[] = []
  for (const group of overlaps) {
    for (const m of group.matches) {
      const pairKey = [group.skill.id, m.id].sort().join("\0")
      if (seen.has(pairKey)) continue
      seen.add(pairKey)
      pairs.push({
        kind: group.skill.kind,
        slugA: group.skill.slug,
        slugB: m.targetSlug,
        originA: group.skill.origin,
        originB: m.targetOrigin,
        score: m.score,
        sharedTokens: m.sharedTokens,
      })
    }
  }
  return pairs.sort((a, b) => b.score - a.score)
}

function suggestCanonicalTarget(record: LocalSkillRecord): string {
  if (record.kind === "skill") return `~/.agents/skills/${record.slug}`
  if (record.kind === "agent") return `~/.agents/agents/${record.slug}.md`
  const base = path.basename(record.filePath).toUpperCase()
  if (base === "AGENTS.MD" || base === "CLAUDE.MD") return "~/.agents/AGENTS.md"
  return `~/.agents/rules/${record.slug}.md`
}

const GLOBAL_RULE_ALIAS_SLUGS = new Set([
  "global-agents-md",
  "claude-md",
  "codex-agents-md",
  "opencode-agents-md",
  "mi-agents-md",
  "cursorrules",
  "copilot-instructions-md",
  "copilot-instructions",
])

function isPresentInHarness(
  kind: CatalogItemKind,
  slug: string,
  realPaths: ReadonlySet<string>,
  harness: string,
  homeDir: string,
): boolean {
  const table =
    kind === "skill"
      ? HARNESS_SKILL_DIRS
      : kind === "agent"
        ? HARNESS_AGENT_DIRS
        : kind === "rule"
          ? HARNESS_RULE_DIRS
          : []

  for (const entry of table) {
    if (slugify(entry.harness) !== harness) continue
    const dir = path.join(homeDir, entry.rel)
    if (!existsSync(dir)) continue

    if (kind === "skill" && existsSync(path.join(dir, slug, "SKILL.md"))) return true
    if (kind === "agent" && existsSync(path.join(dir, `${slug}.md`))) return true
    if (kind === "rule" && (existsSync(path.join(dir, `${slug}.md`)) || existsSync(path.join(dir, `${slug}.mdc`)))) {
      return true
    }

    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const item of entries) {
      const candidate = kind === "skill" ? path.join(dir, item.name, "SKILL.md") : path.join(dir, item.name)
      if (!existsSync(candidate)) continue
      try {
        if (realPaths.has(realpathSync(candidate))) return true
      } catch {}
    }
  }
  return false
}

function detectParityGaps(
  inventory: LocalSkillInventory,
  activeHarnesses: ReadonlyArray<string>,
  homeDir: string,
): AuditParityGap[] {
  if (activeHarnesses.length < 2) return []

  const allItems: ReadonlyArray<LocalSkillRecord> = [
    ...inventory.skills,
    ...inventory.agents,
    ...inventory.rules,
  ]
  const sharedKeys = new Set<string>()
  const harnessItems = new Map<string, LocalSkillRecord[]>()

  for (const item of allItems) {
    if (item.kind === "rule" && GLOBAL_RULE_ALIAS_SLUGS.has(item.slug)) continue
    const key = `${item.kind}:${item.slug}`
    if (item.origin !== "harness") {
      sharedKeys.add(key)
      continue
    }
    if (!item.harness) continue
    const list = harnessItems.get(key) ?? []
    list.push(item)
    harnessItems.set(key, list)
  }

  const gaps: AuditParityGap[] = []
  for (const [key, records] of harnessItems.entries()) {
    if (sharedKeys.has(key)) continue
    const presentHarnesses = new Set(records.map((r) => slugify(r.harness ?? "")).filter(Boolean))
    if (presentHarnesses.size === 0) continue
    const primary = records[0]!
    const realPaths = new Set(records.map((r) => r.realPath))
    const missingHarnesses = activeHarnesses.filter(
      (h) => !presentHarnesses.has(h) && !isPresentInHarness(primary.kind, primary.slug, realPaths, h, homeDir),
    )
    if (missingHarnesses.length === 0) continue
    gaps.push({
      kind: primary.kind,
      slug: primary.slug,
      name: primary.name,
      presentHarness: [...presentHarnesses].join(", "),
      missingHarnesses,
      filePath: primary.filePath,
      suggestedTarget: suggestCanonicalTarget(primary),
    })
  }

  return gaps.sort((a, b) => a.kind.localeCompare(b.kind) || a.slug.localeCompare(b.slug))
}

function classifyArtifacts(
  records: ReadonlyArray<LocalSkillRecord>,
  usageBySlug: ReadonlyMap<string, { uses: number; sessions: number; steered?: number }>,
  nowMs: number,
  graceDays: number,
): AuditArtifactEntry[] {
  return records.map((record) => {
    const usage = usageBySlug.get(slugify(record.slug))
    const uses = usage?.uses ?? 0
    const sessions = usage?.sessions ?? 0
    const mtimeMs = readMtimeMs(record)
    const ageDays = mtimeMs !== null ? Math.max(0, (nowMs - mtimeMs) / DAY_MS) : null
    const status: AuditItemStatus =
      uses > 0 ? "active" : ageDays !== null && graceDays > 0 && ageDays < graceDays ? "recent" : "unused"

    return {
      record,
      status,
      uses,
      sessions,
      ...(usage?.steered !== undefined ? { steered: usage.steered } : {}),
      ageDays: ageDays !== null ? Math.round(ageDays * 10) / 10 : null,
      estimatedTokens: estimateTokens(record.content),
      lines: countLines(record.content),
    }
  })
}

function summarizeEntries(entries: ReadonlyArray<AuditArtifactEntry>): {
  active: number
  recent: number
  unused: number
  unusedTokens: number
} {
  let active = 0
  let recent = 0
  let unused = 0
  let unusedTokens = 0
  for (const e of entries) {
    if (e.status === "active") active++
    else if (e.status === "recent") recent++
    else {
      unused++
      unusedTokens += e.estimatedTokens
    }
  }
  return { active, recent, unused, unusedTokens }
}

export function auditLocalSetup(options: AuditSetupOptions = {}): SetupAuditReport {
  const nowMs = options.now ?? Date.now()
  const period = options.period ?? "30d"
  const graceDays = options.graceDays ?? 14
  const homeDir = options.homeDir ?? os.homedir()
  const since = parsePeriod(period, nowMs)

  const inventory =
    options.inventory ??
    discoverLocalSkills({
      ...(options.directory ? { directory: options.directory } : {}),
      homeDir,
    })

  const stats =
    options.stats ??
    readStats({
      ...(since !== undefined ? { since } : {}),
      ...(options.directory ? { directory: options.directory } : {}),
      homeDir,
      now: nowMs,
      checkDiffKept: false,
    })

  // Skill usage map
  const skillUsage = new Map<string, { uses: number; sessions: number; steered?: number }>()
  for (const s of stats.skills.bySkill) {
    const key = slugify(s.name)
    if (!key) continue
    const prev = skillUsage.get(key)
    skillUsage.set(key, {
      uses: (prev?.uses ?? 0) + s.uses,
      sessions: (prev?.sessions ?? 0) + s.sessions,
      ...(s.steered !== undefined || prev?.steered !== undefined
        ? { steered: (prev?.steered ?? 0) + (s.steered ?? 0) }
        : {}),
    })
  }

  // Custom agent usage map: use agents.subagents + agents.modes; fall back to subagents.byAgent only for unseen slugs.
  const agentUsage = new Map<string, { uses: number; sessions: number }>()
  const addAgentUse = (name: string, uses: number, sessions: number) => {
    const key = slugify(name)
    if (!key || uses <= 0) return
    const prev = agentUsage.get(key)
    agentUsage.set(key, {
      uses: (prev?.uses ?? 0) + uses,
      sessions: (prev?.sessions ?? 0) + sessions,
    })
  }
  for (const sub of stats.agents.subagents) addAgentUse(sub.name, sub.runs, sub.runs)
  for (const mode of stats.agents.modes) addAgentUse(mode.name, mode.turns, mode.sessions)
  const seenAgentSlugs = new Set(agentUsage.keys())
  for (const ag of stats.subagents.byAgent ?? []) {
    const key = slugify(ag.name)
    if (!key || seenAgentSlugs.has(key)) continue
    addAgentUse(ag.name, ag.runs, ag.runs)
  }

  const skills = classifyArtifacts(inventory.skills, skillUsage, nowMs, graceDays)
  const agents = classifyArtifacts(inventory.agents, agentUsage, nowMs, graceDays)

  // Rules hygiene
  const ruleItems: AuditRuleEntry[] = inventory.rules.map((record) => {
    const lines = countLines(record.content)
    const estimatedTokens = estimateTokens(record.content)
    return {
      record,
      lines,
      estimatedTokens,
      bloated: lines >= BLOATED_RULE_LINES || estimatedTokens >= BLOATED_RULE_TOKENS,
    }
  })
  const ruleLines = ruleItems.reduce((sum, r) => sum + r.lines, 0)
  const ruleTokens = ruleItems.reduce((sum, r) => sum + r.estimatedTokens, 0)
  const bloatedRules = ruleItems.filter((r) => r.bloated)

  // Active harnesses (turns >= 1)
  const harnessTurns = new Map<string, number>()
  for (const u of stats.usage) {
    const h = slugify(u.harness)
    if (!h || h === "unknown") continue
    harnessTurns.set(h, (harnessTurns.get(h) ?? 0) + u.turns)
  }
  const activeHarnesses = [...harnessTurns.entries()]
    .filter(([, turns]) => turns >= 1)
    .sort((a, b) => b[1] - a[1])
    .map(([h]) => h)

  const parityGaps = detectParityGaps(inventory, activeHarnesses, homeDir)

  // Overlaps across skills, agents, and rules
  const overlaps = [
    ...uniqueOverlapPairs(inventory.overlaps),
    ...uniqueOverlapPairs(inventory.agentOverlaps),
    ...uniqueOverlapPairs(inventory.ruleOverlaps),
  ]

  // Security scan on local skills, agents, and rules
  const securityIssues: AuditSecurityIssue[] = []
  if (options.scanSecurity !== false) {
    for (const item of [...inventory.skills, ...inventory.agents, ...inventory.rules]) {
      const scan = scanSkillSecurity(item.content, {
        fields: { name: item.name, description: item.description },
      })
      if (scan.status !== "clean") {
        securityIssues.push({
          kind: item.kind,
          slug: item.slug,
          name: item.name,
          origin: item.origin,
          filePath: item.filePath,
          status: scan.status,
          findings: scan.findings,
        })
      }
    }
  }

  const brokenSymlinks =
    options.scanBrokenSymlinks === false ? [] : scanBrokenSymlinks(homeDir, options.directory)

  const drift = options.drift ?? null
  const driftedCount = drift
    ? drift.items.filter((i) => i.status === "upstream_updated" || i.status === "better_fork_available").length
    : 0

  const skillCounts = summarizeEntries(skills)
  const agentCounts = summarizeEntries(agents)
  const unusedTokens = skillCounts.unusedTokens + agentCounts.unusedTokens

  return {
    generatedAt: new Date(nowMs).toISOString(),
    period,
    graceDays,
    activeHarnesses,
    skills,
    agents,
    rules: {
      items: ruleItems,
      totalLines: ruleLines,
      totalTokens: ruleTokens,
      bloated: bloatedRules,
    },
    parityGaps,
    overlaps,
    securityIssues,
    brokenSymlinks,
    drift,
    summary: {
      totalSkills: skills.length,
      activeSkills: skillCounts.active,
      recentSkills: skillCounts.recent,
      unusedSkills: skillCounts.unused,
      totalAgents: agents.length,
      activeAgents: agentCounts.active,
      recentAgents: agentCounts.recent,
      unusedAgents: agentCounts.unused,
      totalRules: ruleItems.length,
      ruleLines,
      ruleTokens,
      bloatedRules: bloatedRules.length,
      overlaps: overlaps.length,
      parityGaps: parityGaps.length,
      securityIssues: securityIssues.length,
      brokenSymlinks: brokenSymlinks.length,
      driftedCount,
      unusedTokens,
    },
  }
}

export async function checkRemoteDrift(
  inventory: LocalSkillInventory,
  options: CheckRemoteDriftOptions,
): Promise<DriftRadarResult> {
  const inputs: DriftCheckInput[] = []
  const seen = new Set<string>()
  for (const item of [...inventory.skills, ...inventory.agents, ...inventory.rules]) {
    if (!item.githubRepo) continue
    const dedupeKey = `${item.kind}:${item.slug}:${item.githubRepo}:${item.normalizedContentHash ?? ""}`
    if (seen.has(dedupeKey)) continue
    seen.add(dedupeKey)
    inputs.push({
      slug: item.slug,
      kind: item.kind,
      githubRepo: item.githubRepo,
      ...(item.normalizedContentHash ? { normalizedContentHash: item.normalizedContentHash } : {}),
    })
    if (inputs.length >= MAX_DRIFT_ITEMS) break
  }

  if (inputs.length === 0) {
    return { checked: 0, items: [] }
  }

  const payload = { items: inputs }
  const scan = scanIngestPayload(payload)
  if (!scan.ok) {
    return { checked: 0, items: [], offline: true, error: "drift payload blocked by privacy scanner" }
  }

  const cleanServer = options.server.replace(/\/$/, "")
  const fetchImpl = options.fetchFn ?? fetch
  const timeoutMs = options.timeoutMs ?? 8_000

  try {
    const res = await fetchImpl(`${cleanServer}/api/v1/catalog/drift`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify(payload),
      ...(typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
        ? { signal: AbortSignal.timeout(timeoutMs) }
        : {}),
    })
    if (!res.ok) {
      return { checked: 0, items: [], offline: true, error: `HTTP ${res.status}` }
    }
    const data = (await res.json()) as Partial<DriftRadarResponse>
    if (!data || typeof data !== "object" || !Array.isArray(data.items)) {
      return { checked: 0, items: [], offline: true, error: "invalid drift response" }
    }
    return {
      checked: typeof data.checked === "number" ? data.checked : data.items.length,
      items: data.items as ReadonlyArray<DriftRadarEntry>,
    }
  } catch (error) {
    return {
      checked: 0,
      items: [],
      offline: true,
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

function hasGitAncestor(filePath: string): boolean {
  let cur = path.dirname(path.resolve(filePath))
  for (let depth = 0; depth < 16; depth++) {
    if (existsSync(path.join(cur, ".git"))) return true
    const parent = path.dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  return false
}

export function isGitTracked(filePath: string): boolean {
  const resolved = path.resolve(filePath)
  if (!hasGitAncestor(resolved)) return false
  try {
    const res = spawnSync("git", ["ls-files", "--", resolved], {
      cwd: path.dirname(resolved),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    })
    return res.status === 0 && res.stdout.trim().length > 0
  } catch {
    return false
  }
}

function artifactTargetPathFor(kind: CatalogItemKind, filePath: string): string {
  if (kind === "skill" && path.basename(filePath).toUpperCase() === "SKILL.MD") {
    return path.dirname(filePath)
  }
  return filePath
}

function artifactTargetPath(record: LocalSkillRecord): string {
  return artifactTargetPathFor(record.kind, record.filePath)
}

function buildArchivePath(
  record: LocalSkillRecord,
  targetPath: string,
  homeDir: string,
  nowMs: number,
  allocated: Set<string>,
): string {
  const dateStr = new Date(nowMs).toISOString().slice(0, 10)
  const dir = path.join(homeDir, ".agents", ".archive", dateStr, record.kind)
  let isDir = record.kind === "skill"
  try {
    isDir = lstatSync(targetPath).isDirectory()
  } catch {}
  const ext = record.kind === "skill" || isDir ? "" : path.extname(targetPath) || ".md"
  let candidate = path.join(dir, `${record.slug}${ext}`)
  let suffix = 2
  while (existsSync(candidate) || allocated.has(candidate)) {
    candidate = path.join(dir, `${record.slug}-${suffix}${ext}`)
    suffix++
  }
  allocated.add(candidate)
  return candidate
}

function moveToArchive(src: string, dest: string): void {
  mkdirSync(path.dirname(dest), { recursive: true })
  try {
    if (lstatSync(src).isSymbolicLink()) {
      const rawTarget = readlinkSync(src)
      const absTarget = path.isAbsolute(rawTarget) ? rawTarget : path.resolve(path.dirname(src), rawTarget)
      symlinkSync(absTarget, dest)
      unlinkSync(src)
      return
    }
  } catch {}
  try {
    renameSync(src, dest)
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "EXDEV") throw error
    cpSync(src, dest, { recursive: true, verbatimSymlinks: true })
    rmSync(src, { recursive: true, force: true })
  }
}

function cleanDanglingSymlinksForRemoved(
  removedPaths: ReadonlyArray<string>,
  homeDir: string,
  directory?: string,
): string[] {
  if (removedPaths.length === 0) return []
  const normalizedRemoved = removedPaths.map((p) => path.resolve(p))
  const matchesRemoved = (resolvedTarget: string) =>
    normalizedRemoved.some(
      (rem) => resolvedTarget === rem || resolvedTarget.startsWith(`${rem}${path.sep}`),
    )

  const cleaned: string[] = []
  for (const broken of scanBrokenSymlinks(homeDir, directory)) {
    if (!broken.target) continue
    const resolvedTarget = path.resolve(path.dirname(broken.path), broken.target)
    if (!matchesRemoved(resolvedTarget)) continue
    try {
      unlinkSync(broken.path)
      cleaned.push(broken.path)
    } catch {}
  }
  return cleaned
}

function cleanLockfilesForSlugs(
  candidates: ReadonlyArray<string>,
  slugs: ReadonlySet<string>,
): string[] {
  if (slugs.size === 0 || candidates.length === 0) return []
  const normalizedSlugs = new Set([...slugs].map((s) => slugify(s)))

  const updated: string[] = []
  const seen = new Set<string>()
  for (const file of candidates) {
    const resolved = path.resolve(file)
    if (seen.has(resolved) || !existsSync(resolved)) continue
    seen.add(resolved)
    try {
      const parsed = JSON.parse(readFileSync(resolved, "utf8")) as Record<string, unknown>
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue
      const skillsObj = parsed.skills
      if (!skillsObj || typeof skillsObj !== "object" || Array.isArray(skillsObj)) continue

      const nextSkills: Record<string, unknown> = {}
      let changed = false
      for (const [key, value] of Object.entries(skillsObj as Record<string, unknown>)) {
        if (slugs.has(key) || normalizedSlugs.has(slugify(key))) {
          changed = true
          continue
        }
        nextSkills[key] = value
      }
      if (!changed) continue

      const next = { ...parsed, skills: nextSkills }
      writeFileSync(resolved, `${JSON.stringify(next, null, 2)}\n`, "utf8")
      updated.push(resolved)
    } catch {}
  }
  return updated
}

function executeArtifactRemoval(
  records: ReadonlyArray<{ readonly record: LocalSkillRecord; readonly estimatedTokens?: number }>,
  options: {
    readonly homeDir: string
    readonly directory?: string
    readonly apply: boolean
    readonly deletePermanently: boolean
    readonly force: boolean
    readonly nowMs: number
  },
): {
  readonly actions: ArtifactActionResult[]
  readonly skipped: SkippedArtifactResult[]
  readonly cleanedSymlinks: string[]
  readonly updatedLockfiles: string[]
} {
  const actions: ArtifactActionResult[] = []
  const skipped: SkippedArtifactResult[] = []
  const removedPaths: string[] = []
  const globalSkillSlugs = new Set<string>()
  const projectSkillSlugs = new Set<string>()
  const allocatedArchives = new Set<string>()

  for (const { record, estimatedTokens } of records) {
    const targetPath = artifactTargetPath(record)
    if (record.origin === "project" && !options.force && isGitTracked(targetPath)) {
      skipped.push({
        slug: record.slug,
        kind: record.kind,
        origin: record.origin,
        targetPath,
        reason: "git-tracked project file (re-run with --force to remove)",
      })
      continue
    }

    const archivePath = options.deletePermanently
      ? undefined
      : buildArchivePath(record, targetPath, options.homeDir, options.nowMs, allocatedArchives)

    if (!options.apply) {
      actions.push({
        slug: record.slug,
        kind: record.kind,
        origin: record.origin,
        targetPath,
        action: options.deletePermanently ? "would_delete" : "would_archive",
        ...(archivePath ? { archivePath } : {}),
        ...(estimatedTokens !== undefined ? { estimatedTokens } : {}),
      })
      continue
    }

    if (options.deletePermanently) {
      rmSync(targetPath, { recursive: true, force: true })
    } else if (archivePath) {
      moveToArchive(targetPath, archivePath)
    }

    removedPaths.push(targetPath)
    if (record.realPath && record.realPath !== record.filePath) {
      removedPaths.push(artifactTargetPathFor(record.kind, record.realPath))
    }
    if (record.kind === "skill") {
      const slugBucket = record.origin === "project" ? projectSkillSlugs : globalSkillSlugs
      slugBucket.add(record.slug)
      slugBucket.add(path.basename(targetPath))
    }

    actions.push({
      slug: record.slug,
      kind: record.kind,
      origin: record.origin,
      targetPath,
      action: options.deletePermanently ? "deleted" : "archived",
      ...(archivePath ? { archivePath } : {}),
      ...(estimatedTokens !== undefined ? { estimatedTokens } : {}),
    })
  }

  const cleanedSymlinks = options.apply
    ? cleanDanglingSymlinksForRemoved(removedPaths, options.homeDir, options.directory)
    : []
  const updatedLockfiles = options.apply
    ? [
        ...cleanLockfilesForSlugs(
          [
            path.join(options.homeDir, ".agents", ".skill-lock.json"),
            path.join(options.homeDir, ".agents", "skills-lock.json"),
          ],
          globalSkillSlugs,
        ),
        ...(options.directory
          ? cleanLockfilesForSlugs(
              ancestorDirs(options.directory, ["skills-lock.json", ".agents/.skill-lock.json"]),
              projectSkillSlugs,
            )
          : []),
      ]
    : []

  return { actions, skipped, cleanedSymlinks, updatedLockfiles }
}

export function removeLocalArtifact(
  slug: string,
  options: RemoveArtifactOptions = {},
): RemoveArtifactResult {
  const homeDir = options.homeDir ?? os.homedir()
  const scope = options.scope ?? "all"
  const dryRun = options.dryRun ?? false
  const deletePermanently = options.deletePermanently ?? false
  const nowMs = options.now ?? Date.now()
  const targetSlug = slugify(slug)

  const inventory =
    options.inventory ??
    discoverLocalSkills({
      ...(options.directory && scope !== "global" ? { directory: options.directory } : {}),
      homeDir,
    })

  const pool: LocalSkillRecord[] = [
    ...inventory.skills,
    ...inventory.agents,
    ...inventory.rules,
  ].filter((item) => {
    if (scope === "project" && item.origin !== "project") return false
    if (scope === "global" && item.origin === "project") return false
    return slugify(item.slug) === targetSlug || item.slug === slug
  })

  if (pool.length === 0) {
    return {
      slug,
      found: false,
      dryRun,
      mode: deletePermanently ? "delete" : "archive",
      removed: [],
      skipped: [],
      cleanedSymlinks: [],
      updatedLockfiles: [],
    }
  }

  const { actions, skipped, cleanedSymlinks, updatedLockfiles } = executeArtifactRemoval(
    pool.map((record) => ({ record, estimatedTokens: estimateTokens(record.content) })),
    {
      homeDir,
      directory: options.directory,
      apply: !dryRun,
      deletePermanently,
      force: options.force ?? false,
      nowMs,
    },
  )

  return {
    slug,
    found: true,
    dryRun,
    mode: deletePermanently ? "delete" : "archive",
    removed: actions,
    skipped,
    cleanedSymlinks,
    updatedLockfiles,
  }
}

export function pruneLocalSetup(
  report: SetupAuditReport,
  options: PruneSetupOptions = {},
): PruneSetupResult {
  const homeDir = options.homeDir ?? os.homedir()
  const apply = options.apply ?? false
  const deletePermanently = options.deletePermanently ?? false
  const nowMs = options.now ?? Date.now()

  const candidates = [
    ...report.skills.filter((s) => s.status === "unused"),
    ...report.agents.filter((a) => a.status === "unused"),
  ].map((entry) => ({ record: entry.record, estimatedTokens: entry.estimatedTokens }))

  const { actions, skipped, cleanedSymlinks, updatedLockfiles } = executeArtifactRemoval(
    candidates,
    {
      homeDir,
      directory: options.directory,
      apply,
      deletePermanently,
      force: options.force ?? false,
      nowMs,
    },
  )

  const brokenLinks: string[] = []
  const extraCleaned = new Set(cleanedSymlinks)
  if (options.brokenLinks) {
    for (const link of report.brokenSymlinks) {
      brokenLinks.push(link.path)
      if (!apply) continue
      try {
        if (lstatSync(link.path).isSymbolicLink() && !existsSync(link.path)) {
          unlinkSync(link.path)
          extraCleaned.add(link.path)
        }
      } catch {}
    }
  }

  const estimatedTokensFreed = actions.reduce((sum, item) => sum + (item.estimatedTokens ?? 0), 0)

  return {
    applied: apply,
    mode: deletePermanently ? "delete" : "archive",
    items: actions,
    skipped,
    brokenLinks,
    cleanedSymlinks: [...extraCleaned],
    updatedLockfiles,
    estimatedTokensFreed,
  }
}

export function formatAuditReport(report: SetupAuditReport, format: AuditFormat = "text"): string {
  const md = format === "md"
  const lines: string[] = []
  const heading = (title: string) => {
    if (lines.length > 0) lines.push("")
    lines.push(md ? `## ${title}` : title)
  }
  const bullet = (text: string) => lines.push(md ? `- ${text}` : `  • ${text}`)
  const code = (text: string) => (md ? `\`${text}\`` : text)

  const { summary } = report
  const harnessLabel = report.activeHarnesses.length > 0 ? report.activeHarnesses.join(", ") : "none"
  lines.push(md ? `# Setup Audit (${report.period})` : `Setup Audit (${report.period}, grace ${report.graceDays}d)`)
  lines.push(
    `Active harnesses: ${harnessLabel} · Skills: ${summary.activeSkills} active, ${summary.recentSkills} recent, ${summary.unusedSkills} unused · Agents: ${summary.activeAgents} active, ${summary.unusedAgents} unused`,
  )
  lines.push(
    `Rules: ${summary.totalRules} (${summary.ruleLines} lines, ~${formatTokens(summary.ruleTokens)} tokens) · Overlaps: ${summary.overlaps} · Parity gaps: ${summary.parityGaps} · Security: ${summary.securityIssues} · Broken links: ${summary.brokenSymlinks}${report.drift ? ` · Drift: ${summary.driftedCount}` : ""}`,
  )

  const unusedItems = [
    ...report.skills.filter((s) => s.status === "unused"),
    ...report.agents.filter((a) => a.status === "unused"),
  ]
  if (unusedItems.length > 0) {
    heading(`Unused skills & agents (~${formatTokens(summary.unusedTokens)} prompt tokens)`)
    for (const item of unusedItems) {
      const age = item.ageDays !== null ? `${Math.round(item.ageDays)}d old` : "unknown age"
      bullet(
        `${code(item.record.slug)} (${item.record.kind}, ${item.record.origin}${item.record.harness ? `:${item.record.harness}` : ""}) — ${age}, ~${formatTokens(item.estimatedTokens)} tokens`,
      )
    }
    lines.push(md ? "" : `  Run \`skills prune\` to preview cleanup or \`skills prune --apply\` to archive.`)
  }

  const ruleOverlaps = report.overlaps.filter((o) => o.kind === "rule")
  if (report.rules.bloated.length > 0 || ruleOverlaps.length > 0) {
    heading("Rules hygiene")
    for (const r of report.rules.bloated) {
      bullet(
        `${code(r.record.name)} (${r.record.origin}) — ${r.lines} lines, ~${formatTokens(r.estimatedTokens)} tokens (bloated)`,
      )
    }
    for (const pair of ruleOverlaps) {
      bullet(`Overlap: ${code(pair.slugA)} ↔ ${code(pair.slugB)} (${Math.round(pair.score * 100)}%)`)
    }
  }

  if (report.parityGaps.length > 0) {
    heading("Cross-harness parity gaps")
    for (const gap of report.parityGaps) {
      bullet(
        `${code(gap.slug)} (${gap.kind}) only in ${gap.presentHarness}, missing in ${gap.missingHarnesses.join(", ")} → move to ${code(gap.suggestedTarget)}`,
      )
    }
  }

  const nonRuleOverlaps = report.overlaps.filter((o) => o.kind !== "rule")
  if (nonRuleOverlaps.length > 0) {
    heading("Local overlaps")
    for (const pair of nonRuleOverlaps) {
      bullet(`${pair.kind}: ${code(pair.slugA)} ↔ ${code(pair.slugB)} (${Math.round(pair.score * 100)}%)`)
    }
  }

  if (report.securityIssues.length > 0) {
    heading("Security findings")
    for (const issue of report.securityIssues) {
      const codes = issue.findings.map((f) => f.code).slice(0, 3).join(", ")
      bullet(`${code(issue.slug)} (${issue.kind}) [${issue.status}] — ${codes || "review required"}`)
    }
  }

  if (report.brokenSymlinks.length > 0) {
    heading("Broken symlinks")
    for (const link of report.brokenSymlinks) {
      bullet(`${code(link.path)} → ${link.target || "(missing)"}`)
    }
  }

  if (report.drift) {
    const drifted = report.drift.items.filter(
      (i) => i.status === "upstream_updated" || i.status === "better_fork_available",
    )
    if (drifted.length > 0) {
      heading("Upstream & fork drift")
      for (const d of drifted) {
        if (d.status === "better_fork_available" && d.betterFork) {
          bullet(
            `${code(d.slug)} (${d.kind}): better fork ${code(d.betterFork.githubRepo ?? d.betterFork.slug)} (${Math.round(d.betterFork.steeredRate * 100)}% steer vs ${Math.round(d.upstreamSteeredRate * 100)}% upstream)`,
          )
        } else {
          bullet(`${code(d.slug)} (${d.kind}): upstream updated (${d.githubRepo ?? d.catalogItemId})`)
        }
      }
    } else if (report.drift.offline) {
      lines.push("")
      lines.push(`Remote drift check skipped (${report.drift.error ?? "offline"}).`)
    }
  }

  return `${lines.join("\n")}\n`
}
