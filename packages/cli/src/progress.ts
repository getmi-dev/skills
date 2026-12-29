// Zero-dependency compact step-checklist progress renderer for the Skills CLI.
// Writes exclusively to stderr on interactive TTYs (silent on --json, --quiet, and non-TTY pipes)
// and advances frames during both async waits and synchronous I/O callbacks.
import type { CollectProgressEvent, CollectorDataset, LocalSkillInventory } from "@mi-share/core"
import { resolveLogoColorDepth, type LogoColorDepth } from "./logo"

const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const
const ANSI_RESET = "\x1b[0m"
const ANSI_DIM = "\x1b[2m"
const ANSI_GREEN = "\x1b[32m"
const ANSI_YELLOW = "\x1b[33m"
const ANSI_RED = "\x1b[31m"
const ANSI_BLUE_256 = "\x1b[94m"
const ANSI_BRAND_TRUECOLOR = "\x1b[38;2;92;158;255m"
const ANSI_HIDE_CURSOR = "\x1b[?25l"
const ANSI_SHOW_CURSOR = "\x1b[?25h"
const ANSI_CLEAR_LINE = "\r\x1b[2K"
const ANSI_ESCAPE_RE = /\x1b\[[0-9;?]*[A-Za-z]/g

export interface ProgressStream {
  readonly isTTY?: boolean
  readonly columns?: number
  write(chunk: string): boolean | void
}

export interface ProgressTrackerOptions {
  readonly enabled?: boolean
  readonly stream?: ProgressStream
  readonly env?: NodeJS.ProcessEnv
  readonly now?: () => number
  readonly colorDepth?: LogoColorDepth
  readonly tickMs?: number
  readonly forceEnabled?: boolean
}

export interface StepUpdate {
  readonly label?: string
  readonly detail?: string
  readonly completed?: number
  readonly total?: number
  readonly unit?: string
  readonly immediate?: boolean
}

export interface ProgressStep {
  update(detailOrUpdate: string | StepUpdate): void
  succeed(detail?: string, label?: string): void
  warn(detail?: string, label?: string): void
  fail(detail?: string, label?: string): void
  clear(): void
}

export interface ProgressTracker {
  readonly enabled: boolean
  start(label: string, initial?: string | StepUpdate): ProgressStep
  finish(options?: { readonly blankLine?: boolean }): void
}

export function formatCount(n: number): string {
  return Math.max(0, Math.round(n)).toLocaleString("en-US")
}

export function formatElapsedMs(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "0.0s"
  if (ms < 1000) return `${Math.round(ms)}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`
  const totalSec = Math.floor(ms / 1000)
  const mins = Math.floor(totalSec / 60)
  const secs = totalSec % 60
  return `${mins}m ${secs}s`
}

export function shortServerLabel(server: string): string {
  return server.replace(/^https?:\/\//i, "").replace(/\/+$/, "")
}

export function formatProgressBar(
  completed: number,
  total: number,
  options: { readonly width?: number; readonly colorDepth?: LogoColorDepth } = {},
): string {
  const width = Math.max(4, options.width ?? 10)
  const depth = options.colorDepth ?? "none"
  const ratio = total > 0 ? Math.max(0, Math.min(1, completed / total)) : 0
  const filled = Math.round(ratio * width)
  const empty = Math.max(0, width - filled)

  const accent = depth === "truecolor" ? ANSI_BRAND_TRUECOLOR : depth === "ansi256" ? ANSI_BLUE_256 : ""
  const dim = depth !== "none" ? ANSI_DIM : ""
  const reset = depth !== "none" ? ANSI_RESET : ""

  const filledStr = "━".repeat(filled)
  const emptyStr = empty > 0 ? (filled > 0 && filled < width ? `╺${"─".repeat(empty - 1)}` : "─".repeat(empty)) : ""

  if (depth === "none") return `[${"=".repeat(filled)}${"-".repeat(empty)}]`
  return `${filledStr ? `${accent}${filledStr}${reset}` : ""}${emptyStr ? `${dim}${emptyStr}${reset}` : ""}`
}

function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE_RE, "")
}

