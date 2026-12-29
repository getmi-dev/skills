// Read-only collector for OpenCode SQLite database (~/.local/share/opencode/opencode.db).
// Supports both OpenCode v2 (`session_v2`/`session_message`/`session_part`) and v1 (`session`/`message`/`part`).
import { Database } from "bun:sqlite"
import { existsSync } from "node:fs"
import path from "node:path"
import {
  extractEditedFilesFromTools,
  type CollectOptions,
  type CollectorOutput,
  type NormalizedSession,
  type NormalizedToolCall,
  type NormalizedTurn,
  type TurnOutcome,
} from "../model"
import { asRecord, defaultHomeDir, defaultOpenCodeDataDir, matchesDirectoryFilter } from "./fs-utils"

interface OpenCodeSessionRow {
  id: string
  parent_id: string | null
  directory: string
  title: string | null
  agent: string | null
  model: string | null
  cost: number
  time_created: number
  time_updated: number
}

interface OpenCodeMsgRow {
  id: string
  type: string
  time_created: number
  data: string
}

interface OpenCodePartRow {
  message_id: string
  type: string
  time_created: number
  time_updated: number
  data: string
}

export function collectOpenCode(options: CollectOptions = {}): CollectorOutput {
  const homeDir = defaultHomeDir(options.homeDir)
  const dbPath = path.join(defaultOpenCodeDataDir(homeDir), "opencode.db")
  if (!existsSync(dbPath)) {
    return { source: "opencode", sessions: [] }
  }

  let db: Database | undefined
  try {
    db = new Database(dbPath, { readonly: true, strict: true })
    db.run("PRAGMA busy_timeout = 3000")

    const tables = new Set(
      db
        .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all()
        .map((r) => r.name),
    )

    if (tables.has("session_v2") && tables.has("session_message")) {
      return { source: "opencode", sessions: collectOpenCodeV2(db, tables.has("session_part"), options) }
    }
    if (tables.has("session") && tables.has("message")) {
      return { source: "opencode", sessions: collectOpenCodeV1(db, tables.has("part"), options) }
    }
    return { source: "opencode", sessions: [] }
  } catch (error) {
    return {
      source: "opencode",
      sessions: [],
      error: error instanceof Error ? error.message : String(error),
    }
  } finally {
    try {
      db?.close()
    } catch {}
  }
}

function collectOpenCodeV2(db: Database, hasParts: boolean, options: CollectOptions): NormalizedSession[] {
  const since = options.since ?? 0
  const sessionRows = db
    .query<OpenCodeSessionRow, [number]>(
      `SELECT id, parent_id, directory, title, agent, model, cost, time_created, time_updated
       FROM session_v2
       WHERE time_updated >= ?
       ORDER BY time_updated DESC`,
    )
    .all(since)

  const msgQuery = db.query<OpenCodeMsgRow, [string]>(
    `SELECT id, type, time_created, data
     FROM session_message
     WHERE session_id = ? AND type IN ('user', 'assistant', 'compaction')
     ORDER BY seq ASC`,
  )
  const partQuery = hasParts
    ? db.query<OpenCodePartRow, [string]>(
        `SELECT message_id, type, time_created, time_updated, data
         FROM session_part
         WHERE session_id = ? AND type = 'tool'
         ORDER BY ordinal ASC`,
      )
    : undefined

  const sessions: NormalizedSession[] = []
  const onProgress = options.onProgress
  for (let i = 0; i < sessionRows.length; i++) {
    const sRow = sessionRows[i]!
    if (!matchesDirectoryFilter(sRow.directory, options.directory)) {
      if (onProgress) onProgress({ phase: "item", source: "opencode", completed: i + 1, total: sessionRows.length, sessions: sessions.length })
      continue
    }

    const msgs = msgQuery.all(sRow.id)
    if (msgs.length === 0) {
      if (onProgress) onProgress({ phase: "item", source: "opencode", completed: i + 1, total: sessionRows.length, sessions: sessions.length })
      continue
    }

    const partsByMsg = new Map<string, OpenCodePartRow[]>()
    if (partQuery) {
      for (const p of partQuery.all(sRow.id)) {
        const list = partsByMsg.get(p.message_id) ?? []
        list.push(p)
        partsByMsg.set(p.message_id, list)
      }
    }

    const sessionId = `opencode:${sRow.id}`
    const turns = buildOpenCodeTurns(sessionId, sRow, msgs, partsByMsg).filter((t) => t.startedAt >= since)
    if (turns.length === 0) {
      if (onProgress) onProgress({ phase: "item", source: "opencode", completed: i + 1, total: sessionRows.length, sessions: sessions.length })
      continue
    }

    const lastTurn = turns.at(-1)!
    const subagentRole = sRow.parent_id
      ? sRow.agent && sRow.agent !== "build" && sRow.agent !== "plan"
        ? sRow.agent
        : "subagent"
      : undefined

    sessions.push({
      id: sessionId,
      source: "opencode",
      nativeId: sRow.id,
      directory: sRow.directory,
      ...(sRow.title ? { title: sRow.title } : {}),
      harness: "opencode",
      model: lastTurn.model || sRow.model || "opencode",
      ...(sRow.agent ? { agent: sRow.agent } : {}),
      ...(sRow.parent_id ? { parentId: `opencode:${sRow.parent_id}`, isSubagent: true, subagentRole } : {}),
      createdAt: sRow.time_created,
      updatedAt: sRow.time_updated,
      turns,
    })
    if (onProgress) onProgress({ phase: "item", source: "opencode", completed: i + 1, total: sessionRows.length, sessions: sessions.length })
  }
  return sessions
}

