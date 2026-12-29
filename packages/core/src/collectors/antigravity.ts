// Read-only collector for Antigravity native brain transcripts
// (~/.gemini/antigravity-cli/brain/<conversationId>/.system_generated/logs/transcript.jsonl).
import { existsSync } from "node:fs"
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

interface MutableToolCall {
  name: string
  input: Record<string, unknown>
  status: "completed" | "error" | "running" | "pending"
  errorType?: "permission" | "tool" | "unknown"
  errorMessage?: string
  createdAt?: number
  completedAt?: number
}

interface PendingTurn {
  promptText?: string
  startedAt: number
  endedAt: number
  model: string
  failed: boolean
  lastCanceled: boolean
  tools: MutableToolCall[]
  input: number
  output: number
  cacheRead: number
}

const EDIT_TOOL_NAMES = new Set(["edit_file", "write_file", "edit", "write", "multiedit", "apply_patch"])
const NON_PROJECT_PATH_RE = /(?:^|\/)(?:\.agents|\.gemini|\.claude|\.codex|\.config)(?:\/|$)/i
const COMPLETED_AT_RE = /Completed At:\s*([^\n]+)/
const NON_ZERO_EXIT_RE = /Command exited with code ([1-9]\d*)\./
const PERMISSION_ERROR_RE = /permission|denied|rejected|not allowed/i
const CREATED_SUBAGENT_CONV_RE = /"conversationId"\s*:\s*"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"/i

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
  const subagentRoles = new Map<string, string>()
  const gitRootCache = new Map<string, string | null>()
  const since = options.since ?? 0

  for (let i = 0; i < files.length; i++) {
    const file = files[i]!
    const session = parseAntigravityTranscript(file, since, subagentRoles, gitRootCache)
    if (session && matchesDirectoryFilter(session.directory, options.directory, session.project)) {
      sessions.push(session)
    }
    options.onProgress?.({
      phase: "item",
      source: "antigravity",
      completed: i + 1,
      total: files.length,
      sessions: sessions.length,
    })
  }

  // Apply discovered invoke_subagent roles to child subagent sessions regardless of walk order.
  const enrichedSessions = sessions.map((session) => {
    const role = subagentRoles.get(session.nativeId.toLowerCase())
    if (!role) return session
    if (session.isSubagent && session.subagentRole === role) return session
    return { ...session, isSubagent: true, subagentRole: role }
  })

  return { source: "antigravity", sessions: enrichedSessions }
}

function unquote(value: string): string {
  return value.trim().replace(/^"(.*)"$/, "$1")
}

