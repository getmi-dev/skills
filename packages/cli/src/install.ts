// Native skill/agent/rule installer (`skills add` / `skills install`) with GitHub full-directory fetch,
// 4-layer security verification, interactive scope/harness prompts, canonical `.agents/skills` + harness
// symlinking, and skills-lock.json / .skill-lock.json provenance tracking.
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  parseFrontmatter,
  scanSkillSecurity,
  slugify,
  type CatalogItem,
  type CatalogItemKind,
  type SecurityStatus,
} from "@mi-share/shared"
import { createTtyPromptAdapter, type InstallPromptAdapter } from "./prompt"
import { createProgressTracker, formatCount, shortServerLabel } from "./progress"

export type ParsedInstallTarget =
  | {
      readonly kind: "github"
      readonly repo: string
      readonly ref?: string
      readonly subpath?: string
      readonly skillFromTarget?: string
    }
  | {
      readonly kind: "local"
      readonly localPath: string
    }
  | {
      readonly kind: "catalog"
      readonly query: string
    }

export interface HarnessDefinition {
  readonly id: string
  readonly label: string
  readonly aliases: ReadonlyArray<string>
  readonly projectSkillsRel: string
  readonly globalSkillsRel: string
  readonly detectProjectPaths: ReadonlyArray<string>
  readonly detectGlobalPaths: ReadonlyArray<string>
}

export const HARNESS_DEFINITIONS: ReadonlyArray<HarnessDefinition> = [
  {
    id: "claude",
    label: "Claude Code",
    aliases: ["claude-code"],
    projectSkillsRel: ".claude/skills",
    globalSkillsRel: ".claude/skills",
    detectProjectPaths: [".claude"],
    detectGlobalPaths: [".claude"],
  },
  {
    id: "cursor",
    label: "Cursor",
    aliases: [],
    projectSkillsRel: ".cursor/skills",
    globalSkillsRel: ".cursor/skills",
    detectProjectPaths: [".cursor", ".cursorrules"],
    detectGlobalPaths: [".cursor"],
  },
  {
    id: "codex",
    label: "Codex",
    aliases: ["openai-codex"],
    projectSkillsRel: ".codex/skills",
    globalSkillsRel: ".codex/skills",
    detectProjectPaths: [".codex"],
    detectGlobalPaths: [".codex"],
  },
  {
    id: "opencode",
    label: "OpenCode",
    aliases: ["open-code"],
    projectSkillsRel: ".opencode/skills",
    globalSkillsRel: ".config/opencode/skills",
    detectProjectPaths: [".opencode"],
    detectGlobalPaths: [".config/opencode"],
  },
  {
    id: "antigravity",
    label: "Antigravity",
    aliases: ["gemini", "gemini-cli"],
    projectSkillsRel: ".agents/skills",
    globalSkillsRel: ".gemini/config/skills",
    detectProjectPaths: [".agents"],
    detectGlobalPaths: [".gemini/antigravity-cli", ".gemini/config"],
  },
  {
    id: "pi",
    label: "Pi",
    aliases: ["pi-coding-agent"],
    projectSkillsRel: ".agents/skills",
    globalSkillsRel: ".pi/agent/skills",
    detectProjectPaths: [".agents"],
    detectGlobalPaths: [".pi/agent"],
  },
  {
    id: "copilot",
    label: "GitHub Copilot",
    aliases: ["github-copilot"],
    projectSkillsRel: ".github/skills",
    globalSkillsRel: ".copilot/skills",
    detectProjectPaths: [".github/copilot-instructions.md", ".github/instructions"],
    detectGlobalPaths: [".copilot"],
  },
  {
    id: "mi",
    label: "Mi",
    aliases: ["mi-code"],
    projectSkillsRel: ".agents/skills",
    globalSkillsRel: ".agents/skills",
    detectProjectPaths: [".mi"],
    detectGlobalPaths: [".config/mi"],
  },
]

const HARNESS_BY_KEY = new Map<string, HarnessDefinition>()
for (const def of HARNESS_DEFINITIONS) {
  HARNESS_BY_KEY.set(def.id, def)
  for (const alias of def.aliases) HARNESS_BY_KEY.set(alias, def)
}

export function normalizeHarnessName(raw: string): string | null {
  const key = raw.trim().toLowerCase()
  return HARNESS_BY_KEY.get(key)?.id ?? null
}

export function detectInstalledHarnesses(cwd: string, homeDir: string): HarnessDefinition[] {
  return HARNESS_DEFINITIONS.filter(
    (def) =>
      def.detectProjectPaths.some((rel) => existsSync(path.join(cwd, rel))) ||
      def.detectGlobalPaths.some((rel) => existsSync(path.join(homeDir, rel))),
  )
}

export function parseInstallTarget(rawInput: string, cwd: string): ParsedInstallTarget {
  const input = rawInput.trim()

  // Local path: ./foo, ../foo, /abs/foo, ~/foo, or existing directory/file
  if (
    input.startsWith("./") ||
    input.startsWith("../") ||
    input.startsWith("/") ||
    input.startsWith("~/") ||
    input === "." ||
    input === ".."
  ) {
    const expanded = input.startsWith("~/") ? path.join(os.homedir(), input.slice(2)) : input
    return { kind: "local", localPath: path.resolve(cwd, expanded) }
  }

  // GitHub tree or blob URL: https://github.com/owner/repo/tree/<ref>[/<subpath>]
  const treeMatch =
    /^https?:\/\/(?:www\.)?github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/(tree|blob)\/([^/]+)(?:\/(.+?))?\/?$/i.exec(
      input,
    )
  if (treeMatch?.[1] && treeMatch[3]) {
    const repo = treeMatch[1].replace(/\.git$/, "")
    const ref = treeMatch[3]
    let subpath = treeMatch[4]
    if (treeMatch[2]?.toLowerCase() === "blob" && subpath) {
      subpath = path.posix.dirname(subpath)
      if (subpath === ".") subpath = undefined
    }
    return {
      kind: "github",
      repo,
      ref,
      ...(subpath ? { subpath } : {}),
    }
  }

  // GitHub repo URL: https://github.com/owner/repo(.git)
  const urlMatch = /^https?:\/\/(?:www\.)?github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i.exec(input)
  if (urlMatch?.[1]) {
    return { kind: "github", repo: urlMatch[1] }
  }

  // Shorthand owner/repo@skill
  const atMatch = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)@([A-Za-z0-9_.-]+)$/.exec(input)
  if (atMatch?.[1] && atMatch[2]) {
    return {
      kind: "github",
      repo: atMatch[1].replace(/\.git$/, ""),
      skillFromTarget: atMatch[2],
    }
  }

  // Shorthand owner/repo
  const bareRepoMatch = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(input)
  if (bareRepoMatch?.[1]) {
    return { kind: "github", repo: bareRepoMatch[1] }
  }

  // Local path without ./ prefix if it exists on disk and contains a separator or SKILL.md
  const candidateLocal = path.resolve(cwd, input)
  if (existsSync(candidateLocal) && (input.includes("/") || input.includes("\\") || existsSync(path.join(candidateLocal, "SKILL.md")))) {
    return { kind: "local", localPath: candidateLocal }
  }

  return { kind: "catalog", query: input }
}

export interface DiscoveredSkillFile {
  /** Relative POSIX path inside the skill folder (e.g. "scripts/helper.sh") */
  readonly relPath: string
  readonly bytes: Uint8Array
  readonly text?: string
}

export interface DiscoveredSkill {
  readonly slug: string
  readonly name: string
  readonly description: string
  readonly dirName: string
  readonly sourcePath: string
  readonly content: string
  readonly files: ReadonlyArray<DiscoveredSkillFile>
  readonly source: string
  readonly sourceType: "github" | "local" | "catalog"
  readonly githubRepo?: string
  readonly githubRef?: string
  readonly verifiedOrg?: boolean
  readonly catalogSecurityStatus?: SecurityStatus
}

const SCRIPT_OR_TEXT_RE =
  /\.(?:md|mdx|mdc|txt|json|ya?ml|toml|ini|cfg|conf|sh|bash|zsh|ps1|bat|cmd|py|js|mjs|cjs|ts|tsx|jsx|rb|pl|go|rs|java|kt|c|h|cpp|hpp|css|html|xml|svg|sql|env\.example)$/i
const BINARY_SIBLING_RE = /\.(?:exe|dll|so|dylib|wasm|bin|msi|dmg|pkg|scr|com)$/i
const IGNORED_TREE_SEGMENTS = new Set(["node_modules", ".git", "dist", "build", ".next", "coverage"])
const LOW_PRIORITY_SEGMENTS = new Set(["test", "tests", "__tests__", "fixtures", "fixture", "examples", "example"])
const MAX_SIBLING_FILES = 50
const MAX_FILE_BYTES = 2 * 1024 * 1024

interface GitHubTreeEntry {
  readonly path: string
  readonly type: string
  readonly size?: number
}

function isSafeRelativePosixPath(relPath: string): boolean {
  if (!relPath || relPath.startsWith("/") || relPath.includes("\\") || relPath.includes("\0")) return false
  const parts = relPath.split("/")
  return parts.every((p) => p !== "" && p !== "." && p !== "..")
}