function truncateVisible(text: string, maxCols: number): string {
  const visible = stripAnsi(text)
  if (visible.length <= maxCols) return text
  if (maxCols <= 3) return visible.slice(0, Math.max(0, maxCols))

  let out = ""
  let count = 0
  let i = 0
  const limit = maxCols - 1
  while (i < text.length && count < limit) {
    if (text[i] === "\x1b" && text[i + 1] === "[") {
      const end = text.indexOf("m", i)
      if (end !== -1) {
        out += text.slice(i, end + 1)
        i = end + 1
        continue
      }
    }
    out += text[i]!
    count++
    i++
  }
  return `${out}…${text.includes("\x1b[") ? ANSI_RESET : ""}`
}

export function shouldEnableProgress(
  options: Pick<ProgressTrackerOptions, "enabled" | "stream" | "env" | "forceEnabled"> = {},
): { readonly enabled: boolean; readonly interactive: boolean } {
  if (options.enabled === false) return { enabled: false, interactive: false }
  const env = options.env ?? process.env
  const noProg = env.MI_SKILLS_NO_PROGRESS?.trim().toLowerCase()
  if (noProg === "1" || noProg === "true") return { enabled: false, interactive: false }

  const forceEnv = env.MI_SKILLS_PROGRESS?.trim().toLowerCase()
  if (forceEnv === "plain") return { enabled: true, interactive: false }
  if (options.forceEnabled || forceEnv === "1" || forceEnv === "true") {
    return { enabled: true, interactive: true }
  }

  const stream = options.stream ?? process.stderr
  if (stream.isTTY && env.TERM !== "dumb") {
    return { enabled: true, interactive: true }
  }
  return { enabled: false, interactive: false }
}

const NOOP_STEP: ProgressStep = {
  update() {},
  succeed() {},
  warn() {},
  fail() {},
  clear() {},
}

