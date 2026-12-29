// Read-only collector for GitHub Copilot CLI session state (~/.copilot/session-state/*).
// Parses `events.jsonl` when present, and falls back to `workspace.yaml` session metadata otherwise.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import path from "node:path"
import { parseYaml } from "@mi-share/shared"
import {
  emptyTokens,
  extractEditedFilesFromTools,
  type CollectOptions,
  type CollectorOutput,
  type NormalizedSession,
  type NormalizedToolCall,
  type NormalizedTurn,
} from "../model"
import {
  asRecord,
  defaultHomeDir,
  matchesDirectoryFilter,
  parseTimestampMs,
  readJsonLines,
} from "./fs-utils"

export function collectCopilot(options: CollectOptions = {}): CollectorOutput {
  const homeDir = defaultHomeDir(options.homeDir)
  const root = path.join(homeDir, ".copilot", "session-state")
  if (!existsSync(root)) return { source: "copilot", sessions: [] }

  let entries
  try {
    entries = readdirSync(root, { withFileTypes: true })
  } catch {
    return { source: "copilot", sessions: [] }
  }

  const since = options.since ?? 0
  const sessions: NormalizedSession[] = []

  const dirEntries = entries.filter((entry) => entry.isDirectory())
  for (let i = 0; i < dirEntries.length; i++) {
    const entry = dirEntries[i]!
    const dir = path.join(root, entry.name)
    let skip = false
    try {
      if (since > 0 && statSync(dir).mtimeMs < since) {
        const wsPath = path.join(dir, "workspace.yaml")
        if (!existsSync(wsPath) || statSync(wsPath).mtimeMs < since) skip = true
      }
    } catch {
      skip = true
    }

    if (!skip) {
      const session = parseCopilotSessionDir(dir, entry.name, since)
      if (session && matchesDirectoryFilter(session.directory, options.directory, session.project)) {
        sessions.push(session)
      }
    }
    options.onProgress?.({
      phase: "item",
      source: "copilot",
      completed: i + 1,
      total: dirEntries.length,
      sessions: sessions.length,
    })
  }

  return { source: "copilot", sessions }
}

function parseWorkspaceYaml(filePath: string): Record<string, string> {
  if (!existsSync(filePath)) return {}
  try {
    const parsed = parseYaml(readFileSync(filePath, "utf8"))
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {}
    const out: Record<string, string> = {}
    for (const [key, val] of Object.entries(parsed as Record<string, unknown>)) {
      if (val !== null && val !== undefined && typeof val !== "object") {
        out[key] = String(val)
      }
    }
    return out
  } catch {
    return {}
  }
}

function parseCopilotSessionDir(dir: string, folderId: string, since: number): NormalizedSession | undefined {
  const ws = parseWorkspaceYaml(path.join(dir, "workspace.yaml"))
  const nativeId = ws.id || folderId
  const directory = ws.cwd || ""
  const wsCreated = parseTimestampMs(ws.created_at)
  const wsUpdated = parseTimestampMs(ws.updated_at)

  const eventsFile = path.join(dir, "events.jsonl")
  if (existsSync(eventsFile)) {
    const rows = readJsonLines(eventsFile)
    const turns = parseCopilotEvents(nativeId, rows, since)
    if (turns.length > 0) {
      return {
        id: `copilot:${nativeId}`,
        source: "copilot",
        nativeId,
        directory,
        harness: "copilot",
        model: turns.at(-1)?.model ?? "copilot",
        createdAt: wsCreated ?? turns[0]!.startedAt,
        updatedAt: wsUpdated ?? turns.at(-1)!.endedAt,
        turns,
      }
    }
  }

  // Fallback: workspace.yaml exists without events.jsonl (e.g. ACP-mode Copilot sessions)
  const startedAt = wsCreated ?? wsUpdated
  const endedAt = wsUpdated ?? wsCreated
  if (!startedAt || !endedAt || endedAt < since) return undefined
  // Only count sessions with actual activity (non-zero duration or summary count)
  const summaryCount = Number(ws.summary_count ?? "0")
  if (endedAt <= startedAt && summaryCount <= 0) return undefined

  const sessionId = `copilot:${nativeId}`
  return {
    id: sessionId,
    source: "copilot",
    nativeId,
    directory,
    harness: "copilot",
    model: "copilot",
    createdAt: startedAt,
    updatedAt: endedAt,
    turns: [
      {
        sessionId,
        startedAt,
        endedAt,
        harness: "copilot",
        model: "copilot",
        agent: "build",
        outcome: "succeeded",
        tools: [],
        editedFiles: [],
        tokens: emptyTokens(),
        costUsd: 0,
        costEstimated: true,
        cacheEstimated: true,
      },
    ],
  }
}

