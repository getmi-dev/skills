// Zero-dependency interactive TTY prompt helpers (single-select & multi-select) with graceful non-raw fallback.
import { createInterface } from "node:readline"
import { supportsColor } from "./logo"

export interface PromptChoice<T extends string = string> {
  readonly value: T
  readonly label: string
  readonly hint?: string
  readonly checked?: boolean
}

export interface InstallPromptAdapter {
  select<T extends string>(
    message: string,
    choices: ReadonlyArray<PromptChoice<T>>,
    defaultIndex?: number,
  ): Promise<T | null>
  multiSelect<T extends string>(
    message: string,
    choices: ReadonlyArray<PromptChoice<T>>,
    options?: { readonly allowEmpty?: boolean; readonly emptyLabel?: string },
  ): Promise<T[] | null>
}

const ANSI_RESET = "\x1b[0m"
const ANSI_BOLD = "\x1b[1m"
const ANSI_DIM = "\x1b[2m"
const ANSI_BLUE = "\x1b[94m"
const ANSI_GREEN = "\x1b[32m"
const ANSI_HIDE_CURSOR = "\x1b[?25l"
const ANSI_SHOW_CURSOR = "\x1b[?25h"

function colorize(text: string, code: string, enabled: boolean): string {
  return enabled ? `${code}${text}${ANSI_RESET}` : text
}

function clearRenderedLines(lineCount: number, out: NodeJS.WriteStream): void {
  if (lineCount <= 0) return
  out.write(`\x1b[${lineCount}A`)
  for (let i = 0; i < lineCount; i++) {
    out.write("\x1b[2K\r")
    if (i < lineCount - 1) out.write("\x1b[1B")
  }
  out.write(`\x1b[${lineCount - 1}A\r`)
}

function tokenizeKeys(chunk: string): string[] {
  const keys: string[] = []
  let i = 0
  while (i < chunk.length) {
    if (chunk[i] === "\x1b") {
      if (chunk[i + 1] === "[" && i + 2 < chunk.length) {
        keys.push(chunk.slice(i, i + 3))
        i += 3
        continue
      }
      keys.push("\x1b")
      i += 1
      continue
    }
    keys.push(chunk[i]!)
    i += 1
  }
  return keys
}

function runRawSelect<T extends string>(
  message: string,
  choices: ReadonlyArray<PromptChoice<T>>,
  defaultIndex: number,
  input: NodeJS.ReadStream,
  output: NodeJS.WriteStream,
): Promise<T | null> {
  const color = supportsColor(output)
  let cursor = Math.max(0, Math.min(choices.length - 1, defaultIndex))
  let renderedLines = 0

  const render = () => {
    if (renderedLines > 0) clearRenderedLines(renderedLines, output)
    const lines: string[] = []
    lines.push(`${colorize("◆", ANSI_BLUE, color)} ${colorize(message, ANSI_BOLD, color)}`)
    for (let i = 0; i < choices.length; i++) {
      const c = choices[i]!
      const active = i === cursor
      const bullet = active ? colorize("●", ANSI_BLUE, color) : colorize("○", ANSI_DIM, color)
      const label = active ? colorize(c.label, ANSI_BOLD, color) : c.label
      const hint = c.hint ? ` ${colorize(`(${c.hint})`, ANSI_DIM, color)}` : ""
      lines.push(`  ${bullet} ${label}${hint}`)
    }
    lines.push(colorize("  ↑/↓ move · Enter select · Esc cancel", ANSI_DIM, color))
    output.write(`${lines.join("\n")}\n`)
    renderedLines = lines.length
  }

  return new Promise((resolve) => {
    const wasRaw = Boolean(input.isRaw)
    output.write(ANSI_HIDE_CURSOR)
    input.setRawMode(true)
    input.resume()
    render()

    let done = false
    const finish = (result: T | null) => {
      if (done) return
      done = true
      input.off("data", onData)
      try {
        input.setRawMode(wasRaw)
      } catch {}
      input.pause()
      if (renderedLines > 0) clearRenderedLines(renderedLines, output)
      output.write(ANSI_SHOW_CURSOR)
      if (result !== null) {
        const chosen = choices.find((c) => c.value === result)
        output.write(
          `${colorize("◇", ANSI_GREEN, color)} ${message}: ${colorize(chosen?.label ?? result, ANSI_BOLD, color)}\n`,
        )
      } else {
        output.write(`${colorize("×", ANSI_DIM, color)} ${message}: cancelled\n`)
      }
      resolve(result)
    }

    const onData = (buf: Buffer | string) => {
      const chunk = typeof buf === "string" ? buf : buf.toString("utf8")
      for (const key of tokenizeKeys(chunk)) {
        if (done) return
        if (key === "\x03" || key === "\x1b") {
          finish(null)
          return
        }
        if (key === "\r" || key === "\n") {
          finish(choices[cursor]!.value)
          return
        }
        if (key === "\x1b[A" || key === "k" || key === "K") {
          cursor = (cursor - 1 + choices.length) % choices.length
          render()
          continue
        }
        if (key === "\x1b[B" || key === "j" || key === "J") {
          cursor = (cursor + 1) % choices.length
          render()
          continue
        }
        const digit = Number(key)
        if (Number.isInteger(digit) && digit >= 1 && digit <= choices.length) {
          cursor = digit - 1
          render()
        }
      }
    }

    input.on("data", onData)
  })
}

