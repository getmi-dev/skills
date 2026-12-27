// Opt-in CLI self-update & version check (`mi-share update`).
import { spawnSync } from "node:child_process"
import { existsSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"
import type { CliVersionMetaResponse } from "@mi-share/shared"
import pkg from "../package.json"
import { defaultAutoUpdateConfig, loadConfig, saveConfig, type MiShareConfig } from "./config"

export const UPDATE_HELP = `mi-share update [options]
mi-share update auto <on|off|status> [--interval-hours <n>]

Opt-in CLI version checks and self-update helpers. Disabled by default.

Subcommands & Options:
      --check                  Check the Mi Skills server for a newer CLI version
      --apply                  Show or run the CLI upgrade command (safe in local dev checkouts)
      --dry-run                Print the upgrade command without executing it (use with --apply)
      --server <url>           Override Mi Skills server URL
      --json                   Output structured JSON (for --check and auto status)
  auto on [--interval-hours N] Enable periodic CLI update checks (default: 24h)
  auto off                     Disable automatic CLI update checks
  auto status [--json]         Show current auto-update configuration and cached version info
  -h, --help                   Show this help`

// ── Zero-Dependency SemVer 2.0.0 Helpers ─────────────────────────────────────

export interface ParsedSemver {
  readonly major: number
  readonly minor: number
  readonly patch: number
  readonly prerelease: ReadonlyArray<string | number>
}

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/

export function parseSemver(raw: string): ParsedSemver | null {
  const match = SEMVER_RE.exec(raw.trim())
  if (!match) return null
  const major = Number(match[1])
  const minor = Number(match[2])
  const patch = Number(match[3])
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null
  }
  const prerelease = match[4]
    ? match[4].split(".").map((part) => (/^\d+$/.test(part) ? Number(part) : part))
    : []
  return { major, minor, patch, prerelease }
}

/**
 * Compares two SemVer strings. Returns -1 if a < b, 0 if equal, 1 if a > b.
 * Falls back to lexicographic comparison only if either string is not valid SemVer.
 */
export function compareSemver(a: string, b: string): -1 | 0 | 1 {
  const pa = parseSemver(a)
  const pb = parseSemver(b)
  if (!pa || !pb) {
    if (a === b) return 0
    return a < b ? -1 : 1
  }
  if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1
  if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1
  if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1

  // Stable release > prerelease of same major.minor.patch
  const aHasPre = pa.prerelease.length > 0
  const bHasPre = pb.prerelease.length > 0
  if (!aHasPre && !bHasPre) return 0
  if (!aHasPre && bHasPre) return 1
  if (aHasPre && !bHasPre) return -1

  const len = Math.max(pa.prerelease.length, pb.prerelease.length)
  for (let i = 0; i < len; i++) {
    const ia = pa.prerelease[i]
    const ib = pb.prerelease[i]
    if (ia === undefined) return -1
    if (ib === undefined) return 1
    if (ia === ib) continue
    const aNum = typeof ia === "number"
    const bNum = typeof ib === "number"
    if (aNum && bNum) return ia < ib ? -1 : 1
    // Numeric identifiers always have lower precedence than non-numeric identifiers
    if (aNum && !bNum) return -1
    if (!aNum && bNum) return 1
    return String(ia) < String(ib) ? -1 : 1
  }
  return 0
}

export function isNewerVersion(candidate: string, current: string): boolean {
  return compareSemver(candidate, current) > 0
}

export function getCurrentCliVersion(): string {
  return typeof pkg.version === "string" && pkg.version ? pkg.version : "0.1.0"
}

// ── Injectable Adapters & Types ──────────────────────────────────────────────

export interface CommandExecResult {
  readonly ok: boolean
  readonly code: number
  readonly stdout: string
  readonly stderr: string
}

export type UpdateExecFn = (cmd: string, args: ReadonlyArray<string>) => CommandExecResult
export type UpdateFetchFn = (input: string | URL, init?: RequestInit) => Promise<Response>
export type UpdateWhichFn = (bin: string) => string | null