function skillPathPriority(skillMdPath: string): number {
  const lower = skillMdPath.toLowerCase()
  if (lower === "skill.md") return 0
  if (lower.startsWith("skills/")) return 1
  if (lower.startsWith(".agents/skills/") || lower.startsWith(".agent/skills/")) return 2
  if (
    lower.startsWith(".claude/skills/") ||
    lower.startsWith(".cursor/skills/") ||
    lower.startsWith(".codex/skills/") ||
    lower.startsWith(".opencode/skills/") ||
    lower.startsWith(".github/skills/")
  ) {
    return 3
  }
  const segments = lower.split("/")
  if (segments.some((s) => LOW_PRIORITY_SEGMENTS.has(s))) return 9
  return 5
}

async function fetchWithConcurrency<T, R>(
  items: ReadonlyArray<T>,
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let nextIdx = 0
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (nextIdx < items.length) {
      const idx = nextIdx++
      results[idx] = await worker(items[idx]!)
    }
  })
  await Promise.all(runners)
  return results
}

function buildGitHubHeaders(): Record<string, string> {
  const token = process.env.GITHUB_TOKEN?.trim() || process.env.GH_TOKEN?.trim()
  return {
    accept: "application/vnd.github+json",
    "user-agent": "getmi-skills-cli",
    ...(token ? { authorization: `Bearer ${token}` } : {}),
  }
}

function buildRawGitHubUrl(repo: string, ref: string, filePath: string): string {
  const encodedPath = filePath
    .split("/")
    .map((seg) => encodeURIComponent(seg))
    .join("/")
  return `https://raw.githubusercontent.com/${repo}/${encodeURIComponent(ref)}/${encodedPath}`
}

async function discoverSkillsFromGitHubApi(
  repo: string,
  ref: string | undefined,
  subpath: string | undefined,
  fetchFn: typeof fetch,
  requestedSkills: ReadonlyArray<string>,
  onProgress?: (completed: number, total: number, detail?: string) => void,
): Promise<{ readonly ok: true; readonly skills: DiscoveredSkill[]; readonly resolvedRef: string } | { readonly ok: false; readonly reason: string }> {
  const effectiveRef = ref?.trim() || "HEAD"
  const treeUrl = `https://api.github.com/repos/${repo}/git/trees/${encodeURIComponent(effectiveRef)}?recursive=1`

  let treeRes: Response
  try {
    treeRes = await fetchFn(treeUrl, { headers: buildGitHubHeaders() })
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) }
  }

  if (!treeRes.ok) {
    return { ok: false, reason: `GitHub API returned HTTP ${treeRes.status}` }
  }

  let treeData: { tree?: GitHubTreeEntry[] }
  try {
    treeData = (await treeRes.json()) as { tree?: GitHubTreeEntry[] }
  } catch {
    return { ok: false, reason: "Invalid JSON from GitHub tree API" }
  }

  if (!Array.isArray(treeData.tree)) {
    return { ok: false, reason: "GitHub tree response missing tree entries" }
  }

  const normalizedSubpath = subpath?.replace(/^\/+|\/+$/g, "")
  const blobs = treeData.tree.filter((e) => {
    if (e.type !== "blob" || !e.path) return false
    const segs = e.path.split("/")
    if (segs.some((s) => IGNORED_TREE_SEGMENTS.has(s))) return false
    if (normalizedSubpath) {
      return e.path === normalizedSubpath || e.path.startsWith(`${normalizedSubpath}/`)
    }
    return true
  })

  const rawSkillEntries = blobs.filter((e) => /(?:^|\/)SKILL\.md$/i.test(e.path))
  if (rawSkillEntries.length === 0) {
    return { ok: true, skills: [], resolvedRef: effectiveRef }
  }

  // Filter out test/fixture SKILL.md files when real skill paths exist
  const nonFixture = rawSkillEntries.filter((e) => skillPathPriority(e.path) < 9)
  const candidates = (nonFixture.length > 0 ? nonFixture : rawSkillEntries).sort(
    (a, b) => skillPathPriority(a.path) - skillPathPriority(b.path) || a.path.localeCompare(b.path),
  )

  const repoName = repo.split("/")[1] ?? repo
  const rawToken = process.env.GITHUB_TOKEN?.trim() || process.env.GH_TOKEN?.trim()
  const rawHeaders: Record<string, string> = {
    "user-agent": "getmi-skills-cli",
    ...(rawToken ? { authorization: `Bearer ${rawToken}` } : {}),
  }

  // If specific skills were requested and the repo has many skills, try directory-name prefilter first
  let entriesToFetch = candidates
  if (requestedSkills.length > 0 && candidates.length > 12) {
    const reqSet = new Set(requestedSkills.flatMap((s) => [s.toLowerCase(), slugify(s)]))
    const prefiltered = candidates.filter((entry) => {
      const dir = path.posix.dirname(entry.path)
      const dirName = dir === "." ? repoName : path.posix.basename(dir)
      return reqSet.has(dirName.toLowerCase()) || reqSet.has(slugify(dirName))
    })
    if (prefiltered.length > 0) entriesToFetch = prefiltered
  }

  let fetchedCount = 0
  onProgress?.(0, entriesToFetch.length, `${repo} (${entriesToFetch.length} SKILL.md)`)
  const fetchedSummaries = await fetchWithConcurrency(entriesToFetch, 6, async (entry) => {
    const rawUrl = buildRawGitHubUrl(repo, effectiveRef, entry.path)
    const res = await fetchFn(rawUrl, { headers: rawHeaders })
    fetchedCount++
    onProgress?.(fetchedCount, entriesToFetch.length, repo)
    if (!res.ok) return null
    const content = await res.text()
    const fm = parseFrontmatter(content)
    const dir = path.posix.dirname(entry.path)
    const dirName = dir === "." ? repoName : path.posix.basename(dir)
    const slug = slugify(fm.name || dirName) || slugify(dirName)
    if (!slug) return null
    return {
      entry,
      dir,
      dirName,
      slug,
      name: fm.name || dirName,
      description: fm.description || "",
      content,
    }
  })

  const validSummaries = fetchedSummaries.filter((x): x is NonNullable<typeof x> => x !== null)
  const seenSlugs = new Set<string>()
  const deduped = validSummaries.filter((s) => {
    if (seenSlugs.has(s.slug)) return false
    seenSlugs.add(s.slug)
    return true
  })

  // Note: sibling files are fetched lazily only for the skills that will actually be installed
  const skills: DiscoveredSkill[] = deduped.map((s) => ({
    slug: s.slug,
    name: s.name,
    description: s.description,
    dirName: s.dirName,
    sourcePath: s.entry.path,
    content: s.content,
    files: [],
    source: repo,
    sourceType: "github",
    githubRepo: repo,
    githubRef: effectiveRef,
  }))

  // Attach a lazy helper map via closure? Simpler: return blobs alongside via helper function below.
  // Actually, populate sibling files immediately for small sets or via hydrateGitHubSkillFiles!
  ;(skills as DiscoveredSkill[] & { __blobs?: GitHubTreeEntry[] }).__blobs = blobs
  return { ok: true, skills, resolvedRef: effectiveRef }
}

async function hydrateGitHubSkillFiles(
  skill: DiscoveredSkill,
  blobs: ReadonlyArray<GitHubTreeEntry>,
  fetchFn: typeof fetch,
  onFileDone?: (filePath: string) => void,
): Promise<DiscoveredSkill> {
  if (!skill.githubRepo || skill.files.length > 0) return skill
  const ref = skill.githubRef ?? "HEAD"
  const dir = path.posix.dirname(skill.sourcePath)
  const prefix = dir === "." ? "" : `${dir}/`

  // For root SKILL.md, only bundle well-known skill subdirectories (scripts/, references/, assets/, templates/)
  // plus non-repo-metadata files so we don't pull entire repository test suites or .github workflows.
  const isRootSkill = prefix === ""
  const ROOT_SKILL_SUBDIRS = new Set(["scripts", "references", "reference", "assets", "templates", "rules", "prompts"])
  const siblingBlobs = blobs
    .filter((b) => {
      if (b.path === skill.sourcePath) return false
      if (prefix && !b.path.startsWith(prefix)) return false
      const rel = prefix ? b.path.slice(prefix.length) : b.path
      if (!isSafeRelativePosixPath(rel)) return false
      if (rel.split("/").some((seg) => seg.startsWith(".") || IGNORED_TREE_SEGMENTS.has(seg))) return false
      if (typeof b.size === "number" && b.size > MAX_FILE_BYTES) return false
      if (isRootSkill) {
        const firstSeg = rel.split("/")[0]?.toLowerCase() ?? ""
        return rel.includes("/") && ROOT_SKILL_SUBDIRS.has(firstSeg)
      }
      return true
    })
    .slice(0, MAX_SIBLING_FILES)

  if (siblingBlobs.length === 0) return skill

  const rawToken = process.env.GITHUB_TOKEN?.trim() || process.env.GH_TOKEN?.trim()
  const rawHeaders: Record<string, string> = {
    "user-agent": "getmi-skills-cli",
    ...(rawToken ? { authorization: `Bearer ${rawToken}` } : {}),
  }

  const downloaded = await fetchWithConcurrency<GitHubTreeEntry, DiscoveredSkillFile | null>(
    siblingBlobs,
    6,
    async (blob) => {
      const relPath = prefix ? blob.path.slice(prefix.length) : blob.path
      const url = buildRawGitHubUrl(skill.githubRepo!, ref, blob.path)
      const res = await fetchFn(url, { headers: rawHeaders })
      onFileDone?.(relPath)
      if (!res.ok) return null
      const buf = new Uint8Array(await res.arrayBuffer())
      if (buf.byteLength > MAX_FILE_BYTES) return null
      const isText = SCRIPT_OR_TEXT_RE.test(relPath) && !BINARY_SIBLING_RE.test(relPath)
      return {
        relPath,
        bytes: buf,
        ...(isText ? { text: new TextDecoder().decode(buf) } : {}),
      }
    },
  )

  return {
    ...skill,
    files: downloaded.filter((x): x is DiscoveredSkillFile => x !== null),
  }
}

