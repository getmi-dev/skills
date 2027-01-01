import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import type { CommunityBenchmarksResponse } from "@skills/shared"
import {
  applyImproveProposal,
  buildBenchmarkImproveProposals,
  compareStatsToBenchmarks,
  computeStats,
  discoverLocalSkills,
  emptyTokens,
  estimatePercentileFromDistribution,
  formatBenchmarkComparison,
  type CollectorDataset,
  type Stats,
} from "../src/index"

const tempDirs: string[] = []
function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "skills-bench-"))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

function makeSampleBenchmarks(): CommunityBenchmarksResponse {
  return {
    weeks: 4,
    generatedAt: "2026-12-27T12:00:00.000Z",
    sample: {
      contributors: 18,
      rollups: 64,
      weeksIncluded: ["2026-W49", "2026-W50", "2026-W51", "2026-W52"],
    },
    percentiles: {
      cacheHitRate: { sampleSize: 64, p25: 0.74, p50: 0.91, p75: 0.94, p90: 0.96 },
      diffKeptRate: { sampleSize: 58, p25: 0.82, p50: 0.9, p75: 0.94, p90: 0.97 },
      steeredRate: { sampleSize: 64, p25: 0.04, p50: 0.08, p75: 0.13, p90: 0.19 },
      undoRate: { sampleSize: 40, p25: 0.02, p50: 0.05, p75: 0.09, p90: 0.14 },
      turnsPerWeek: { sampleSize: 64, p25: 90, p50: 180, p75: 290, p90: 420 },
    },
    harnesses: [
      { harness: "claude", contributors: 14, turns: 4200, medianCacheHitRate: 0.91, medianDiffKeptRate: 0.92 },
      { harness: "codex", contributors: 10, turns: 2800, medianCacheHitRate: 0.87, medianDiffKeptRate: 0.9 },
    ],
    models: [
      {
        harness: "claude",
        model: "claude-sonnet-4-5",
        contributors: 12,
        turns: 3500,
        medianCacheHitRate: 0.91,
        medianDiffKeptRate: 0.92,
      },
      {
        harness: "codex",
        model: "gpt-5-codex",
        contributors: 9,
        turns: 2600,
        medianCacheHitRate: 0.88,
        medianDiffKeptRate: 0.91,
      },
    ],
    lowFrictionSkills: [
      {
        id: "cat_pytest_1",
        slug: "python-pytest",
        name: "python-pytest",
        kind: "skill",
        description: "Write crisp Python unit & async tests using pytest fixtures, parametrize, pytest-mock, and pytest-cov.",
        tags: ["python", "pytest", "testing", "fixtures"],
        tokens: ["async", "coverage", "fixtures", "mocker", "parametrize", "pytest", "pytest-cov", "pytest-mock", "python", "testing"],
        githubRepo: "mi-community/agent-skills",
        githubUrl: "https://github.com/mi-community/agent-skills/blob/main/skills/python-pytest/SKILL.md",
        authorHandle: "maya-chen",
        preferredHarness: "claude",
        preferredModel: "claude-sonnet-4-5",
        invocations: 240,
        uniqueUsers: 19,
        steeredRate: 0.04,
        undoRate: 0.02,
        diffKeptRate: 0.93,
      },
      {
        id: "cat_noisy_1",
        slug: "noisy-docker-helper",
        name: "noisy-docker-helper",
        kind: "skill",
        description: "Docker compose deployment helper for local containers",
        tags: ["docker", "compose", "containers"],
        tokens: ["compose", "containers", "deployment", "docker"],
        githubRepo: "someone/noisy-skills",
        githubUrl: "https://github.com/someone/noisy-skills/blob/main/skills/noisy-docker-helper/SKILL.md",
        authorHandle: "someone",
        preferredHarness: null,
        preferredModel: null,
        invocations: 40,
        uniqueUsers: 4,
        steeredRate: 0.45,
        undoRate: 0.3,
        diffKeptRate: 0.7,
      },
    ],
  }
}

