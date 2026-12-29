import { describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  buildWeeklyBackfillPayloads,
  collectAllHarnesses,
  type BackfillProgressEvent,
  type CollectProgressEvent,
} from "@mi-share/core"
import {
  createCollectProgressUpdater,
  createProgressTracker,
  formatElapsedMs,
  formatProgressBar,
  shouldEnableProgress,
  type ProgressStream,
} from "../src/progress"

const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]/g
const stripAnsi = (s: string) => s.replace(ANSI_RE, "")

function makeCaptureStream(isTTY = true, columns = 100): { stream: ProgressStream; chunks: string[]; text: () => string } {
  const chunks: string[] = []
  return {
    stream: {
      isTTY,
      columns,
      write(chunk: string) {
        chunks.push(chunk)
        return true
      },
    },
    chunks,
    text: () => chunks.join(""),
  }
}

describe("CLI progress tracker & core progress hooks", () => {
  test("shouldEnableProgress respects TTY, enabled flag, and env overrides", () => {
    expect(shouldEnableProgress({ stream: { isTTY: true, write() {} }, env: {} })).toEqual({
      enabled: true,
      interactive: true,
    })
    expect(shouldEnableProgress({ stream: { isTTY: false, write() {} }, env: {} })).toEqual({
      enabled: false,
      interactive: false,
    })
    expect(shouldEnableProgress({ enabled: false, stream: { isTTY: true, write() {} }, env: {} })).toEqual({
      enabled: false,
      interactive: false,
    })
    expect(
      shouldEnableProgress({ stream: { isTTY: true, write() {} }, env: { MI_SKILLS_NO_PROGRESS: "1" } }),
    ).toEqual({
      enabled: false,
      interactive: false,
    })
    expect(
      shouldEnableProgress({ stream: { isTTY: false, write() {} }, env: { MI_SKILLS_PROGRESS: "plain" } }),
    ).toEqual({
      enabled: true,
      interactive: false,
    })
  })

  test("formats elapsed durations and progress bars deterministically", () => {
    expect(formatElapsedMs(45)).toBe("45ms")
    expect(formatElapsedMs(1420)).toBe("1.4s")
    expect(formatElapsedMs(65_000)).toBe("1m 5s")

    expect(formatProgressBar(5, 10, { width: 10, colorDepth: "none" })).toBe("[=====-----]")
    const colored = formatProgressBar(6, 10, { width: 10, colorDepth: "truecolor" })
    expect(stripAnsi(colored)).toBe("━━━━━━╺───")
  })

  test("renders live spinner frames, bars, and settled checklist lines while restoring cursor", () => {
    const cap = makeCaptureStream(true, 100)
    let clock = 0
    const tracker = createProgressTracker({
      stream: cap.stream,
      env: { COLORTERM: "truecolor" },
      now: () => clock,
      tickMs: 80,
    })

    const step1 = tracker.start("Scanning harnesses")
    clock = 100
    step1.update({ label: "Scanning harnesses [3/7]", detail: "opencode", completed: 150, total: 300 })
    clock = 640
    step1.succeed("3/7 active · 420 sessions, 1,280 turns", "Scanned harnesses")

    const step2 = tracker.start("Uploading rollups", "skills.getmi.dev")
    clock = 1140
    step2.warn("1 week quarantined", "Synced 2 weeks")

    const step3 = tracker.start("Checking server")
    clock = 1340
    step3.fail("HTTP 503")

    tracker.finish()

    const raw = cap.text()
    expect(raw).toContain("\x1b[?25l")
    expect(raw).toContain("\x1b[?25h")

    const plain = stripAnsi(raw)
    expect(plain).toContain("Scanning harnesses [3/7]")
    expect(plain).toContain("150/300")
    expect(plain).toContain("✓ Scanned harnesses · 3/7 active · 420 sessions, 1,280 turns  640ms")
    expect(plain).toContain("! Synced 2 weeks · 1 week quarantined  500ms")
    expect(plain).toContain("✗ Checking server · HTTP 503  200ms")
  })

  test("stays completely silent when disabled (e.g. --json or non-TTY)", () => {
    const cap = makeCaptureStream(false)
    const tracker = createProgressTracker({ stream: cap.stream, env: {} })
    expect(tracker.enabled).toBe(false)
    const step = tracker.start("Scanning harnesses")
    step.update({ detail: "claude", completed: 1, total: 5 })
    step.succeed("done")
    tracker.finish()
    expect(cap.text()).toBe("")
  })

  test("collectAllHarnesses and buildWeeklyBackfillPayloads emit structured progress events", () => {
    const home = mkdtempSync(path.join(os.tmpdir(), "skills-progress-core-"))
    try {
      const claudeProj = path.join(home, ".claude", "projects", "demo")
      mkdirSync(claudeProj, { recursive: true })
      const lines = [
        JSON.stringify({
          type: "user",
          sessionId: "sess-1",
          cwd: "/tmp/demo",
          timestamp: "2026-12-28T09:00:00.000Z",
          message: { role: "user", content: "Run tests" },
        }),
        JSON.stringify({
          type: "assistant",
          sessionId: "sess-1",
          timestamp: "2026-12-28T09:00:05.000Z",
          message: {
            role: "assistant",
            model: "claude-sonnet-4-5",
            usage: { input_tokens: 400, output_tokens: 100 },
            content: [{ type: "text", text: "Passed." }],
          },
        }),
      ]
      writeFileSync(path.join(claudeProj, "s1.jsonl"), `${lines.join("\n")}\n`, "utf8")

      const collectEvents: CollectProgressEvent[] = []
      const cap = makeCaptureStream(true, 100)
      let clock = 0
      const tracker = createProgressTracker({
        stream: cap.stream,
        env: { COLORTERM: "truecolor" },
        now: () => (clock += 90),
      })
      const step = tracker.start("Scanning harnesses")
      const updater = createCollectProgressUpdater(step)

      const dataset = collectAllHarnesses({
        homeDir: home,
        onProgress: (ev) => {
          collectEvents.push(ev)
          updater(ev)
        },
      })
      step.succeed("done")
      tracker.finish()

      expect(collectEvents.some((e) => e.phase === "start" && e.source === "claude" && e.sourceIndex === 1)).toBe(true)
      expect(
        collectEvents.some(
          (e) => e.phase === "item" && e.source === "claude" && e.completed === 1 && e.total === 1,
        ),
      ).toBe(true)
      expect(collectEvents.some((e) => e.phase === "done" && e.source === "claude" && e.sessions === 1)).toBe(true)

      const backfillEvents: BackfillProgressEvent[] = []
      const nowMs = Date.parse("2026-12-28T12:00:00.000Z")
      const entries = buildWeeklyBackfillPayloads(dataset, undefined, {
        mode: "anonymous",
        weeks: 3,
        nowMs,
        checkDiffKept: false,
        onProgress: (ev) => backfillEvents.push(ev),
      })
      expect(entries.length).toBe(1)
      expect(backfillEvents.length).toBe(3)
      expect(backfillEvents.at(-1)).toMatchObject({
        week: "2026-W53",
        completed: 3,
        total: 3,
        activeWeeks: 1,
        turns: 1,
      })
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
})