export function discoverSkillsFromLocalDir(
  rootPath: string,
  meta: {
    readonly source: string
    readonly sourceType: "github" | "local"
    readonly githubRepo?: string
    readonly githubRef?: string
    readonly subpath?: string
  },
): DiscoveredSkill[] {
  const startPath = meta.subpath ? path.resolve(rootPath, meta.subpath) : rootPath
  if (!existsSync(startPath)) return []

  const skillMdPaths: string[] = []
  const st = statSync(startPath)
  if (st.isFile() && /^skill\.md$/i.test(path.basename(startPath))) {
    skillMdPaths.push(startPath)
  } else if (st.isDirectory()) {
    const walk = (dir: string, depth: number) => {
      if (depth > 5) return
      let entries
      try {
        entries = readdirSync(dir, { withFileTypes: true })
      } catch {
        return
      }
      for (const entry of entries) {
        if (IGNORED_TREE_SEGMENTS.has(entry.name)) continue
        if (entry.name.startsWith(".") && !entry.name.startsWith(".agent") && !entry.name.startsWith(".claude") && !entry.name.startsWith(".cursor") && !entry.name.startsWith(".codex") && !entry.name.startsWith(".opencode") && !entry.name.startsWith(".github")) {
          continue
        }
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) {
          walk(full, depth + 1)
        } else if (entry.isFile() && /^skill\.md$/i.test(entry.name)) {
          skillMdPaths.push(full)
        }
      }
    }
    walk(startPath, 0)
  }

  const normalizedEntries = skillMdPaths.map((abs) => ({
    abs,
    rel: path.relative(rootPath, abs).split(path.sep).join("/"),
  }))
  const nonFixture = normalizedEntries.filter((e) => skillPathPriority(e.rel) < 9)
  const ordered = (nonFixture.length > 0 ? nonFixture : normalizedEntries).sort(
    (a, b) => skillPathPriority(a.rel) - skillPathPriority(b.rel) || a.rel.localeCompare(b.rel),
  )

  const rootName = meta.githubRepo ? meta.githubRepo.split("/")[1] ?? path.basename(rootPath) : path.basename(rootPath)
  const out: DiscoveredSkill[] = []
  const seenSlugs = new Set<string>()

  for (const item of ordered) {
    let content: string
    try {
      content = readFileSync(item.abs, "utf8")
    } catch {
      continue
    }
    const fm = parseFrontmatter(content)
    const skillDir = path.dirname(item.abs)
    const isRoot = path.resolve(skillDir) === path.resolve(rootPath)
    const dirName = isRoot ? rootName : path.basename(skillDir)
    const slug = slugify(fm.name || dirName) || slugify(dirName)
    if (!slug || seenSlugs.has(slug)) continue
    seenSlugs.add(slug)

    const files: DiscoveredSkillFile[] = []
    const ROOT_SKILL_SUBDIRS = new Set(["scripts", "references", "reference", "assets", "templates", "rules", "prompts"])
    const collectSiblings = (cur: string, relPrefix: string, depth: number) => {
      if (depth > 4 || files.length >= MAX_SIBLING_FILES) return
      let entries
      try {
        entries = readdirSync(cur, { withFileTypes: true })
      } catch {
        return
      }
      for (const entry of entries) {
        if (files.length >= MAX_SIBLING_FILES) break
        if (entry.name.startsWith(".") || IGNORED_TREE_SEGMENTS.has(entry.name)) continue
        const full = path.join(cur, entry.name)
        const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name
        if (isRoot && depth === 0 && (!entry.isDirectory() || !ROOT_SKILL_SUBDIRS.has(entry.name.toLowerCase()))) {
          continue
        }
        if (entry.isDirectory()) {
          collectSiblings(full, rel, depth + 1)
        } else if (entry.isFile() && full !== item.abs) {
          try {
            const fst = statSync(full)
            if (fst.size > MAX_FILE_BYTES) continue
            const bytes = new Uint8Array(readFileSync(full))
            const isText = SCRIPT_OR_TEXT_RE.test(rel) && !BINARY_SIBLING_RE.test(rel)
            files.push({
              relPath: rel,
              bytes,
              ...(isText ? { text: new TextDecoder().decode(bytes) } : {}),
            })
          } catch {}
        }
      }
    }
    collectSiblings(skillDir, "", 0)

    out.push({
      slug,
      name: fm.name || dirName,
      description: fm.description || "",
      dirName,
      sourcePath: item.rel,
      content,
      files,
      source: meta.source,
      sourceType: meta.sourceType,
      ...(meta.githubRepo ? { githubRepo: meta.githubRepo } : {}),
      ...(meta.githubRef ? { githubRef: meta.githubRef } : {}),
    })
  }

  return out
}

function defaultCloneGitHubRepo(repo: string, ref: string | undefined, destDir: string): boolean {
  const git = Bun.which("git")
  if (!git) return false
  const url = `https://github.com/${repo}.git`
  const args = ["clone", "--depth", "1", ...(ref ? ["--branch", ref] : []), url, destDir]
  const res = spawnSync(git, args, { stdio: "pipe" })
  return res.status === 0
}

export function matchRequestedSkills(
  available: ReadonlyArray<DiscoveredSkill>,
  requested: ReadonlyArray<string>,
): { readonly matched: DiscoveredSkill[]; readonly missing: string[] } {
  const expanded = requested
    .flatMap((r) => r.split(","))
    .map((r) => r.trim())
    .filter(Boolean)

  if (expanded.includes("*")) {
    return { matched: [...available], missing: [] }
  }

  const matched: DiscoveredSkill[] = []
  const seen = new Set<string>()
  const missing: string[] = []

  for (const req of expanded) {
    const reqLower = req.toLowerCase()
    const reqSlug = slugify(req)
    const found = available.find(
      (s) =>
        s.slug.toLowerCase() === reqLower ||
        s.slug === reqSlug ||
        s.name.toLowerCase() === reqLower ||
        s.dirName.toLowerCase() === reqLower ||
        slugify(s.dirName) === reqSlug,
    )
    if (found) {
      if (!seen.has(found.slug)) {
        seen.add(found.slug)
        matched.push(found)
      }
    } else {
      missing.push(req)
    }
  }

  return { matched, missing }
}

function computeSkillFolderHash(content: string, files: ReadonlyArray<DiscoveredSkillFile>): string {
  const h = createHash("sha256")
  h.update("SKILL.md\0")
  h.update(content)
  const sorted = [...files].sort((a, b) => a.relPath.localeCompare(b.relPath))
  for (const f of sorted) {
    h.update(`\0${f.relPath}\0`)
    h.update(f.bytes)
  }
  return h.digest("hex")
}

function writeSkillDirectory(
  canonicalDir: string,
  skill: DiscoveredSkill,
): { readonly skillMdPath: string; readonly writtenFiles: number } {
  const resolvedRoot = path.resolve(canonicalDir)
  mkdirSync(resolvedRoot, { recursive: true })
  const skillMdPath = path.join(resolvedRoot, "SKILL.md")
  writeFileSync(skillMdPath, skill.content, "utf8")

  let writtenFiles = 1
  for (const file of skill.files) {
    if (!isSafeRelativePosixPath(file.relPath)) continue
    const targetPath = path.resolve(resolvedRoot, file.relPath)
    if (!targetPath.startsWith(`${resolvedRoot}${path.sep}`)) continue
    mkdirSync(path.dirname(targetPath), { recursive: true })
    writeFileSync(targetPath, file.bytes)
    writtenFiles++
  }

  return { skillMdPath, writtenFiles }
}