export interface UpdateOptions {
  readonly homeDir?: string
  readonly fetchFn?: UpdateFetchFn
  readonly execFn?: UpdateExecFn
  readonly whichFn?: UpdateWhichFn
  readonly currentVersion?: string
  readonly isDevCheckout?: boolean
  readonly cliModuleDir?: string
  readonly now?: () => Date
  readonly writeStdout?: (chunk: string) => void
  readonly writeStderr?: (chunk: string) => void
}

export type VersionCheckResult =
  | {
      readonly ok: true
      readonly currentVersion: string
      readonly latestVersion: string
      readonly minSupportedVersion: string
      readonly releaseUrl: string
      readonly updateAvailable: boolean
      readonly belowMinSupported: boolean
      readonly checkedAt: string
    }
  | {
      readonly ok: false
      readonly currentVersion: string
      readonly message: string
    }

function defaultExec(cmd: string, args: ReadonlyArray<string>): CommandExecResult {
  const res = spawnSync(cmd, [...args], { encoding: "utf8" })
  const code = res.status ?? (res.error ? 1 : 0)
  return {
    ok: code === 0 && !res.error,
    code,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? (res.error ? res.error.message : ""),
  }
}

function defaultWhich(bin: string): string | null {
  return typeof Bun !== "undefined" && typeof Bun.which === "function" ? Bun.which(bin) : null
}

/**
 * Detects whether this CLI is running from a local git monorepo / dev checkout
 * so `mi-share update --apply` never clobbers a developer's working copy.
 */
