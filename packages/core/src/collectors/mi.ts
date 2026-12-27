// Read-only collector for Mi (`~/.local/share/mi/mi.db`).
// Unlocks exact per-turn events, undos, diff-kept file snapshots, permission wait times, and cross-harness sessions.
import { Database } from "bun:sqlite"
import { existsSync } from "node:fs"
import path from "node:path"
import {
  emptyTokens,
  extractEditedFilesFromTools,
  type CollectOptions,
  type CollectorOutput,
  type NormalizedLostTurn,
  type NormalizedNativeRef,
  type NormalizedSession,
  type NormalizedToolCall,
  type NormalizedTurn,
  type NormalizedUndoEvent,
  type TurnOutcome,
} from "../model"
import { asRecord, defaultHomeDir, defaultMiDataDir, matchesDirectoryFilter } from "./fs-utils"

interface MiSessionRecord {
  id: string
  directory: string
  project?: string
  title?: string
  harness: string
  model: string
  agent?: string
  customAgent?: string
  created: number
  updated: number
  cost?: number
  parent?: string
  utility?: boolean
  natives?: Array<{ harness: string; id: string }>
  imported?: { harness: string; id: string }
}

interface MiTurnRecord {
  sessionID: string
  messageID: string
  files?: string[]
}

interface MiStatsEvent {
  kind: "turn" | "undo"
  time: number
  session: string
  message?: string
  harness: string
  model?: string
  started?: number
  outcome?: TurnOutcome
  cost?: number
  turns?: number
  requests?: number
  tokens?: {
    input: number
    output: number
    cacheRead?: number
    cacheWrite?: number
    uncachedInput?: number
    reasoning?: number
  }
}

const NO_COST_HARNESSES = new Set(["codex", "antigravity", "muse"])

function effectiveEventCost(event: MiStatsEvent): number {
  const tokens = event.tokens
  if (event.requests === 0 && (tokens?.input ?? 0) === 0 && (tokens?.output ?? 0) === 0) return 0
  return event.cost ?? 0
}

