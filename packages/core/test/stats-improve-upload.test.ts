import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { scanIngestPayload, type CommunityBenchmarksResponse, type PeerRecommendation } from "@mi-share/shared"
import {
  analyzeImprove,
  applyImproveProposal,
  auditLocalSetup,
  buildBenchmarkImproveProposals,
  buildInvestigationPrompt,
  buildUploadPayload,
  compareStatsToBenchmarks,
  computeStats,
  deriveContributorHash,
  discoverLocalSkills,
  emptyTokens,
  generateDeviceId,
  type CollectorDataset,
  type NormalizedSession,
} from "../src/index"

const tempDirs: string[] = []
function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "mi-share-core-"))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

function makeSampleDataset(repoDir: string): CollectorDataset {
  const now = Date.now()
  const makeSession = (id: string, offsetMs: number, prompt2?: string): NormalizedSession => ({
    id,
    source: "claude",
    nativeId: id,
    directory: repoDir,
    harness: "claude",
    model: "claude-sonnet-4-5",
    createdAt: now + offsetMs,
    updatedAt: now + offsetMs + 2000,
    turns: [
      {
        id: `${id}-t1`,
        sessionId: id,
        promptText: "Run vitest suite and check api schema",
        startedAt: now + offsetMs,
        endedAt: now + offsetMs + 1000,
        harness: "claude",
        model: "claude-sonnet-4-5",
        agent: "build",
        outcome: "succeeded",
        tools: [
          { name: "bash", input: { command: "vitest run" }, status: "error", errorType: "tool", errorMessage: "command not found" },
          { name: "bash", input: { command: "bun test" }, status: "completed" },
          { name: "read", input: { path: path.join(repoDir, "src/schema.ts") }, status: "completed" },
          { name: "read", input: { path: path.join(repoDir, "src/schema.ts") }, status: "completed" },
          { name: "skill", input: { skill: "python-pytest" }, status: "completed" },
          { name: "mcp__github__list_prs", input: {}, status: "completed" },
        ],
        editedFiles: [],
        tokens: { ...emptyTokens(), input: 5000, output: 400, cacheRead: 4000, uncachedInput: 1000 },
        costUsd: 0.08,
        costEstimated: false,
        cacheEstimated: false,
      },
      ...(prompt2
        ? [
            {
              id: `${id}-t2`,
              sessionId: id,
              promptText: prompt2,
              startedAt: now + offsetMs + 1200,
              endedAt: now + offsetMs + 2000,
              harness: "claude",
              model: "claude-sonnet-4-5",
              agent: "build",
              outcome: "succeeded" as const,
              tools: [],
              editedFiles: [],
              tokens: { ...emptyTokens(), input: 1000, output: 100, uncachedInput: 1000 },
              costUsd: 0.02,
              costEstimated: false,
              cacheEstimated: false,
            },
          ]
        : []),
    ],
  })

  return {
    sessions: [
      makeSession("s1", -30_000, "No, never use npm here, use bun instead"),
      makeSession("s2", -20_000, "Wait, don't edit the lockfile directly"),
      makeSession("s3", -10_000, "Actually, always run bun test before finishing"),
    ],
    lostTurns: [],
    undoEvents: [],
    sources: [{ source: "claude", sessions: 3, turns: 6, skippedDuplicates: 0 }],
    hasMiEnrichment: false,
  }
}

