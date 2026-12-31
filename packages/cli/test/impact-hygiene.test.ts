import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { readImpactJournal } from "@mi-share/core"
import { captureStdout, makeTestStats, TEST_DAY_MS, TEST_NOW_MS } from "../../core/test/helpers"
import { runAuto } from "../src/auto"
import { loadConfig } from "../src/config"
import { runImprove } from "../src/improve"

const tempDirs: string[] = []
function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "skills-impact-cli-"))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

function writeSkill(dir: string, slug: string, ageDays: number, nowMs: number): string {
  const skillDir = path.join(dir, slug)
  mkdirSync(skillDir, { recursive: true })
  const file = path.join(skillDir, "SKILL.md")
  writeFileSync(file, `---\nname: ${slug}\ndescription: Skill ${slug}\n---\nInstructions for ${slug}.\n`, "utf8")
  const mtime = new Date(nowMs - ageDays * TEST_DAY_MS)
  utimesSync(file, mtime, mtime)
  return file
}

function writeClaudeSession(
  homeDir: string,
  cwd: string,
  sessionId: string,
  timestampMs: number,
  turns: ReadonlyArray<{ prompt: string; input: number; cacheRead: number; bashErr?: string }>,
): void {
  const claudeDir = path.join(homeDir, ".claude", "projects", "-tmp-impact")
  mkdirSync(claudeDir, { recursive: true })
  const lines: string[] = []
  turns.forEach((turn, idx) => {
    const startIso = new Date(timestampMs + idx * 10_000).toISOString()
    const endIso = new Date(timestampMs + idx * 10_000 + 2_000).toISOString()
    const toolUseId = `${sessionId}-tool-${idx}`
    lines.push(
      JSON.stringify({
        type: "user",
        sessionId,
        cwd,
        uuid: `${sessionId}-u${idx}`,
        timestamp: startIso,
        message: { role: "user", content: turn.prompt },
      }),
      JSON.stringify({
        type: "assistant",
        sessionId,
        cwd,
        timestamp: endIso,
        message: {
          id: `${sessionId}-m${idx}`,
          model: "claude-sonnet-4-5",
          usage: {
            input_tokens: turn.input,
            output_tokens: 100,
            cache_read_input_tokens: turn.cacheRead,
            cache_creation_input_tokens: 0,
          },
          content: turn.bashErr
            ? [{ type: "tool_use", id: toolUseId, name: "Bash", input: { command: turn.bashErr } }]
            : [{ type: "text", text: "Done." }],
        },
      }),
    )
    if (turn.bashErr) {
      lines.push(
        JSON.stringify({
          type: "user",
          sessionId,
          cwd,
          uuid: `${sessionId}-tr${idx}`,
          timestamp: new Date(timestampMs + idx * 10_000 + 3_000).toISOString(),
          message: {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: toolUseId, is_error: true, content: "command not found" }],
          },
        }),
      )
    }
  })
  writeFileSync(path.join(claudeDir, `${sessionId}.jsonl`), `${lines.join("\n")}\n`, "utf8")
}