function buildOpenCodeTurns(
  sessionId: string,
  sRow: OpenCodeSessionRow,
  msgs: ReadonlyArray<OpenCodeMsgRow>,
  partsByMsg: ReadonlyMap<string, OpenCodePartRow[]>,
): NormalizedTurn[] {
  const turns: NormalizedTurn[] = []
  let open: { id?: string; promptText?: string; startedAt: number; steps: Array<{ row: OpenCodeMsgRow; data: Record<string, unknown> }> } | undefined

  const close = () => {
    const steps = open?.steps ?? []
    if (open && steps.length > 0) {
      const first = steps[0]!.data
      const last = steps.at(-1)!.data
      const tools: NormalizedToolCall[] = []
      let uncachedInput = 0
      let output = 0
      let cacheRead = 0
      let cacheWrite = 0
      let reasoning = 0
      let costUsd = 0
      let endedAt = open.startedAt

      for (const { row, data } of steps) {
        const time = asRecord(data.time)
        const completed = typeof time.completed === "number" ? time.completed : typeof time.created === "number" ? time.created : row.time_created
        if (completed > endedAt) endedAt = completed
        costUsd += typeof data.cost === "number" ? data.cost : 0

        const tok = asRecord(data.tokens)
        const cache = asRecord(tok.cache)
        uncachedInput += typeof tok.input === "number" ? tok.input : 0
        cacheRead += typeof cache.read === "number" ? cache.read : 0
        cacheWrite += typeof cache.write === "number" ? cache.write : 0
        const rTok = typeof tok.reasoning === "number" ? tok.reasoning : 0
        reasoning += rTok
        output += (typeof tok.output === "number" ? tok.output : 0) + rTok

        // Tools may live either in session_part table or inline in data.content
        const partRows = partsByMsg.get(row.id) ?? []
        if (partRows.length > 0) {
          for (const pRow of partRows) {
            try {
              const pData = JSON.parse(pRow.data) as Record<string, unknown>
              tools.push(parseOpenCodeToolPart(pData, pRow.time_created, pRow.time_updated))
              if (pRow.time_updated > endedAt) endedAt = pRow.time_updated
            } catch {}
          }
        } else if (Array.isArray(data.content)) {
          for (const rawPart of data.content) {
            const pData = asRecord(rawPart)
            if (pData.type !== "tool") continue
            tools.push(parseOpenCodeToolPart(pData, row.time_created, completed))
          }
        }
      }

      const modelObj = asRecord(first.model)
      const modelId =
        typeof modelObj.id === "string" && modelObj.id
          ? modelObj.id
          : typeof first.model === "string"
            ? first.model
            : sRow.model || "opencode"
      const agent = typeof first.agent === "string" && first.agent ? first.agent : sRow.agent || "build"
      const outcome: TurnOutcome =
        last.finish === "error" || last.error ? "failed" : last.finish === "unknown" ? "interrupted" : "succeeded"

      turns.push({
        ...(open.id ? { id: open.id } : {}),
        sessionId,
        ...(open.promptText ? { promptText: open.promptText } : {}),
        startedAt: open.startedAt,
        endedAt,
        harness: "opencode",
        model: modelId,
        agent,
        outcome,
        tools,
        editedFiles: extractEditedFilesFromTools(tools),
        tokens: {
          input: uncachedInput + cacheRead + cacheWrite,
          output,
          cacheRead,
          cacheWrite,
          uncachedInput,
          reasoning,
        },
        costUsd,
        costEstimated: false,
        cacheEstimated: false,
      })
    }
    open = undefined
  }

  for (const row of msgs) {
    let data: Record<string, unknown> = {}
    try {
      data = JSON.parse(row.data) as Record<string, unknown>
    } catch {}
    if (row.type === "user") {
      close()
      const promptText = typeof data.text === "string" ? data.text.trim() : undefined
      open = {
        id: row.id,
        ...(promptText ? { promptText } : {}),
        startedAt: row.time_created,
        steps: [],
      }
    } else if (row.type === "assistant") {
      open ??= { startedAt: row.time_created, steps: [] }
      open.steps.push({ row, data })
    } else if (row.type === "compaction") {
      close()
    }
  }
  close()
  return turns
}