function linkOrCopySkillToHarness(
  canonicalDir: string,
  harnessSkillDir: string,
  useCopy: boolean,
): { readonly mode: "symlink" | "copy" | "canonical"; readonly path: string } {
  const resolvedCanonical = path.resolve(canonicalDir)
  const resolvedHarness = path.resolve(harnessSkillDir)
  if (resolvedCanonical === resolvedHarness) {
    return { mode: "canonical", path: resolvedCanonical }
  }

  mkdirSync(path.dirname(resolvedHarness), { recursive: true })

  // Remove any pre-existing symlink or stale directory at the exact harness skill path
  try {
    const st = lstatSync(resolvedHarness)
    if (st.isSymbolicLink() || st.isDirectory() || st.isFile()) {
      rmSync(resolvedHarness, { recursive: true, force: true })
    }
  } catch {}

  if (!useCopy) {
    try {
      const relTarget = path.relative(path.dirname(resolvedHarness), resolvedCanonical)
      symlinkSync(relTarget, resolvedHarness, process.platform === "win32" ? "junction" : "dir")
      return { mode: "symlink", path: resolvedHarness }
    } catch {
      // Fall back to copy if filesystem/OS disallows symlinks
    }
  }

  cpSync(resolvedCanonical, resolvedHarness, { recursive: true })
  return { mode: "copy", path: resolvedHarness }
}

export function updateSkillLockfile(options: {
  readonly cwd: string
  readonly homeDir: string
  readonly global: boolean
  readonly skill: DiscoveredSkill
}): string {
  const lockPath = options.global
    ? path.join(options.homeDir, ".agents", ".skill-lock.json")
    : path.join(options.cwd, "skills-lock.json")

  let existing: Record<string, unknown> = {}
  if (existsSync(lockPath)) {
    try {
      const parsed = JSON.parse(readFileSync(lockPath, "utf8")) as unknown
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        existing = parsed as Record<string, unknown>
      }
    } catch {}
  }

  const skillsObj: Record<string, unknown> =
    existing.skills && typeof existing.skills === "object" && !Array.isArray(existing.skills)
      ? { ...(existing.skills as Record<string, unknown>) }
      : {}

  const hash = computeSkillFolderHash(options.skill.content, options.skill.files)
  const now = new Date().toISOString()
  const prevEntry =
    skillsObj[options.skill.slug] && typeof skillsObj[options.skill.slug] === "object"
      ? (skillsObj[options.skill.slug] as Record<string, unknown>)
      : {}

  if (options.global) {
    skillsObj[options.skill.slug] = {
      ...prevEntry,
      source: options.skill.source,
      sourceType: options.skill.sourceType,
      ...(options.skill.githubRepo ? { sourceUrl: `https://github.com/${options.skill.githubRepo}.git` } : {}),
      ...(options.skill.sourcePath ? { skillPath: options.skill.sourcePath } : {}),
      skillFolderHash: hash,
      installedAt: typeof prevEntry.installedAt === "string" ? prevEntry.installedAt : now,
      updatedAt: now,
    }
    const next = {
      ...existing,
      version: typeof existing.version === "number" ? existing.version : 3,
      skills: skillsObj,
    }
    mkdirSync(path.dirname(lockPath), { recursive: true })
    writeFileSync(lockPath, `${JSON.stringify(next, null, 2)}\n`, "utf8")
  } else {
    skillsObj[options.skill.slug] = {
      ...prevEntry,
      source: options.skill.source,
      sourceType: options.skill.sourceType,
      ...(options.skill.sourcePath ? { skillPath: options.skill.sourcePath } : {}),
      computedHash: hash,
    }
    const next = {
      ...existing,
      version: typeof existing.version === "number" ? existing.version : 1,
      skills: skillsObj,
    }
    mkdirSync(path.dirname(lockPath), { recursive: true })
    writeFileSync(lockPath, `${JSON.stringify(next, null, 2)}\n`, "utf8")
  }

  return lockPath
}

function resolveCatalogSingleDestination(
  item: Pick<CatalogItem, "kind" | "slug">,
  options: {
    readonly cwd: string
    readonly homeDir: string
    readonly harness?: string
    readonly global: boolean
    readonly target?: string
  },
): { readonly absPath: string; readonly displayPath: string; readonly appendBlock: boolean } {
  const safeSlug = slugify(item.slug) || "item"
  const harness = options.harness ? normalizeHarnessName(options.harness) ?? options.harness.trim().toLowerCase() : undefined

  if (options.target?.trim()) {
    const absPath = path.resolve(options.cwd, options.target.trim())
    return {
      absPath,
      displayPath: options.target.trim(),
      appendBlock: item.kind === "rule" && !/\.(?:mdc)$/i.test(absPath),
    }
  }

  const baseDir = options.global ? options.homeDir : options.cwd

  if (item.kind === "rule") {
    let rel: string
    let appendBlock = true
    if (harness === "claude") {
      rel = options.global ? path.join(".claude", "CLAUDE.md") : "CLAUDE.md"
    } else if (harness === "cursor") {
      rel = path.join(".cursor", "rules", `${safeSlug}.mdc`)
      appendBlock = false
    } else if (harness === "copilot") {
      rel = options.global
        ? path.join(".copilot", "rules", `${safeSlug}.md`)
        : path.join(".github", "copilot-instructions.md")
      appendBlock = !options.global
    } else if (harness === "codex") {
      rel = options.global ? path.join(".codex", "AGENTS.md") : path.join(".codex", "instructions.md")
    } else if (harness === "opencode") {
      rel = options.global ? path.join(".config", "opencode", "AGENTS.md") : "AGENTS.md"
    } else if (harness === "mi") {
      rel = options.global ? path.join(".config", "mi", "AGENTS.md") : "AGENTS.md"
    } else {
      rel = options.global ? path.join(".agents", "AGENTS.md") : "AGENTS.md"
    }
    return { absPath: path.resolve(baseDir, rel), displayPath: options.global ? `~/${rel}` : rel, appendBlock }
  }

  if (item.kind === "agent") {
    let rel: string
    if (harness === "opencode") {
      rel = options.global
        ? path.join(".config", "opencode", "agents", `${safeSlug}.md`)
        : path.join(".opencode", "agents", `${safeSlug}.md`)
    } else if (harness === "mi") {
      rel = options.global
        ? path.join(".config", "mi", "agents", `${safeSlug}.md`)
        : path.join(".mi", "agents", `${safeSlug}.md`)
    } else if (harness === "codex") {
      rel = path.join(".codex", "agents", `${safeSlug}.md`)
    } else if (harness === "cursor") {
      rel = path.join(".cursor", "agents", `${safeSlug}.md`)
    } else if (harness === "copilot") {
      rel = options.global
        ? path.join(".copilot", "agents", `${safeSlug}.md`)
        : path.join(".github", "agents", `${safeSlug}.md`)
    } else if (harness === "antigravity") {
      rel = options.global
        ? path.join(".gemini", "config", "agents", `${safeSlug}.md`)
        : path.join(".agents", "agents", `${safeSlug}.md`)
    } else if (harness === "pi") {
      rel = options.global
        ? path.join(".pi", "agent", "agents", `${safeSlug}.md`)
        : path.join(".agents", "agents", `${safeSlug}.md`)
    } else if (harness === "claude") {
      rel = path.join(".claude", "agents", `${safeSlug}.md`)
    } else {
      rel = options.global
        ? path.join(".agents", "agents", `${safeSlug}.md`)
        : path.join(".claude", "agents", `${safeSlug}.md`)
    }
    return { absPath: path.resolve(baseDir, rel), displayPath: options.global ? `~/${rel}` : rel, appendBlock: false }
  }

  // Skill fallback
  const rel = path.join(".agents", "skills", safeSlug, "SKILL.md")
  return { absPath: path.resolve(baseDir, rel), displayPath: options.global ? `~/${rel}` : rel, appendBlock: false }
}

function writeCatalogNonSkillItem(
  item: Pick<CatalogItem, "kind" | "slug" | "githubRepo" | "content">,
  dest: { readonly absPath: string; readonly displayPath: string; readonly appendBlock: boolean },
): "created" | "updated" | "appended" | "written" {
  if (dest.appendBlock) {
    const markerKey = `${item.githubRepo ?? "community"}#${item.slug}`
    const startMarker = `<!-- skills-rule: ${markerKey} -->`
    const endMarker = `<!-- /skills-rule: ${markerKey} -->`
    const block = `${startMarker}\n${item.content.trim()}\n${endMarker}`

    if (existsSync(dest.absPath)) {
      const existing = readFileSync(dest.absPath, "utf8")
      const startIdx = existing.indexOf(startMarker)
      const endIdx = existing.indexOf(endMarker)
      if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
        const nextContent = existing.slice(0, startIdx) + block + existing.slice(endIdx + endMarker.length)
        writeFileSync(dest.absPath, nextContent, "utf8")
        return "updated"
      }
      const sep = existing.endsWith("\n\n") ? "" : existing.endsWith("\n") ? "\n" : "\n\n"
      writeFileSync(dest.absPath, `${existing}${sep}${block}\n`, "utf8")
      return "appended"
    }
    mkdirSync(path.dirname(dest.absPath), { recursive: true })
    writeFileSync(dest.absPath, `${block}\n`, "utf8")
    return "created"
  }

  mkdirSync(path.dirname(dest.absPath), { recursive: true })
  writeFileSync(dest.absPath, item.content, "utf8")
  return "written"
}