export function collectMi(options: CollectOptions = {}): CollectorOutput {
  const homeDir = defaultHomeDir(options.homeDir)
  const dataDir = defaultMiDataDir(homeDir, options.miDataDir)
  const dbPath = path.join(dataDir, "mi.db")
  if (!existsSync(dbPath)) {
    return { source: "mi", sessions: [] }
  }

  let db: Database | undefined
  try {
    db = new Database(dbPath, { readonly: true, strict: true })
    db.run("PRAGMA busy_timeout = 3000")
    const hasEventsTable = Boolean(
      db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'events'").get(),
    )
    const hasTurnsTable = Boolean(
      db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'turns'").get(),
    )

    const sessionRows = db.query<{ data: string }, []>("SELECT data FROM sessions ORDER BY updated DESC").all()
    const allRecords: MiSessionRecord[] = []
    for (const row of sessionRows) {
      try {
        allRecords.push(JSON.parse(row.data) as MiSessionRecord)
      } catch {}
    }
    const byId = new Map(allRecords.map((r) => [r.id, r]))

    const rawEvents: MiStatsEvent[] = hasEventsTable
      ? db
          .query<{ data: string }, []>("SELECT data FROM events ORDER BY time")
          .all()
          .flatMap((row) => {
            try {
              return [JSON.parse(row.data) as MiStatsEvent]
            } catch {
              return []
            }
          })
      : []

    const turnEvents = rawEvents.filter((e) => e.kind === "turn")
    const eventsBySession = new Map<string, MiStatsEvent[]>()
    for (const ev of turnEvents) {
      const list = eventsBySession.get(ev.session) ?? []
      list.push(ev)
      eventsBySession.set(ev.session, list)
    }

    const undoRecordingSince = rawEvents.length
      ? rawEvents.reduce((earliest, ev) => Math.min(earliest, ev.kind === "turn" ? (ev.started ?? ev.time) : ev.time), Infinity)
      : undefined

    const since = options.since ?? 0
    const matchedEvents = new Set<MiStatsEvent>()
    const sessions: NormalizedSession[] = []

    const msgQuery = db.query<{ data: string }, [string]>("SELECT data FROM messages WHERE session = ? ORDER BY seq")
    const turnRecQuery = hasTurnsTable
      ? db.query<{ data: string }, [string]>("SELECT data FROM turns WHERE session = ?")
      : undefined

    for (const record of allRecords) {
      if (record.utility) continue
      if (!matchesDirectoryFilter(record.directory, options.directory, record.project)) continue
      if (record.updated < since) continue

      const msgRows = msgQuery.all(record.id)
      const messages = msgRows.flatMap((row) => {
        try {
          return [JSON.parse(row.data) as Record<string, unknown>]
        } catch {
          return []
        }
      })

      const turnFilesByMsg = new Map<string, string[]>()
      if (turnRecQuery) {
        for (const row of turnRecQuery.all(record.id)) {
          try {
            const tr = JSON.parse(row.data) as MiTurnRecord
            if (tr.messageID && Array.isArray(tr.files)) {
              turnFilesByMsg.set(tr.messageID, tr.files)
            }
          } catch {}
        }
      }

      const ownEvents = eventsBySession.get(record.id) ?? []
      const eventsByMessage = new Map<string | undefined, MiStatsEvent[]>()
      for (const ev of ownEvents) {
        const list = eventsByMessage.get(ev.message) ?? []
        list.push(ev)
        eventsByMessage.set(ev.message, list)
      }

      const rawTurns = extractMiTurns(record, messages, turnFilesByMsg)
      if (rawTurns.length === 0) continue

      // Enrich turns with per-turn events
      const enrichedTurns: NormalizedTurn[] = rawTurns.map((turn) => {
        const ev = (eventsByMessage.get(turn.id) ?? []).find(
          (item) =>
            !matchedEvents.has(item) &&
            (turn.id !== undefined
              ? item.message === turn.id
              : item.message === undefined && (item.started ?? item.time) <= turn.startedAt + 1000 && item.time >= turn.startedAt),
        )
        if (!ev) return turn
        matchedEvents.add(ev)
        const hasCacheBreakdown =
          ev.tokens?.cacheRead !== undefined || ev.tokens?.cacheWrite !== undefined || ev.tokens?.uncachedInput !== undefined
        return {
          ...turn,
          costUsd: effectiveEventCost(ev),
          costEstimated: false,
          cacheEstimated: hasCacheBreakdown ? false : turn.cacheEstimated,
          outcome: ev.outcome ?? turn.outcome,
          tokens: {
            input: ev.tokens?.input ?? turn.tokens.input,
            output: ev.tokens?.output ?? turn.tokens.output,
            cacheRead: ev.tokens?.cacheRead ?? turn.tokens.cacheRead,
            cacheWrite: ev.tokens?.cacheWrite ?? turn.tokens.cacheWrite,
            uncachedInput: ev.tokens?.uncachedInput ?? turn.tokens.uncachedInput,
            reasoning: ev.tokens?.reasoning ?? turn.tokens.reasoning,
          },
        }
      })

      // Spread legacy session-level cost onto estimated turns
      const legacyIndices = enrichedTurns.flatMap((t, idx) => (t.costEstimated ? [idx] : []))
      const recordedCost = ownEvents.reduce((sum, ev) => sum + (ev.cost ?? 0), 0)
      const unrecorded = Math.max(0, (record.cost ?? 0) - recordedCost)
      if (legacyIndices.length > 0 && unrecorded > 0) {
        const costHarnesses = new Set(ownEvents.filter((ev) => effectiveEventCost(ev) > 0).map((ev) => ev.harness))
        const eligible =
          costHarnesses.size > 0
            ? legacyIndices.filter((i) => costHarnesses.has(enrichedTurns[i]!.harness))
            : legacyIndices.filter((i) => !NO_COST_HARNESSES.has(enrichedTurns[i]!.harness))
        const targets = eligible.length > 0 ? eligible : legacyIndices
        const perTurn = unrecorded / targets.length
        for (const i of targets) {
          enrichedTurns[i] = { ...enrichedTurns[i]!, costUsd: perTurn }
        }
      }

      const filteredTurns = enrichedTurns.filter((t) => t.startedAt >= since)
      if (filteredTurns.length === 0) continue

      const nativeRefs: NormalizedNativeRef[] = []
      if (Array.isArray(record.natives)) {
        for (const ref of record.natives) {
          if (ref.harness && ref.id) nativeRefs.push({ harness: ref.harness, id: ref.id })
        }
      }
      if (record.imported?.harness && record.imported?.id) {
        nativeRefs.push({ harness: record.imported.harness, id: record.imported.id })
      }

      const subagentRole = record.parent
        ? record.customAgent || (record.agent && record.agent !== "build" && record.agent !== "plan" ? record.agent : "subagent")
        : undefined

      sessions.push({
        id: record.id,
        source: "mi",
        nativeId: record.id,
        nativeRefs,
        directory: record.directory,
        ...(record.project ? { project: record.project } : {}),
        ...(record.title ? { title: record.title } : {}),
        harness: record.harness,
        model: record.model,
        ...(record.agent ? { agent: record.agent } : {}),
        ...(record.customAgent ? { customAgent: record.customAgent } : {}),
        ...(record.parent ? { parentId: record.parent, isSubagent: true, subagentRole } : {}),
        createdAt: record.created,
        updatedAt: record.updated,
        turns: filteredTurns,
      })
    }

    // Lost turns (undone or deleted sessions)
    const lostTurns: NormalizedLostTurn[] = []
    for (const ev of turnEvents) {
      if (matchedEvents.has(ev) || (ev.started ?? ev.time) < since) continue
      const rec = byId.get(ev.session)
      if (rec && !matchesDirectoryFilter(rec.directory, options.directory, rec.project)) continue
      if (!rec && options.directory) continue
      lostTurns.push({
        sessionId: ev.session,
        ...(rec ? { directory: rec.project ?? rec.directory } : {}),
        harness: ev.harness,
        model: ev.model ?? "",
        startedAt: ev.started ?? ev.time,
        endedAt: ev.time,
        outcome: ev.outcome ?? "succeeded",
        costUsd: effectiveEventCost(ev),
        tokens: {
          input: ev.tokens?.input ?? 0,
          output: ev.tokens?.output ?? 0,
          ...(ev.tokens?.cacheRead !== undefined ? { cacheRead: ev.tokens.cacheRead } : {}),
          ...(ev.tokens?.cacheWrite !== undefined ? { cacheWrite: ev.tokens.cacheWrite } : {}),
          ...(ev.tokens?.uncachedInput !== undefined ? { uncachedInput: ev.tokens.uncachedInput } : {}),
          ...(ev.tokens?.reasoning !== undefined ? { reasoning: ev.tokens.reasoning } : {}),
        },
      })
    }

    // Undo events
    const undoEvents: NormalizedUndoEvent[] = []
    for (const ev of rawEvents) {
      if (ev.kind !== "undo" || ev.time < since || !ev.turns) continue
      const rec = byId.get(ev.session)
      if (rec && !matchesDirectoryFilter(rec.directory, options.directory, rec.project)) continue
      if (!rec && options.directory) continue
      undoEvents.push({
        sessionId: ev.session,
        ...(rec ? { directory: rec.project ?? rec.directory } : {}),
        harness: ev.harness,
        ...(rec?.model ? { model: rec.model } : {}),
        turns: ev.turns,
        time: ev.time,
      })
    }

    return {
      source: "mi",
      sessions,
      lostTurns,
      undoEvents,
      ...(undoRecordingSince !== undefined && Number.isFinite(undoRecordingSince) ? { undoRecordingSince } : {}),
    }
  } catch (error) {
    return {
      source: "mi",
      sessions: [],
      error: error instanceof Error ? error.message : String(error),
    }
  } finally {
    try {
      db?.close()
    } catch {}
  }
}

