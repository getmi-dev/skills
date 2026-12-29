// Read-only collector for OpenAI Codex CLI native JSONL sessions (~/.codex/sessions/**/*.jsonl).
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
  toolByCallId: Map<string, MutableTool>
  input: number
  output: number
  cacheRead: number
  reasoning: number
}

export function collectCodex(options: CollectOptions = {}): CollectorOutput {
  const homeDir = defaultHomeDir(options.homeDir)
  const sessionsRoot = path.join(homeDir, ".codex", "sessions")
  const files = walkFiles(sessionsRoot, (_full, name) => name.endsWith(".jsonl"), {
    maxDepth: 6,
    ...(options.since !== undefined ? { sinceMs: options.since } : {}),
  })

  const sessions: NormalizedSession[] = []
  const since = options.since ?? 0

  for (let i = 0; i < files.length; i++) {
    const file = files[i]!
    const session = parseCodexSessionFile(file, since)
    if (session && matchesDirectoryFilter(session.directory, options.directory, session.project)) {
      sessions.push(session)
    }
    options.onProgress?.({
      phase: "item",
      source: "codex",
      completed: i + 1,
      total: files.length,
      sessions: sessions.length,
    })
  }

  return { source: "codex", sessions }
}

function parseCodexSessionFile(filePath: string, since: number): NormalizedSession | undefined {
  const rows = readJsonLines(filePath)
  if (rows.length === 0) return undefined

  let nativeId = path.basename(filePath, ".jsonl")
  let directory = ""
  let activeModel = "codex"
  let isSubagent = false
  let createdAt = Infinity
  let updatedAt = 0

  const pendingTurns: PendingTurn[] = []
  let current: PendingTurn | undefined

  const ensureTurn = (ts: number): PendingTurn => {
    if (!current) {
      current = {
        startedAt: ts,
        endedAt: ts,
        model: activeModel,
        failed: false,
        tools: [],
        toolByCallId: new Map(),
        input: 0,
        output: 0,
        cacheRead: 0,
        reasoning: 0,
      }
    }
    return current
  }

  const pushCurrent = () => {
    if (!current) return
    if (current.tools.length > 0 || current.input > 0 || current.output > 0 || current.promptText) {
      pendingTurns.push(current)
    }
    current = undefined
  }

  // Track cumulative token_count totals to extract per-turn deltas when token_usage_record isn't present
  let prevTotalInput = 0
  let prevTotalCached = 0
  let prevTotalOutput = 0
  let prevTotalReasoning = 0
  let sawUsageRecord = false

  for (const row of rows) {
    const type = row.type
    const payload = asRecord(row.payload)
    const ts = parseTimestampMs(row.timestamp) ?? parseTimestampMs(payload.timestamp)
    if (ts !== undefined) {
      if (ts < createdAt) createdAt = ts
      if (ts > updatedAt) updatedAt = ts
    }

    if (type === "session_meta") {
      if (typeof payload.id === "string" && payload.id) nativeId = payload.id
      else if (typeof payload.session_id === "string" && payload.session_id) nativeId = payload.session_id
      if (typeof payload.cwd === "string" && payload.cwd) directory = payload.cwd
      if (typeof payload.source === "string" && /subagent/i.test(payload.source)) isSubagent = true
      continue
    }

    if (type === "turn_context") {
      if (typeof payload.model === "string" && payload.model) {
        activeModel = payload.model
        if (current) current.model = activeModel
      }
      if (typeof payload.cwd === "string" && payload.cwd && !directory) directory = payload.cwd
      continue
    }

    if (type === "event_msg") {
      const evType = payload.type
      if (evType === "user_message") {
        pushCurrent()
        const startedAt = ts ?? (updatedAt || Date.now())
        const promptText =
          typeof payload.message === "string"
            ? payload.message.trim()
            : extractTextContent(payload.content)
        current = {
          ...(typeof payload.turn_id === "string" ? { id: payload.turn_id } : {}),
          ...(promptText ? { promptText } : {}),
          startedAt,
          endedAt: startedAt,
          model: activeModel,
          failed: false,
          tools: [],
          toolByCallId: new Map(),
          input: 0,
          output: 0,
          cacheRead: 0,
          reasoning: 0,
        }
      } else if (evType === "task_started") {
        if (!current) {
          const startedAt = ts ?? (updatedAt || Date.now())
          ensureTurn(startedAt)
          if (typeof payload.turn_id === "string") current!.id = payload.turn_id
        }
      } else if (evType === "task_complete") {
        if (current) {
          const completed = parseTimestampMs(payload.completed_at) ?? ts
          if (completed && completed > current.endedAt) current.endedAt = completed
          else if (typeof payload.duration_ms === "number" && payload.duration_ms > 0) {
            current.endedAt = Math.max(current.endedAt, current.startedAt + payload.duration_ms)
          }
          pushCurrent()
        }
      } else if (evType === "token_count" && !sawUsageRecord) {
        const info = asRecord(payload.info)
        const total = asRecord(info.total_token_usage)
        const last = asRecord(info.last_token_usage)
        const turn = ensureTurn(ts ?? (updatedAt || Date.now()))
        const tIn = typeof total.input_tokens === "number" ? total.input_tokens : undefined
        const tCached = typeof total.cached_input_tokens === "number" ? total.cached_input_tokens : 0
        const tOut = typeof total.output_tokens === "number" ? total.output_tokens : 0
        const tReas = typeof total.reasoning_output_tokens === "number" ? total.reasoning_output_tokens : 0
        if (tIn !== undefined && tIn >= prevTotalInput) {
          turn.input += Math.max(0, tIn - prevTotalInput)
          turn.cacheRead += Math.max(0, tCached - prevTotalCached)
          turn.output += Math.max(0, tOut - prevTotalOutput)
          turn.reasoning += Math.max(0, tReas - prevTotalReasoning)
          prevTotalInput = tIn
          prevTotalCached = tCached
          prevTotalOutput = tOut
          prevTotalReasoning = tReas
        } else if (typeof last.input_tokens === "number") {
          turn.input += last.input_tokens
          turn.cacheRead += typeof last.cached_input_tokens === "number" ? last.cached_input_tokens : 0
          turn.output += typeof last.output_tokens === "number" ? last.output_tokens : 0
          turn.reasoning += typeof last.reasoning_output_tokens === "number" ? last.reasoning_output_tokens : 0
        }
      }
      continue
    }

    if (type === "token_usage_record") {
      sawUsageRecord = true
      const turn = ensureTurn(ts ?? (updatedAt || Date.now()))
      if (typeof payload.model === "string" && payload.model) {
        activeModel = payload.model
        turn.model = payload.model
      }
      const usage = asRecord(payload.usage)
      turn.input += typeof usage.input_tokens === "number" ? usage.input_tokens : 0
      turn.cacheRead += typeof usage.cached_input_tokens === "number" ? usage.cached_input_tokens : 0
      turn.output += typeof usage.output_tokens === "number" ? usage.output_tokens : 0
      turn.reasoning += typeof usage.reasoning_output_tokens === "number" ? usage.reasoning_output_tokens : 0
      if (ts !== undefined && ts > turn.endedAt) turn.endedAt = ts
      continue
    }

    if (type === "response_item") {
      const itemType = payload.type
      if (itemType === "message" && payload.role === "user") {
        const text = extractTextContent(payload.content)
        // Skip system/environment preamble injected as user messages
        if (text && !text.startsWith("<environment_context>") && !text.startsWith("# AGENTS.md") && !current?.promptText) {
          const turn = ensureTurn(ts ?? (updatedAt || Date.now()))
          turn.promptText = text
        }
      } else if (itemType === "function_call" || itemType === "custom_tool_call") {
        const turn = ensureTurn(ts ?? (updatedAt || Date.now()))
        const rawName = typeof payload.name === "string" ? payload.name : "tool"
        const callId = typeof payload.call_id === "string" ? payload.call_id : undefined
        let input: Record<string, unknown> = {}
        if (typeof payload.arguments === "string") {
          try {
            input = asRecord(JSON.parse(payload.arguments))
          } catch {
            input = { raw: payload.arguments }
          }
        } else if (typeof payload.input === "string") {
          try {
            input = asRecord(JSON.parse(payload.input))
          } catch {
            input = { raw: payload.input }
          }
        } else {
          input = asRecord(payload.arguments ?? payload.input)
        }
        // Normalize Codex shell tool (`exec_command` / `shell_command`) command parameter
        const normalizedName =
          rawName === "exec_command" || rawName === "shell_command" || rawName === "container.exec"
            ? "bash"
            : rawName
        if (normalizedName === "bash" && typeof input.cmd === "string" && typeof input.command !== "string") {
          input = { ...input, command: input.cmd }
        }
        const tool: MutableTool = {
          ...(callId ? { id: callId } : {}),
          name: normalizedName,
          input,
          status: "completed",
          ...(ts !== undefined ? { createdAt: ts } : {}),
        }
        turn.tools.push(tool)
        if (callId) turn.toolByCallId.set(callId, tool)
        if (ts !== undefined && ts > turn.endedAt) turn.endedAt = ts
      } else if (itemType === "function_call_output" || itemType === "custom_tool_call_output") {
        if (current) {
          const callId = typeof payload.call_id === "string" ? payload.call_id : ""
          const target = callId ? current.toolByCallId.get(callId) : undefined
          if (target) {
            if (ts !== undefined) target.completedAt = ts
            const out = typeof payload.output === "string" ? payload.output : JSON.stringify(payload.output ?? "")
            const exitMatch = /Process exited with code (\d+)/i.exec(out) ?? /"exit_code"\s*:\s*(\d+)/.exec(out)
            if ((exitMatch && Number(exitMatch[1]) !== 0) || /^Error:/i.test(out.trim())) {
              target.status = "error"
              target.errorType = "tool"
              target.errorMessage = out.trim().slice(0, 300)
            }
          }
          if (ts !== undefined && ts > current.endedAt) current.endedAt = ts
        }
      }
    }
  }
  pushCurrent()

  if (pendingTurns.length === 0) return undefined

  const sessionId = `codex:${nativeId}`
  const turns: NormalizedTurn[] = []
  for (const t of pendingTurns) {
    if (t.startedAt < since) continue
    const uncachedInput = Math.max(0, t.input - t.cacheRead)
    const tokens = {
      ...emptyTokens(),
      input: t.input,
      output: t.output,
      cacheRead: t.cacheRead,
      uncachedInput,
      reasoning: t.reasoning,
    }
    turns.push({
      ...(t.id ? { id: t.id } : {}),
      sessionId,
      ...(t.promptText ? { promptText: t.promptText } : {}),
      startedAt: t.startedAt,
      endedAt: Math.max(t.startedAt, t.endedAt),
      harness: "codex",
      model: t.model || activeModel,
      agent: "build",
      outcome: t.failed ? "failed" : "succeeded",
      tools: t.tools,
      editedFiles: extractEditedFilesFromTools(t.tools),
      tokens,
      costUsd: 0, // Codex runs on subscription/unpriced in native logs
      costEstimated: true,
      cacheEstimated: false,
    })
  }

  if (turns.length === 0) return undefined
  return {
    id: sessionId,
    source: "codex",
    nativeId,
    directory,
    harness: "codex",
    model: turns.at(-1)?.model ?? activeModel,
    ...(isSubagent ? { isSubagent: true, subagentRole: "subagent" } : {}),
    createdAt: Number.isFinite(createdAt) ? createdAt : turns[0]!.startedAt,
    updatedAt: updatedAt || turns.at(-1)!.endedAt,
    turns,
  }
}