export interface RunInstallCommandInput {
  readonly subcommand: "add" | "install"
  readonly targetArg: string | undefined
  readonly cmdLabel: string
  readonly scope: "all" | "agent" | "rule"
  readonly cwd: string
  readonly homeDir: string
  readonly server: string
  readonly orgSlug: string | null
  readonly token: string | undefined
  readonly catalogBase: string
  readonly catalogHeaders: Record<string, string>
  readonly format: "text" | "json"
  readonly fetchFn: typeof fetch
  readonly isCustomFetch: boolean
  readonly promptAdapter?: InstallPromptAdapter
  readonly interactiveOverride?: boolean
  readonly cloneRepoFn?: (repo: string, ref: string | undefined, destDir: string) => boolean
  readonly flags: {
    readonly kind?: string
    readonly skill?: ReadonlyArray<string>
    readonly agent?: string
    readonly rule?: string
    readonly harness?: ReadonlyArray<string>
    readonly target?: string
    readonly global: boolean
    readonly project: boolean
    readonly yes: boolean
    readonly all: boolean
    readonly list: boolean
    readonly copy: boolean
    readonly viaNpx: boolean
    readonly allowQuarantined: boolean
  }
}

export async function runInstallCommand(input: RunInstallCommandInput): Promise<number> {
  const { subcommand, targetArg, cmdLabel, scope, cwd, homeDir, server, orgSlug, token, catalogBase, catalogHeaders, format, fetchFn, flags } =
    input
  const verbLabel = `${cmdLabel} ${subcommand}`

  if (!targetArg) {
    console.error(
      `${verbLabel}: provide a GitHub repo, local path, or catalog slug (e.g. \`${verbLabel} heydamir/unslop --skill unslop\`).`,
    )
    return 2
  }
  if (orgSlug && !token) {
    console.error(`${verbLabel} --org ${orgSlug}: GitHub login required. Run \`skills login\` first.`)
    return 1
  }
  if (flags.global && flags.project) {
    console.error(`${verbLabel}: --global and --project cannot be used together.`)
    return 2
  }

  const parsedTarget = parseInstallTarget(targetArg, cwd)

  // Explicit third-party `npx skills add` delegation ONLY when requested with `--via-npx`
  if (flags.viaNpx) {
    if (parsedTarget.kind !== "github" || orgSlug) {
      console.error(`${verbLabel} --via-npx requires a public GitHub owner/repo.`)
      return 2
    }
    const npx = Bun.which("npx") ?? Bun.which("bunx")
    if (!npx) {
      console.error(`${verbLabel}: neither \`npx\` nor \`bunx\` found on PATH.`)
      return 1
    }
    const skillArgs = [
      ...(parsedTarget.skillFromTarget ? [parsedTarget.skillFromTarget] : []),
      ...(flags.skill ?? []),
      ...(flags.agent ? [flags.agent] : []),
    ]
    const args = ["skills", "add", parsedTarget.repo]
    for (const s of skillArgs) args.push("--skill", s)
    if (flags.global) args.push("--global")
    if (flags.yes) args.push("--yes")
    if (flags.all) args.push("--all")
    if (flags.list) args.push("--list")
    if (flags.copy) args.push("--copy")
    const proc = spawnSync(npx, args, { cwd, stdio: "inherit" })
    return proc.status ?? 0
  }

  const requestedSkillNames = [
    ...(parsedTarget.kind === "github" && parsedTarget.skillFromTarget ? [parsedTarget.skillFromTarget] : []),
    ...(flags.skill ?? []),
  ]

  const preferredKind: CatalogItemKind | undefined =
    (flags.kind?.trim() as CatalogItemKind | undefined) ||
    (scope === "rule" || typeof flags.rule === "string"
      ? "rule"
      : scope === "agent" || typeof flags.agent === "string"
        ? "agent"
        : requestedSkillNames.length > 0
          ? "skill"
          : undefined)

  // Validate --harness values early
  const detectedHarnesses = detectInstalledHarnesses(cwd, homeDir)
  let explicitHarnesses: string[] | null = null
  if (flags.harness && flags.harness.length > 0) {
    const rawList = flags.harness
      .flatMap((h) => h.split(","))
      .map((h) => h.trim())
      .filter(Boolean)
    const resolved: string[] = []
    for (const raw of rawList) {
      if (raw === "*") {
        for (const d of detectedHarnesses) {
          if (!resolved.includes(d.id)) resolved.push(d.id)
        }
        continue
      }
      const norm = normalizeHarnessName(raw)
      if (!norm) {
        console.error(
          `${verbLabel}: unknown harness "${raw}". Supported: ${HARNESS_DEFINITIONS.map((h) => h.id).join(", ")}, or "*".`,
        )
        return 2
      }
      if (!resolved.includes(norm)) resolved.push(norm)
    }
    explicitHarnesses = resolved
  }

  const isTestEnv =
    process.env.NODE_ENV === "test" || process.env.BUN_ENV === "test" || Boolean(process.env.VITEST)
  const isInteractive =
    (input.interactiveOverride ?? Boolean(process.stdin.isTTY && process.stdout.isTTY && !process.env.CI && !isTestEnv)) &&
    !flags.yes &&
    !flags.list &&
    format !== "json" &&
    !flags.target

  const promptAdapter = input.promptAdapter ?? (isInteractive ? createTtyPromptAdapter() : undefined)

  // ── Non-skill catalog items (agents, rules), org catalog, or catalog slugs ──
  const isNativeSkillSource =
    !orgSlug &&
    preferredKind !== "agent" &&
    preferredKind !== "rule" &&
    (parsedTarget.kind === "github" || parsedTarget.kind === "local")

  if (!isNativeSkillSource) {
    return await installViaCatalog({
      ...input,
      verbLabel,
      parsedTarget,
      preferredKind,
      requestedSkillNames,
      explicitHarnesses,
      detectedHarnesses,
      isInteractive,
      promptAdapter,
    })
  }

  // ── Native GitHub or Local Skill Discovery & Full-Directory Installation ────
  const progress = createProgressTracker({ enabled: format === "text" })
  let availableSkills: DiscoveredSkill[] = []
  let githubBlobs: ReadonlyArray<GitHubTreeEntry> = []
  let tempCloneDir: string | null = null

  try {
    if (parsedTarget.kind === "local") {
      if (!existsSync(parsedTarget.localPath)) {
        console.error(`${verbLabel}: local path not found: ${parsedTarget.localPath}`)
        return 1
      }
      const discoverStep = progress.start("Scanning local skills", parsedTarget.localPath)
      availableSkills = discoverSkillsFromLocalDir(parsedTarget.localPath, {
        source: parsedTarget.localPath,
        sourceType: "local",
      })
      discoverStep.succeed(
        `${formatCount(availableSkills.length)} skill${availableSkills.length === 1 ? "" : "s"} found`,
        "Scanned local directory",
      )
    } else {
      // GitHub repository: try GitHub Tree API first, then git clone fallback, then Skills catalog fallback
      const fetchStep = progress.start("Fetching skills from GitHub", parsedTarget.repo)
      const ghRes = await discoverSkillsFromGitHubApi(
        parsedTarget.repo,
        parsedTarget.ref,
        parsedTarget.subpath,
        fetchFn,
        requestedSkillNames,
        (completed, total, detail) => {
          fetchStep.update({ detail: detail ?? parsedTarget.repo, completed, total })
        },
      )
      if (ghRes.ok) {
        availableSkills = ghRes.skills
        githubBlobs =
          (ghRes.skills as DiscoveredSkill[] & { __blobs?: GitHubTreeEntry[] }).__blobs ?? []
      } else {
        // Fallback 1: shallow git clone (if available & allowed)
        const cloneFn = input.cloneRepoFn ?? (!input.isCustomFetch ? defaultCloneGitHubRepo : undefined)
        if (cloneFn) {
          fetchStep.update({
            label: "Cloning repository",
            detail: parsedTarget.repo,
            completed: 0,
            total: 0,
            immediate: true,
          })
          tempCloneDir = mkdtempSync(path.join(os.tmpdir(), "getmi-skills-clone-"))
          if (cloneFn(parsedTarget.repo, parsedTarget.ref, tempCloneDir)) {
            availableSkills = discoverSkillsFromLocalDir(tempCloneDir, {
              source: parsedTarget.repo,
              sourceType: "github",
              githubRepo: parsedTarget.repo,
              ...(parsedTarget.ref ? { githubRef: parsedTarget.ref } : {}),
              ...(parsedTarget.subpath ? { subpath: parsedTarget.subpath } : {}),
            })
          }
        }
        // Fallback 2: Skills catalog API (useful offline from GitHub or when catalog already has content)
        if (availableSkills.length === 0) {
          fetchStep.update({
            label: "Checking Skills catalog",
            detail: parsedTarget.repo,
            completed: 0,
            total: 0,
            immediate: true,
          })
          const catalogItems = await fetchCatalogItemsForRepo(
            parsedTarget.repo,
            preferredKind,
            requestedSkillNames[0],
            catalogBase,
            catalogHeaders,
            fetchFn,
          )
          availableSkills = catalogItems
            .filter((item) => Boolean(item.content))
            .map((item) => catalogItemToDiscoveredSkill(item, parsedTarget.repo))
        }
        if (availableSkills.length === 0) {
          fetchStep.fail(ghRes.reason)
          progress.finish()
          console.error(`${verbLabel}: could not fetch skills from ${parsedTarget.repo} (${ghRes.reason}).`)
          return 1
        }
      }

      // Enrich with catalog metadata (verifiedOrg / quarantine status) when available (best-effort)
      if (availableSkills.length > 0 && !flags.list) {
        fetchStep.update({
          label: "Checking catalog verification",
          detail: shortServerLabel(server),
          completed: 0,
          total: 0,
        })
        const catalogMeta = await fetchCatalogItemsForRepo(
          parsedTarget.repo,
          "skill",
          requestedSkillNames.length === 1 ? requestedSkillNames[0] : undefined,
          catalogBase,
          catalogHeaders,
          fetchFn,
        ).catch(() => [])
        if (catalogMeta.length > 0) {
          const bySlug = new Map(catalogMeta.map((c) => [c.slug.toLowerCase(), c]))
          availableSkills = availableSkills.map((s) => {
            const cat = bySlug.get(s.slug.toLowerCase())
            if (!cat) return s
            return {
              ...s,
              verifiedOrg: cat.verifiedOrg,
              catalogSecurityStatus: cat.securityStatus,
            }
          })
        }
      }
      fetchStep.succeed(
        `${formatCount(availableSkills.length)} skill${availableSkills.length === 1 ? "" : "s"} in ${parsedTarget.repo}`,
        "Fetched repository",
      )
    }

    if (availableSkills.length === 0) {
      progress.finish()
      console.error(`${verbLabel}: no SKILL.md files found in ${targetArg}.`)
      return 1
    }

    // `--list`: list discovered skills without installing
    if (flags.list) {
      progress.finish()
      if (format === "json") {
        process.stdout.write(
          `${JSON.stringify(
            {
              source: parsedTarget.kind === "github" ? parsedTarget.repo : parsedTarget.localPath,
              skills: availableSkills.map((s) => ({
                slug: s.slug,
                name: s.name,
                description: s.description,
                path: s.sourcePath,
              })),
            },
            null,
            2,
          )}\n`,
        )
        return 0
      }
      const sourceLabel = parsedTarget.kind === "github" ? parsedTarget.repo : parsedTarget.localPath
      console.log(`Available skills in ${sourceLabel} (${availableSkills.length}):\n`)
      for (const s of availableSkills) {
        const desc = s.description ? ` — ${s.description.slice(0, 96)}` : ""
        console.log(`  ${s.slug.padEnd(26)}${desc}`)
      }
      console.log(`\nInstall one: \`${verbLabel} ${targetArg} --skill <slug>\``)
      return 0
    }

    // 1. Select which skill(s) to install
    let selectedSkills: DiscoveredSkill[]
    if (flags.all) {
      selectedSkills = [...availableSkills]
    } else if (requestedSkillNames.length > 0) {
      const { matched, missing } = matchRequestedSkills(availableSkills, requestedSkillNames)
      if (missing.length > 0) {
        console.error(
          `${verbLabel}: skill(s) not found in ${targetArg}: ${missing.join(", ")}. Available: ${availableSkills.map((s) => s.slug).join(", ")}.`,
        )
        return 1
      }
      selectedSkills = matched
    } else if (availableSkills.length === 1) {
      selectedSkills = [availableSkills[0]!]
    } else if (isInteractive && promptAdapter) {
      const pickedSlugs = await promptAdapter.multiSelect(
        `Select skills to install from ${targetArg}`,
        availableSkills.map((s) => ({
          value: s.slug,
          label: s.slug,
          ...(s.description ? { hint: s.description.slice(0, 64) } : {}),
        })),
        { allowEmpty: false },
      )
      if (!pickedSlugs || pickedSlugs.length === 0) return 130
      selectedSkills = availableSkills.filter((s) => pickedSlugs.includes(s.slug))
    } else if (flags.yes) {
      selectedSkills = [...availableSkills]
    } else {
      console.error(
        `${verbLabel}: ${targetArg} contains ${availableSkills.length} skills (${availableSkills.map((s) => s.slug).join(", ")}). Pass \`--skill <slug>\`, \`--all\`, or \`--yes\`.`,
      )
      return 2
    }

    if (flags.target && selectedSkills.length > 1) {
      console.error(`${verbLabel}: --target can only be used when installing a single skill.`)
      return 2
    }

    // 2. Ask for installation scope when interactive and neither --global nor --project was specified
    let installGlobal = flags.global
    if (!flags.global && !flags.project && isInteractive && promptAdapter) {
      const chosenScope = await promptAdapter.select(
        "Installation scope",
        [
          { value: "project", label: "Project", hint: "./.agents/skills — committed with this project" },
          { value: "global", label: "Global", hint: "~/.agents/skills — available across all projects" },
        ],
        0,
      )
      if (!chosenScope) return 130
      installGlobal = chosenScope === "global"
    }

    // 3. Determine target harness links
    //    Non-interactive default: canonical `.agents/skills/<slug>` only (plus any explicit `--harness` flags).
    //    Interactive when `--harness` wasn't passed: offer optional symlinks to detected harnesses (default: none/canonical).
    let targetHarnesses: string[] = explicitHarnesses ?? []
    if (explicitHarnesses === null && isInteractive && promptAdapter) {
      const linkableDetected = detectedHarnesses.filter((def) => {
        const harnessRel = installGlobal ? def.globalSkillsRel : def.projectSkillsRel
        return harnessRel !== ".agents/skills"
      })
      if (linkableDetected.length > 0) {
        const pickedHarnesses = await promptAdapter.multiSelect(
          "Also link into detected harnesses (optional — canonical .agents/skills is always installed)",
          linkableDetected.map((h) => ({
            value: h.id,
            label: h.label,
            hint: installGlobal ? `~/${h.globalSkillsRel}` : `./${h.projectSkillsRel}`,
            checked: false,
          })),
          { allowEmpty: true, emptyLabel: "canonical .agents/skills only" },
        )
        if (pickedHarnesses === null) return 130
        targetHarnesses = pickedHarnesses
      }
    }

    // 4. Hydrate sibling files from GitHub (if fetched via API), run 4-layer security scan, write & link
    let hydratedSkills: DiscoveredSkill[]
    if (parsedTarget.kind === "github" && githubBlobs.length > 0) {
      const hydrateStep = progress.start("Downloading skill files", `${selectedSkills.length} skill${selectedSkills.length === 1 ? "" : "s"}`)
      let filesDownloaded = 0
      hydratedSkills = await Promise.all(
        selectedSkills.map((s) =>
          hydrateGitHubSkillFiles(s, githubBlobs, fetchFn, (relPath) => {
            filesDownloaded++
            hydrateStep.update(`${relPath} (${filesDownloaded} file${filesDownloaded === 1 ? "" : "s"})`)
          }),
        ),
      )
      if (filesDownloaded > 0) {
        hydrateStep.succeed(`${filesDownloaded} sibling file${filesDownloaded === 1 ? "" : "s"}`, "Downloaded skill files")
      } else {
        hydrateStep.clear()
      }
    } else {
      hydratedSkills = selectedSkills
    }
    progress.finish()

    const installedResults: Array<{
      readonly slug: string
      readonly source: string
      readonly canonicalPath: string
      readonly filesWritten: number
      readonly links: ReadonlyArray<{ readonly harness: string; readonly mode: string; readonly path: string }>
      readonly lockfilePath: string | null
      readonly securityStatus: SecurityStatus
      readonly warnings: number
    }> = []

    for (const skill of hydratedSkills) {
      const siblingFilesForScan = skill.files.map((f) => ({
        path: f.relPath,
        ...(f.text !== undefined ? { content: f.text } : {}),
      }))
      const sec = scanSkillSecurity(skill.content, {
        fields: { name: skill.name, description: skill.description },
        siblingFiles: siblingFilesForScan,
        verifiedOrg: skill.verifiedOrg,
      })

      if (!sec.ok) {
        console.error(`BLOCKED: 4-layer security scanner rejected ${skill.slug} (${sec.findings.length} finding(s)):`)
        for (const f of sec.findings) console.error(`  - [${f.severity}:${f.code}] ${f.message}`)
        return 1
      }
      if ((sec.status === "quarantine" || skill.catalogSecurityStatus === "quarantine") && !flags.allowQuarantined) {
        const bundledScripts = skill.files.map((f) => f.relPath).filter((p) => /\.(?:sh|bash|zsh|ps1|bat|cmd|py|js|mjs|cjs|ts|rb|pl)$/i.test(p))
        if (isInteractive && promptAdapter) {
          console.warn(`\nSecurity review required for ${skill.slug} (${sec.findings.length} warning(s)):`)
          for (const f of sec.findings) console.warn(`  ! [${f.severity}:${f.code}] ${f.message}`)
          if (bundledScripts.length > 0) {
            console.warn(`  Bundled scripts: ${bundledScripts.slice(0, 6).join(", ")}${bundledScripts.length > 6 ? ` (+${bundledScripts.length - 6} more)` : ""}`)
          }
          const decision = await promptAdapter.select(
            `Install ${skill.slug} despite security warnings?`,
            [
              { value: "cancel", label: "Cancel", hint: "do not install" },
              { value: "allow", label: "Install anyway", hint: "I will review bundled scripts before running" },
            ],
            0,
          )
          if (decision !== "allow") return 130
        } else {
          console.error(
            `QUARANTINED: ${skill.slug} has security warnings requiring review. Inspect with \`${cmdLabel} inspect ${skill.slug} --remote --content\` or re-run with --allow-quarantined.`,
          )
          for (const f of sec.findings) console.error(`  - [${f.severity}:${f.code}] ${f.message}`)
          return 1
        }
      }

      const safeSlug = slugify(skill.slug) || "skill"
      let canonicalDir: string
      let displayPath: string

      if (flags.target?.trim()) {
        const resolvedTarget = path.resolve(cwd, flags.target.trim())
        if (/\.md$/i.test(resolvedTarget)) {
          mkdirSync(path.dirname(resolvedTarget), { recursive: true })
          writeFileSync(resolvedTarget, skill.content, "utf8")
          canonicalDir = path.dirname(resolvedTarget)
          displayPath = flags.target.trim()
          for (const file of skill.files) {
            if (!isSafeRelativePosixPath(file.relPath)) continue
            const fp = path.resolve(canonicalDir, file.relPath)
            if (!fp.startsWith(`${canonicalDir}${path.sep}`)) continue
            mkdirSync(path.dirname(fp), { recursive: true })
            writeFileSync(fp, file.bytes)
          }
          installedResults.push({
            slug: skill.slug,
            source: skill.source,
            canonicalPath: resolvedTarget,
            filesWritten: 1 + skill.files.length,
            links: [],
            lockfilePath: null,
            securityStatus: sec.status,
            warnings: sec.findings.length,
          })
          if (format !== "json") {
            console.log(`Installed skill ${skill.source}#${skill.slug} to ${displayPath} (${1 + skill.files.length} file(s)).`)
          }
          continue
        }
        canonicalDir = resolvedTarget
        displayPath = flags.target.trim()
      } else {
        const baseDir = installGlobal ? homeDir : cwd
        const rel = path.join(".agents", "skills", safeSlug)
        canonicalDir = path.resolve(baseDir, rel)
        displayPath = installGlobal ? `~/${rel}` : rel
      }

      const { writtenFiles } = writeSkillDirectory(canonicalDir, skill)

      const links: Array<{ readonly harness: string; readonly mode: string; readonly path: string }> = []
      for (const harnessId of targetHarnesses) {
        const def = HARNESS_BY_KEY.get(harnessId)
        if (!def) continue
        const baseDir = installGlobal ? homeDir : cwd
        const harnessRel = installGlobal ? def.globalSkillsRel : def.projectSkillsRel
        const harnessSkillDir = path.resolve(baseDir, harnessRel, safeSlug)
        const linkRes = linkOrCopySkillToHarness(canonicalDir, harnessSkillDir, flags.copy)
        if (linkRes.mode !== "canonical") {
          links.push({ harness: def.id, mode: linkRes.mode, path: linkRes.path })
        }
      }

      const lockfilePath = !flags.target
        ? updateSkillLockfile({ cwd, homeDir, global: installGlobal, skill })
        : null

      installedResults.push({
        slug: skill.slug,
        source: skill.source,
        canonicalPath: path.join(canonicalDir, "SKILL.md"),
        filesWritten: writtenFiles,
        links,
        lockfilePath,
        securityStatus: sec.status,
        warnings: sec.findings.length,
      })

      if (format !== "json") {
        const fileNote = writtenFiles > 1 ? ` (${writtenFiles} files)` : ""
        console.log(`Installed skill ${skill.source}#${skill.slug} to ${displayPath}/SKILL.md${fileNote}.`)
        for (const link of links) {
          const dispLink = installGlobal ? `~/${path.relative(homeDir, link.path)}` : path.relative(cwd, link.path)
          console.log(`  └─ ${link.mode === "symlink" ? "linked" : "copied"} ${link.harness} -> ${dispLink}`)
        }
        if (sec.findings.length > 0) {
          console.warn(`Note: ${sec.findings.length} security warning(s) on ${skill.slug}; review before running scripts.`)
        }
      }
    }

    if (format === "json") {
      if (installedResults.length === 1) {
        const first = installedResults[0]!
        process.stdout.write(
          `${JSON.stringify(
            {
              ok: true,
              action: "written",
              kind: "skill",
              scope: installGlobal ? "global" : "project",
              slug: first.slug,
              githubRepo: parsedTarget.kind === "github" ? parsedTarget.repo : null,
              path: first.canonicalPath,
              filesWritten: first.filesWritten,
              links: first.links,
              lockfilePath: first.lockfilePath,
              securityStatus: first.securityStatus,
              installed: installedResults,
            },
            null,
            2,
          )}\n`,
        )
      } else {
        process.stdout.write(
          `${JSON.stringify(
            {
              ok: true,
              scope: installGlobal ? "global" : "project",
              source: targetArg,
              installed: installedResults,
            },
            null,
            2,
          )}\n`,
        )
      }
    }
    return 0
  } finally {
    if (tempCloneDir) {
      rmSync(tempCloneDir, { recursive: true, force: true })
    }
  }
}

