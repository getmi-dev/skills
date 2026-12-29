// Read-only collector for Claude Code native JSONL logs (~/.claude/projects/*/*.jsonl).
import path from "node:path"
import {
  estimateTokenCostUsd,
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
  usageByMsgId: Map<
    string,
    { input: number; output: number; cacheRead: number; cacheWrite: number }
  >
}

export function collectClaude(options: CollectOptions = {}): CollectorOutput {
  const homeDir = defaultHomeDir(options.homeDir)
  const projectsRoot = path.join(homeDir, ".claude", "projects")
  const files = walkFiles(projectsRoot, (_full, name) => name.endsWith(".jsonl"), {
    maxDepth: 4,
    ...(options.since !== undefined ? { sinceMs: options.since } : {}),
  })

  const sessions: NormalizedSession[] = []
  const since = options.since ?? 0

  for (let i = 0; i < files.length; i++) {
    const file = files[i]!
    const session = parseClaudeSessionFile(file, since)
    if (session && matchesDirectoryFilter(session.directory, options.directory, session.project)) {
      sessions.push(session)
    }
    options.onProgress?.({
      phase: "item",
      source: "claude",
      completed: i + 1,
      total: files.length,
      sessions: sessions.length,
    })
  }

  return { source: "claude", sessions }
}