function makeSampleStats(repoDir: string): Stats {
  const now = Date.now()
  const dataset: CollectorDataset = {
    sessions: [
      {
        id: "s1",
        source: "claude",
        nativeId: "s1",
        directory: repoDir,
        harness: "claude",
        model: "claude-sonnet-4-5",
        createdAt: now - 3 * 86_400_000,
        updatedAt: now - 3 * 86_400_000 + 60_000,
        turns: Array.from({ length: 10 }, (_, idx) => ({
          id: `t${idx}`,
          sessionId: "s1",
          promptText: idx % 3 === 1 ? "No, actually fix the pytest fixtures properly" : "Implement parser tests",
          startedAt: now - 3 * 86_400_000 + idx * 5000,
          endedAt: now - 3 * 86_400_000 + idx * 5000 + 2000,
          harness: "claude",
          model: "claude-sonnet-4-5",
          agent: "build",
          outcome: "succeeded" as const,
          tools: [],
          editedFiles: [],
          tokens: {
            ...emptyTokens(),
            input: 10_000,
            output: 500,
            cacheRead: 7_400,
            uncachedInput: 2_600,
          },
          costUsd: 0.05,
          costEstimated: false,
          cacheEstimated: false,
        })),
      },
    ],
    lostTurns: [],
    undoEvents: [{ sessionId: "s1", harness: "claude", time: now - 3 * 86_400_000 + 10_000, turns: 1 }],
    undoRecordingSince: now - 7 * 86_400_000,
    sources: [{ source: "claude", sessions: 1, turns: 10, skippedDuplicates: 0 }],
    hasMiEnrichment: true,
  }

  const base = computeStats(dataset, { since: now - 7 * 86_400_000, now, checkDiffKept: false })
  return {
    ...base,
    quality: {
      ...base.quality,
      diffKept: {
        kept: 7,
        checked: 10,
        byModel: [{ harness: "claude", model: "claude-sonnet-4-5", kept: 7, checked: 10 }],
      },
    },
  }
}