async function fetchCatalogItemsForRepo(
  repo: string,
  preferredKind: CatalogItemKind | undefined,
  requestedSlug: string | undefined,
  catalogBase: string,
  catalogHeaders: Record<string, string>,
  fetchFn: typeof fetch,
): Promise<CatalogItem[]> {
  const sp = new URLSearchParams({ repo })
  if (preferredKind) sp.set("kind", preferredKind)
  if (requestedSlug) sp.set("q", requestedSlug)
  const res = await fetchFn(`${catalogBase}?${sp.toString()}`, { headers: catalogHeaders })
  if (!res.ok) return []
  const data = (await res.json()) as { items?: CatalogItem[] }
  return (data.items ?? []).filter(
    (i) =>
      (!preferredKind || i.kind === preferredKind) &&
      (i.githubRepo ?? "").toLowerCase() === repo.toLowerCase(),
  )
}

function catalogItemToDiscoveredSkill(item: CatalogItem, repo?: string): DiscoveredSkill {
  const effectiveRepo = item.githubRepo ?? repo
  return {
    slug: item.slug,
    name: item.name,
    description: item.description ?? "",
    dirName: item.slug,
    sourcePath: item.githubPath ?? `skills/${item.slug}/SKILL.md`,
    content: item.content,
    files: [],
    source: effectiveRepo ?? "community",
    sourceType: effectiveRepo ? "github" : "catalog",
    ...(effectiveRepo ? { githubRepo: effectiveRepo } : {}),
    ...(item.githubRef ? { githubRef: item.githubRef } : {}),
    verifiedOrg: item.verifiedOrg,
    catalogSecurityStatus: item.securityStatus,
  }
}

