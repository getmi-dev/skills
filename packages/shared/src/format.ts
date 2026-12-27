// Worker-safe formatting, slugging, ISO week, and command prefix sanitization helpers.

const WRAPPER_COMMANDS = new Set(["sudo", "env", "time", "nice", "nohup", "command", "exec", "timeout"])
const SUBCOMMAND_COMMANDS = new Set([
  "git", "gh", "bun", "npm", "pnpm", "yarn", "uv", "pip", "pip3", "poetry", "cargo", "go",
  "docker", "kubectl", "helm", "terraform", "mise", "nix", "systemctl", "brew",
  "apt", "pacman", "dotnet", "swift", "gradle", "mvn", "bazel", "turbo", "nx", "prisma", "aws",
  "gcloud", "az", "fly", "vercel", "stripe", "supabase", "wrangler",
])
const SYSTEM_BIN_PREFIX = /^\/(?:usr|bin|sbin|opt|nix|homebrew)\b/i

export function slugify(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
}

/** ISO-8601 week string e.g. "2026-W52" in UTC. */
export function isoWeekFromDate(date: Date = new Date()): string {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()))
  const dayNum = d.getUTCDay() || 7
  d.setUTCDate(d.getUTCDate() + 4 - dayNum)
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1))
  const weekNo = Math.ceil(((d.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7)
  return `${d.getUTCFullYear()}-W${String(weekNo).padStart(2, "0")}`
}

/** Unwraps `bash -lc "..."` wrappers and leading `cd <dir> &&` prefixes. */
export function unwrapShellCommand(command: string): string {
  let text = command.trim()
  const match = /^(?:\/(?:usr\/)?bin\/)?(?:ba|z|da)?sh\s+-[a-z]*c[a-z]*\s+([\s\S]+)$/i.exec(text)
  if (match) {
    const inner = match[1]!.trim()
    text =
      (inner.startsWith('"') && inner.endsWith('"')) || (inner.startsWith("'") && inner.endsWith("'"))
        ? inner.slice(1, -1).trim()
        : inner
  }
  while (/^cd\s+(?:"[^"]*"|'[^']*'|[^\s;&|]+)\s*(?:&&|;)\s*/.test(text)) {
    text = text.replace(/^cd\s+(?:"[^"]*"|'[^']*'|[^\s;&|]+)\s*(?:&&|;)\s*/, "").trim()
  }
  return text
}

/** A command as one short line: its first line, spaces collapsed. */
export function normalizeCommand(command: string): string {
  const line = command.trim().split("\n")[0]!.replace(/\s+/g, " ").trim()
  return line.length > 80 ? `${line.slice(0, 79)}…` : line
}

/** Reduces an arbitrary shell command to a safe, argument-free, path-free prefix (e.g. `bun test`, `git push`). */
export function sanitizeCommandPrefix(raw: string): string {
  const firstSegment = unwrapShellCommand(raw).split(/&&|\|\||[;|]/)[0]?.trim() ?? ""
  if (!firstSegment) return "other"
  const parts = firstSegment.split(/\s+/).filter(Boolean)
  let index = 0
  while (index < parts.length) {
    const token = parts[index]!
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) {
      index++
      continue
    }
    if (WRAPPER_COMMANDS.has(token.toLowerCase()) && index + 1 < parts.length) {
      index++
      continue
    }
    break
  }
  const head = parts[index]
  if (!head) return "other"
  let cmd = head.replace(/^['"]|['"]$/g, "")
  if (cmd.includes("@") || cmd.includes("://") || cmd.includes("=") || cmd.startsWith("-")) return "other"
  if (cmd.includes("/") || cmd.includes("\\")) {
    if (!SYSTEM_BIN_PREFIX.test(cmd)) return "script"
    const normalized = cmd.replaceAll("\\", "/")
    cmd = normalized.slice(normalized.lastIndexOf("/") + 1)
  }
  const lower = cmd.toLowerCase()
  if (!/^[a-z0-9][a-z0-9._+-]{0,31}$/.test(lower)) return "other"
  if (SUBCOMMAND_COMMANDS.has(lower) && index + 1 < parts.length) {
    const next = parts[index + 1]!.replace(/^['"]|['"]$/g, "")
    if (/^[a-z][a-z0-9-]{0,23}$/.test(next)) return `${lower} ${next}`
  }
  return lower
}

export function duration(ms: number): string {
  const seconds = Math.round(ms / 1000)
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return `${minutes}m`
  const hours = minutes / 60
  return hours < 10 ? `${hours.toFixed(1)}h` : `${Math.round(hours)}h`
}

export function formatTokens(value: number): string {
  if (value >= 1e9) return `${(value / 1e9).toFixed(1)}B`
  if (value >= 1e6) return `${(value / 1e6).toFixed(1)}M`
  if (value >= 1e3) return `${(value / 1e3).toFixed(1)}k`
  return String(value)
}

export function formatMoney(value: number): string {
  return `$${value.toFixed(2)}`
}