export function createProgressTracker(options: ProgressTrackerOptions = {}): ProgressTracker {
  const stream = options.stream ?? process.stderr
  const env = options.env ?? process.env
  const now = options.now ?? (() => performance.now())
  const tickMs = Math.max(40, options.tickMs ?? 80)
  const mode = shouldEnableProgress({
    enabled: options.enabled,
    stream,
    env,
    forceEnabled: options.forceEnabled,
  })

  if (!mode.enabled) {
    return {
      enabled: false,
      start: () => NOOP_STEP,
      finish: () => {},
    }
  }

  const depth: LogoColorDepth =
    options.colorDepth ?? (mode.interactive ? resolveLogoColorDepth(stream, env) : "none")
  const useColor = depth !== "none"
  const accent = depth === "truecolor" ? ANSI_BRAND_TRUECOLOR : depth === "ansi256" ? ANSI_BLUE_256 : ""
  const dim = useColor ? ANSI_DIM : ""
  const green = useColor ? ANSI_GREEN : ""
  const yellow = useColor ? ANSI_YELLOW : ""
  const red = useColor ? ANSI_RED : ""
  const reset = useColor ? ANSI_RESET : ""

  let printedCount = 0
  let finished = false
  let cursorHidden = false
  let activeCleanup: (() => void) | null = null

  const hideCursor = () => {
    if (!mode.interactive || cursorHidden) return
    cursorHidden = true
    stream.write(ANSI_HIDE_CURSOR)
  }

  const showCursor = () => {
    if (!mode.interactive || !cursorHidden) return
    cursorHidden = false
    stream.write(ANSI_SHOW_CURSOR)
  }

  const onProcessExit = () => {
    showCursor()
  }
  let exitListenerAttached = false
  const ensureExitListener = () => {
    if (!mode.interactive || exitListenerAttached) return
    exitListenerAttached = true
    process.once("exit", onProcessExit)
  }
  const detachExitListener = () => {
    if (!exitListenerAttached) return
    exitListenerAttached = false
    process.off("exit", onProcessExit)
  }

  const start = (initialLabel: string, initial?: string | StepUpdate): ProgressStep => {
    if (activeCleanup) {
      activeCleanup()
      activeCleanup = null
    }

    const startedAt = now()
    let label = initialLabel
    let detail = typeof initial === "string" ? initial : (initial?.detail ?? "")
    let completed = typeof initial === "object" ? initial.completed : undefined
    let total = typeof initial === "object" ? initial.total : undefined
    let unit = typeof initial === "object" ? initial.unit : undefined
    let frameIdx = 0
    let lastRenderAt = 0
    let settled = false
    let timer: ReturnType<typeof setInterval> | null = null

    const maxCols = Math.max(48, (stream.columns ?? 104) - 2)

    const buildActiveLine = (elapsedMs: number): string => {
      const spinner = mode.interactive
        ? `${accent}${SPINNER_FRAMES[frameIdx % SPINNER_FRAMES.length]}${reset}`
        : "-"
      const parts: string[] = [`${spinner} ${label}`]
      if (detail) {
        parts.push(`${dim}· ${detail}${reset}`)
      }
      if (typeof completed === "number" && typeof total === "number" && total > 0) {
        const clamped = Math.max(0, Math.min(total, completed))
        const bar = formatProgressBar(clamped, total, { width: 10, colorDepth: depth })
        const counter = `${formatCount(clamped)}/${formatCount(total)}${unit ? ` ${unit}` : ""}`
        parts.push(`${bar} ${dim}${counter}${reset}`)
      }
      if (elapsedMs >= 200) {
        parts.push(`${dim}${formatElapsedMs(elapsedMs)}${reset}`)
      }
      return truncateVisible(parts.join(" "), maxCols)
    }

    const renderActive = (force = false) => {
      if (settled || !mode.interactive) return
      const t = now()
      if (!force && t - lastRenderAt < tickMs) return
      if (!force) frameIdx = (frameIdx + 1) % SPINNER_FRAMES.length
      lastRenderAt = t
      hideCursor()
      stream.write(`${ANSI_CLEAR_LINE}${buildActiveLine(t - startedAt)}`)
    }

    const stopTimer = () => {
      if (timer) {
        clearInterval(timer)
        timer = null
      }
    }

    const settle = (kind: "ok" | "warn" | "fail" | "clear", finalDetail?: string, finalLabel?: string) => {
      if (settled) return
      settled = true
      stopTimer()
      if (activeCleanup === settleFallback) activeCleanup = null

      if (kind === "clear") {
        if (mode.interactive) {
          stream.write(ANSI_CLEAR_LINE)
          showCursor()
        }
        return
      }

      const elapsedMs = now() - startedAt
      const resolvedLabel = finalLabel ?? label
      const resolvedDetail = finalDetail !== undefined ? finalDetail : detail
      const glyph =
        kind === "ok"
          ? `${green}✓${reset}`
          : kind === "warn"
            ? `${yellow}!${reset}`
            : `${red}✗${reset}`
      const detailPart = resolvedDetail ? ` ${dim}· ${resolvedDetail}${reset}` : ""
      const timePart = elapsedMs >= 25 ? `  ${dim}${formatElapsedMs(elapsedMs)}${reset}` : ""
      const line = `${glyph} ${resolvedLabel}${detailPart}${timePart}`

      if (mode.interactive) {
        stream.write(`${ANSI_CLEAR_LINE}${line}\n`)
        showCursor()
      } else {
        stream.write(`${line}\n`)
      }
      printedCount++
    }

    const settleFallback = () => settle("clear")
    activeCleanup = settleFallback

    if (mode.interactive) {
      ensureExitListener()
      renderActive(true)
      timer = setInterval(() => {
        if (!settled) renderActive(false)
      }, tickMs)
      if (typeof timer.unref === "function") timer.unref()
    }

    return {
      update(detailOrUpdate) {
        if (settled) return
        let immediate = false
        if (typeof detailOrUpdate === "string") {
          detail = detailOrUpdate
        } else {
          if (detailOrUpdate.label !== undefined) label = detailOrUpdate.label
          if (detailOrUpdate.detail !== undefined) detail = detailOrUpdate.detail
          if (detailOrUpdate.completed !== undefined) completed = detailOrUpdate.completed
          if (detailOrUpdate.total !== undefined) total = detailOrUpdate.total
          if (detailOrUpdate.unit !== undefined) unit = detailOrUpdate.unit
          immediate = Boolean(detailOrUpdate.immediate)
        }
        renderActive(immediate)
      },
      succeed(finalDetail, finalLabel) {
        settle("ok", finalDetail, finalLabel)
      },
      warn(finalDetail, finalLabel) {
        settle("warn", finalDetail, finalLabel)
      },
      fail(finalDetail, finalLabel) {
        settle("fail", finalDetail, finalLabel)
      },
      clear() {
        settle("clear")
      },
    }
  }

  const finish = (finishOpts: { readonly blankLine?: boolean } = {}) => {
    if (finished) return
    finished = true
    if (activeCleanup) {
      activeCleanup()
      activeCleanup = null
    }
    showCursor()
    detachExitListener()
    if (printedCount > 0 && finishOpts.blankLine !== false) {
      stream.write("\n")
    }
  }

  return {
    enabled: true,
    start,
    finish,
  }
}