describe("impact journal and hygiene nudges CLI", () => {
  test("skills improve --apply all batches changes into 1 journal entry and reports measured impact after >=7 days", async () => {
    const home = makeTempDir()
    const cwd = makeTempDir()
    const t0 = TEST_NOW_MS - 10 * TEST_DAY_MS

    // Trigger 2 auto-applicable proposals: failed command (`vitest`) + steering corrections
    writeClaudeSession(home, cwd, "s-before-1", t0 - 30_000, [
      { prompt: "Run tests", input: 500, cacheRead: 500, bashErr: "vitest run" },
      { prompt: "No, never use npm here, use bun instead", input: 500, cacheRead: 500, bashErr: "vitest run" },
    ])
    writeClaudeSession(home, cwd, "s-before-2", t0 - 20_000, [
      { prompt: "Check build", input: 500, cacheRead: 500, bashErr: "vitest run" },
      { prompt: "Wait, don't edit the lockfile directly", input: 500, cacheRead: 500 },
      { prompt: "Actually, always run bun test before finishing", input: 500, cacheRead: 500 },
    ])

    const applyRes = await captureStdout(() =>
      runImprove(["--apply", "all", "--format", "json"], cwd, { homeDir: home, nowMs: t0 }),
    )
    const appliedJson = JSON.parse(applyRes.stdout) as { applied: Array<{ id: string }> }
    const journal = readImpactJournal({ homeDir: home })

    writeClaudeSession(home, cwd, "s-after-1", TEST_NOW_MS - 3_600_000, [
      { prompt: "Add endpoint validation", input: 200, cacheRead: 800 },
      { prompt: "Run tests", input: 200, cacheRead: 800 },
    ])

    const reportRes = await captureStdout(() =>
      runImprove(["--period", "7d", "--format", "text"], cwd, { homeDir: home, nowMs: TEST_NOW_MS }),
    )

    expect({
      applyCode: applyRes.code,
      appliedCount: appliedJson.applied.length,
      journalEntries: journal.length,
      journalAction: journal[0]?.action,
      reportCode: reportRes.code,
      hasImpactHeading: reportRes.stdout.includes("Measured impact of recent setup changes"),
      hasSteeredImprovement: reportRes.stdout.includes("steered 60% -> 0% (-60pp)"),
    }).toEqual({
      applyCode: 0,
      appliedCount: 2,
      journalEntries: 1,
      journalAction: "improve_apply",
      reportCode: 0,
      hasImpactHeading: true,
      hasSteeredImprovement: true,
    })
  })

  test("skills auto run --hygiene --json does not burn 7d cooldown when terminal output is suppressed", async () => {
    const home = makeTempDir()
    const cwd = makeTempDir()
    const skillsDir = path.join(home, ".agents", "skills")
    const skillFiles = [
      writeSkill(skillsDir, "unused-a", 45, TEST_NOW_MS),
      writeSkill(skillsDir, "unused-b", 45, TEST_NOW_MS),
      writeSkill(skillsDir, "unused-c", 45, TEST_NOW_MS),
    ]
    const beforeContents = skillFiles.map((f) => readFileSync(f, "utf8"))
    const offlineFetch = async (): Promise<Response> => {
      throw new Error("offline")
    }

    // --json suppresses terminal/osc9 channels -> must NOT burn cooldown
    let jsonOut = ""
    const jsonCode = await runAuto(["run", "--hygiene", "--json"], {
      homeDir: home,
      cwd,
      now: () => new Date(TEST_NOW_MS),
      stats: makeTestStats({ turns: 10 }),
      fetchFn: offlineFetch,
      writeStdout: (c) => {
        jsonOut += c
      },
    })
    const jsonCycle = JSON.parse(jsonOut) as { hygiene: { nudged: boolean; message?: string } }
    const tsAfterJson = loadConfig(home).autoSync?.lastHygieneNudgeAt

    // Normal run delivers terminal nudge and sets 7d cooldown
    let firstOut = ""
    const firstCode = await runAuto(["run", "--hygiene"], {
      homeDir: home,
      cwd,
      now: () => new Date(TEST_NOW_MS + 1_000),
      stats: makeTestStats({ turns: 10 }),
      fetchFn: offlineFetch,
      writeStdout: (c) => {
        firstOut += c
      },
    })
    const tsAfterDelivery = loadConfig(home).autoSync?.lastHygieneNudgeAt

    // Second run 2d later is suppressed by cooldown; 8d later fires again
    let suppressedOut = ""
    await runAuto(["run", "--hygiene"], {
      homeDir: home,
      cwd,
      now: () => new Date(TEST_NOW_MS + 2 * TEST_DAY_MS),
      stats: makeTestStats({ turns: 10 }),
      fetchFn: offlineFetch,
      writeStdout: (c) => {
        suppressedOut += c
      },
    })

    expect({
      codes: [jsonCode, firstCode],
      jsonNudged: jsonCycle.hygiene.nudged,
      tsAfterJson,
      delivered: firstOut.includes("Setup check: 3 unused skills"),
      tsAfterDeliverySet: Boolean(tsAfterDelivery),
      suppressed: suppressedOut === "",
      filesUnchanged: JSON.stringify(skillFiles.map((f) => readFileSync(f, "utf8"))) === JSON.stringify(beforeContents),
    }).toEqual({
      codes: [0, 0],
      jsonNudged: false,
      tsAfterJson: undefined,
      delivered: true,
      tsAfterDeliverySet: true,
      suppressed: true,
      filesUnchanged: true,
    })
  })

  test("skills auto on supports --hygiene and --no-hygiene toggles", async () => {
    const home = makeTempDir()
    const opts = {
      homeDir: home,
      platform: "linux" as NodeJS.Platform,
      whichFn: () => null,
      writeStdout: () => {},
      writeStderr: () => {},
    }

    const onCode = await runAuto(["on", "--hygiene"], opts)
    const enabledVal = loadConfig(home).autoSync?.hygieneNudges
    const offCode = await runAuto(["on", "--no-hygiene"], opts)
    const disabledVal = loadConfig(home).autoSync?.hygieneNudges

    expect({ onCode, enabledVal, offCode, disabledVal }).toEqual({
      onCode: 0,
      enabledVal: true,
      offCode: 0,
      disabledVal: false,
    })
  })
})