function parseClaudeSessionFile(filePath: string, since: number): NormalizedSession | undefined {
  const rows = readJsonLines(filePath)
  if (rows.length === 0) return undefined

  let nativeId = path.basename(filePath, ".jsonl")
  let directory = ""
  let isSubagent = filePath.includes(`${path.sep}subagents${path.sep}`)
  let reportedCostUsd: number | undefined
  let createdAt = Infinity
  let updatedAt = 0

  const pendingTurns: PendingTurn[] = []
  let current: PendingTurn | undefined

  const pushCurrent = () => {
    if (!current) return
    if (current.tools.length > 0 || current.usageByMsgId.size > 0 || current.model) {
      pendingTurns.push(current)
    }
    current = undefined
  }

  for (const row of rows) {
    const type = row.type
    const ts = parseTimestampMs(row.timestamp) ?? parseTimestampMs(row.sentAtMs)
    if (ts !== undefined) {
      if (ts < createdAt) createdAt = ts
      if (ts > updatedAt) updatedAt = ts
    }
    if (typeof row.sessionId === "string" && row.sessionId) nativeId = row.sessionId
    if (typeof row.cwd === "string" && row.cwd && !directory) directory = row.cwd
    if (row.isSidechain === true) isSubagent = true

    if (type === "cost-state" && typeof row.totalCostUSD === "number" && Number.isFinite(row.totalCostUSD)) {
      reportedCostUsd = row.totalCostUSD
      continue
    }

    if (type === "user") {
      const msg = asRecord(row.message)
      const content = msg.content

      // Check if this user record is actually tool_result blocks for the ongoing turn
      if (Array.isArray(content)) {
        const toolResults = content.filter(
          (block) => block && typeof block === "object" && (block as Record<string, unknown>).type === "tool_result",
        )
        const nonToolResults = content.filter(
          (block) => !(block && typeof block === "object" && (block as Record<string, unknown>).type === "tool_result"),
        )
        if (toolResults.length > 0 && current) {
          for (const rawBlock of toolResults) {
            const block = asRecord(rawBlock)
            const toolId = typeof block.tool_use_id === "string" ? block.tool_use_id : ""
            const target = toolId ? current.toolById.get(toolId) : undefined
            if (target) {
              if (ts !== undefined) target.completedAt = ts
              if (block.is_error === true) {
                target.status = "error"
                const msgText = extractTextContent(block.content)
                target.errorType = /permission|denied|not allowed/i.test(msgText) ? "permission" : "tool"
                if (msgText) target.errorMessage = msgText.slice(0, 300)
              } else {
                target.status = "completed"
              }
            }
          }
          if (ts !== undefined && ts > current.endedAt) current.endedAt = ts
        }
        // Only start a new turn if there is actual user prompt text
        const text = extractTextContent(nonToolResults)
        if (toolResults.length > 0 && !text) continue
        if (text) {
          pushCurrent()
          const startedAt = ts ?? (updatedAt || Date.now())
          current = {
            ...(typeof row.uuid === "string" ? { id: row.uuid } : {}),
            promptText: text,
            startedAt,
            endedAt: startedAt,
            model: "",
            failed: false,
            tools: [],
            toolById: new Map(),
            usageByMsgId: new Map(),
          }
          continue
        }
      } else {
        const text = extractTextContent(content)
        if (text) {
          pushCurrent()
          const startedAt = ts ?? (updatedAt || Date.now())
          current = {
            ...(typeof row.uuid === "string" ? { id: row.uuid } : {}),
            promptText: text,
            startedAt,
            endedAt: startedAt,
            model: "",
            failed: false,
            tools: [],
            toolById: new Map(),
            usageByMsgId: new Map(),
          }
        }
      }
      continue
    }

    if (type === "assistant") {
      const msg = asRecord(row.message)
      const model = typeof msg.model === "string" ? msg.model : ""
      if (model === "<synthetic>") continue

      if (!current) {
        const startedAt = ts ?? (updatedAt || Date.now())
        current = {
          startedAt,
          endedAt: startedAt,
          model,
          failed: false,
          tools: [],
          toolById: new Map(),
          usageByMsgId: new Map(),
        }
      }
      if (model && !current.model) current.model = model
      if (ts !== undefined && ts > current.endedAt) current.endedAt = ts
      if (row.isApiErrorMessage === true || row.error) current.failed = true

      const usage = asRecord(msg.usage)
      const msgId = typeof msg.id === "string" && msg.id ? msg.id : `anon-${current.usageByMsgId.size}`
      const inp = typeof usage.input_tokens === "number" ? usage.input_tokens : 0
      const out = typeof usage.output_tokens === "number" ? usage.output_tokens : 0
      const cr = typeof usage.cache_read_input_tokens === "number" ? usage.cache_read_input_tokens : 0
      const cw = typeof usage.cache_creation_input_tokens === "number" ? usage.cache_creation_input_tokens : 0
      if (inp + out + cr + cw > 0) {
        // Keep the latest snapshot for each assistant message ID to avoid double-counting streamed chunks
        current.usageByMsgId.set(msgId, { input: inp, output: out, cacheRead: cr, cacheWrite: cw })
      }

      const content = Array.isArray(msg.content) ? msg.content : []
      for (const rawBlock of content) {
        const block = asRecord(rawBlock)
        if (block.type !== "tool_use") continue
        const toolId = typeof block.id === "string" ? block.id : undefined
        if (toolId && current.toolById.has(toolId)) continue
        const tool: MutableTool = {
          ...(toolId ? { id: toolId } : {}),
          name: typeof block.name === "string" ? block.name : "tool",
          input: asRecord(block.input),
          status: "completed",
          ...(ts !== undefined ? { createdAt: ts } : {}),
        }
        current.tools.push(tool)
        if (toolId) current.toolById.set(toolId, tool)
      }
    }
  }
  pushCurrent()

  if (pendingTurns.length === 0) return undefined

  const sessionId = `claude:${nativeId}`
  const totalEstimated = pendingTurns.map((t) => {
    let uncached = 0
    let out = 0
    let cr = 0
    let cw = 0
    for (const u of t.usageByMsgId.values()) {
      uncached += u.input
      out += u.output
      cr += u.cacheRead
      cw += u.cacheWrite
    }
    const tokens = {
      input: uncached + cr + cw,
      output: out,
      cacheRead: cr,
      cacheWrite: cw,
      uncachedInput: uncached,
      reasoning: 0,
    }
    return { tokens, estCost: estimateTokenCostUsd(t.model, tokens) }
  })

  const estSum = totalEstimated.reduce((s, item) => s + item.estCost, 0)
  const turns: NormalizedTurn[] = []

  for (let i = 0; i < pendingTurns.length; i++) {
    const t = pendingTurns[i]!
    if (t.startedAt < since) continue
    const { tokens, estCost } = totalEstimated[i]!
    const costUsd =
      reportedCostUsd !== undefined && reportedCostUsd > 0
        ? estSum > 0
          ? (estCost / estSum) * reportedCostUsd
          : reportedCostUsd / pendingTurns.length
        : estCost
    turns.push({
      ...(t.id ? { id: t.id } : {}),
      sessionId,
      ...(t.promptText ? { promptText: t.promptText } : {}),
      startedAt: t.startedAt,
      endedAt: Math.max(t.startedAt, t.endedAt),
      harness: "claude",
      model: t.model || "claude",
      agent: "build",
      outcome: t.failed ? "failed" : "succeeded",
      tools: t.tools,
      editedFiles: extractEditedFilesFromTools(t.tools),
      tokens,
      costUsd,
      costEstimated: reportedCostUsd === undefined,
      cacheEstimated: false,
    })
  }

  if (turns.length === 0) return undefined
  const lastModel = turns.at(-1)?.model ?? "claude"
  const fallbackDir = decodeClaudeProjectDir(path.basename(path.dirname(filePath)))
  return {
    id: sessionId,
    source: "claude",
    nativeId,
    directory: directory || fallbackDir,
    harness: "claude",
    model: lastModel,
    ...(isSubagent ? { isSubagent: true, subagentRole: "subagent" } : {}),
    createdAt: Number.isFinite(createdAt) ? createdAt : turns[0]!.startedAt,
    updatedAt: updatedAt || turns.at(-1)!.endedAt,
    turns,
  }
}

function decodeClaudeProjectDir(encoded: string): string {
  if (!encoded || !encoded.startsWith("-")) return encoded
  return encoded.replace(/^-/, "/").replaceAll("-", "/")
}
