import { Database } from "bun:sqlite"
import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { collectAllHarnesses } from "../src/collectors/index"

const tempDirs: string[] = []

function makeTempHome(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "mi-share-test-"))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe("Wave 1 native harness collectors", () => {
  test("collects Claude, Codex, OpenCode, Antigravity, Pi, Copilot, Cursor directly and ignores mi.db", () => {
    const home = makeTempHome()
    const now = Date.now()
    const iso = (offsetMs: number) => new Date(now + offsetMs).toISOString()

    // 1. Claude Code JSONL (two sessions: one standalone, one owned by mi.db to test dedup)
    const claudeDir = path.join(home, ".claude", "projects", "-tmp-demo")
    mkdirSync(claudeDir, { recursive: true })
    const makeClaudeLines = (sessionId: string) =>
      [
        JSON.stringify({
          type: "user",
          sessionId,
          cwd: "/tmp/demo",
          uuid: "u1",
          timestamp: iso(-10_000),
          message: { role: "user", content: "Run bun test and inspect skill" },
        }),
        JSON.stringify({
          type: "assistant",
          sessionId,
          cwd: "/tmp/demo",
          timestamp: iso(-8_000),
          message: {
            id: "msg_1",
            model: "claude-sonnet-4-5",
            usage: { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 4000, cache_creation_input_tokens: 500 },
            content: [
              { type: "tool_use", id: "t1", name: "Bash", input: { command: "bun test" } },
              { type: "tool_use", id: "t2", name: "Read", input: { file_path: "/home/dev/.agents/skills/python-pytest/SKILL.md" } },
            ],
          },
        }),
        JSON.stringify({
          type: "user",
          sessionId,
          cwd: "/tmp/demo",
          timestamp: iso(-7_000),
          message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", is_error: true, content: "Test failed" }] },
        }),
        JSON.stringify({ type: "cost-state", sessionId, totalCostUSD: 0.12 }),
      ].join("\n")

    writeFileSync(path.join(claudeDir, "claude-standalone-123456.jsonl"), makeClaudeLines("claude-standalone-123456"))
    writeFileSync(path.join(claudeDir, "claude-owned-by-mi-999.jsonl"), makeClaudeLines("claude-owned-by-mi-999"))

    // 2. Codex JSONL
    const codexDir = path.join(home, ".codex", "sessions", "2026", "12", "27")
    mkdirSync(codexDir, { recursive: true })
    writeFileSync(
      path.join(codexDir, "rollout-codex-1.jsonl"),
      [
        JSON.stringify({ type: "session_meta", timestamp: iso(-9_000), payload: { id: "codex-1", cwd: "/tmp/demo" } }),
        JSON.stringify({ type: "turn_context", timestamp: iso(-9_000), payload: { model: "gpt-5-codex", cwd: "/tmp/demo" } }),
        JSON.stringify({ type: "event_msg", timestamp: iso(-9_000), payload: { type: "user_message", message: "Fix bug" } }),
        JSON.stringify({
          type: "response_item",
          timestamp: iso(-8_500),
          payload: { type: "function_call", call_id: "c1", name: "exec_command", arguments: JSON.stringify({ cmd: "git status" }) },
        }),
        JSON.stringify({
          type: "token_usage_record",
          timestamp: iso(-8_000),
          payload: { model: "gpt-5-codex", usage: { input_tokens: 2000, cached_input_tokens: 1500, output_tokens: 300, reasoning_output_tokens: 50 } },
        }),
        JSON.stringify({ type: "event_msg", timestamp: iso(-7_500), payload: { type: "task_complete", duration_ms: 1500 } }),
      ].join("\n"),
    )

    // 3. OpenCode v2 SQLite
    const ocDir = path.join(home, ".local", "share", "opencode")
    mkdirSync(ocDir, { recursive: true })
    const ocDb = new Database(path.join(ocDir, "opencode.db"), { create: true })
    ocDb.run(`CREATE TABLE session_v2 (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, title TEXT, agent TEXT, model TEXT, cost REAL, time_created INTEGER, time_updated INTEGER)`)
    ocDb.run(`CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, time_updated INTEGER, data TEXT)`)
    ocDb.run(`CREATE TABLE session_part (message_id TEXT, session_id TEXT, ordinal INTEGER, type TEXT, time_created INTEGER, time_updated INTEGER, data TEXT)`)
    ocDb.query("INSERT INTO session_v2 VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?)").run("oc-1", "/tmp/demo", "OC test", "build", "claude-sonnet-4", 0.05, now - 6000, now - 4000)
    ocDb.query("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)").run("m1", "oc-1", "user", 0, now - 6000, now - 6000, JSON.stringify({ text: "Check files" }))
    ocDb.query("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)").run(
      "m2",
      "oc-1",
      "assistant",
      1,
      now - 5500,
      now - 4000,
      JSON.stringify({ model: { id: "claude-sonnet-4" }, cost: 0.05, tokens: { input: 500, output: 100, cache: { read: 1000, write: 0 }, reasoning: 0 }, time: { created: now - 5500, completed: now - 4000 } }),
    )
    ocDb.query("INSERT INTO session_part VALUES (?, ?, ?, ?, ?, ?, ?)").run(
      "m2",
      "oc-1",
      0,
      "tool",
      now - 5000,
      now - 4500,
      JSON.stringify({ name: "mcp__github__list_prs", state: { status: "completed", input: {} } }),
    )
    ocDb.close()

    // 4. Antigravity transcript.jsonl
    const agyDir = path.join(home, ".gemini", "antigravity-cli", "brain", "agy-conv-1", ".system_generated", "logs")
    mkdirSync(agyDir, { recursive: true })
    writeFileSync(
      path.join(agyDir, "transcript.jsonl"),
      [
        JSON.stringify({ type: "USER_INPUT", content: "Active Workspaces:\n- /tmp/demo\nInspect repo", created_at: iso(-5000) }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          model: "gemini-3-pro",
          input_tokens: 3000,
          output_tokens: 400,
          cache_read_tokens: 2000,
          tool_calls: [{ name: "read_file", args: { Path: "/tmp/demo/README.md" } }],
          created_at: iso(-4000),
          status: "SUCCESS",
        }),
      ].join("\n"),
    )

    // 5. Pi JSONL
    const piDir = path.join(home, ".pi", "agent", "sessions", "--tmp-demo--")
    mkdirSync(piDir, { recursive: true })
    writeFileSync(
      path.join(piDir, "pi-1.jsonl"),
      [
        JSON.stringify({ type: "session", id: "pi-1", cwd: "/tmp/demo", timestamp: iso(-4000) }),
        JSON.stringify({ type: "message", id: "pm1", timestamp: iso(-4000), message: { role: "user", content: "Refactor util", timestamp: now - 4000 } }),
        JSON.stringify({
          type: "message",
          id: "pm2",
          timestamp: iso(-3000),
          message: {
            role: "assistant",
            model: "claude-sonnet-4",
            durationMs: 900,
            usage: { input: 600, output: 150, cacheRead: 200, cacheWrite: 0, reasoning: 0, cost: { total: 0.02 } },
            content: [{ type: "toolCall", id: "pt1", name: "edit", arguments: { path: "/tmp/demo/a.ts" } }],
          },
        }),
      ].join("\n"),
    )

    // 6. Copilot session-state
    const copDir = path.join(home, ".copilot", "session-state", "cop-1")
    mkdirSync(copDir, { recursive: true })
    writeFileSync(path.join(copDir, "workspace.yaml"), `id: cop-1\ncwd: /tmp/demo\ncreated_at: ${iso(-3000)}\nupdated_at: ${iso(-2000)}\n`)
    writeFileSync(
      path.join(copDir, "events.jsonl"),
      [
        JSON.stringify({ type: "user.message", timestamp: iso(-3000), data: { content: "Summarize diff" } }),
        JSON.stringify({ type: "assistant.message", timestamp: iso(-2000), data: { model: "gpt-4.1", usage: { inputTokens: 400, outputTokens: 80 } } }),
      ].join("\n"),
    )

    // 7. Cursor agent-transcripts
    const curDir = path.join(home, ".cursor", "projects", "tmp-demo", "agent-transcripts")
    mkdirSync(curDir, { recursive: true })
    writeFileSync(
      path.join(curDir, "cur-1.jsonl"),
      [
        JSON.stringify({ role: "user", timestamp: iso(-2500), content: "Add test" }),
        JSON.stringify({ role: "assistant", timestamp: iso(-2000), model: "claude-3-7-sonnet", content: [{ type: "tool_use", name: "write", input: { path: "/tmp/demo/test.ts" } }] }),
      ].join("\n"),
    )

    // 8. Mi DB owning `claude-owned-by-mi-999` + undo event
    const miDir = path.join(home, ".local", "share", "mi")
    mkdirSync(miDir, { recursive: true })
    const miDb = new Database(path.join(miDir, "mi.db"), { create: true })
    miDb.run(`CREATE TABLE sessions (id TEXT PRIMARY KEY, directory TEXT, updated INTEGER, data TEXT)`)
    miDb.run(`CREATE TABLE messages (session TEXT, seq INTEGER, id TEXT, data TEXT, PRIMARY KEY (session, seq))`)
    miDb.run(`CREATE TABLE turns (session TEXT, message TEXT, data TEXT, PRIMARY KEY (session, message))`)
    miDb.run(`CREATE TABLE events (time INTEGER, session TEXT, kind TEXT, data TEXT)`)
    miDb.query("INSERT INTO sessions VALUES (?, ?, ?, ?)").run(
      "mi-sess-1",
      "/tmp/demo",
      now - 1000,
      JSON.stringify({
        id: "mi-sess-1",
        directory: "/tmp/demo",
        harness: "claude",
        model: "claude-sonnet-4-5",
        created: now - 10_000,
        updated: now - 1000,
        cost: 0.2,
        natives: [{ harness: "claude", id: "claude-owned-by-mi-999" }],
      }),
    )
    miDb.query("INSERT INTO messages VALUES (?, ?, ?, ?)").run(
      "mi-sess-1",
      0,
      "u1",
      JSON.stringify({ id: "u1", type: "user", text: "Build feature", time: { created: now - 9000 } }),
    )
    miDb.query("INSERT INTO messages VALUES (?, ?, ?, ?)").run(
      "mi-sess-1",
      1,
      "a1",
      JSON.stringify({
        id: "a1",
        type: "assistant",
        model: { providerID: "claude", id: "claude-sonnet-4-5" },
        time: { created: now - 8500, completed: now - 8000 },
        content: [],
      }),
    )
    miDb.query("INSERT INTO events VALUES (?, ?, ?, ?)").run(
      now - 8000,
      "mi-sess-1",
      "turn",
      JSON.stringify({
        kind: "turn",
        time: now - 8000,
        session: "mi-sess-1",
        message: "u1",
        harness: "claude",
        model: "claude-sonnet-4-5",
        started: now - 9000,
        outcome: "succeeded",
        cost: 0.2,
        requests: 1,
        tokens: { input: 2000, output: 300, cacheRead: 1000, cacheWrite: 0, uncachedInput: 1000 },
      }),
    )
    miDb.query("INSERT INTO events VALUES (?, ?, ?, ?)").run(
      now - 7000,
      "mi-sess-1",
      "undo",
      JSON.stringify({ kind: "undo", time: now - 7000, session: "mi-sess-1", harness: "claude", turns: 1 }),
    )
    miDb.close()

    const dataset = collectAllHarnesses({ homeDir: home })
    expect(dataset.hasMiEnrichment).toBe(false)
    expect(dataset.undoEvents).toHaveLength(0)

    const bySource = new Map(dataset.sources.map((s) => [s.source, s]))
    expect(bySource.has("mi")).toBe(false)
    // Both Claude files are collected directly without mi.db claiming either one.
    expect(bySource.get("claude")?.sessions).toBe(2)
    expect(bySource.get("claude")?.skippedDuplicates).toBe(0)
    expect(bySource.get("codex")?.sessions).toBe(1)
    expect(bySource.get("opencode")?.sessions).toBe(1)
    expect(bySource.get("antigravity")?.sessions).toBe(1)
    expect(bySource.get("pi")?.sessions).toBe(1)
    expect(bySource.get("copilot")?.sessions).toBe(1)
    expect(bySource.get("cursor")?.sessions).toBe(1)
    expect(dataset.sessions).toHaveLength(8)
  })

  test("antigravity collector parses GENERIC tool errors, non-zero exit codes, permission denials, and canceled turns", () => {
    const home = makeTempHome()
    const now = Date.now()
    const iso = (offsetMs: number) => new Date(now + offsetMs).toISOString()

    const agyDir = path.join(home, ".gemini", "antigravity-cli", "brain", "agy-err-1", ".system_generated", "logs")
    mkdirSync(agyDir, { recursive: true })
    writeFileSync(
      path.join(agyDir, "transcript.jsonl"),
      [
        JSON.stringify({ type: "USER_INPUT", content: "Active Workspaces:\n- /tmp/demo\nRun checks", created_at: iso(-10_000) }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          model: "gemini-4-neon-high",
          input_tokens: 1000,
          output_tokens: 200,
          cache_read_tokens: 9000,
          tool_calls: [
            { name: "run_command", args: { CommandLine: "bun test" } },
            { name: "edit_file", args: { Path: "/tmp/demo/a.ts" } },
            { name: "run_command", args: { CommandLine: "rm -rf /" } },
          ],
          created_at: iso(-9_000),
          status: "DONE",
        }),
        JSON.stringify({
          type: "GENERIC",
          status: "DONE",
          created_at: iso(-8_500),
          content: `Created At: ${iso(-8_500)}\nCompleted At: ${iso(-8_000)}\nCommand exited with code 1.\n`,
        }),
        JSON.stringify({
          type: "GENERIC",
          status: "ERROR",
          error: "target content not found",
          created_at: iso(-8_000),
          content: "Encountered error in step execution: target content not found",
        }),
        JSON.stringify({
          type: "GENERIC",
          status: "ERROR",
          error: "Permission denied by user",
          created_at: iso(-7_500),
          content: "Permission denied by user",
        }),
        JSON.stringify({ type: "USER_INPUT", content: "Cancel this", created_at: iso(-5_000) }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          model: "gemini-4-neon-high",
          input_tokens: 500,
          output_tokens: 50,
          cache_read_tokens: 9500,
          tool_calls: [{ name: "run_command", args: { CommandLine: "sleep 60" } }],
          created_at: iso(-4_500),
          status: "DONE",
        }),
        JSON.stringify({
          type: "GENERIC",
          status: "CANCELED",
          created_at: iso(-4_000),
          content: `Created At: ${iso(-4_000)}\nCompleted At: ${iso(-3_500)}\nStep was canceled`,
        }),
      ].join("\n"),
    )

    const dataset = collectAllHarnesses({ homeDir: home, sources: ["antigravity"] })
    const session = dataset.sessions[0]!
    expect(session.turns).toHaveLength(2)
    expect(session.turns[0]!.tools.map((t) => ({ name: t.name, status: t.status, errorType: t.errorType }))).toEqual([
      { name: "run_command", status: "error", errorType: "tool" },
      { name: "edit_file", status: "error", errorType: "tool" },
      { name: "run_command", status: "error", errorType: "permission" },
    ])
    expect(session.turns[1]!.outcome).toBe("interrupted")
  })

  test("antigravity collector skips skill/config paths when inferring repo directory and propagates subagent roles", () => {
    const home = makeTempHome()
    const repo = path.join(home, "work", "my-repo")
    mkdirSync(path.join(repo, ".git"), { recursive: true })
    mkdirSync(path.join(repo, "src"), { recursive: true })

    const childConvId = "abf47184-c8b6-4cc3-8b86-a059f7617774"
    const parentDir = path.join(home, ".gemini", "antigravity-cli", "brain", "parent-conv-1", ".system_generated", "logs")
    const childDir = path.join(home, ".gemini", "antigravity-cli", "brain", childConvId, ".system_generated", "logs")
    mkdirSync(parentDir, { recursive: true })
    mkdirSync(childDir, { recursive: true })

    const now = Date.now()
    const iso = (offsetMs: number) => new Date(now + offsetMs).toISOString()

    writeFileSync(
      path.join(parentDir, "transcript.jsonl"),
      [
        JSON.stringify({ type: "USER_INPUT", content: "Fix bug", created_at: iso(-5_000) }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          model: "gemini-4-neon-high",
          input_tokens: 400,
          output_tokens: 100,
          cache_read_tokens: 4000,
          tool_calls: [
            { name: "read_file", args: { Path: path.join(home, ".agents", "skills", "pragmatic-coding", "SKILL.md") } },
            { name: "edit_file", args: { Path: path.join(repo, "src", "index.ts") } },
            { name: "invoke_subagent", args: { TypeName: "\"research\"", Role: "\"Code Auditor\"" } },
          ],
          created_at: iso(-4_000),
          status: "DONE",
        }),
        JSON.stringify({ type: "GENERIC", status: "DONE", created_at: iso(-3_900), content: "skill content" }),
        JSON.stringify({ type: "GENERIC", status: "DONE", created_at: iso(-3_800), content: "edited" }),
        JSON.stringify({
          type: "GENERIC",
          status: "DONE",
          created_at: iso(-3_700),
          content: `Created the following subagent:\n{"conversationId": "${childConvId}"}`,
        }),
      ].join("\n"),
    )

    writeFileSync(
      path.join(childDir, "transcript.jsonl"),
      [
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          source: "SUBAGENT",
          model: "gemini-4-neon-high",
          input_tokens: 300,
          output_tokens: 80,
          cache_read_tokens: 2000,
          created_at: iso(-3_500),
          status: "DONE",
        }),
      ].join("\n"),
    )

    const dataset = collectAllHarnesses({ homeDir: home, sources: ["antigravity"] })
    const parent = dataset.sessions.find((s) => s.nativeId === "parent-conv-1")!
    const child = dataset.sessions.find((s) => s.nativeId === childConvId)!
    expect(parent.directory).toBe(repo)
    expect(child.subagentRole).toBe("research")
  })
})
