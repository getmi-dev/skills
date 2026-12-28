// Read-only collector for Antigravity native brain transcripts
// (~/.gemini/antigravity-cli/brain/<conversationId>/.system_generated/logs/transcript.jsonl).
import path from "node:path"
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
  walkFiles,
} from "./fs-utils"

interface PendingTurn {
  promptText?: string
  startedAt: number
  endedAt: number
  model: string
  failed: boolean
  tools: NormalizedToolCall[]
  input: number
  output: number
  cacheRead: number
}

export function collectAntigravity(options: CollectOptions = {}): CollectorOutput {
  const homeDir = defaultHomeDir(options.homeDir)
  const brainRoot = path.join(homeDir, ".gemini", "antigravity-cli", "brain")
  const files = walkFiles(
    brainRoot,
    (full, name) => name === "transcript.jsonl" && full.includes(`${path.sep}.system_generated${path.sep}logs${path.sep}`),
    {
      maxDepth: 5,
      ...(options.since !== undefined ? { sinceMs: options.since } : {}),
    },
  )

  const sessions: NormalizedSession[] = []
  const since = options.since ?? 0

  for (const file of files) {
    const session = parseAntigravityTranscript(file, since)
    if (!session) continue
    if (!matchesDirectoryFilter(session.directory, options.directory, session.project)) continue
    sessions.push(session)
  }

  return { source: "antigravity", sessions }
}

function parseAntigravityTranscript(filePath: string, since: number): NormalizedSession | undefined {
  const rows = readJsonLines(filePath)
  if (rows.length === 0) return undefined

  // brain/<conversationId>/.system_generated/logs/transcript.jsonl
  const logsDir = path.dirname(filePath)
  const sysGenDir = path.dirname(logsDir)
  const convDir = path.dirname(sysGenDir)
  const nativeId = path.basename(convDir)

  let directory = ""
  let isSubagent = false
  let createdAt = Infinity
  let updatedAt = 0

  const pendingTurns: PendingTurn[] = []
  let current: PendingTurn | undefined

  const pushCurrent = () => {
    if (!current) return
    if (current.tools.length > 0 || current.input > 0 || current.output > 0 || current.model) {
      pendingTurns.push(current)
    }
    current = undefined
  }

  for (const row of rows) {
    const type = row.type
    const ts = parseTimestampMs(row.created_at)
    if (ts !== undefined) {
      if (ts < createdAt) createdAt = ts
      if (ts > updatedAt) updatedAt = ts
    }

    if (row.source === "AGENT" || row.source === "SUBAGENT") {
      isSubagent = true
    }

    if (type === "USER_INPUT") {
      pushCurrent()
      const text = typeof row.content === "string" ? row.content.trim() : ""
      if (!directory) {
        const wsMatch = /Active Workspaces:\s*\n-\s*(\/[^\s\n]+)/.exec(text) ?? /Command Working Directory:\s*(\/[^\s\n]+)/.exec(text)
        if (wsMatch?.[1]) directory = wsMatch[1]
      }
      const startedAt = ts ?? (updatedAt || Date.now())
      current = {
        ...(text ? { promptText: text } : {}),
        startedAt,
        endedAt: startedAt,
        model: "",
        failed: false,
        tools: [],
        input: 0,
        output: 0,
        cacheRead: 0,
      }
      continue
    }

    if (type === "PLANNER_RESPONSE") {
      if (!current) {
        const startedAt = ts ?? (updatedAt || Date.now())
        current = {
          startedAt,
          endedAt: startedAt,
          model: "",
          failed: false,
          tools: [],
          input: 0,
          output: 0,
          cacheRead: 0,
        }
      }
      if (typeof row.model === "string" && row.model) current.model = row.model
      if (ts !== undefined && ts > current.endedAt) current.endedAt = ts
      if (row.status === "ERROR" || row.status === "FAILED") current.failed = true

      current.input += typeof row.input_tokens === "number" ? row.input_tokens : 0
      current.output += typeof row.output_tokens === "number" ? row.output_tokens : 0
      current.cacheRead += typeof row.cache_read_tokens === "number" ? row.cache_read_tokens : 0

      const toolCalls = Array.isArray(row.tool_calls) ? row.tool_calls : []
      for (const rawTc of toolCalls) {
        const tc = asRecord(rawTc)
        const name = typeof tc.name === "string" ? tc.name : "tool"
        const args = asRecord(tc.args)
        const normalizedInput: Record<string, unknown> = { ...args }
        const unquote = (v: string) => v.trim().replace(/^"(.*)"$/, "$1")
        if (typeof args.CommandLine === "string" && typeof normalizedInput.command !== "string") {
          normalizedInput.command = unquote(args.CommandLine)
        }
        if (typeof args.Path === "string" && typeof normalizedInput.path !== "string") {
          const cleanPath = unquote(args.Path)
          normalizedInput.path = cleanPath
          if (!directory && cleanPath.startsWith("/")) {
            directory = inferRepoRootFromPath(cleanPath)
          }
        }
        current.tools.push({
          name,
          input: normalizedInput,
          status: "completed",
          ...(ts !== undefined ? { createdAt: ts } : {}),
        })
      }
    }
  }
  pushCurrent()

  if (pendingTurns.length === 0) return undefined

  const sessionId = `antigravity:${nativeId}`
  const turns: NormalizedTurn[] = []
  for (const t of pendingTurns) {
    if (t.startedAt < since) continue
    const cacheSeparate = t.cacheRead > t.input
    const uncachedInput = cacheSeparate ? t.input : t.input - t.cacheRead
    const totalInput = cacheSeparate ? t.input + t.cacheRead : t.input
    const tokens = {
      ...emptyTokens(),
      input: totalInput,
      output: t.output,
      cacheRead: t.cacheRead,
      uncachedInput,
    }
    turns.push({
      sessionId,
      ...(t.promptText ? { promptText: t.promptText } : {}),
      startedAt: t.startedAt,
      endedAt: Math.max(t.startedAt, t.endedAt),
      harness: "antigravity",
      model: t.model || "antigravity",
      agent: "build",
      outcome: t.failed ? "failed" : "succeeded",
      tools: t.tools,
      editedFiles: extractEditedFilesFromTools(t.tools),
      tokens,
      costUsd: 0,
      costEstimated: true,
      cacheEstimated: false,
    })
  }

  if (turns.length === 0) return undefined
  return {
    id: sessionId,
    source: "antigravity",
    nativeId,
    directory,
    harness: "antigravity",
    model: turns.at(-1)?.model ?? "antigravity",
    ...(isSubagent ? { isSubagent: true, subagentRole: "subagent" } : {}),
    createdAt: Number.isFinite(createdAt) ? createdAt : turns[0]!.startedAt,
    updatedAt: updatedAt || turns.at(-1)!.endedAt,
    turns,
  }
}

function inferRepoRootFromPath(filePath: string): string {
  // Heuristic: collapse /home/u/Projects/Repos/<repo>/... -> /home/u/Projects/Repos/<repo>
  const repoMatch = /^(\/(?:home|Users)\/[^/]+\/[^/]+\/[^/]+\/[^/]+)/.exec(filePath)
  if (repoMatch?.[1]) return repoMatch[1]
  return path.dirname(filePath)
}
