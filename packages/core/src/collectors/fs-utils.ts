// Shared filesystem and JSONL helpers for read-only harness collectors.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import os from "node:os"
import path from "node:path"

export function defaultHomeDir(override?: string): string {
  return override ?? os.homedir()
}

export function defaultMiDataDir(homeDir: string, override?: string): string {
  if (override) return override
  const xdg = process.env.XDG_DATA_HOME
  if (xdg && !override && homeDir === os.homedir()) {
    return path.join(xdg, "mi")
  }
  return path.join(homeDir, ".local", "share", "mi")
}

export function defaultOpenCodeDataDir(homeDir: string): string {
  const xdg = process.env.XDG_DATA_HOME
  if (xdg && homeDir === os.homedir()) {
    return path.join(xdg, "opencode")
  }
  return path.join(homeDir, ".local", "share", "opencode")
}

export function walkFiles(
  rootDir: string,
  predicate: (fullPath: string, name: string) => boolean,
  options: { readonly maxDepth?: number; readonly sinceMs?: number } = {},
): string[] {
  if (!existsSync(rootDir)) return []
  const maxDepth = options.maxDepth ?? 6
  const sinceMs = options.sinceMs
  const out: string[] = []

  const visit = (dir: string, depth: number) => {
    if (depth > maxDepth) return
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        visit(full, depth + 1)
      } else if (entry.isFile() && predicate(full, entry.name)) {
        if (sinceMs !== undefined) {
          try {
            const st = statSync(full)
            if (st.mtimeMs < sinceMs) continue
          } catch {
            continue
          }
        }
        out.push(full)
      }
    }
  }

  visit(rootDir, 0)
  return out
}

export function readJsonLines(filePath: string): Record<string, unknown>[] {
  let raw: string
  try {
    raw = readFileSync(filePath, "utf8")
  } catch {
    return []
  }
  const rows: Record<string, unknown>[] = []
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      const parsed = JSON.parse(trimmed) as unknown
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        rows.push(parsed as Record<string, unknown>)
      }
    } catch {
      // Skip partial/corrupt lines from active writes
    }
  }
  return rows
}

export function parseTimestampMs(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    // Distinguish seconds vs milliseconds
    return value > 1e11 ? Math.round(value) : Math.round(value * 1000)
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return undefined
}

export function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

export function extractTextContent(content: unknown): string {
  if (typeof content === "string") return content.trim()
  if (!Array.isArray(content)) return ""
  const parts: string[] = []
  for (const item of content) {
    if (typeof item === "string") {
      parts.push(item)
    } else if (item && typeof item === "object") {
      const rec = item as Record<string, unknown>
      if ((rec.type === "text" || rec.type === "input_text" || rec.type === "output_text") && typeof rec.text === "string") {
        parts.push(rec.text)
      }
    }
  }
  return parts.join("\n").trim()
}

export function matchesDirectoryFilter(sessionDir: string, filterDir?: string, projectDir?: string): boolean {
  if (!filterDir) return true
  const normFilter = path.resolve(filterDir)
  if (sessionDir && path.resolve(sessionDir) === normFilter) return true
  if (projectDir && path.resolve(projectDir) === normFilter) return true
  return false
}
