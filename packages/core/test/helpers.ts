import type { Stats } from "../src/index"

export const TEST_NOW_MS = Date.UTC(2026, 5, 15, 12, 0, 0)
export const TEST_DAY_MS = 86_400_000

export interface TestStatsOverrides extends Partial<Stats> {
  readonly harnesses?: ReadonlyArray<{ readonly harness: string; readonly turns: number; readonly model?: string }>
  readonly skillUses?: ReadonlyArray<{ readonly name: string; readonly uses: number; readonly steered?: number }>
  readonly subagentRuns?: ReadonlyArray<{ readonly name: string; readonly runs: number }>
}

export function makeTestStats(overrides: TestStatsOverrides = {}): Stats {
  const { harnesses, skillUses, subagentRuns, ...rest } = overrides
  const harnessList = harnesses ?? [{ harness: "claude", turns: 20 }]
  const turns = rest.turns ?? harnessList.reduce((sum, h) => sum + h.turns, 0)

  return {
    since: TEST_NOW_MS - 30 * TEST_DAY_MS,
    until: TEST_NOW_MS,
    hasMiEnrichment: false,
    collectorSources: [],
    sessions: 5,
    turns,
    agentMs: 60_000,
    usage: harnessList.map((h) => ({
      harness: h.harness,
      model: h.model ?? "test-model",
      turns: h.turns,
      input: 1000,
      output: 200,
      cost: 0,
      estimated: false,
    })),
    switches: [],
    tools: { total: 0, errors: 0, totalMs: 0, avgPerTurn: 0, byTool: [], mcpServers: [], topBash: [] },
    skills: {
      total: (skillUses ?? []).reduce((sum, s) => sum + s.uses, 0),
      unique: (skillUses ?? []).length,
      bySkill: (skillUses ?? []).map((s) => ({
        name: s.name,
        uses: s.uses,
        sessions: 1,
        harnesses: ["claude"],
        ...(s.steered !== undefined ? { steered: s.steered } : {}),
      })),
    },
    agents: {
      modes: [],
      subagents: (subagentRuns ?? []).map((a) => ({
        name: a.name,
        runs: a.runs,
        succeeded: a.runs,
        failed: 0,
        turns: a.runs,
        ms: 1000,
        cost: 0,
        harnesses: ["claude"],
      })),
    },
    projects: [],
    activity: {
      activeDays: 3,
      totalDays: 30,
      currentStreakDays: 1,
      longestStreakDays: 1,
      byWeekday: [0, 1, 1, 1, 0, 0, 0],
      byHour: Array.from({ length: 24 }, () => 0),
      recentDays: [],
    },
    efficiency: {
      avgTurnMs: 1000,
      avgToolsPerTurn: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      uncachedInputTokens: 1000,
      reasoningTokens: 0,
      editedFiles: [],
    },
    quality: { steered: 0, turnsPerSession: 4, changedFiles: 0 },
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
    friction: { denied: [], approved: [], failedCommands: [], rereadFiles: [] },
    subagents: { total: 0, crossHarness: 0, targets: [] },
    insights: [],
    ...rest,
  }
}

export async function captureStdout(
  fn: () => Promise<number> | number,
): Promise<{ code: number; stdout: string }> {
  let stdout = ""
  const origWrite = process.stdout.write.bind(process.stdout)
  const origLog = console.log
  process.stdout.write = ((chunk: string | Uint8Array) => {
    stdout += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8")
    return true
  }) as typeof process.stdout.write
  console.log = (...args: unknown[]) => {
    stdout += `${args.map(String).join(" ")}\n`
  }
  try {
    const code = await fn()
    return { code, stdout }
  } finally {
    process.stdout.write = origWrite
    console.log = origLog
  }
}
