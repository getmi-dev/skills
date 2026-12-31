import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { captureStdout, makeTestStats, TEST_DAY_MS, TEST_NOW_MS } from "../../core/test/helpers"
import { runAudit, runCli, runPrune, runRemove } from "../src/index"

const tempDirs: string[] = []
function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "skills-audit-cli-"))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

function writeSkill(dir: string, slug: string, ageDays: number): string {
  const skillDir = path.join(dir, slug)
  mkdirSync(skillDir, { recursive: true })
  const file = path.join(skillDir, "SKILL.md")
  writeFileSync(file, `---\nname: ${slug}\ndescription: Skill ${slug}\n---\nInstructions for ${slug}.\n`, "utf8")
  const mtime = new Date(TEST_NOW_MS - ageDays * TEST_DAY_MS)
  utimesSync(file, mtime, mtime)
  return file
}

describe("skills audit / prune / remove CLI", () => {
  test("skills audit --json --offline outputs structured audit report", async () => {
    const home = makeTempDir()
    const cwd = makeTempDir()
    writeSkill(path.join(home, ".agents", "skills"), "old-skill", 45)

    const { code, stdout } = await captureStdout(() =>
      runAudit(["--json", "--offline", "--period", "30d", "--grace", "14d"], cwd, {
        homeDir: home,
        nowMs: TEST_NOW_MS,
        statsOverride: makeTestStats(),
      }),
    )
    const parsed = JSON.parse(stdout) as { drift: unknown; summary: { totalSkills: number; unusedSkills: number } }

    expect({ code, drift: parsed.drift, total: parsed.summary.totalSkills, unused: parsed.summary.unusedSkills }).toEqual({
      code: 0,
      drift: null,
      total: 1,
      unused: 1,
    })
  })

  test("skills prune defaults to dry-run and archives unused skills with --apply", async () => {
    const home = makeTempDir()
    const cwd = makeTempDir()
    const skillFile = writeSkill(path.join(home, ".agents", "skills"), "unused-one", 120)

    const dry = await captureStdout(() =>
      runPrune(["--json"], cwd, { homeDir: home, nowMs: TEST_NOW_MS, statsOverride: makeTestStats() }),
    )
    const existsAfterDry = existsSync(skillFile)
    const applied = await captureStdout(() =>
      runPrune(["--apply", "--json"], cwd, { homeDir: home, nowMs: TEST_NOW_MS, statsOverride: makeTestStats() }),
    )
    const appliedJson = JSON.parse(applied.stdout) as { applied: boolean; items: Array<{ action: string; archivePath?: string }> }

    expect({
      dryCode: dry.code,
      existsAfterDry,
      appliedCode: applied.code,
      action: appliedJson.items[0]?.action,
      removed: !existsSync(skillFile),
      archived: Boolean(appliedJson.items[0]?.archivePath && existsSync(appliedJson.items[0].archivePath)),
    }).toEqual({
      dryCode: 0,
      existsAfterDry: true,
      appliedCode: 0,
      action: "archived",
      removed: true,
      archived: true,
    })
  })

  test("skills remove --project leaves global lockfile untouched and uninstall alias removes project skills", async () => {
    const home = makeTempDir()
    const cwd = makeTempDir()
    const fileA = writeSkill(path.join(cwd, ".agents", "skills"), "alpha-skill", 30)
    const fileB = writeSkill(path.join(cwd, ".agents", "skills"), "beta-skill", 30)
    const globalLock = path.join(home, ".agents", ".skill-lock.json")
    mkdirSync(path.dirname(globalLock), { recursive: true })
    writeFileSync(globalLock, JSON.stringify({ version: 3, skills: { "alpha-skill": { source: "acme/global" } } }))

    const removed = await captureStdout(() =>
      runRemove(["alpha-skill", "--project", "--json"], cwd, { homeDir: home, nowMs: TEST_NOW_MS }),
    )
    const uninstalled = await captureStdout(() =>
      runCli(["uninstall", "beta-skill", "--project", "--delete", "--json"], cwd, { homeDir: home }),
    )

    expect({
      removeCode: removed.code,
      alphaRemoved: !existsSync(fileA),
      globalLockKept: Object.keys((JSON.parse(readFileSync(globalLock, "utf8")) as { skills: Record<string, unknown> }).skills),
      uninstallCode: uninstalled.code,
      betaRemoved: !existsSync(fileB),
    }).toEqual({
      removeCode: 0,
      alphaRemoved: true,
      globalLockKept: ["alpha-skill"],
      uninstallCode: 0,
      betaRemoved: true,
    })
  })

  test("skills prune --project --apply only prunes project artifacts and never touches global skills", async () => {
    const home = makeTempDir()
    const cwd = makeTempDir()
    const globalFile = writeSkill(path.join(home, ".agents", "skills"), "global-keep", 120)
    const projectFile = writeSkill(path.join(cwd, ".agents", "skills"), "project-stale", 120)

    const applied = await captureStdout(() =>
      runPrune(["--project", "--apply", "--json"], cwd, {
        homeDir: home,
        nowMs: TEST_NOW_MS,
        statsOverride: makeTestStats(),
      }),
    )
    const parsed = JSON.parse(applied.stdout) as { items: Array<{ slug: string }> }

    expect({
      code: applied.code,
      prunedSlugs: parsed.items.map((i) => i.slug),
      globalStillExists: existsSync(globalFile),
      projectRemoved: !existsSync(projectFile),
    }).toEqual({
      code: 0,
      prunedSlugs: ["project-stale"],
      globalStillExists: true,
      projectRemoved: true,
    })
  })
})
