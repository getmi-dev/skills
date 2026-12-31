import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import type { Stats } from "@mi-share/core"
import { scanIngestPayload } from "@mi-share/shared"
import { loadConfig, saveConfig } from "../src/config"
import { buildCompareSnapshotRequest, runTry } from "../src/try"

const tempDirs: string[] = []
afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

const EMPTY_INVENTORY = {
  skills: [],
  agents: [],
  rules: [],
  mcpServers: [],
  bySlug: new Map(),
  agentsBySlug: new Map(),
  rulesBySlug: new Map(),
  overlaps: [],
  agentOverlaps: [],
  ruleOverlaps: [],
}

function makeSampleStats(): Stats {
  const now = Date.now()
  return {
    since: now - 28 * 86_400_000,
    until: now,
    hasMiEnrichment: false,
    collectorSources: [],
    sessions: 18,
    turns: 140,
    agentMs: 7_200_000,
    usage: [
      {
        harness: "claude",
        model: "claude-sonnet-4-5",
        turns: 100,
        input: 500_000,
        output: 40_000,
        cost: 4.5,
        estimated: false,
        cacheHitRate: 0.62,
      },
      {
        harness: "codex",
        model: "gpt-5-codex",
        turns: 40,
        input: 150_000,
        output: 12_000,
        cost: 0,
        estimated: false,
        cacheHitRate: 0.48,
      },
    ],
    switches: [],
    tools: {
      total: 220,
      errors: 12,
      totalMs: 45_000,
      avgPerTurn: 1.5,
      byTool: [
        { name: "bash", calls: 120, errors: 9, ms: 30_000, timed: 120, sessions: 16 },
        { name: "edit", calls: 100, errors: 3, ms: 15_000, timed: 100, sessions: 15 },
      ],
      mcpServers: [{ server: "github", calls: 24, errors: 1, ms: 5_000, tools: 4, sessions: 8 }],
      topBash: [{ prefix: "bun test", calls: 30, errors: 6, sessions: 10 }],
    },
    skills: {
      total: 12,
      unique: 1,
      bySkill: [{ name: "python-pytest", uses: 12, sessions: 6, harnesses: ["claude"], steered: 2, undone: 1 }],
    },
    agents: { modes: [], subagents: [] },
    projects: [],
    activity: {
      activeDays: 12,
      totalDays: 28,
      currentStreakDays: 4,
      longestStreakDays: 6,
      byWeekday: [0, 20, 25, 25, 30, 25, 15],
      byHour: Array.from({ length: 24 }, () => 5),
      recentDays: [],
    },
    efficiency: {
      avgTurnMs: 50_000,
      avgToolsPerTurn: 1.5,
      cacheHitRate: 0.58,
      cacheReadTokens: 300_000,
      cacheWriteTokens: 50_000,
      uncachedInputTokens: 200_000,
      cacheByModel: [
        {
          harness: "claude",
          model: "claude-sonnet-4-5",
          turns: 100,
          hitRate: 0.62,
          readTokens: 240_000,
          writeTokens: 40_000,
          uncachedTokens: 140_000,
          estimated: false,
        },
      ],
      reasoningTokens: 0,
      editedFiles: [],
    },
    quality: {
      undone: 5,
      undoBase: 140,
      steered: 18,
      turnsPerSession: 7.8,
      changedFiles: 40,
      diffKept: {
        kept: 78,
        checked: 96,
        byModel: [{ harness: "claude", model: "claude-sonnet-4-5", kept: 58, checked: 70 }],
      },
    },
    time: {
      prompts: 0,
      promptWaitMs: 0,
      promptsTimed: 0,
      questions: 0,
      questionWaitMs: 0,
      interrupted: { turns: 0, ms: 0 },
      failed: { turns: 0, ms: 0 },
      looping: 0,
    },
    friction: {
      denied: [],
      approved: [],
      failedCommands: [{ key: "bun test /Users/alice/secret-repo/foo.test.ts --token=secret", count: 6, sessions: 4 }],
      rereadFiles: [],
    },
    subagents: { total: 0, crossHarness: 0, targets: [] },
    insights: [],
  }
}

describe("skills try command", () => {
  test("sanitizes failed commands, populates peer recommendation signals, and passes strict privacy scan", () => {
    const req = buildCompareSnapshotRequest(makeSampleStats(), undefined, 4)
    expect({
      turns: req.summary.turns,
      topHarness: req.summary.harnesses[0]?.harness,
      failedCmd: req.summary.topFailedCommands[0]?.key,
      compareBash: req.compareInput.topBashPrefixes,
      compareMcp: req.compareInput.mcpServers,
      compareFailed: req.compareInput.failedCommands,
      scanOk: scanIngestPayload(req).ok,
    }).toEqual({
      turns: 140,
      topHarness: "claude",
      failedCmd: "bun test",
      compareBash: ["bun test"],
      compareMcp: ["github"],
      compareFailed: ["bun test"],
      scanOk: true,
    })
  })

  test("posts snapshot to server and opens comparison URL", async () => {
    let postedUrl = ""
    let openedUrl = ""
    const fetchMock: typeof fetch = (async (input, init) => {
      postedUrl = String(input)
      expect(init?.method).toBe("POST")
      return new Response(
        JSON.stringify({
          ok: true,
          id: "abc123def456",
          url: "https://skills.getmi.dev/compare/abc123def456",
          handle: null,
          weeks: 4,
          createdAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
          summary: {},
          comparison: { weeks: 4, sample: { contributors: 12, rollups: 40, weeksIncluded: [] }, metrics: [], modelFit: [], skillUpgrades: [] },
          insights: [
            {
              id: "strength_diffKeptRate",
              category: "strength",
              tone: "success",
              title: "Code kept outperforms the community median",
              detail: "81% vs 72% median",
            },
          ],
        }),
        { status: 201, headers: { "content-type": "application/json" } },
      )
    }) as typeof fetch

    const code = await runTry(["--server", "https://skills.getmi.dev"], process.cwd(), {
      fetchFn: fetchMock,
      statsOverride: makeSampleStats(),
      inventoryOverride: EMPTY_INVENTORY,
      openUrlFn: (url) => {
        openedUrl = url
      },
    })

    expect(code).toBe(0)
    expect(postedUrl).toBe("https://skills.getmi.dev/api/v1/compare/snapshots")
    expect(openedUrl).toBe("https://skills.getmi.dev/compare/abc123def456")
  })

  test("hints at reset-server when failing to reach a non-default configured server", async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), "skills-try-test-"))
    tempDirs.push(home)
    const cfg = loadConfig(home)
    saveConfig({ ...cfg, server: "http://127.0.0.1:8799" }, home)

    const errors: string[] = []
    const origError = console.error
    console.error = (...args: unknown[]) => {
      errors.push(args.map(String).join(" "))
    }
    try {
      const code = await runTry([], process.cwd(), {
        homeDir: home,
        fetchFn: (async () => {
          throw new Error("ECONNREFUSED")
        }) as unknown as typeof fetch,
        statsOverride: makeSampleStats(),
        inventoryOverride: EMPTY_INVENTORY,
      })
      expect(code).toBe(1)
    } finally {
      console.error = origError
    }

    const combined = errors.join("\n")
    expect(combined).toContain("Could not reach Skills at http://127.0.0.1:8799: ECONNREFUSED")
    expect(combined).toContain("skills config reset-server")
  })
})