/**
 * Wires `collectAllHarnesses` progress events directly into a `ProgressStep`,
 * showing `[i/N] · <harness>` plus per-file/session bar & counts.
 */
export function createCollectProgressUpdater(
  step: ProgressStep,
  baseLabel = "Scanning harnesses",
): (event: CollectProgressEvent) => void {
  return (event) => {
    const idxPart =
      event.sourceIndex !== undefined && event.sourceTotal !== undefined
        ? ` [${event.sourceIndex}/${event.sourceTotal}]`
        : ""
    if (event.phase === "start") {
      step.update({
        label: `${baseLabel}${idxPart}`,
        detail: event.source,
        completed: 0,
        total: 0,
        immediate: true,
      })
      return
    }
    if (event.phase === "item") {
      step.update({
        label: `${baseLabel}${idxPart}`,
        detail: event.source,
        completed: event.completed ?? 0,
        total: event.total ?? 0,
      })
      return
    }
    if (event.phase === "done") {
      step.update({
        label: `${baseLabel}${idxPart}`,
        detail:
          event.sessions && event.sessions > 0
            ? `${event.source} (${formatCount(event.sessions)} sessions)`
            : event.source,
        completed: 0,
        total: 0,
      })
    }
  }
}

export function summarizeCollectorDataset(dataset: CollectorDataset): string {
  const activeSources = dataset.sources.filter((s) => s.sessions > 0).length
  const totalSessions = dataset.sources.reduce((sum, s) => sum + s.sessions, 0)
  const totalTurns = dataset.sources.reduce((sum, s) => sum + s.turns, 0)
  const totalSources = dataset.sources.length
  if (totalSessions === 0) {
    return `0 sessions across ${totalSources} harness${totalSources === 1 ? "" : "es"}`
  }
  return `${activeSources}/${totalSources} active · ${formatCount(totalSessions)} sessions, ${formatCount(totalTurns)} turns`
}

export function summarizeInventory(inventory: LocalSkillInventory): string {
  const parts: string[] = [
    `${formatCount(inventory.skills.length)} skill${inventory.skills.length === 1 ? "" : "s"}`,
  ]
  if (inventory.agents.length > 0) {
    parts.push(`${formatCount(inventory.agents.length)} agent${inventory.agents.length === 1 ? "" : "s"}`)
  }
  if (inventory.rules.length > 0) {
    parts.push(`${formatCount(inventory.rules.length)} rule${inventory.rules.length === 1 ? "" : "s"}`)
  }
  if (inventory.mcpServers.length > 0) {
    parts.push(`${formatCount(inventory.mcpServers.length)} MCP`)
  }
  return parts.join(", ")
}
