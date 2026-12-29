// Read-only collector for Pi agent JSONL sessions (~/.pi/agent/sessions/**/*.jsonl).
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

interface MutableTool extends NormalizedToolCall {
  status: "completed" | "error" | "running" | "pending"
  errorType?: "permission" | "tool" | "unknown"
  errorMessage?: string
  completedAt?: number
}

interface PendingTurn {
  id?: string
  promptText?: string
  startedAt: number
  endedAt: number
  model: string
  failed: boolean
  tools: MutableTool[]
  toolById: Map<string, MutableTool>
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  reasoning: number
  costUsd: number
  costEstimated: boolean
}

export function collectPi(options: CollectOptions = {}): CollectorOutput {
  const homeDir = defaultHomeDir(options.homeDir)
  const sessionsRoot = path.join(homeDir, ".pi", "agent", "sessions")
  const files = walkFiles(sessionsRoot, (_full, name) => name.endsWith(".jsonl"), {
    maxDepth: 5,
    ...(options.since !== undefined ? { sinceMs: options.since } : {}),
  })

  const sessions: NormalizedSession[] = []
  const since = options.since ?? 0

  for (let i = 0; i < files.length; i++) {
    const file = files[i]!
    const session = parsePiSessionFile(file, since)
    if (session && matchesDirectoryFilter(session.directory, options.directory, session.project)) {
      sessions.push(session)
    }
    options.onProgress?.({
      phase: "item",
      source: "pi",
      completed: i + 1,
      total: files.length,
      sessions: sessions.length,
    })
  }

  return { source: "pi", sessions }
}

function parsePiSessionFile(filePath: string, since: number): NormalizedSession | undefined {
  const rows = readJsonLines(filePath)
  if (rows.length === 0) return undefined

  let nativeId = path.basename(filePath, ".jsonl")
  let directory = ""
  let activeModel = "pi"
  let createdAt = Infinity
  let updatedAt = 0

  const pendingTurns: PendingTurn[] = []
  let current: PendingTurn | undefined

  const pushCurrent = () => {
    if (!current) return
    if (current.tools.length > 0 || current.input > 0 || current.output > 0 || current.promptText) {
      pendingTurns.push(current)
    }
    current = undefined
  }

  for (const row of rows) {
    const type = row.type
    const ts = parseTimestampMs(row.timestamp)
    if (ts !== undefined) {
      if (ts < createdAt) createdAt = ts
      if (ts > updatedAt) updatedAt = ts
    }

    if (type === "session") {
      if (typeof row.id === "string" && row.id) nativeId = row.id
      if (typeof row.cwd === "string" && row.cwd) directory = row.cwd
      continue
    }

    if (type === "model_change") {
      if (typeof row.modelId === "string" && row.modelId) {
        activeModel = row.modelId
      }
      continue
    }

    if (type === "message") {
      const msg = asRecord(row.message)
      const role = msg.role
      const msgTs = parseTimestampMs(msg.timestamp) ?? ts ?? (updatedAt || Date.now())

      if (role === "user") {
        pushCurrent()
        const promptText = extractTextContent(msg.content)
        current = {
          ...(typeof row.id === "string" ? { id: row.id } : {}),
          ...(promptText ? { promptText } : {}),
          startedAt: msgTs,
          endedAt: msgTs,
          model: activeModel,
          failed: false,
          tools: [],
          toolById: new Map(),
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          reasoning: 0,
          costUsd: 0,
          costEstimated: false,
        }
        continue
      }

      if (role === "assistant") {
        if (!current) {
          current = {
            startedAt: msgTs,
            endedAt: msgTs,
            model: activeModel,
            failed: false,
            tools: [],
            toolById: new Map(),
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            reasoning: 0,
            costUsd: 0,
            costEstimated: false,
          }
        }
        if (typeof msg.model === "string" && msg.model) {
          activeModel = msg.model
          current.model = msg.model
        }
        const dur = typeof msg.durationMs === "number" ? msg.durationMs : 0
        current.endedAt = Math.max(current.endedAt, msgTs + dur)
        if (msg.stopReason === "error") current.failed = true

        const usage = asRecord(msg.usage)
        current.input += typeof usage.input === "number" ? usage.input : 0
        current.output += typeof usage.output === "number" ? usage.output : 0
        current.cacheRead += typeof usage.cacheRead === "number" ? usage.cacheRead : 0
        current.cacheWrite += typeof usage.cacheWrite === "number" ? usage.cacheWrite : 0
        current.reasoning += typeof usage.reasoning === "number" ? usage.reasoning : 0
        const costObj = asRecord(usage.cost)
        if (typeof costObj.total === "number") {
          current.costUsd += costObj.total
          if (costObj.totalFromProvider === false) current.costEstimated = true
        }

        const blocks = Array.isArray(msg.content) ? msg.content : []
        for (const rawBlock of blocks) {
          const block = asRecord(rawBlock)
          if (block.type !== "toolCall" && block.type !== "tool_use") continue
          const callId = typeof block.id === "string" ? block.id : undefined
          const tool: MutableTool = {
            ...(callId ? { id: callId } : {}),
            name: typeof block.name === "string" ? block.name : "tool",
            input: asRecord(block.arguments ?? block.input),
            status: "completed",
            createdAt: msgTs,
          }
          current.tools.push(tool)
          if (callId) current.toolById.set(callId, tool)
        }
        continue
      }

      if (role === "toolResult" && current) {
        const callId = typeof msg.toolCallId === "string" ? msg.toolCallId : ""
        const target = callId ? current.toolById.get(callId) : undefined
        const dur = typeof msg.durationMs === "number" ? msg.durationMs : 0
        if (target) {
          target.completedAt = dur > 0 && target.createdAt ? target.createdAt + dur : msgTs
          if (msg.isError === true) {
            target.status = "error"
            target.errorType = "tool"
            const errText = extractTextContent(msg.content)
            if (errText) target.errorMessage = errText.slice(0, 300)
          }
        }
        if (msgTs > current.endedAt) current.endedAt = msgTs
      }
    }
  }
  pushCurrent()

  if (pendingTurns.length === 0) return undefined

  const sessionId = `pi:${nativeId}`
  const turns: NormalizedTurn[] = []
  for (const t of pendingTurns) {
    if (t.startedAt < since) continue
    const tokens = {
      ...emptyTokens(),
      input: t.input + t.cacheRead + t.cacheWrite,
      output: t.output + t.reasoning,
      cacheRead: t.cacheRead,
      cacheWrite: t.cacheWrite,
      uncachedInput: t.input,
      reasoning: t.reasoning,
    }
    turns.push({
      ...(t.id ? { id: t.id } : {}),
      sessionId,
      ...(t.promptText ? { promptText: t.promptText } : {}),
      startedAt: t.startedAt,
      endedAt: Math.max(t.startedAt, t.endedAt),
      harness: "pi",
      model: t.model || activeModel,
      agent: "build",
      outcome: t.failed ? "failed" : "succeeded",
      tools: t.tools,
      editedFiles: extractEditedFilesFromTools(t.tools),
      tokens,
      costUsd: t.costUsd,
      costEstimated: t.costEstimated,
      cacheEstimated: false,
    })
  }

  if (turns.length === 0) return undefined
  return {
    id: sessionId,
    source: "pi",
    nativeId,
    directory,
    harness: "pi",
    model: turns.at(-1)?.model ?? activeModel,
    createdAt: Number.isFinite(createdAt) ? createdAt : turns[0]!.startedAt,
    updatedAt: updatedAt || turns.at(-1)!.endedAt,
    turns,
  }
}
