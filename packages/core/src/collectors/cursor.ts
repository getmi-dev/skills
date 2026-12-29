// Read-only collector for Cursor Agent CLI transcripts (~/.cursor/projects/*/agent-transcripts/*.jsonl).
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
  extractTextContent,
  matchesDirectoryFilter,
  parseTimestampMs,
  readJsonLines,
  walkFiles,
} from "./fs-utils"

export function collectCursor(options: CollectOptions = {}): CollectorOutput {
  const homeDir = defaultHomeDir(options.homeDir)
  const projectsRoot = path.join(homeDir, ".cursor", "projects")
  const files = walkFiles(
    projectsRoot,
    (full, name) => name.endsWith(".jsonl") && full.includes("agent-transcripts"),
    {
      maxDepth: 5,
      ...(options.since !== undefined ? { sinceMs: options.since } : {}),
    },
  )

  const since = options.since ?? 0
  const sessions: NormalizedSession[] = []

  for (let i = 0; i < files.length; i++) {
    const file = files[i]!
    const session = parseCursorTranscript(file, since)
    if (session && matchesDirectoryFilter(session.directory, options.directory, session.project)) {
      sessions.push(session)
    }
    options.onProgress?.({
      phase: "item",
      source: "cursor",
      completed: i + 1,
      total: files.length,
      sessions: sessions.length,
    })
  }

  return { source: "cursor", sessions }
}

function parseCursorTranscript(filePath: string, since: number): NormalizedSession | undefined {
  const rows = readJsonLines(filePath)
  if (rows.length === 0) return undefined

  const nativeId = path.basename(filePath, ".jsonl")
  // ~/.cursor/projects/<encoded-dir>/agent-transcripts/<id>.jsonl
  const transcriptsDir = path.dirname(filePath)
  const projectSlug = path.basename(path.dirname(transcriptsDir))
  const directory = projectSlug ? `/${projectSlug.replaceAll("-", "/")}` : ""

  const sessionId = `cursor:${nativeId}`
  let createdAt = Infinity
  let updatedAt = 0

  const turns: NormalizedTurn[] = []
  let current:
    | {
        promptText?: string
        startedAt: number
        endedAt: number
        model: string
        tools: NormalizedToolCall[]
        input: number
        output: number
      }
    | undefined

  const flush = () => {
    if (!current) return
    if (current.startedAt >= since && (current.promptText || current.tools.length > 0)) {
      turns.push({
        sessionId,
        ...(current.promptText ? { promptText: current.promptText } : {}),
        startedAt: current.startedAt,
        endedAt: Math.max(current.startedAt, current.endedAt),
        harness: "cursor",
        model: current.model || "cursor",
        agent: "build",
        outcome: "succeeded",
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
    const ts = parseTimestampMs(row.timestamp) ?? parseTimestampMs(row.createdAt) ?? Date.now()
    if (ts < createdAt) createdAt = ts
    if (ts > updatedAt) updatedAt = ts

    const role = row.role
    const msg = asRecord(row.message)
    const effectiveRole = typeof role === "string" ? role : typeof msg.role === "string" ? msg.role : ""
    const content = row.content ?? msg.content

    if (effectiveRole === "user") {
      flush()
      const text = extractTextContent(content)
      current = {
        ...(text ? { promptText: text } : {}),
        startedAt: ts,
        endedAt: ts,
        model: typeof row.model === "string" ? row.model : "cursor",
        tools: [],
        input: 0,
        output: 0,
      }
    } else if (effectiveRole === "assistant") {
      if (!current) {
        current = {
          startedAt: ts,
          endedAt: ts,
          model: typeof row.model === "string" ? row.model : "cursor",
          tools: [],
          input: 0,
          output: 0,
        }
      }
      if (typeof row.model === "string" && row.model) current.model = row.model
      if (typeof msg.model === "string" && msg.model) current.model = msg.model
      current.endedAt = Math.max(current.endedAt, ts)

      const blocks = Array.isArray(content) ? content : []
      for (const rawBlock of blocks) {
        const block = asRecord(rawBlock)
        if (block.type === "tool_use" || block.type === "tool-call") {
          current.tools.push({
            name: typeof block.name === "string" ? block.name : "tool",
            input: asRecord(block.input ?? block.arguments),
            status: "completed",
            createdAt: ts,
          })
        }
      }
    }
  }
  flush()

  if (turns.length === 0) return undefined
  return {
    id: sessionId,
    source: "cursor",
    nativeId,
    directory,
    harness: "cursor",
    model: turns.at(-1)?.model ?? "cursor",
    createdAt: Number.isFinite(createdAt) ? createdAt : turns[0]!.startedAt,
    updatedAt: updatedAt || turns.at(-1)!.endedAt,
    turns,
  }
}