function extractMiTurns(
  record: MiSessionRecord,
  messages: ReadonlyArray<Record<string, unknown>>,
  turnFilesByMsg: ReadonlyMap<string, string[]>,
): NormalizedTurn[] {
  const turns: NormalizedTurn[] = []
  let open: { id?: string; promptText?: string; startedAt: number; steps: Record<string, unknown>[] } | undefined

  const close = () => {
    const steps = open?.steps ?? []
    if (open && steps.length > 0) {
      const first = steps[0]!
      const last = steps.at(-1)!
      const tools: NormalizedToolCall[] = []
      let cacheRead = 0
      let cacheWrite = 0
      let uncachedInput = 0
      let reasoning = 0
      let output = 0
      let costUsd = 0
      let endedAt = open.startedAt

      for (const step of steps) {
        const time = asRecord(step.time)
        const completed = typeof time.completed === "number" ? time.completed : typeof time.created === "number" ? time.created : open.startedAt
        if (completed > endedAt) endedAt = completed
        costUsd += typeof step.cost === "number" ? step.cost : 0

        const tok = asRecord(step.tokens)
        const cache = asRecord(tok.cache)
        const cr = typeof cache.read === "number" ? cache.read : 0
        const cw = typeof cache.write === "number" ? cache.write : 0
        const inp = typeof tok.input === "number" ? tok.input : 0
        const out = typeof tok.output === "number" ? tok.output : 0
        const reas = typeof tok.reasoning === "number" ? tok.reasoning : 0
        cacheRead += cr
        cacheWrite += cw
        uncachedInput += inp
        reasoning += reas
        output += out + reas

        const parts = Array.isArray(step.content) ? step.content : []
        for (const rawPart of parts) {
          const part = asRecord(rawPart)
          if (part.type !== "tool") continue
          const state = asRecord(part.state)
          const pTime = asRecord(part.time)
          const metadata = asRecord(state.metadata)
          const permRaw = asRecord(metadata.permission)
          const errRaw = asRecord(state.error)
          const toolCompleted = typeof pTime.completed === "number" ? pTime.completed : undefined
          const toolCreated = typeof pTime.created === "number" ? pTime.created : undefined
          if (toolCompleted && toolCompleted > endedAt) endedAt = toolCompleted

          tools.push({
            ...(typeof part.id === "string" ? { id: part.id } : {}),
            name: typeof part.name === "string" ? part.name : "tool",
            input: asRecord(state.input),
            status: state.status === "error" ? "error" : state.status === "running" ? "running" : state.status === "pending" ? "pending" : "completed",
            ...(state.status === "error"
              ? {
                  errorType: errRaw.type === "permission" ? "permission" : "tool",
                  ...(typeof errRaw.message === "string" ? { errorMessage: errRaw.message } : {}),
                }
              : {}),
            ...(toolCreated !== undefined ? { createdAt: toolCreated } : {}),
            ...(toolCompleted !== undefined ? { completedAt: toolCompleted } : {}),
            ...(Object.keys(permRaw).length > 0
              ? {
                  permission: {
                    ...(typeof permRaw.effect === "string" ? { effect: permRaw.effect } : {}),
                    ...(typeof permRaw.rule === "string" ? { rule: permRaw.rule } : {}),
                    ...(typeof permRaw.waited === "number" ? { waitedMs: permRaw.waited } : {}),
                  },
                }
              : {}),
          })
        }
      }

      const firstModel = asRecord(first.model)
      const harness = typeof firstModel.providerID === "string" ? firstModel.providerID : record.harness
      const model = typeof firstModel.id === "string" ? firstModel.id : record.model
      const agent = typeof first.agent === "string" && first.agent ? first.agent : record.customAgent || record.agent || "build"
      const outcome: TurnOutcome =
        last.finish === "error" || last.error ? "failed" : last.finish === "unknown" ? "interrupted" : "succeeded"

      const snapshotFiles = open.id ? turnFilesByMsg.get(open.id) : undefined
      const editedFiles = snapshotFiles?.length ? snapshotFiles : extractEditedFilesFromTools(tools)

      turns.push({
        ...(open.id ? { id: open.id } : {}),
        sessionId: record.id,
        ...(open.promptText ? { promptText: open.promptText } : {}),
        startedAt: open.startedAt,
        endedAt,
        harness,
        model,
        agent,
        outcome,
        tools,
        editedFiles,
        tokens: {
          input: uncachedInput + cacheRead + cacheWrite,
          output,
          cacheRead,
          cacheWrite,
          uncachedInput,
          reasoning,
        },
        costUsd,
        costEstimated: true,
        cacheEstimated: true,
      })
    }
    open = undefined
  }

  for (const msg of messages) {
    const type = msg.type
    const time = asRecord(msg.time)
    const created = typeof time.created === "number" ? time.created : record.created
    if (type === "user") {
      close()
      open = {
        ...(typeof msg.id === "string" ? { id: msg.id } : {}),
        ...(typeof msg.text === "string" ? { promptText: msg.text } : {}),
        startedAt: created,
        steps: [],
      }
    } else if (type === "assistant") {
      open ??= { startedAt: created, steps: [] }
      open.steps.push(msg)
    } else if (type === "compaction") {
      close()
    }
  }
  close()
  return turns
}