describe("core community benchmark comparison", () => {
  test("estimatePercentileFromDistribution interpolates cleanly across distribution anchors", () => {
    const dist = { sampleSize: 50, p25: 0.74, p50: 0.91, p75: 0.94, p90: 0.96 }
    expect(estimatePercentileFromDistribution(0.74, dist)).toBe(25)
    expect(estimatePercentileFromDistribution(0.91, dist)).toBe(50)
    expect(estimatePercentileFromDistribution(0.94, dist)).toBe(75)
    expect(estimatePercentileFromDistribution(0.96, dist)).toBe(90)
    expect(estimatePercentileFromDistribution(0.99, dist)).toBeGreaterThan(90)
    expect(estimatePercentileFromDistribution(0.37, dist)).toBeLessThan(25)
  })

  test("compareStatsToBenchmarks produces structured deltas, model-fit opportunities, and skill upgrade suggestions", () => {
    const home = makeTempDir()
    const skillsDir = path.join(home, ".agents", "skills")
    mkdirSync(path.join(skillsDir, "my-pytest-guide"), { recursive: true })
    mkdirSync(path.join(skillsDir, "local-docker-compose"), { recursive: true })

    writeFileSync(
      path.join(skillsDir, "my-pytest-guide", "SKILL.md"),
      "---\nname: my-pytest-guide\ndescription: Python pytest fixtures, parametrize, and pytest-mock testing guide\ntags: [python, pytest, fixtures]\n---\nUse pytest fixtures and pytest-mock for unit tests.",
    )
    writeFileSync(
      path.join(skillsDir, "local-docker-compose", "SKILL.md"),
      "---\nname: local-docker-compose\ndescription: Docker compose deployment helper for local containers\ntags: [docker, compose]\n---\nManage docker compose containers.",
    )

    const inventory = discoverLocalSkills({ homeDir: home })
    const stats = makeSampleStats(home)
    const benchmarks = makeSampleBenchmarks()

    const comparison = compareStatsToBenchmarks(stats, benchmarks, inventory)

    expect(comparison.cacheHit).not.toBeNull()
    expect(comparison.cacheHit!.localValue).toBe(0.74)
    expect(comparison.cacheHit!.communityMedian).toBe(0.91)
    expect(comparison.cacheHit!.percentileLabel).toBe("P25")
    expect(comparison.cacheHit!.delta).toBe(-0.17)

    expect(comparison.diffKept).not.toBeNull()
    expect(comparison.diffKept!.localValue).toBe(0.7)
    expect(comparison.diffKept!.communityMedian).toBe(0.9)
    expect(comparison.diffKept!.delta).toBe(-0.2)

    expect(comparison.steered).not.toBeNull()
    expect(comparison.undo).not.toBeNull()
    expect(comparison.turnsPerWeek).not.toBeNull()

    // Model-fit opportunities catch both cache hit & diff-kept gaps on claude/claude-sonnet-4-5
    expect(comparison.modelFit.some((m) => m.model === "claude-sonnet-4-5" && m.metric === "cacheHitRate")).toBe(true)
    expect(comparison.modelFit.some((m) => m.model === "claude-sonnet-4-5" && m.metric === "diffKeptRate")).toBe(true)

    // Skill upgrades recommend lower-steering python-pytest, and skip higher-friction noisy-docker-helper
    expect(comparison.skillUpgrades).toHaveLength(1)
    expect(comparison.skillUpgrades[0]!.localSlug).toBe("my-pytest-guide")
    expect(comparison.skillUpgrades[0]!.communitySkill.slug).toBe("python-pytest")
    expect(comparison.skillUpgrades[0]!.sharedTokens).toContain("pytest")

    // Formatter produces clean terminal & Markdown output
    const textOut = formatBenchmarkComparison(comparison, "text")
    expect(textOut).toContain("COMMUNITY BENCHMARKS")
    expect(textOut).toContain("Cache hit rate")
    expect(textOut).toContain("P25")
    expect(textOut).toContain("my-pytest-guide -> python-pytest")
    expect(textOut).toContain("skills skills install mi-community/agent-skills")

    const mdOut = formatBenchmarkComparison(comparison, "md")
    expect(mdOut).toContain("## Community benchmarks")
    expect(mdOut).toContain("| Metric | You | Median | Delta | Rank | P25–P90 |")
    expect(mdOut).toContain("### Skill upgrade hints")

    // Improve proposals generated from comparison can be applied safely to AGENTS.md
    const proposals = buildBenchmarkImproveProposals(comparison, "project")
    expect(proposals.some((p) => p.id === "benchmark-skill-upgrade-python-pytest")).toBe(true)
    expect(proposals.some((p) => p.id === "benchmark-model-fit-claude-claude-sonnet-4-5-cache")).toBe(true)

    const applied = applyImproveProposal(proposals[0]!, home, { homeDir: home })
    expect(applied.action).toBe("created")
    expect(readFileSync(path.join(home, "AGENTS.md"), "utf8")).toContain("python-pytest")
  })

  test("skips recommending a community skill when local skill is already linked to the same repo & slug", () => {
    const home = makeTempDir()
    const skillsDir = path.join(home, ".agents", "skills")
    mkdirSync(path.join(skillsDir, "python-pytest"), { recursive: true })
    writeFileSync(
      path.join(home, ".agents", ".skill-lock.json"),
      JSON.stringify({
        skills: { "python-pytest": { source: "mi-community/agent-skills", skillPath: "skills/python-pytest/SKILL.md" } },
      }),
    )
    writeFileSync(
      path.join(skillsDir, "python-pytest", "SKILL.md"),
      "---\nname: python-pytest\ndescription: Python pytest fixtures, parametrize, and pytest-mock\n---\nUse pytest fixtures.",
    )

    const inventory = discoverLocalSkills({ homeDir: home })
    const comparison = compareStatsToBenchmarks(makeSampleStats(home), makeSampleBenchmarks(), inventory)
    expect(comparison.skillUpgrades).toHaveLength(0)
  })

  test("handles upgraded API responses that omit undoRate without emitting NaN", () => {
    const home = makeTempDir()
    const skillsDir = path.join(home, ".agents", "skills")
    mkdirSync(path.join(skillsDir, "my-pytest-guide"), { recursive: true })
    writeFileSync(
      path.join(skillsDir, "my-pytest-guide", "SKILL.md"),
      "---\nname: my-pytest-guide\ndescription: Python pytest fixtures, parametrize, and pytest-mock testing guide\ntags: [python, pytest, fixtures]\n---\nUse pytest fixtures and pytest-mock for unit tests.",
    )

    const sample = makeSampleBenchmarks()
    const { undoRate: _omitDist, ...percentilesWithoutUndo } = sample.percentiles
    const upgradedBenchmarks: CommunityBenchmarksResponse = {
      ...sample,
      percentiles: percentilesWithoutUndo,
      lowFrictionSkills: sample.lowFrictionSkills.map(({ undoRate: _omitUndo, ...rest }) => rest),
    }

    const inventory = discoverLocalSkills({ homeDir: home })
    const comparison = compareStatsToBenchmarks(makeSampleStats(home), upgradedBenchmarks, inventory)
    expect(comparison.undo).toBeNull()
    expect(comparison.skillUpgrades).toHaveLength(1)

    const textOut = formatBenchmarkComparison(comparison, "text")
    expect(textOut).not.toContain("NaN")
    expect(textOut).toContain("4% steered, 93% diff-kept")

    const proposals = buildBenchmarkImproveProposals(comparison, "project")
    expect(proposals[0]!.evidence.join("\n")).not.toContain("NaN")
    expect(proposals[0]!.summary).not.toContain("NaN")
  })
})
