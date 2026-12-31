import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  evaluateJournalImpact,
  extractImpactBaseline,
  formatJournalImpact,
  impactJournalPath,
  MAX_IMPACT_JOURNAL_ENTRIES,
  readImpactJournal,
  recordSetupChange,
} from "../src/index"
import { makeTestStats, TEST_DAY_MS, TEST_NOW_MS } from "./helpers"

const tempDirs: string[] = []
function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "skills-impact-journal-"))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

function statsWithMetrics(opts: {
  turns?: number
  steered?: number
  diffKept?: { kept: number; checked: number }
  cacheHitRate?: number
}) {
  return makeTestStats({
    turns: opts.turns ?? 20,
    efficiency: {
      avgTurnMs: 2000,
      avgToolsPerTurn: 0.5,
      ...(opts.cacheHitRate !== undefined ? { cacheHitRate: opts.cacheHitRate } : {}),
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      uncachedInputTokens: 2000,
      reasoningTokens: 0,
      editedFiles: [],
    },
    quality: {
      steered: opts.steered ?? 0,
      turnsPerSession: 5,
      changedFiles: 2,
      ...(opts.diffKept ? { diffKept: { ...opts.diffKept, byModel: [] } } : {}),
    },
  })
}

describe("impact journal core", () => {
  test("extractImpactBaseline clamps steeredRate to <= 1", () => {
    const baseline = extractImpactBaseline(statsWithMetrics({ turns: 5, steered: 9, cacheHitRate: 0.8 }))
    expect(baseline).toEqual({ turns: 5, steeredRate: 1, cacheHitRate: 0.8 })
  })

  test("recordSetupChange persists improve-log.json and caps entries at 100", () => {
    const home = makeTempDir()
    const stats = statsWithMetrics({ turns: 20, steered: 3, diffKept: { kept: 16, checked: 20 }, cacheHitRate: 0.7 })

    for (let i = 1; i <= 105; i++) {
      recordSetupChange(
        { id: `entry-${i}`, action: "improve_apply", target: "AGENTS.md", summary: `Change ${i}`, stats },
        { homeDir: home, now: TEST_NOW_MS + i * 1000 },
      )
    }

    const entries = readImpactJournal({ homeDir: home })
    expect({
      fileExists: existsSync(impactJournalPath(home)),
      count: entries.length,
      firstId: entries[0]?.id,
      lastId: entries.at(-1)?.id,
      lastBaseline: entries.at(-1)?.baseline,
    }).toEqual({
      fileExists: true,
      count: MAX_IMPACT_JOURNAL_ENTRIES,
      firstId: "entry-6",
      lastId: "entry-105",
      lastBaseline: { turns: 20, diffKeptRate: 0.8, steeredRate: 0.15, cacheHitRate: 0.7 },
    })
  })

  test("evaluateJournalImpact computes deltas for 7..90d entries and ignores <7d and >90d entries", () => {
    const home = makeTempDir()
    const before = statsWithMetrics({ turns: 20, steered: 4, diffKept: { kept: 15, checked: 20 }, cacheHitRate: 0.7 })
    const after = statsWithMetrics({ turns: 20, steered: 1, diffKept: { kept: 18, checked: 20 }, cacheHitRate: 0.85 })

    recordSetupChange(
      { id: "too-new", action: "prune", target: "old-skill", summary: "Pruned", stats: before },
      { homeDir: home, now: TEST_NOW_MS - 3 * TEST_DAY_MS },
    )
    recordSetupChange(
      { id: "eligible-10d", action: "improve_apply", target: "AGENTS.md", summary: "Rule update", stats: before },
      { homeDir: home, now: TEST_NOW_MS - 10 * TEST_DAY_MS },
    )
    recordSetupChange(
      { id: "too-old", action: "remove", target: "legacy", summary: "Removed", stats: before },
      { homeDir: home, now: TEST_NOW_MS - 100 * TEST_DAY_MS },
    )

    const impacts = evaluateJournalImpact(after, { homeDir: home, now: TEST_NOW_MS })
    const formatted = formatJournalImpact(impacts, "text")

    expect({
      ids: impacts.map((i) => i.entry.id),
      deltas: impacts.map((i) => ({
        diffKeptDelta: i.diffKeptDelta,
        steeredDelta: i.steeredDelta,
        cacheHitDelta: i.cacheHitDelta,
      })),
      hasSteeredLine: formatted.includes("steered 20% -> 5% (-15pp)"),
    }).toEqual({
      ids: ["eligible-10d"],
      deltas: [{ diffKeptDelta: 0.15, steeredDelta: -0.15, cacheHitDelta: 0.15 }],
      hasSteeredLine: true,
    })
  })
})