describe("stats, improve, skills, and sanitized upload preview", () => {
  test("computes cross-harness stats, mines improvements, and applies idempotently", async () => {
    const repo = makeTempDir()
    const dataset = makeSampleDataset(repo)

    const stats = computeStats(dataset, { checkDiffKept: false })
    expect(stats.sessions).toBe(3)
    expect(stats.turns).toBe(6)
    expect(stats.skills.bySkill[0]?.name).toBe("python-pytest")
    expect(stats.tools.mcpServers[0]?.server).toBe("github")
    expect(stats.quality.steered).toBe(3)
    expect(stats.efficiency.cacheHitRate).toBeGreaterThan(0.5)

    const report = await analyzeImprove(dataset, {
      baseDir: repo,
      homeDir: repo,
      checkDiffKept: false,
      includePr: true,
      prFetcher: async () => ({
        comments: [
          { prNumber: 1, prTitle: "Add parser", author: "alice", body: "Please add a unit test for empty input", isBot: false },
          { prNumber: 2, prTitle: "Fix parser", author: "bob", body: "Missing test coverage for error case", isBot: false },
          { prNumber: 2, prTitle: "Fix parser", author: "dependabot[bot]", body: "Bump version", isBot: false },
        ],
      }),
    })

    const ids = report.proposals.map((p) => p.id)
    expect(ids).toContain("agents-md-failed-cmd-vitest")
    expect(ids).toContain("agents-md-codebase-map")
    expect(ids).toContain("agents-md-steering-patterns")
    expect(ids).toContain("pr-review-tests-missing")
    expect(report.prCommentsAnalyzed).toBe(2) // bot filtered out

    const first = report.proposals.find((p) => p.id === "agents-md-failed-cmd-vitest")!
    const r1 = applyImproveProposal(first, repo, { homeDir: repo })
    const r2 = applyImproveProposal(first, repo, { homeDir: repo })
    expect(r1.action).toBe("created")
    expect(r2.action).toBe("unchanged")
    expect(readFileSync(path.join(repo, "AGENTS.md"), "utf8")).toContain("bun test")
  })

  test("discovers local skills, lockfile GitHub provenance, overlaps, and produces a clean upload payload", () => {
    const home = makeTempDir()
    const skillsDir = path.join(home, ".agents", "skills")
    mkdirSync(path.join(skillsDir, "python-pytest"), { recursive: true })
    mkdirSync(path.join(skillsDir, "pytest-guide"), { recursive: true })
    writeFileSync(
      path.join(home, ".agents", ".skill-lock.json"),
      JSON.stringify({ skills: { "python-pytest": { source: "acme/agent-skills", skillPath: "skills/python-pytest/SKILL.md" } } }),
    )
    writeFileSync(
      path.join(skillsDir, "python-pytest", "SKILL.md"),
      "---\nname: python-pytest\ndescription: Python pytest fixtures and coverage\n---\nUse pytest fixtures and pytest-mock.",
    )
    writeFileSync(
      path.join(skillsDir, "pytest-guide", "SKILL.md"),
      "---\nname: pytest-guide\ndescription: Python pytest fixtures guide\n---\nUse pytest fixtures and pytest-mock for unit tests.",
    )

    const inventory = discoverLocalSkills({ homeDir: home })
    expect(inventory.skills).toHaveLength(2)
    expect(inventory.bySlug.get("python-pytest")?.githubRepo).toBe("acme/agent-skills")
    expect(inventory.overlaps.length).toBeGreaterThan(0)

    const stats = computeStats(makeSampleDataset(home), { checkDiffKept: false })
    const { payload, scan } = buildUploadPayload(stats, inventory, {
      mode: "attributed",
      hideCost: true,
      leaderboardOptIn: true,
      localSeed: "test-seed-1234567890",
    })

    expect(scan.ok).toBe(true)
    expect(scanIngestPayload(payload).ok).toBe(true)
    expect(payload.usage.every((u) => u.costUsd === undefined)).toBe(true)
    expect(payload.skills[0]?.githubRepo).toBe("acme/agent-skills")
    expect(payload.skills[0]?.contentHash).toMatch(/^[0-9a-f]{64}$/)
    expect(inventory.bySlug.get("pytest-guide")?.normalizedContentHash).toMatch(/^[0-9a-f]{64}$/)
    // Ensure local home path never leaks into payload JSON
    expect(JSON.stringify(payload)).not.toContain(home)

    // Per-device contributor hashes differ across machines even if localSeed were copied
    const devA = generateDeviceId()
    const devB = generateDeviceId()
    expect(devA).toMatch(/^[0-9a-f]{24}$/)
    expect(devA).not.toBe(devB)
    expect(deriveContributorHash("shared-seed-123456", "2026-W52", devA)).not.toBe(
      deriveContributorHash("shared-seed-123456", "2026-W52", devB),
    )

    const withDevice = buildUploadPayload(stats, inventory, {
      mode: "attributed",
      localSeed: "shared-seed-123456",
      deviceId: devA,
      machineLabel: "linux-desktop",
    })
    expect(withDevice.scan.ok).toBe(true)
    expect(withDevice.payload.deviceId).toBe(devA)
    expect(withDevice.payload.machineLabel).toBe("linux-desktop")
  })

  test("counts native permission errors in friction.denied", () => {
    const now = Date.now()
    const dataset: CollectorDataset = {
      sessions: [
        {
          id: "claude:s-perm",
          source: "claude",
          nativeId: "s-perm",
          directory: "/tmp/demo",
          harness: "claude",
          model: "claude-sonnet-4-5",
          createdAt: now - 5_000,
          updatedAt: now - 1_000,
          turns: [
            {
              sessionId: "claude:s-perm",
              startedAt: now - 4_000,
              endedAt: now - 2_000,
              harness: "claude",
              model: "claude-sonnet-4-5",
              agent: "build",
              outcome: "succeeded",
              tools: [
                {
                  name: "Bash",
                  input: { command: "rm -rf /tmp/x" },
                  status: "error",
                  errorType: "permission",
                  errorMessage: "Permission denied",
                },
              ],
              editedFiles: [],
              tokens: { ...emptyTokens(), input: 1000, output: 100, uncachedInput: 1000 },
              costUsd: 0.01,
              costEstimated: false,
              cacheEstimated: false,
            },
          ],
        },
      ],
      lostTurns: [],
      undoEvents: [],
      sources: [{ source: "claude", sessions: 1, turns: 1, skippedDuplicates: 0 }],
      hasMiEnrichment: false,
    }

    const stats = computeStats(dataset, { checkDiffKept: false })
    expect(stats.friction.denied).toEqual([{ key: "rm -rf /tmp/x", count: 1, sessions: 1 }])
  })

  test("upload payload emits cacheInputTokens scoped to cache-reporting sessions so partial-cache models are not diluted", () => {
    const now = Date.now()
    const dataset: CollectorDataset = {
      sessions: [
        {
          id: "antigravity:no-cache",
          source: "antigravity",
          nativeId: "no-cache",
          directory: "/tmp/demo",
          harness: "antigravity",
          model: "gemini-4-neon-high",
          createdAt: now - 10_000,
          updatedAt: now - 8_000,
          turns: [
            {
              sessionId: "antigravity:no-cache",
              startedAt: now - 10_000,
              endedAt: now - 8_000,
              harness: "antigravity",
              model: "gemini-4-neon-high",
              agent: "build",
              outcome: "succeeded",
              tools: [],
              editedFiles: [],
              tokens: { ...emptyTokens(), input: 900_000, output: 1_000, uncachedInput: 900_000 },
              costUsd: 0,
              costEstimated: true,
              cacheEstimated: false,
            },
          ],
        },
        {
          id: "antigravity:with-cache",
          source: "antigravity",
          nativeId: "with-cache",
          directory: "/tmp/demo",
          harness: "antigravity",
          model: "gemini-4-neon-high",
          createdAt: now - 6_000,
          updatedAt: now - 4_000,
          turns: [
            {
              sessionId: "antigravity:with-cache",
              startedAt: now - 6_000,
              endedAt: now - 4_000,
              harness: "antigravity",
              model: "gemini-4-neon-high",
              agent: "build",
              outcome: "succeeded",
              tools: [],
              editedFiles: [],
              tokens: { ...emptyTokens(), input: 100_000, output: 1_000, cacheRead: 95_000, uncachedInput: 5_000 },
              costUsd: 0,
              costEstimated: true,
              cacheEstimated: false,
            },
          ],
        },
      ],
      lostTurns: [],
      undoEvents: [],
      sources: [{ source: "antigravity", sessions: 2, turns: 2, skippedDuplicates: 0 }],
      hasMiEnrichment: false,
    }

    const stats = computeStats(dataset, { checkDiffKept: false })
    const { payload, invariants } = buildUploadPayload(stats, undefined, { mode: "anonymous" })
    expect(invariants.action).toBe("accept")
    expect(payload.usage[0]).toMatchObject({
      inputTokens: 1_000_000,
      cacheReadTokens: 95_000,
      cacheInputTokens: 100_000,
    })
  })

  test("analyzeImprove mines setup hygiene proposals and buildInvestigationPrompt includes audit + peer recommendations", async () => {
    const home = makeTempDir()
    const repo = makeTempDir()
    const now = Date.now()

    // Token-bloated project AGENTS.md (< 300 lines but >= 2500 tokens), dormant skill, and claude-only parity gap
    writeFileSync(
      path.join(repo, "AGENTS.md"),
      Array.from({ length: 80 }, (_, i) => `- Rule ${i + 1}: ${"verbose guidance ".repeat(8)}`).join("\n"),
    )
    const oldSkillDir = path.join(home, ".agents", "skills", "dormant-skill")
    mkdirSync(oldSkillDir, { recursive: true })
    const oldSkillFile = path.join(oldSkillDir, "SKILL.md")
    writeFileSync(oldSkillFile, "---\nname: dormant-skill\ndescription: Old dormant skill\n---\nInstructions.\n")
    const oldDate = new Date(now - 45 * 86_400_000)
    utimesSync(oldSkillFile, oldDate, oldDate)

    const claudeOnlyDir = path.join(home, ".claude", "skills", "claude-only-tool")
    mkdirSync(claudeOnlyDir, { recursive: true })
    writeFileSync(
      path.join(claudeOnlyDir, "SKILL.md"),
      "---\nname: claude-only-tool\ndescription: Claude only helper\n---\nHelper.\n",
    )

    const makeTurn = (harness: string, id: string) => ({
      id,
      sessionId: `s-${harness}`,
      promptText: "Check status",
      startedAt: now - 5_000,
      endedAt: now - 4_000,
      harness,
      model: "default",
      agent: "build",
      outcome: "succeeded" as const,
      tools: [],
      editedFiles: [],
      tokens: { ...emptyTokens(), input: 500, output: 100, uncachedInput: 500 },
      costUsd: 0,
      costEstimated: false,
      cacheEstimated: false,
    })

    const dataset: CollectorDataset = {
      sessions: [
        { id: "s-claude", source: "claude", nativeId: "1", directory: repo, harness: "claude", model: "default", createdAt: now - 5_000, updatedAt: now - 4_000, turns: [makeTurn("claude", "t1")] },
        { id: "s-codex", source: "codex", nativeId: "2", directory: repo, harness: "codex", model: "default", createdAt: now - 5_000, updatedAt: now - 4_000, turns: [makeTurn("codex", "t2")] },
      ],
      lostTurns: [],
      undoEvents: [],
      sources: [],
      hasMiEnrichment: false,
    }

    const report = await analyzeImprove(dataset, { baseDir: repo, homeDir: home, until: now, checkDiffKept: false })
    const audit = auditLocalSetup({ directory: repo, homeDir: home, now, stats: computeStats(dataset, { checkDiffKept: false }) })
    const peerRec: PeerRecommendation = {
      item: {
        id: "cat_1",
        slug: "python-pytest",
        name: "python-pytest",
        kind: "skill",
        description: "Pytest best practices",
        githubRepo: "acme/skills",
        githubUrl: null,
        authorHandle: "alice",
        invocations: 120,
        uniqueUsers: 12,
        steeredRate: 0.03,
        diffKeptRate: 0.94,
        stars: 20,
        qualityScore: 90,
        telemetryConfidence: "verified",
      },
      score: 0.9,
      reasonKind: "peer_pattern",
      reason: "Adopted by 12 peers.",
      matchingPeers: 12,
      matchedSignals: ["claude"],
    }
    const prompt = buildInvestigationPrompt(report, { scope: "project", directory: repo, audit, recommendations: [peerRec] })
    const ids = report.proposals.map((p) => p.id)
    const hygieneAllAdvisory = report.proposals
      .filter((p) => p.id.startsWith("hygiene-"))
      .every((p) => p.autoApply === false)

    expect({
      hasBloatedRule: ids.some((id) => id.startsWith("hygiene-bloated-rule-")),
      hasParityGap: ids.includes("hygiene-harness-parity"),
      hasDormantHint: ids.includes("hygiene-prune-dormant"),
      hygieneAllAdvisory,
      promptHasAudit: prompt.includes("## Local setup audit summary"),
      promptHasRec: prompt.includes("python-pytest"),
    }).toEqual({
      hasBloatedRule: true,
      hasParityGap: true,
      hasDormantHint: true,
      hygieneAllAdvisory: true,
      promptHasAudit: true,
      promptHasRec: true,
    })
  })

  test("buildBenchmarkImproveProposals targets local skill file as advisory with skills diff hint", () => {
    const home = makeTempDir()
    const skillDir = path.join(home, ".agents", "skills", "my-pytest")
    mkdirSync(skillDir, { recursive: true })
    const skillFile = path.join(skillDir, "SKILL.md")
    writeFileSync(
      skillFile,
      "---\nname: my-pytest\ndescription: Python pytest fixtures and pytest-mock guide\ntags: [python, pytest, fixtures]\n---\nOriginal local pytest rules.\n",
    )

    const inventory = discoverLocalSkills({ homeDir: home })
    const stats = computeStats(makeSampleDataset(home), { checkDiffKept: false })
    const benchmarks: CommunityBenchmarksResponse = {
      weeks: 4,
      generatedAt: new Date().toISOString(),
      sample: { contributors: 10, rollups: 20, weeksIncluded: ["2026-W52"] },
      percentiles: { cacheHitRate: null, diffKeptRate: null, steeredRate: null, undoRate: null, turnsPerWeek: null },
      harnesses: [],
      models: [],
      lowFrictionSkills: [
        {
          id: "cat_pytest",
          slug: "python-pytest",
          name: "python-pytest",
          kind: "skill",
          description: "Python pytest fixtures and pytest-mock testing guide",
          tags: ["python", "pytest", "fixtures"],
          tokens: ["fixtures", "pytest", "pytest-mock", "python", "testing"],
          githubRepo: "acme/agent-skills",
          githubUrl: "https://github.com/acme/agent-skills",
          authorHandle: "alice",
          preferredHarness: "claude",
          preferredModel: null,
          invocations: 200,
          uniqueUsers: 15,
          steeredRate: 0.04,
          undoRate: 0.01,
          diffKeptRate: 0.94,
        },
      ],
    }

    const comparison = compareStatsToBenchmarks(stats, benchmarks, inventory)
    const [proposal] = buildBenchmarkImproveProposals(comparison, "project", { inventory, baseDir: home, homeDir: home })

    expect({
      targetPath: proposal?.targetPath,
      autoApply: proposal?.autoApply,
      actionHint: proposal?.actionHint,
      hasDiffCmd: proposal?.content.includes("skills diff my-pytest python-pytest"),
    }).toEqual({
      targetPath: ".agents/skills/my-pytest/SKILL.md",
      autoApply: false,
      actionHint: "skills diff my-pytest python-pytest",
      hasDiffCmd: true,
    })
  })
})