function parseAntigravityTranscript(
  filePath: string,
  since: number,
  subagentRoles: Map<string, string>,
  gitRootCache: Map<string, string | null>,
): NormalizedSession | undefined {
  const rows = readJsonLines(filePath)
  if (rows.length === 0) return undefined

  // brain/<conversationId>/.system_generated/logs/transcript.jsonl
  const logsDir = path.dirname(filePath)
  const sysGenDir = path.dirname(logsDir)
  const convDir = path.dirname(sysGenDir)
  const nativeId = path.basename(convDir)

  let explicitDirectory = ""
  let editedDirectory = ""
  let fallbackDirectory = ""
  let isSubagent =
    rows[0]?.type === "SYSTEM_MESSAGE" &&
    typeof rows[0]?.content === "string" &&
    /\[Message\][^\n]*\bsender=/.test(rows[0].content)
  let createdAt = Infinity
  let updatedAt = 0

  const pendingTurns: PendingTurn[] = []
  let current: PendingTurn | undefined
  let pendingTools: MutableToolCall[] = []

  const pushCurrent = () => {
    if (!current) return
    if (current.tools.length > 0 || current.input > 0 || current.output > 0 || current.model) {
      pendingTurns.push(current)
    }
    current = undefined
    pendingTools = []
  }

  const recordToolPath = (rawPath: string, isEditTool: boolean) => {
    if (!rawPath.startsWith("/") || NON_PROJECT_PATH_RE.test(rawPath)) return
    const root = resolveProjectDir(rawPath, gitRootCache)
    if (!root) return
    if (isEditTool && !editedDirectory) editedDirectory = root
    else if (!fallbackDirectory) fallbackDirectory = root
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
      if (!explicitDirectory) {
        const wsMatch = /Active Workspaces:\s*\n-\s*(\/[^\s\n]+)/.exec(text) ?? /Command Working Directory:\s*(\/[^\s\n]+)/.exec(text)
        if (wsMatch?.[1]) explicitDirectory = wsMatch[1]
      }
      const startedAt = ts ?? (updatedAt || Date.now())
      current = {
        ...(text ? { promptText: text } : {}),
        startedAt,
        endedAt: startedAt,
        model: "",
        failed: false,
        lastCanceled: false,
        tools: [],
        input: 0,
        output: 0,
        cacheRead: 0,
      }
      continue
    }

    if (type === "SYSTEM_MESSAGE") {
      if (!explicitDirectory && typeof row.content === "string") {
        const wsMatch =
          /Active Workspaces:\s*\n-\s*(\/[^\s\n]+)/.exec(row.content) ??
          /Command Working Directory:\s*(\/[^\s\n]+)/.exec(row.content)
        if (wsMatch?.[1]) explicitDirectory = wsMatch[1]
      }
      continue
    }

    if (type === "ERROR_MESSAGE") {
      if (current) {
        current.failed = true
        if (ts !== undefined && ts > current.endedAt) current.endedAt = ts
      }
      continue
    }

    if (type === "GENERIC") {
      if (current && ts !== undefined && ts > current.endedAt) current.endedAt = ts
      const target = pendingTools.shift()
      if (!target) continue

      const content = typeof row.content === "string" ? row.content : ""
      const completedMatch = COMPLETED_AT_RE.exec(content)
      const completedAt = (completedMatch?.[1] ? parseTimestampMs(completedMatch[1].trim()) : undefined) ?? ts
      if (completedAt !== undefined) {
        target.completedAt = completedAt
        if (current && completedAt > current.endedAt) current.endedAt = completedAt
      }

      const status = typeof row.status === "string" ? row.status.toUpperCase() : ""
      if (status === "ERROR" || status === "FAILED") {
        const errMsg = typeof row.error === "string" && row.error.trim() ? row.error.trim() : content.trim()
        target.status = "error"
        target.errorType = PERMISSION_ERROR_RE.test(errMsg) ? "permission" : "tool"
        if (errMsg) target.errorMessage = errMsg.slice(0, 240)
      } else if (status === "CANCELED" || status === "CANCELLED") {
        target.status = "error"
        target.errorType = "tool"
        target.errorMessage = "Step was canceled"
        if (current) current.lastCanceled = true
      } else if (target.name === "run_command" && NON_ZERO_EXIT_RE.test(content)) {
        target.status = "error"
        target.errorType = "tool"
      }

      if (target.name === "invoke_subagent" && content) {
        const convMatch = CREATED_SUBAGENT_CONV_RE.exec(content)
        if (convMatch?.[1]) {
          const rawType = typeof target.input.TypeName === "string" ? unquote(target.input.TypeName) : ""
          const rawRole = typeof target.input.Role === "string" ? unquote(target.input.Role) : ""
          const role = rawType || rawRole
          if (role) subagentRoles.set(convMatch[1].toLowerCase(), role)
        }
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
          lastCanceled: false,
          tools: [],
          input: 0,
          output: 0,
          cacheRead: 0,
        }
      }
      if (typeof row.model === "string" && row.model) current.model = row.model
      if (ts !== undefined && ts > current.endedAt) current.endedAt = ts
      if (row.status === "ERROR" || row.status === "FAILED") current.failed = true
      else current.lastCanceled = false

      current.input += typeof row.input_tokens === "number" ? row.input_tokens : 0
      current.output += typeof row.output_tokens === "number" ? row.output_tokens : 0
      current.cacheRead += typeof row.cache_read_tokens === "number" ? row.cache_read_tokens : 0

      const toolCalls = Array.isArray(row.tool_calls) ? row.tool_calls : []
      // Unpaired tools from an earlier response won't receive later GENERIC rows; reset queue for this batch.
      pendingTools = []
      for (const rawTc of toolCalls) {
        const tc = asRecord(rawTc)
        const name = typeof tc.name === "string" ? tc.name : "tool"
        const args = asRecord(tc.args)
        const normalizedInput: Record<string, unknown> = { ...args }
        if (typeof args.CommandLine === "string" && typeof normalizedInput.command !== "string") {
          normalizedInput.command = unquote(args.CommandLine)
        }
        if (typeof args.Path === "string" && typeof normalizedInput.path !== "string") {
          const cleanPath = unquote(args.Path)
          normalizedInput.path = cleanPath
          recordToolPath(cleanPath, EDIT_TOOL_NAMES.has(name.toLowerCase()))
        }
        const toolEntry: MutableToolCall = {
          name,
          input: normalizedInput,
          status: "completed",
          ...(ts !== undefined ? { createdAt: ts } : {}),
        }
        current.tools.push(toolEntry)
        pendingTools.push(toolEntry)
      }
    }
  }
  pushCurrent()

  if (pendingTurns.length === 0) return undefined

  const directory = explicitDirectory || editedDirectory || fallbackDirectory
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
    const tools: NormalizedToolCall[] = t.tools
    turns.push({
      sessionId,
      ...(t.promptText ? { promptText: t.promptText } : {}),
      startedAt: t.startedAt,
      endedAt: Math.max(t.startedAt, t.endedAt),
      harness: "antigravity",
      model: t.model || "antigravity",
      agent: "build",
      outcome: t.failed ? "failed" : t.lastCanceled ? "interrupted" : "succeeded",
      tools,
      editedFiles: extractEditedFilesFromTools(tools),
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

function resolveProjectDir(filePath: string, gitRootCache: Map<string, string | null>): string {
  const startDir = path.dirname(filePath)
  const visited: string[] = []
  let cur = startDir
  while (cur && cur !== path.dirname(cur)) {
    const cached = gitRootCache.get(cur)
    if (cached !== undefined) {
      for (const dir of visited) gitRootCache.set(dir, cached)
      return cached ?? inferRepoRootFromPath(filePath)
    }
    visited.push(cur)
    if (existsSync(path.join(cur, ".git"))) {
      for (const dir of visited) gitRootCache.set(dir, cur)
      return cur
    }
    cur = path.dirname(cur)
  }
  for (const dir of visited) gitRootCache.set(dir, null)
  return inferRepoRootFromPath(filePath)
}

function inferRepoRootFromPath(filePath: string): string {
  // Heuristic: collapse /home/u/Projects/Repos/<repo>/... -> /home/u/Projects/Repos/<repo>
  const repoMatch = /^(\/(?:home|Users)\/[^/]+\/[^/]+\/[^/]+\/[^/]+)/.exec(filePath)
  if (repoMatch?.[1]) return repoMatch[1]
  return path.dirname(filePath)
}