function parseOpenCodeToolPart(
  part: Record<string, unknown>,
  fallbackStart: number,
  fallbackEnd: number,
): NormalizedToolCall {
  const state = asRecord(part.state)
  const pTime = asRecord(part.time)
  const err = asRecord(state.error)
  const status =
    state.status === "error"
      ? "error"
      : state.status === "running"
        ? "running"
        : state.status === "pending"
          ? "pending"
          : "completed"
  return {
    ...(typeof part.id === "string" ? { id: part.id } : {}),
    name: typeof part.name === "string" ? part.name : typeof part.tool === "string" ? part.tool : "tool",
    input: asRecord(state.input),
    status,
    ...(status === "error"
      ? {
          errorType: err.type === "permission" ? "permission" : "tool",
          ...(typeof err.message === "string" ? { errorMessage: err.message } : {}),
        }
      : {}),
    createdAt: typeof pTime.created === "number" ? pTime.created : fallbackStart,
    completedAt: typeof pTime.completed === "number" ? pTime.completed : fallbackEnd,
  }
}

function collectOpenCodeV1(db: Database, hasParts: boolean, options: CollectOptions): NormalizedSession[] {
  const since = options.since ?? 0
  let rows: Array<{ id: string; parent_id?: string | null; directory: string; title?: string | null; time_created: number; time_updated: number }>
  try {
    rows = db
      .query<
        { id: string; parent_id?: string | null; directory: string; title?: string | null; time_created: number; time_updated: number },
        [number]
      >("SELECT id, parent_id, directory, title, time_created, time_updated FROM session WHERE time_updated >= ? ORDER BY time_updated DESC")
      .all(since)
  } catch {
    return []
  }

  const msgQuery = db.query<{ id: string; time_created: number; data: string }, [string]>(
    "SELECT id, time_created, data FROM message WHERE session_id = ? ORDER BY time_created ASC",
  )
  const partQuery = hasParts
    ? db.query<{ message_id: string; time_created: number; time_updated: number; data: string }, [string]>(
        "SELECT message_id, time_created, time_updated, data FROM part WHERE session_id = ?",
      )
    : undefined

  const sessions: NormalizedSession[] = []
  const onProgress = options.onProgress
  for (let i = 0; i < rows.length; i++) {
    const sRow = rows[i]!
    if (!matchesDirectoryFilter(sRow.directory, options.directory)) {
      if (onProgress) onProgress({ phase: "item", source: "opencode", completed: i + 1, total: rows.length, sessions: sessions.length })
      continue
    }
    const rawMsgs = msgQuery.all(sRow.id)
    if (rawMsgs.length === 0) {
      if (onProgress) onProgress({ phase: "item", source: "opencode", completed: i + 1, total: rows.length, sessions: sessions.length })
      continue
    }

    const normalizedMsgs: OpenCodeMsgRow[] = rawMsgs.map((m) => {
      let role = "assistant"
      try {
        const parsed = JSON.parse(m.data) as Record<string, unknown>
        if (parsed.role === "user") role = "user"
      } catch {}
      return { id: m.id, type: role, time_created: m.time_created, data: m.data }
    })

    const partsByMsg = new Map<string, OpenCodePartRow[]>()
    if (partQuery) {
      for (const p of partQuery.all(sRow.id)) {
        try {
          const parsed = JSON.parse(p.data) as Record<string, unknown>
          if (parsed.type !== "tool") continue
          const list = partsByMsg.get(p.message_id) ?? []
          list.push({ message_id: p.message_id, type: "tool", time_created: p.time_created, time_updated: p.time_updated, data: p.data })
          partsByMsg.set(p.message_id, list)
        } catch {}
      }
    }

    const sessionId = `opencode:${sRow.id}`
    const fakeV2: OpenCodeSessionRow = {
      id: sRow.id,
      parent_id: sRow.parent_id ?? null,
      directory: sRow.directory,
      title: sRow.title ?? null,
      agent: null,
      model: null,
      cost: 0,
      time_created: sRow.time_created,
      time_updated: sRow.time_updated,
    }
    const turns = buildOpenCodeTurns(sessionId, fakeV2, normalizedMsgs, partsByMsg).filter((t) => t.startedAt >= since)
    if (turns.length === 0) {
      if (onProgress) onProgress({ phase: "item", source: "opencode", completed: i + 1, total: rows.length, sessions: sessions.length })
      continue
    }

    sessions.push({
      id: sessionId,
      source: "opencode",
      nativeId: sRow.id,
      directory: sRow.directory,
      ...(sRow.title ? { title: sRow.title } : {}),
      harness: "opencode",
      model: turns.at(-1)?.model ?? "opencode",
      ...(sRow.parent_id ? { parentId: `opencode:${sRow.parent_id}`, isSubagent: true, subagentRole: "subagent" } : {}),
      createdAt: sRow.time_created,
      updatedAt: sRow.time_updated,
      turns,
    })
    if (onProgress) onProgress({ phase: "item", source: "opencode", completed: i + 1, total: rows.length, sessions: sessions.length })
  }
  return sessions
}