export function detectLocalDevCheckout(startDir?: string): boolean {
  const baseDir = startDir ?? path.dirname(fileURLToPath(import.meta.url))
  let dir = path.resolve(baseDir)
  for (let depth = 0; depth < 6; depth++) {
    const hasGit = existsSync(path.join(dir, ".git"))
    const hasMonorepoCli = existsSync(path.join(dir, "packages", "cli", "package.json"))
    const hasLocalSrc = existsSync(path.join(dir, "src", "update.ts"))
    if (hasGit && (hasMonorepoCli || hasLocalSrc)) {
      return true
    }
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return false
}

export function resolveUpgradeCommand(whichFn: UpdateWhichFn = defaultWhich): {
  readonly cmd: string
  readonly args: ReadonlyArray<string>
  readonly display: string
} {
  if (whichFn("bun")) {
    return {
      cmd: "bun",
      args: ["add", "-g", "@mi-share/cli@latest"],
      display: "bun add -g @mi-share/cli@latest",
    }
  }
  return {
    cmd: "npm",
    args: ["install", "-g", "@mi-share/cli@latest"],
    display: "npm install -g @mi-share/cli@latest",
  }
}

export function isAutoUpdateCheckDue(cfg: MiShareConfig, nowMs = Date.now()): boolean {
  const autoUpdate = cfg.autoUpdate
  if (!autoUpdate?.enabled) return false
  if (!autoUpdate.lastCheckedAt) return true
  const lastMs = Date.parse(autoUpdate.lastCheckedAt)
  if (!Number.isFinite(lastMs)) return true
  const intervalMs = Math.max(1, autoUpdate.checkIntervalHours) * 60 * 60 * 1000
  return nowMs - lastMs >= intervalMs
}

export async function fetchCliVersionMeta(
  server: string,
  fetchFn: UpdateFetchFn = fetch,
): Promise<{ readonly ok: true; readonly data: CliVersionMetaResponse } | { readonly ok: false; readonly message: string }> {
  const cleanServer = server.replace(/\/$/, "")
  const url = `${cleanServer}/api/v1/meta/version`
  try {
    const res = await fetchFn(url, {
      headers: { accept: "application/json" },
      ...(typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
        ? { signal: AbortSignal.timeout(8_000) }
        : {}),
    })
    if (!res.ok) {
      return {
        ok: false,
        message: `Version server (${cleanServer}) returned HTTP ${res.status}.`,
      }
    }
    const data = (await res.json()) as Partial<CliVersionMetaResponse>
    if (typeof data?.cliVersion !== "string" || !data.cliVersion.trim()) {
      return {
        ok: false,
        message: `Unexpected version metadata payload from ${cleanServer}.`,
      }
    }
    return {
      ok: true,
      data: {
        cliVersion: data.cliVersion.trim(),
        minSupportedVersion:
          typeof data.minSupportedVersion === "string" && data.minSupportedVersion.trim()
            ? data.minSupportedVersion.trim()
            : data.cliVersion.trim(),
        releaseUrl:
          typeof data.releaseUrl === "string" && data.releaseUrl.trim()
            ? data.releaseUrl.trim()
            : `${cleanServer}/releases`,
      },
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    return {
      ok: false,
      message: `Could not reach ${cleanServer} to check for updates (${reason}) — you appear offline or the server is unreachable.`,
    }
  }
}

export async function checkCliUpdate(options: {
  readonly homeDir?: string
  readonly server?: string
  readonly fetchFn?: UpdateFetchFn
  readonly currentVersion?: string
  readonly now?: () => Date
  readonly persist?: boolean
} = {}): Promise<VersionCheckResult> {
  const cfg = loadConfig(options.homeDir)
  const server = options.server ?? cfg.server
  const currentVersion = options.currentVersion ?? getCurrentCliVersion()
  const nowIso = (options.now ? options.now() : new Date()).toISOString()

  const fetched = await fetchCliVersionMeta(server, options.fetchFn ?? fetch)
  if (!fetched.ok) {
    return { ok: false, currentVersion, message: fetched.message }
  }

  const latestVersion = fetched.data.cliVersion
  const minSupportedVersion = fetched.data.minSupportedVersion
  const releaseUrl = fetched.data.releaseUrl
  const updateAvailable = isNewerVersion(latestVersion, currentVersion)
  const belowMinSupported = compareSemver(currentVersion, minSupportedVersion) < 0

  if (options.persist !== false) {
    const prev = cfg.autoUpdate ?? defaultAutoUpdateConfig()
    saveConfig(
      {
        ...cfg,
        autoUpdate: {
          ...prev,
          lastCheckedAt: nowIso,
          latestVersion,
        },
      },
      options.homeDir,
    )
  }

  return {
    ok: true,
    currentVersion,
    latestVersion,
    minSupportedVersion,
    releaseUrl,
    updateAvailable,
    belowMinSupported,
    checkedAt: nowIso,
  }
}

export async function runUpdate(argv: string[], options: UpdateOptions = {}): Promise<number> {
  const stdout = options.writeStdout ?? ((chunk: string) => process.stdout.write(chunk))
  const stderr = options.writeStderr ?? ((chunk: string) => process.stderr.write(chunk))

  let values: {
    check: boolean
    apply: boolean
    "dry-run": boolean
    server?: string
    "interval-hours"?: string
    json: boolean
    help: boolean
  }
  let positionals: string[]

  try {
    const parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        check: { type: "boolean", default: false },
        apply: { type: "boolean", default: false },
        "dry-run": { type: "boolean", default: false },
        server: { type: "string" },
        "interval-hours": { type: "string" },
        json: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    })
    values = parsed.values
    positionals = parsed.positionals
  } catch (error) {
    stderr(`mi-share update: ${error instanceof Error ? error.message : String(error)}\n`)
    stderr("Run `mi-share update --help` for usage.\n")
    return 2
  }

  if (values.help) {
    stdout(`${UPDATE_HELP}\n`)
    return 0
  }

  const sub = positionals[0]

  // ── `mi-share update auto on|off|status` ──────────────────────────────────
  if (sub === "auto") {
    const action = positionals[1] ?? "status"
    const cfg = loadConfig(options.homeDir)
    const prev = cfg.autoUpdate ?? defaultAutoUpdateConfig()
    const currentVersion = options.currentVersion ?? getCurrentCliVersion()

    if (action === "on") {
      let intervalHours = prev.checkIntervalHours
      if (values["interval-hours"] !== undefined) {
        const parsedHours = Number(values["interval-hours"])
        if (!Number.isInteger(parsedHours) || parsedHours < 1 || parsedHours > 720) {
          stderr("mi-share update auto on: --interval-hours must be an integer between 1 and 720.\n")
          return 2
        }
        intervalHours = parsedHours
      }
      const next = { ...prev, enabled: true, checkIntervalHours: intervalHours }
      saveConfig({ ...cfg, autoUpdate: next }, options.homeDir)
      stdout(`Automatic CLI update checks enabled (every ${intervalHours}h).\n`)
      return 0
    }

    if (action === "off") {
      const next = { ...prev, enabled: false }
      saveConfig({ ...cfg, autoUpdate: next }, options.homeDir)
      stdout("Automatic CLI update checks disabled.\n")
      return 0
    }

    if (action === "status") {
      const updateAvailable = prev.latestVersion ? isNewerVersion(prev.latestVersion, currentVersion) : false
      const payload = {
        enabled: prev.enabled,
        checkIntervalHours: prev.checkIntervalHours,
        currentVersion,
        latestVersion: prev.latestVersion ?? null,
        lastCheckedAt: prev.lastCheckedAt ?? null,
        updateAvailable,
      }
      if (values.json) {
        stdout(`${JSON.stringify(payload, null, 2)}\n`)
        return 0
      }
      stdout("mi-share update auto status\n")
      stdout(`  Enabled:        ${prev.enabled ? "yes" : "no (opt-in; run \`mi-share update auto on\`)"}\n`)
      stdout(`  Check interval: every ${prev.checkIntervalHours}h\n`)
      stdout(`  Current CLI:    v${currentVersion}\n`)
      stdout(`  Latest cached:  ${prev.latestVersion ? `v${prev.latestVersion}${updateAvailable ? " (update available)" : " (up to date)"}` : "never checked"}\n`)
      stdout(`  Last checked:   ${prev.lastCheckedAt ?? "never"}\n`)
      return 0
    }

    stderr(`mi-share update auto: unknown action "${action}" (use on, off, or status).\n`)
    return 2
  }

  // ── `mi-share update --apply [--dry-run]` ─────────────────────────────────
  if (values.apply || sub === "apply") {
    const isDev = options.isDevCheckout ?? detectLocalDevCheckout(options.cliModuleDir)
    if (isDev) {
      stdout("Detected local mi-share dev checkout — skipping global package upgrade so your working tree is untouched.\n")
      stdout("To update your dev repo manually, run:\n  git pull && bun install\n")
      return 0
    }

    const upgrade = resolveUpgradeCommand(options.whichFn ?? defaultWhich)
    if (values["dry-run"]) {
      stdout(`[dry-run] Would run: ${upgrade.display}\n`)
      return 0
    }

    stdout(`Running: ${upgrade.display}\n`)
    const exec = options.execFn ?? defaultExec
    const res = exec(upgrade.cmd, upgrade.args)
    if (!res.ok) {
      stderr(`mi-share update --apply failed (exit ${res.code}): ${res.stderr.trim() || "unknown error"}\n`)
      return 1
    }
    if (res.stdout.trim()) stdout(`${res.stdout.trim()}\n`)
    stdout("CLI upgrade completed.\n")
    return 0
  }

  // ── `mi-share update --check [--server <url>]` ────────────────────────────
  if (values.check || sub === "check") {
    const result = await checkCliUpdate({
      homeDir: options.homeDir,
      server: values.server,
      fetchFn: options.fetchFn,
      currentVersion: options.currentVersion,
      now: options.now,
    })

    if (!result.ok) {
      if (values.json) {
        stdout(`${JSON.stringify(result, null, 2)}\n`)
      } else {
        stderr(`mi-share update: ${result.message}\n`)
      }
      return 1
    }

    if (values.json) {
      stdout(`${JSON.stringify(result, null, 2)}\n`)
      return 0
    }

    if (result.updateAvailable) {
      stdout(`Update available: v${result.currentVersion} -> v${result.latestVersion}\n`)
      if (result.belowMinSupported) {
        stdout(`Warning: v${result.currentVersion} is below the minimum supported version (v${result.minSupportedVersion}).\n`)
      }
      stdout(`Release notes: ${result.releaseUrl}\n`)
      stdout("Upgrade with:  mi-share update --apply\n")
    } else {
      stdout(`mi-share v${result.currentVersion} is up to date (latest: v${result.latestVersion}).\n`)
    }
    return 0
  }

  if (sub) {
    stderr(`mi-share update: unknown subcommand "${sub}". Run \`mi-share update --help\`.\n`)
    return 2
  }

  stdout(`${UPDATE_HELP}\n`)
  return 0
}