function runRawMultiSelect<T extends string>(
  message: string,
  choices: ReadonlyArray<PromptChoice<T>>,
  options: { readonly allowEmpty?: boolean; readonly emptyLabel?: string },
  input: NodeJS.ReadStream,
  output: NodeJS.WriteStream,
): Promise<T[] | null> {
  const color = supportsColor(output)
  let cursor = 0
  const selected = new Set<number>()
  choices.forEach((c, idx) => {
    if (c.checked) selected.add(idx)
  })
  let renderedLines = 0
  let warnMsg = ""

  const render = () => {
    if (renderedLines > 0) clearRenderedLines(renderedLines, output)
    const lines: string[] = []
    lines.push(`${colorize("◆", ANSI_BLUE, color)} ${colorize(message, ANSI_BOLD, color)}`)
    for (let i = 0; i < choices.length; i++) {
      const c = choices[i]!
      const active = i === cursor
      const checked = selected.has(i)
      const pointer = active ? colorize("❯", ANSI_BLUE, color) : " "
      const box = checked ? colorize("◼", ANSI_BLUE, color) : colorize("◻", ANSI_DIM, color)
      const label = active ? colorize(c.label, ANSI_BOLD, color) : c.label
      const hint = c.hint ? ` ${colorize(`(${c.hint})`, ANSI_DIM, color)}` : ""
      lines.push(` ${pointer} ${box} ${label}${hint}`)
    }
    const help = warnMsg
      ? colorize(`  ${warnMsg}`, ANSI_BLUE, color)
      : colorize("  ↑/↓ move · Space toggle · a all · Enter confirm · Esc cancel", ANSI_DIM, color)
    lines.push(help)
    output.write(`${lines.join("\n")}\n`)
    renderedLines = lines.length
  }

  return new Promise((resolve) => {
    const wasRaw = Boolean(input.isRaw)
    output.write(ANSI_HIDE_CURSOR)
    input.setRawMode(true)
    input.resume()
    render()

    let done = false
    const finish = (result: T[] | null) => {
      if (done) return
      done = true
      input.off("data", onData)
      try {
        input.setRawMode(wasRaw)
      } catch {}
      input.pause()
      if (renderedLines > 0) clearRenderedLines(renderedLines, output)
      output.write(ANSI_SHOW_CURSOR)
      if (result !== null) {
        const summary =
          result.length === 0
            ? options.emptyLabel ?? "none"
            : result.map((v) => choices.find((c) => c.value === v)?.label ?? v).join(", ")
        output.write(`${colorize("◇", ANSI_GREEN, color)} ${message}: ${colorize(summary, ANSI_BOLD, color)}\n`)
      } else {
        output.write(`${colorize("×", ANSI_DIM, color)} ${message}: cancelled\n`)
      }
      resolve(result)
    }

    const onData = (buf: Buffer | string) => {
      const chunk = typeof buf === "string" ? buf : buf.toString("utf8")
      for (const key of tokenizeKeys(chunk)) {
        if (done) return
        warnMsg = ""
        if (key === "\x03" || key === "\x1b") {
          finish(null)
          return
        }
        if (key === "\r" || key === "\n") {
          if (selected.size === 0 && !options.allowEmpty) {
            warnMsg = "Select at least one option (press Space to toggle)."
            render()
            continue
          }
          const picked = choices.filter((_, idx) => selected.has(idx)).map((c) => c.value)
          finish(picked)
          return
        }
        if (key === " ") {
          if (selected.has(cursor)) selected.delete(cursor)
          else selected.add(cursor)
          render()
          continue
        }
        if (key === "a" || key === "A") {
          if (selected.size === choices.length) selected.clear()
          else choices.forEach((_, idx) => selected.add(idx))
          render()
          continue
        }
        if (key === "\x1b[A" || key === "k" || key === "K") {
          cursor = (cursor - 1 + choices.length) % choices.length
          render()
          continue
        }
        if (key === "\x1b[B" || key === "j" || key === "J") {
          cursor = (cursor + 1) % choices.length
          render()
        }
      }
    }

    input.on("data", onData)
  })
}