function parseCopilotEvents(nativeId: string, rows: ReadonlyArray<Record<string, unknown>>, since: number): NormalizedTurn[] {
  const sessionId = `copilot:${nativeId}`
  const turns: NormalizedTurn[] = []
  let activeModel = "copilot"
  let current:
    | {
        promptText?: string
        startedAt: number
        endedAt: number
        model: string
        failed: boolean
        tools: NormalizedToolCall[]
        input: number
        output: number
      }
    | undefined

  const flush = () => {
    if (!current) return
    if (current.startedAt >= since && (current.tools.length > 0 || current.promptText || current.output > 0)) {
      turns.push({
        sessionId,
        ...(current.promptText ? { promptText: current.promptText } : {}),
        startedAt: current.startedAt,
        endedAt: Math.max(current.startedAt, current.endedAt),
        harness: "copilot",
        model: current.model || activeModel,
        agent: "build",
        outcome: current.failed ? "failed" : "succeeded",
        tools: current.tools,
        editedFiles: extractEditedFilesFromTools(current.tools),
        tokens: {
          ...emptyTokens(),
          input: current.input,
          output: current.output,
          uncachedInput: current.input,
        },
        costUsd: 0,
        costEstimated: true,
        cacheEstimated: true,
      })
    }
    current = undefined
  }

  for (const row of rows) {
    const type = typeof row.type === "string" ? row.type : ""
    const data = asRecord(row.data)
    const ts = parseTimestampMs(row.timestamp) ?? Date.now()
    if (typeof data.model === "string" && data.model) activeModel = data.model

    if (type === "user.message" || type === "user_message") {
      flush()
      const text = typeof data.content === "string" ? data.content.trim() : typeof data.message === "string" ? data.message.trim() : ""
      current = {
        ...(text ? { promptText: text } : {}),
        startedAt: ts,
        endedAt: ts,
        model: activeModel,
        failed: false,
        tools: [],
        input: 0,
        output: 0,
      }
    } else if (type.startsWith("tool.") || type === "tool_execution") {
      if (!current) {
        current = { startedAt: ts, endedAt: ts, model: activeModel, failed: false, tools: [], input: 0, output: 0 }
      }
      if (type === "tool.execution_start" || type === "tool_execution") {
        current.tools.push({
          name: typeof data.toolName === "string" ? data.toolName : typeof data.name === "string" ? data.name : "tool",
          input: asRecord(data.arguments ?? data.input),
          status: data.success === false ? "error" : "completed",
          createdAt: ts,
        })
      }
      current.endedAt = Math.max(current.endedAt, ts)
    } else if (type === "assistant.message" || type === "assistant.turn_end") {
      if (!current) {
        current = { startedAt: ts, endedAt: ts, model: activeModel, failed: false, tools: [], input: 0, output: 0 }
      }
      current.endedAt = Math.max(current.endedAt, ts)
      const usage = asRecord(data.usage)
      current.input += typeof usage.inputTokens === "number" ? usage.inputTokens : 0
      current.output += typeof usage.outputTokens === "number" ? usage.outputTokens : 0
    }
  }
  flush()
  return turns
}