async function installViaCatalog(
  input: RunInstallCommandInput & {
    readonly verbLabel: string
    readonly parsedTarget: ParsedInstallTarget
    readonly preferredKind: CatalogItemKind | undefined
    readonly requestedSkillNames: ReadonlyArray<string>
    readonly explicitHarnesses: ReadonlyArray<string> | null
    readonly detectedHarnesses: ReadonlyArray<HarnessDefinition>
    readonly isInteractive: boolean
    readonly promptAdapter?: InstallPromptAdapter
  },
): Promise<number> {
  const {
    verbLabel,
    cmdLabel,
    parsedTarget,
    preferredKind,
    requestedSkillNames,
    explicitHarnesses,
    detectedHarnesses,
    isInteractive,
    promptAdapter,
    cwd,
    homeDir,
    server,
    orgSlug,
    catalogBase,
    catalogHeaders,
    format,
    fetchFn,
    flags,
  } = input

  const repo = parsedTarget.kind === "github" ? parsedTarget.repo : null
  const requestedSlug =
    flags.rule?.trim() ||
    flags.agent?.trim() ||
    requestedSkillNames[0]?.trim() ||
    (parsedTarget.kind === "catalog" ? parsedTarget.query : undefined)

  const progress = createProgressTracker({ enabled: format === "text" })
  const lookupLabel = repo ? repo : (parsedTarget.kind === "catalog" ? parsedTarget.query : input.targetArg!)
  const lookupStep = progress.start(
    `Looking up ${lookupLabel}`,
    orgSlug ? `org ${orgSlug} on ${shortServerLabel(server)}` : shortServerLabel(server),
  )

  let matched: CatalogItem | null = null
  try {
    if (!repo) {
      const lookupKey = parsedTarget.kind === "catalog" ? parsedTarget.query : input.targetArg!
      const detailRes = await fetchFn(`${catalogBase}/${encodeURIComponent(lookupKey)}`, { headers: catalogHeaders })
      if (detailRes.ok) {
        const detail = (await detailRes.json()) as { item?: CatalogItem }
        if (detail.item && (!preferredKind || detail.item.kind === preferredKind)) {
          matched = detail.item
        }
      }
      if (!matched) {
        const sp = new URLSearchParams({ q: lookupKey })
        if (preferredKind) sp.set("kind", preferredKind)
        const listRes = await fetchFn(`${catalogBase}?${sp.toString()}`, { headers: catalogHeaders })
        if (listRes.ok) {
          const listData = (await listRes.json()) as { items?: CatalogItem[] }
          const items = listData.items ?? []
          matched =
            items.find(
              (i) =>
                i.slug.toLowerCase() === lookupKey.toLowerCase() &&
                (!preferredKind || i.kind === preferredKind),
            ) ??
            items.find((i) => !preferredKind || i.kind === preferredKind) ??
            null
        }
      }
    } else {
      const sp = new URLSearchParams({ repo })
      if (preferredKind) sp.set("kind", preferredKind)
      if (requestedSlug) sp.set("q", requestedSlug)
      const res = await fetchFn(`${catalogBase}?${sp.toString()}`, { headers: catalogHeaders })
      if (!res.ok) {
        const errData = (await res.json().catch(() => ({}))) as { error?: string }
        lookupStep.fail(errData.error || `HTTP ${res.status}`)
        progress.finish()
        console.error(`${verbLabel}: ${errData.error || `HTTP ${res.status}`}`)
        return 1
      }
      const data = (await res.json()) as { items?: CatalogItem[] }
      const candidates = (data.items ?? []).filter(
        (i) =>
          (!preferredKind || i.kind === preferredKind) &&
          (i.githubRepo ?? "").toLowerCase() === repo.toLowerCase(),
      )
      matched = requestedSlug
        ? candidates.find((i) => i.slug.toLowerCase() === requestedSlug.toLowerCase()) ?? candidates[0] ?? null
        : candidates[0] ?? null
    }
  } catch (error) {
    lookupStep.fail(error instanceof Error ? error.message : String(error))
    progress.finish()
    console.error(
      `${verbLabel}: could not reach ${server} (${error instanceof Error ? error.message : String(error)})`,
    )
    return 1
  }

  if (!matched || !matched.content) {
    lookupStep.fail("not found")
    progress.finish()
    console.error(
      `${verbLabel}: ${preferredKind ?? "item"} ${requestedSlug ? `"${requestedSlug}" ` : ""}not found${repo ? ` in ${repo}` : ""}.`,
    )
    return 1
  }

  lookupStep.succeed(`[${matched.kind}] ${matched.slug}`, "Found in catalog")
  progress.finish()

  // Ask for scope interactively when neither --global nor --project was specified
  let installGlobal = flags.global
  if (!flags.global && !flags.project && isInteractive && promptAdapter) {
    const scopeHintProject =
      matched.kind === "agent"
        ? "./.claude/agents — committed with this project"
        : matched.kind === "rule"
          ? "./AGENTS.md — committed with this project"
          : "./.agents/skills — committed with this project"
    const scopeHintGlobal =
      matched.kind === "agent"
        ? "~/.agents/agents — available across all projects"
        : matched.kind === "rule"
          ? "~/.agents/AGENTS.md — available across all projects"
          : "~/.agents/skills — available across all projects"
    const chosenScope = await promptAdapter.select(
      "Installation scope",
      [
        { value: "project", label: "Project", hint: scopeHintProject },
        { value: "global", label: "Global", hint: scopeHintGlobal },
      ],
      0,
    )
    if (!chosenScope) return 130
    installGlobal = chosenScope === "global"
  }

  // 4-layer client-side security verification before writing to disk
  const sec = scanSkillSecurity(matched.content, {
    fields: { name: matched.name, description: matched.description },
    verifiedOrg: matched.verifiedOrg,
  })
  if (!sec.ok) {
    console.error(`BLOCKED: 4-layer security scanner rejected ${matched.slug} (${sec.findings.length} finding(s)):`)
    for (const f of sec.findings) console.error(`  - [${f.severity}:${f.code}] ${f.message}`)
    return 1
  }
  if ((sec.status === "quarantine" || matched.securityStatus === "quarantine") && !flags.allowQuarantined) {
    console.error(
      `QUARANTINED: ${matched.slug} has security warnings requiring review. Inspect with \`${cmdLabel} inspect ${matched.slug} --remote --content\` or re-run with --allow-quarantined.`,
    )
    for (const f of sec.findings) console.error(`  - [${f.severity}:${f.code}] ${f.message}`)
    return 1
  }

  // For catalog skills, install into canonical `.agents/skills/<slug>` + optional harness symlinks + lockfile
  if (matched.kind === "skill" && !flags.target) {
    let targetHarnesses: string[] = [...(explicitHarnesses ?? [])]
    if (explicitHarnesses === null && isInteractive && promptAdapter) {
      const linkableDetected = detectedHarnesses.filter((def) => {
        const harnessRel = installGlobal ? def.globalSkillsRel : def.projectSkillsRel
        return harnessRel !== ".agents/skills"
      })
      if (linkableDetected.length > 0) {
        const picked = await promptAdapter.multiSelect(
          "Also link into detected harnesses (optional — canonical .agents/skills is always installed)",
          linkableDetected.map((h) => ({
            value: h.id,
            label: h.label,
            hint: installGlobal ? `~/${h.globalSkillsRel}` : `./${h.projectSkillsRel}`,
            checked: false,
          })),
          { allowEmpty: true, emptyLabel: "canonical .agents/skills only" },
        )
        if (picked === null) return 130
        targetHarnesses = picked
      }
    }

    const safeSlug = slugify(matched.slug) || "skill"
    const baseDir = installGlobal ? homeDir : cwd
    const rel = path.join(".agents", "skills", safeSlug)
    const canonicalDir = path.resolve(baseDir, rel)
    const displayPath = installGlobal ? `~/${rel}/SKILL.md` : `${rel}/SKILL.md`
    const skillObj = catalogItemToDiscoveredSkill(matched)
    writeSkillDirectory(canonicalDir, skillObj)

    const links: Array<{ readonly harness: string; readonly mode: string; readonly path: string }> = []
    for (const harnessId of targetHarnesses) {
      const def = HARNESS_BY_KEY.get(harnessId)
      if (!def) continue
      const harnessRel = installGlobal ? def.globalSkillsRel : def.projectSkillsRel
      const linkRes = linkOrCopySkillToHarness(canonicalDir, path.resolve(baseDir, harnessRel, safeSlug), flags.copy)
      if (linkRes.mode !== "canonical") links.push({ harness: def.id, mode: linkRes.mode, path: linkRes.path })
    }
    const lockfilePath = updateSkillLockfile({ cwd, homeDir, global: installGlobal, skill: skillObj })

    if (format === "json") {
      process.stdout.write(
        `${JSON.stringify(
          {
            ok: true,
            action: "written",
            kind: matched.kind,
            scope: installGlobal ? "global" : "project",
            slug: matched.slug,
            githubRepo: matched.githubRepo,
            path: path.join(canonicalDir, "SKILL.md"),
            links,
            lockfilePath,
            securityStatus: sec.status,
          },
          null,
          2,
        )}\n`,
      )
      return 0
    }
    const refLabel = `${matched.githubRepo ?? "community"}#${matched.slug}`
    const orgNote = orgSlug ? ` from org ${orgSlug}` : ""
    console.log(`Installed skill ${refLabel}${orgNote} to ${displayPath}.`)
    for (const link of links) {
      const dispLink = installGlobal ? `~/${path.relative(homeDir, link.path)}` : path.relative(cwd, link.path)
      console.log(`  ↳ ${link.mode === "symlink" ? "linked" : "copied"} ${link.harness} → ${dispLink}`)
    }
    return 0
  }

  const dest = resolveCatalogSingleDestination(matched, {
    cwd,
    homeDir,
    harness: explicitHarnesses?.[0],
    global: installGlobal,
    target: flags.target,
  })
  const action = writeCatalogNonSkillItem(matched, dest)

  if (format === "json") {
    process.stdout.write(
      `${JSON.stringify(
        {
          ok: true,
          action,
          kind: matched.kind,
          scope: installGlobal ? "global" : "project",
          slug: matched.slug,
          githubRepo: matched.githubRepo,
          path: dest.absPath,
          securityStatus: sec.status,
        },
        null,
        2,
      )}\n`,
    )
    return 0
  }

  const refLabel = `${matched.githubRepo ?? "community"}#${matched.slug}`
  const orgNote = orgSlug ? ` from org ${orgSlug}` : ""
  if (matched.kind === "rule" && dest.appendBlock) {
    const verb = action === "updated" ? "Updated" : action === "created" ? "Created" : "Appended"
    console.log(`${verb} rule ${refLabel}${orgNote} in ${dest.displayPath}.`)
  } else {
    console.log(`Installed ${matched.kind} ${refLabel}${orgNote} to ${dest.displayPath}.`)
  }
  if (sec.findings.length > 0) {
    console.warn(`Note: ${sec.findings.length} security warning(s) on ${matched.slug}; review before running scripts.`)
  }
  return 0
}