async function runLineSelect<T extends string>(
  message: string,
  choices: ReadonlyArray<PromptChoice<T>>,
  defaultIndex: number,
  input: NodeJS.ReadableStream,
  output: NodeJS.WritableStream,
): Promise<T | null> {
  output.write(`${message}\n`)
  choices.forEach((c, idx) => {
    const def = idx === defaultIndex ? " [default]" : ""
    const hint = c.hint ? ` (${c.hint})` : ""
    output.write(`  ${idx + 1}) ${c.label}${hint}${def}\n`)
  })
  const rl = createInterface({ input, output })
  try {
    const answer = await new Promise<string | null>((resolve) => {
      rl.once("SIGINT", () => resolve(null))
      rl.question(`Choose [1-${choices.length}] (default ${defaultIndex + 1}): `, (line) => resolve(line))
    })
    if (answer === null) return null
    const trimmed = answer.trim()
    if (!trimmed) return choices[defaultIndex]?.value ?? choices[0]?.value ?? null
    const num = Number(trimmed)
    if (Number.isInteger(num) && num >= 1 && num <= choices.length) {
      return choices[num - 1]!.value
    }
    const byValue = choices.find((c) => c.value.toLowerCase() === trimmed.toLowerCase())
    return byValue?.value ?? choices[defaultIndex]?.value ?? null
  } finally {
    rl.close()
  }
}

async function runLineMultiSelect<T extends string>(
  message: string,
  choices: ReadonlyArray<PromptChoice<T>>,
  options: { readonly allowEmpty?: boolean },
  input: NodeJS.ReadableStream,
  output: NodeJS.WritableStream,
): Promise<T[] | null> {
  output.write(`${message}\n`)
  choices.forEach((c, idx) => {
    const mark = c.checked ? "[x]" : "[ ]"
    const hint = c.hint ? ` (${c.hint})` : ""
    output.write(`  ${idx + 1}) ${mark} ${c.label}${hint}\n`)
  })
  const rl = createInterface({ input, output })
  try {
    const hintText = options.allowEmpty
      ? "Enter numbers separated by commas, 'all', or press Enter to skip: "
      : "Enter numbers separated by commas or 'all': "
    const answer = await new Promise<string | null>((resolve) => {
      rl.once("SIGINT", () => resolve(null))
      rl.question(hintText, (line) => resolve(line))
    })
    if (answer === null) return null
    const trimmed = answer.trim().toLowerCase()
    if (!trimmed) {
      const defaults = choices.filter((c) => c.checked).map((c) => c.value)
      if (defaults.length > 0 || options.allowEmpty) return defaults
      return choices[0] ? [choices[0].value] : []
    }
    if (trimmed === "all" || trimmed === "*") return choices.map((c) => c.value)
    if (trimmed === "none") return options.allowEmpty ? [] : choices[0] ? [choices[0].value] : []
    const picked: T[] = []
    for (const part of trimmed.split(/[,\s]+/)) {
      const num = Number(part)
      if (Number.isInteger(num) && num >= 1 && num <= choices.length) {
        const val = choices[num - 1]!.value
        if (!picked.includes(val)) picked.push(val)
      }
    }
    return picked
  } finally {
    rl.close()
  }
}

export function createTtyPromptAdapter(
  input: NodeJS.ReadStream = process.stdin,
  output: NodeJS.WriteStream = process.stdout,
): InstallPromptAdapter {
  const canRaw = Boolean(input.isTTY && output.isTTY && typeof input.setRawMode === "function")
  return {
    async select<T extends string>(
      message: string,
      choices: ReadonlyArray<PromptChoice<T>>,
      defaultIndex = 0,
    ): Promise<T | null> {
      if (choices.length === 0) return null
      if (canRaw) return runRawSelect(message, choices, defaultIndex, input, output)
      return runLineSelect(message, choices, defaultIndex, input, output)
    },
    async multiSelect<T extends string>(
      message: string,
      choices: ReadonlyArray<PromptChoice<T>>,
      options: { readonly allowEmpty?: boolean; readonly emptyLabel?: string } = {},
    ): Promise<T[] | null> {
      if (choices.length === 0) return []
      if (canRaw) return runRawMultiSelect(message, choices, options, input, output)
      return runLineMultiSelect(message, choices, options, input, output)
    },
  }
}
