// Opt-in background auto-sync (`skills auto on|off|status|run`).
import { escapeXml } from "@skills/shared"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { parseArgs } from "node:util"
import {
  auditLocalSetup,
  buildIsoWeekUploadPayload,
  buildUploadPayload,
  buildWeeklyBackfillPayloads,
  checkRemoteDrift,
  collectAllHarnesses,
  discoverLocalSkills,
  parsePeriod,
  readStats,
  signRollupPayload,
  startOfIsoWeekUtc,
  type LocalSkillInventory,
  type SetupAuditReport,
  type Stats,
} from "@skills/core"
import { scanIngestPayload, validateStatsInvariants, type BackfillBatchUploadPayload } from "@skills/shared"
import pkg from "../package.json"
import {
  configDir,
  defaultAutoSyncConfig,
  loadConfig,
  loadOrCreateDeviceKeyPair,
  resolveAuthToken,
  saveConfig,
  type AutoSyncBackend,
  type AutoSyncInterval,
  type AutoSyncMode,
} from "./config"
import { supportsColor } from "./logo"
import {
  dispatchNotifications,
  HYGIENE_NUDGE_COOLDOWN_MS,
  isTimestampInCooldown,
  runNotifyCheckCycle,
} from "./notify"
import {
  checkCliUpdate,
  isAutoUpdateCheckDue,
  type CommandExecResult,
  type UpdateExecFn,
  type UpdateFetchFn,
  type UpdateWhichFn,
} from "./update"

export const SYSTEMD_SERVICE_NAME = "mi-share-sync.service"
export const SYSTEMD_TIMER_NAME = "mi-share-sync.timer"
export const LAUNCHD_LABEL = "dev.getmi.mi-share.sync"
export const LAUNCHD_PLIST_NAME = `${LAUNCHD_LABEL}.plist`
export const CRON_MARKER_START = "# mi-share-auto-sync"
export const CRON_MARKER_END = "# /mi-share-auto-sync"

export const AUTO_HELP = `skills auto <subcommand> [options]

Opt-in background auto-sync for sanitized Skills rollups, periodic update checks, and notifications.
Disabled by default. Never installs background jobs without your explicit opt-in.

Subcommands:
  on [options]       Enable background auto-sync (installs systemd timer / launchd agent / cron block)
  off [--dry-run]    Disable background auto-sync and remove installed scheduler units
  status [--json]    Show current auto-sync configuration, scheduler state, and last run status
  run [options]      Perform one quiet background cycle (sync + update check + notify check)

Options:
      --daily            Run daily (default)
      --weekly           Run weekly
      --anonymous        Sync anonymously (default)
      --attributed       Sync attributed to your /u/<handle> profile (requires \`skills login\`)
      --backend <name>   Force scheduler backend (systemd | launchd | cron)
      --hygiene          Enable/run non-mutating setup hygiene nudges (opt-in, max once per 7d)
      --no-hygiene       Disable setup hygiene nudges (for \`on\`)
      --server <url>     Override Skills server URL (for \`run\`)
      --dry-run          Preview unit files and scheduler commands without making changes
      --json             Output JSON (for \`status\` and \`run\`)
  -h, --help             Show this help`

// ── Injectable Adapters ──────────────────────────────────────────────────────

export interface AutoFsAdapter {
  readonly existsSync: (p: string) => boolean
  readonly mkdirSync: (p: string, opts?: { recursive?: boolean }) => void
  readonly readFileSync: (p: string, encoding: "utf8") => string
  readonly writeFileSync: (p: string, data: string, encoding: "utf8") => void
  readonly rmSync: (p: string, opts?: { force?: boolean }) => void
}

export type AutoExecFn = (
  cmd: string,
  args: ReadonlyArray<string>,
  options?: { readonly input?: string },
) => CommandExecResult

export interface AutoSyncOptions {
  readonly homeDir?: string
  readonly cwd?: string
  readonly platform?: NodeJS.Platform
  readonly execPath?: string
  readonly fs?: AutoFsAdapter
  readonly execFn?: AutoExecFn
  readonly whichFn?: UpdateWhichFn
  readonly fetchFn?: UpdateFetchFn
  readonly currentVersion?: string
  readonly now?: () => Date
  readonly stats?: Stats
  readonly inventory?: LocalSkillInventory
  readonly writeStdout?: (chunk: string) => void
  readonly writeStderr?: (chunk: string) => void
}

const DEFAULT_FS: AutoFsAdapter = {
  existsSync,
  mkdirSync: (p, opts) => {
    mkdirSync(p, opts)
  },
  readFileSync: (p, encoding) => readFileSync(p, encoding),
  writeFileSync: (p, data, encoding) => {
    writeFileSync(p, data, encoding)
  },
  rmSync: (p, opts) => {
    rmSync(p, opts)
  },
}

function defaultExec(
  cmd: string,
  args: ReadonlyArray<string>,
  options?: { readonly input?: string },
): CommandExecResult {
  const res = spawnSync(cmd, [...args], {
    encoding: "utf8",
    ...(options?.input !== undefined ? { input: options.input } : {}),
  })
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

// ── Pure Unit & Scheduler Generators ─────────────────────────────────────────

export function systemdUnitPaths(homeDir = os.homedir()): {
  readonly dir: string
  readonly servicePath: string
  readonly timerPath: string
} {
  const dir = path.join(homeDir, ".config", "systemd", "user")
  return {
    dir,
    servicePath: path.join(dir, SYSTEMD_SERVICE_NAME),
    timerPath: path.join(dir, SYSTEMD_TIMER_NAME),
  }
}

export function launchdPlistPath(homeDir = os.homedir()): string {
  return path.join(homeDir, "Library", "LaunchAgents", LAUNCHD_PLIST_NAME)
}

function splitCommandArgs(execPath: string): string[] {
  const trimmed = execPath.trim()
  if (!trimmed) return ["skills"]
  // Preserve absolute paths that contain spaces (e.g., `/Applications/My App/skills`)
  if (trimmed.startsWith("/") && !/\s--?[a-z]/i.test(trimmed) && !/\s(?:run|src\/)/.test(trimmed)) {
    return [trimmed]
  }
  return trimmed.split(/\s+/).filter(Boolean)
}

export function generateSystemdService(options: { readonly execPath: string }): string {
  const execStart = `${options.execPath.trim() || "skills"} auto run`
  return `[Unit]
Description=Skills background auto-sync
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
ExecStart=${execStart}
`
}

export function generateSystemdTimer(interval: AutoSyncInterval): string {
  const calendar = interval === "weekly" ? "weekly" : "daily"
  return `[Unit]
Description=Run Skills background auto-sync (${interval})

[Timer]
OnCalendar=${calendar}
Persistent=true
RandomizedDelaySec=15m
Unit=${SYSTEMD_SERVICE_NAME}

[Install]
WantedBy=timers.target
`
}

export function generateLaunchdPlist(options: {
  readonly execPath: string
  readonly interval: AutoSyncInterval
  readonly homeDir: string
}): string {
  const progArgs = [...splitCommandArgs(options.execPath), "auto", "run"]
  const argXml = progArgs.map((arg) => `    <string>${escapeXml(arg)}</string>`).join("\n")
  const logPath = path.join(configDir(options.homeDir), "auto-sync.log")
  const calendarEntries =
    options.interval === "weekly"
      ? `    <key>Weekday</key>
    <integer>1</integer>
    <key>Hour</key>
    <integer>9</integer>
    <key>Minute</key>
    <integer>15</integer>`
      : `    <key>Hour</key>
    <integer>9</integer>
    <key>Minute</key>
    <integer>15</integer>`

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LAUNCHD_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${argXml}
  </array>
  <key>StartCalendarInterval</key>
  <dict>
${calendarEntries}
  </dict>
  <key>StandardOutPath</key>
  <string>${escapeXml(logPath)}</string>
  <key>StandardErrorPath</key>
  <string>${escapeXml(logPath)}</string>
  <key>RunAtLoad</key>
  <false/>
</dict>
</plist>
`
}

export function generateCronBlock(options: {
  readonly execPath: string
  readonly interval: AutoSyncInterval
}): string {
  const schedule = options.interval === "weekly" ? "15 9 * * 1" : "15 9 * * *"
  const cmd = `${options.execPath.trim() || "skills"} auto run`
  return `${CRON_MARKER_START}
${schedule} ${cmd} >/dev/null 2>&1
${CRON_MARKER_END}`
}

export function removeCronBlock(existing: string): string {
  const lines = existing.replace(/\r\n/g, "\n").split("\n")
  const out: string[] = []
  let inside = false
  for (const line of lines) {
    if (line.trim() === CRON_MARKER_START) {
      inside = true
      continue
    }
    if (inside) {
      if (line.trim() === CRON_MARKER_END) {
        inside = false
      }
      continue
    }
    out.push(line)
  }
  const joined = out.join("\n").replace(/\n{3,}/g, "\n\n").trim()
  return joined ? `${joined}\n` : ""
}

export function upsertCronBlock(existing: string, block: string): string {
  const cleaned = removeCronBlock(existing).trimEnd()
  if (!cleaned) return `${block}\n`
  return `${cleaned}\n\n${block}\n`
}

export function resolveDefaultBackend(platform: NodeJS.Platform): AutoSyncBackend {
  if (platform === "linux") return "systemd"
  if (platform === "darwin") return "launchd"
  return "cron"
}

export function resolveSkillsExecPath(
  whichFn: UpdateWhichFn = defaultWhich,
  execFn: UpdateExecFn = defaultExec,
): string {
  // Prefer `mi-skills` when present so we never collide with another `skills` binary on PATH.
  const miSkillsBin = whichFn("mi-skills")
  if (miSkillsBin) return miSkillsBin
  const skillsBin = whichFn("skills")
  if (skillsBin) {
    const probe = execFn(skillsBin, ["auto", "--help"])
    if (probe.ok) return skillsBin
    return "mi-skills"
  }
  return "skills"
}

// ── Quiet Background Cycle (`skills auto run`) ─────────────────────────────

export function buildHygieneNudgeMessage(report: SetupAuditReport): string | null {
  const s = report.summary
  const unusedCount = s.unusedSkills + s.unusedAgents
  const triggered =
    unusedCount >= 3 || s.driftedCount >= 1 || s.bloatedRules >= 1 || s.parityGaps >= 2
  if (!triggered) return null

  const parts: string[] = []
  if (s.unusedSkills > 0) {
    parts.push(`${s.unusedSkills} unused skill${s.unusedSkills === 1 ? "" : "s"}`)
  }
  if (s.unusedAgents > 0) {
    parts.push(`${s.unusedAgents} unused agent${s.unusedAgents === 1 ? "" : "s"}`)
  }
  if (s.driftedCount > 0) {
    parts.push(`${s.driftedCount} drifted upstream`)
  }
  if (s.bloatedRules > 0) {
    parts.push(`${s.bloatedRules} bloated rule${s.bloatedRules === 1 ? "" : "s"}`)
  }
  if (s.parityGaps > 0) {
    parts.push(`${s.parityGaps} parity gap${s.parityGaps === 1 ? "" : "s"}`)
  }

  return `Setup check: ${parts.join(", ")} — run \`skills audit\` or \`skills improve --agent\``
}

export interface AutoRunCycleResult {
  readonly ranAt: string
  readonly sync: {
    readonly attempted: boolean
    readonly ok: boolean
    readonly status: "skipped" | "ok" | "error"
    readonly turns?: number
    readonly week?: string
    readonly error?: string
  }
  readonly update: {
    readonly attempted: boolean
    readonly updateAvailable?: boolean
    readonly latestVersion?: string
    readonly error?: string
  }
  readonly notifications: {
    readonly attempted: boolean
    readonly dispatched: number
    readonly suppressed: number
  }
  readonly hygiene: {
    readonly attempted: boolean
    readonly nudged: boolean
    readonly suppressedByCooldown?: boolean
    readonly message?: string
  }
}

export async function runAutoCycle(options: {
  readonly homeDir?: string
  readonly cwd?: string
  readonly server?: string
  readonly dryRun?: boolean
  readonly hygiene?: boolean
  readonly suppressTerminalOutput?: boolean
  readonly platform?: NodeJS.Platform
  readonly fetchFn?: UpdateFetchFn
  readonly execFn?: UpdateExecFn
  readonly currentVersion?: string
  readonly now?: () => Date
  readonly stats?: Stats
  readonly inventory?: LocalSkillInventory
  readonly writeStdout?: (chunk: string) => void
} = {}): Promise<AutoRunCycleResult> {
  const homeDir = options.homeDir
  const cwd = options.cwd ?? process.cwd()
  const nowDate = options.now ? options.now() : new Date()
  const nowMs = nowDate.getTime()
  const nowIso = nowDate.toISOString()
  const fetchFn = options.fetchFn ?? fetch

  const initialCfg = loadConfig(homeDir)
  const token = resolveAuthToken(homeDir)
  const server = (options.server ?? initialCfg.server).replace(/\/$/, "")

  // 1. Upload sanitized, Ed25519-signed rollup(s) if autoSync is enabled
  let syncResult: AutoRunCycleResult["sync"] = {
    attempted: false,
    ok: true,
    status: "skipped",
  }

  if (initialCfg.autoSync?.enabled) {
    const mode = initialCfg.autoSync.mode
    if (mode === "attributed" && !token) {
      syncResult = {
        attempted: true,
        ok: false,
        status: "error",
        error: "Attributed auto-sync requires login (`skills login`) or switching to `--anonymous`.",
      }
    } else {
      try {
        const inventory =
          options.inventory ??
          discoverLocalSkills({
            directory: cwd,
            ...(homeDir !== undefined ? { homeDir } : {}),
          })
        const deviceKeyPair = await loadOrCreateDeviceKeyPair(homeDir)

        // Register Ed25519 device key & sync chain head when authenticated
        let prevHash: string | undefined = initialCfg.lastRollupHash
        if (!options.dryRun && token) {
          try {
            const regRes = await fetchFn(`${server}/api/v1/devices/register`, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                accept: "application/json",
                authorization: `Bearer ${token}`,
              },
              body: JSON.stringify({
                keyId: deviceKeyPair.keyId,
                deviceId: initialCfg.deviceId,
                publicKey: deviceKeyPair.publicKey,
              }),
              ...(typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
                ? { signal: AbortSignal.timeout(8_000) }
                : {}),
            })
            if (regRes.ok) {
              const regData = (await regRes.json()) as {
                deviceKey?: { readonly lastRollupHash?: string | null }
              }
              if (regData?.deviceKey && "lastRollupHash" in regData.deviceKey) {
                prevHash =
                  typeof regData.deviceKey.lastRollupHash === "string" && regData.deviceKey.lastRollupHash.length === 64
                    ? regData.deviceKey.lastRollupHash
                    : undefined
              }
            }
          } catch {}
        }

        const buildOpts = {
          mode,
          hideCost: initialCfg.hideCost,
          leaderboardOptIn: initialCfg.leaderboardOptIn,
          localSeed: initialCfg.localSeed,
          deviceId: initialCfg.deviceId,
          ...(initialCfg.machineLabel ? { machineLabel: initialCfg.machineLabel } : {}),
          clientVersion: options.currentVersion ?? pkg.version,
        } as const

        const unsignedEntries = (() => {
          if (options.stats) {
            const built = buildUploadPayload(options.stats, inventory, buildOpts)
            return [{ week: built.payload.week, payload: built.payload, scan: built.scan, invariants: built.invariants }]
          }
          // Backfill up to 4 ISO weeks in background cycles to catch any missed days/weeks
          const backfillWeeks = 4
          const oldestStartMs = startOfIsoWeekUtc(nowMs) - (backfillWeeks - 1) * 7 * 86_400_000
          const dataset = collectAllHarnesses({
            since: oldestStartMs - 4 * 7 * 86_400_000,
            ...(homeDir !== undefined ? { homeDir } : {}),
          })
          const backfilled = buildWeeklyBackfillPayloads(dataset, inventory, {
            ...buildOpts,
            weeks: backfillWeeks,
            nowMs,
          })
          if (backfilled.length > 0) return backfilled
          return [buildIsoWeekUploadPayload(dataset, inventory, { ...buildOpts, nowMs })]
        })()

        const failedPrivacy = unsignedEntries.find((e) => !e.scan.ok)
        const failedInvariant = unsignedEntries.find((e) => e.invariants.action === "reject")

        if (failedPrivacy) {
          syncResult = {
            attempted: true,
            ok: false,
            status: "error",
            error: `Privacy scanner blocked upload (${failedPrivacy.scan.findings.length} finding(s)).`,
          }
        } else if (failedInvariant) {
          syncResult = {
            attempted: true,
            ok: false,
            status: "error",
            error: `Invariant validator blocked upload (${failedInvariant.invariants.findings.length} finding(s)).`,
          }
        } else {
          const signedWeeks = []
          for (const entry of unsignedEntries) {
            const signed = await signRollupPayload(entry.payload, deviceKeyPair, prevHash)
            if (!scanIngestPayload(signed).ok || validateStatsInvariants(signed).action === "reject") {
              throw new Error(`Signed payload failed validation on ${entry.week}.`)
            }
            signedWeeks.push(signed)
            prevHash = signed.attestation.payloadHash
          }

          const totalTurns = signedWeeks.reduce((s, w) => s + w.turns, 0)
          const latestWeek = signedWeeks[signedWeeks.length - 1]!.week

          if (options.dryRun) {
            syncResult = {
              attempted: true,
              ok: true,
              status: "ok",
              turns: totalTurns,
              week: latestWeek,
            }
          } else {
            const isBatch = signedWeeks.length > 1
            const url = isBatch ? `${server}/api/v1/ingest/batch` : `${server}/api/v1/ingest`
            const body = isBatch
              ? ({ schemaVersion: 1, source: "backfill", weeks: signedWeeks } satisfies BackfillBatchUploadPayload)
              : signedWeeks[0]!
            const res = await fetchFn(url, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                accept: "application/json",
                ...(token ? { authorization: `Bearer ${token}` } : {}),
              },
              body: JSON.stringify(body),
              ...(typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
                ? { signal: AbortSignal.timeout(10_000) }
                : {}),
            })
            if (!res.ok) {
              const errBody = await res.text()
              syncResult = {
                attempted: true,
                ok: false,
                status: "error",
                error: `Server returned HTTP ${res.status}: ${errBody.slice(0, 160)}`,
              }
            } else {
              if (prevHash) {
                try {
                  const latestCfg = loadConfig(homeDir)
                  saveConfig({ ...latestCfg, lastRollupHash: prevHash }, homeDir)
                } catch {}
              }
              syncResult = {
                attempted: true,
                ok: true,
                status: "ok",
                turns: totalTurns,
                week: latestWeek,
              }
            }
          }
        }
      } catch (error) {
        syncResult = {
          attempted: true,
          ok: false,
          status: "error",
          error: error instanceof Error ? error.message : String(error),
        }
      }
    }
  }

  // 2. Check for CLI updates if autoUpdate is enabled and interval has elapsed
  let updateResult: AutoRunCycleResult["update"] = { attempted: false }
  if (isAutoUpdateCheckDue(initialCfg, nowMs)) {
    const checked = await checkCliUpdate({
      homeDir,
      server,
      fetchFn,
      currentVersion: options.currentVersion,
      now: () => nowDate,
      persist: !options.dryRun,
    })
    if (checked.ok) {
      updateResult = {
        attempted: true,
        updateAvailable: checked.updateAvailable,
        latestVersion: checked.latestVersion,
      }
    } else {
      updateResult = {
        attempted: true,
        error: checked.message,
      }
    }
  }

  // 3. Evaluate & send pending notifications if notifications are enabled
  let notifyResult: AutoRunCycleResult["notifications"] = {
    attempted: false,
    dispatched: 0,
    suppressed: 0,
  }
  const postUpdateCfg = loadConfig(homeDir)
  if (postUpdateCfg.notifications?.enabled) {
    const cycle = await runNotifyCheckCycle({
      homeDir,
      cwd,
      server,
      dryRun: options.dryRun,
      platform: options.platform,
      fetchFn,
      execFn: options.execFn,
      currentVersion: options.currentVersion,
      now: () => nowDate,
      stats: options.stats,
      inventory: options.inventory,
      writeStdout: options.writeStdout,
    })
    notifyResult = {
      attempted: true,
      dispatched: options.dryRun ? 0 : cycle.pending.length,
      suppressed: cycle.suppressed.length,
    }
  }

  // 3b. Opt-in non-mutating setup hygiene nudge (max once per 7 days)
  let hygieneResult: AutoRunCycleResult["hygiene"] = {
    attempted: false,
    nudged: false,
  }
  const runHygiene = Boolean(options.hygiene || postUpdateCfg.autoSync?.hygieneNudges)
  if (runHygiene) {
    const latestCfg = loadConfig(homeDir)
    if (isTimestampInCooldown(latestCfg.autoSync?.lastHygieneNudgeAt, nowMs, HYGIENE_NUDGE_COOLDOWN_MS)) {
      hygieneResult = {
        attempted: true,
        nudged: false,
        suppressedByCooldown: true,
      }
    } else {
      try {
        const hygieneInventory =
          options.inventory ??
          discoverLocalSkills({
            directory: cwd,
            ...(homeDir !== undefined ? { homeDir } : {}),
          })
        const hygieneStats =
          options.stats ??
          readStats({
            since: parsePeriod("30d", nowMs),
            now: nowMs,
            ...(homeDir !== undefined ? { homeDir } : {}),
            checkDiffKept: false,
          })
        const drift = await checkRemoteDrift(hygieneInventory, { server, fetchFn })
        const audit = auditLocalSetup({
          directory: cwd,
          ...(homeDir !== undefined ? { homeDir } : {}),
          period: "30d",
          now: nowMs,
          stats: hygieneStats,
          inventory: hygieneInventory,
          drift,
          scanBrokenSymlinks: true,
          scanSecurity: false,
        })
        const message = buildHygieneNudgeMessage(audit)
        if (message) {
          if (options.dryRun) {
            hygieneResult = { attempted: true, nudged: false, message }
          } else {
            const rawChannels = latestCfg.notifications?.channels ?? ["terminal"]
            const channels = options.suppressTerminalOutput
              ? rawChannels.filter((ch) => ch !== "terminal" && ch !== "osc9")
              : rawChannels
            const dispatched = dispatchNotifications(
              [{ event: "hygiene", title: "Setup Check", message }],
              channels,
              {
                platform: options.platform,
                execFn: options.execFn,
                writeStdout: options.writeStdout,
              },
            )
            if (dispatched.some((r) => r.ok)) {
              const prevAuto = latestCfg.autoSync ?? defaultAutoSyncConfig()
              saveConfig(
                {
                  ...latestCfg,
                  autoSync: { ...prevAuto, lastHygieneNudgeAt: nowIso },
                },
                homeDir,
              )
              hygieneResult = { attempted: true, nudged: true, message }
            } else {
              hygieneResult = { attempted: true, nudged: false, message }
            }
          }
        } else {
          hygieneResult = { attempted: true, nudged: false }
        }
      } catch {
        hygieneResult = { attempted: true, nudged: false }
      }
    }
  }

  // 4. Persist autoSync lastRunAt / lastStatus / lastError (without clobbering update/notify/hygiene saves)
  if (!options.dryRun && initialCfg.autoSync) {
    const latestCfg = loadConfig(homeDir)
    const prevAuto = latestCfg.autoSync ?? initialCfg.autoSync
    const nextAuto = {
      enabled: prevAuto.enabled,
      interval: prevAuto.interval,
      mode: prevAuto.mode,
      ...(prevAuto.backend ? { backend: prevAuto.backend } : {}),
      ...(prevAuto.hygieneNudges !== undefined ? { hygieneNudges: prevAuto.hygieneNudges } : {}),
      ...(prevAuto.lastHygieneNudgeAt ? { lastHygieneNudgeAt: prevAuto.lastHygieneNudgeAt } : {}),
      lastRunAt: nowIso,
      lastStatus: (syncResult.ok ? "ok" : "error") as "ok" | "error",
      ...(syncResult.error ? { lastError: syncResult.error } : {}),
    }
    saveConfig({ ...latestCfg, autoSync: nextAuto }, homeDir)
  }

  return {
    ranAt: nowIso,
    sync: syncResult,
    update: updateResult,
    notifications: notifyResult,
    hygiene: hygieneResult,
  }
}

// ── CLI Entrypoint ───────────────────────────────────────────────────────────

export async function runAuto(argv: string[], options: AutoSyncOptions = {}): Promise<number> {
  const homeDir = options.homeDir ?? os.homedir()
  const platform = options.platform ?? process.platform
  const fs = options.fs ?? DEFAULT_FS
  const exec = options.execFn ?? defaultExec
  const which = options.whichFn ?? defaultWhich
  const stdout = options.writeStdout ?? ((chunk: string) => process.stdout.write(chunk))
  const stderr = options.writeStderr ?? ((chunk: string) => process.stderr.write(chunk))

  let values: {
    daily: boolean
    weekly: boolean
    anonymous: boolean
    attributed: boolean
    backend?: string
    hygiene: boolean
    "no-hygiene": boolean
    server?: string
    "dry-run": boolean
    json: boolean
    help: boolean
  }
  let positionals: string[]

  try {
    const parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        daily: { type: "boolean", default: false },
        weekly: { type: "boolean", default: false },
        anonymous: { type: "boolean", default: false },
        attributed: { type: "boolean", default: false },
        backend: { type: "string" },
        hygiene: { type: "boolean", default: false },
        "no-hygiene": { type: "boolean", default: false },
        server: { type: "string" },
        "dry-run": { type: "boolean", default: false },
        json: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    })
    values = parsed.values
    positionals = parsed.positionals
  } catch (error) {
    stderr(`skills auto: ${error instanceof Error ? error.message : String(error)}\n`)
    stderr("Run `skills auto --help` for usage.\n")
    return 2
  }

  if (values.help || positionals.length === 0) {
    stdout(`${AUTO_HELP}\n`)
    return 0
  }

  const sub = positionals[0]!

  if (values.daily && values.weekly) {
    stderr("skills auto: choose either --daily or --weekly, not both.\n")
    return 2
  }
  if (values.anonymous && values.attributed) {
    stderr("skills auto: choose either --anonymous or --attributed, not both.\n")
    return 2
  }
  if (values.hygiene && values["no-hygiene"]) {
    stderr("skills auto: choose either --hygiene or --no-hygiene, not both.\n")
    return 2
  }

  let requestedBackend: AutoSyncBackend | undefined
  if (values.backend !== undefined) {
    if (values.backend !== "systemd" && values.backend !== "launchd" && values.backend !== "cron") {
      stderr(`skills auto: unknown --backend "${values.backend}" (use systemd, launchd, or cron).\n`)
      return 2
    }
    requestedBackend = values.backend
  }

  // ── `skills auto on` ────────────────────────────────────────────────────
  if (sub === "on") {
    const cfg = loadConfig(homeDir)
    const prev = cfg.autoSync ?? defaultAutoSyncConfig()
    const interval: AutoSyncInterval = values.weekly ? "weekly" : values.daily ? "daily" : prev.interval
    const mode: AutoSyncMode = values.attributed ? "attributed" : values.anonymous ? "anonymous" : prev.mode
    const hygieneOpt = values.hygiene
      ? { hygieneNudges: true }
      : values["no-hygiene"]
        ? { hygieneNudges: false }
        : {}
    const backend: AutoSyncBackend = requestedBackend ?? resolveDefaultBackend(platform)
    const execPath = options.execPath ?? resolveSkillsExecPath(which, exec)

    if (mode === "attributed") {
      const token = resolveAuthToken(homeDir)
      if (!token && !values["dry-run"]) {
        stderr("skills auto on: --attributed requires login (`skills login`) or pass --anonymous.\n")
        return 1
      }
    }

    if (backend === "systemd") {
      const paths = systemdUnitPaths(homeDir)
      const serviceText = generateSystemdService({ execPath })
      const timerText = generateSystemdTimer(interval)

      if (values["dry-run"]) {
        stdout(`[dry-run] Would write ${paths.servicePath}:\n${serviceText}\n`)
        stdout(`[dry-run] Would write ${paths.timerPath}:\n${timerText}\n`)
        stdout(`[dry-run] Would run: systemctl --user daemon-reload && systemctl --user enable --now ${SYSTEMD_TIMER_NAME}\n`)
        return 0
      }

      const hasSystemctl = Boolean(which("systemctl"))
      if (!hasSystemctl) {
        const cronBlock = generateCronBlock({ execPath, interval })
        saveConfig(
          {
            ...cfg,
            autoSync: { ...prev, ...hygieneOpt, enabled: true, interval, mode, backend: "cron" },
          },
          homeDir,
        )
        stdout("systemctl not found on PATH — falling back to cron instructions.\n")
        stdout("Add this block to your crontab (`crontab -e`):\n\n")
        stdout(`${cronBlock}\n`)
        return 0
      }

      fs.mkdirSync(paths.dir, { recursive: true })
      fs.writeFileSync(paths.servicePath, serviceText, "utf8")
      fs.writeFileSync(paths.timerPath, timerText, "utf8")

      const reload = exec("systemctl", ["--user", "daemon-reload"])
      const enable = reload.ok ? exec("systemctl", ["--user", "enable", "--now", SYSTEMD_TIMER_NAME]) : reload
      if (!enable.ok) {
        const cronBlock = generateCronBlock({ execPath, interval })
        saveConfig(
          {
            ...cfg,
            autoSync: { ...prev, ...hygieneOpt, enabled: true, interval, mode, backend: "cron" },
          },
          homeDir,
        )
        stderr(`Warning: systemctl --user failed (${enable.stderr.trim() || `exit ${enable.code}`}).\n`)
        stdout("Wrote unit files, and falling back to cron instructions (`crontab -e`):\n\n")
        stdout(`${cronBlock}\n`)
        return 0
      }

      saveConfig(
        {
          ...cfg,
          autoSync: { ...prev, ...hygieneOpt, enabled: true, interval, mode, backend: "systemd" },
        },
        homeDir,
      )
      stdout(`Background auto-sync enabled (${interval}, ${mode}) via systemd user timer.\n`)
      stdout(`  Service: ${paths.servicePath}\n`)
      stdout(`  Timer:   ${paths.timerPath}\n`)
      return 0
    }

    if (backend === "launchd") {
      const plistPath = launchdPlistPath(homeDir)
      const plistXml = generateLaunchdPlist({ execPath, interval, homeDir })

      if (values["dry-run"]) {
        stdout(`[dry-run] Would write ${plistPath}:\n${plistXml}\n`)
        stdout(`[dry-run] Would run: launchctl load -w ${plistPath}\n`)
        return 0
      }

      fs.mkdirSync(path.dirname(plistPath), { recursive: true })
      fs.writeFileSync(plistPath, plistXml, "utf8")
      const loaded = exec("launchctl", ["load", "-w", plistPath])
      if (!loaded.ok) {
        stderr(`skills auto on: launchctl load failed (${loaded.stderr.trim() || `exit ${loaded.code}`}).\n`)
        return 1
      }

      saveConfig(
        {
          ...cfg,
          autoSync: { ...prev, ...hygieneOpt, enabled: true, interval, mode, backend: "launchd" },
        },
        homeDir,
      )
      stdout(`Background auto-sync enabled (${interval}, ${mode}) via macOS LaunchAgent.\n`)
      stdout(`  Plist: ${plistPath}\n`)
      return 0
    }

    // backend === "cron"
    const cronBlock = generateCronBlock({ execPath, interval })
    if (values["dry-run"]) {
      stdout("[dry-run] Would install crontab block:\n")
      stdout(`${cronBlock}\n`)
      return 0
    }

    if (which("crontab")) {
      const current = exec("crontab", ["-l"])
      const existing = current.ok ? current.stdout : ""
      const nextTab = upsertCronBlock(existing, cronBlock)
      const applied = exec("crontab", ["-"], { input: nextTab })
      if (!applied.ok) {
        stderr(`Warning: could not update crontab automatically (${applied.stderr.trim() || `exit ${applied.code}`}).\n`)
        stdout("Add this block manually with `crontab -e`:\n\n")
        stdout(`${cronBlock}\n`)
      } else {
        stdout(`Background auto-sync enabled (${interval}, ${mode}) via crontab.\n`)
      }
    } else {
      stdout("`crontab` command not found — add this block manually to your cron scheduler:\n\n")
      stdout(`${cronBlock}\n`)
    }

    saveConfig(
      {
        ...cfg,
        autoSync: { ...prev, ...hygieneOpt, enabled: true, interval, mode, backend: "cron" },
      },
      homeDir,
    )
    return 0
  }

  // ── `skills auto off` ───────────────────────────────────────────────────
  if (sub === "off") {
    const cfg = loadConfig(homeDir)
    const prev = cfg.autoSync ?? defaultAutoSyncConfig()
    const backend: AutoSyncBackend = requestedBackend ?? prev.backend ?? resolveDefaultBackend(platform)

    if (backend === "systemd") {
      const paths = systemdUnitPaths(homeDir)
      if (values["dry-run"]) {
        stdout(`[dry-run] Would run: systemctl --user disable --now ${SYSTEMD_TIMER_NAME}\n`)
        stdout(`[dry-run] Would remove: ${paths.timerPath} and ${paths.servicePath}\n`)
        return 0
      }

      if (which("systemctl")) {
        exec("systemctl", ["--user", "disable", "--now", SYSTEMD_TIMER_NAME])
        exec("systemctl", ["--user", "daemon-reload"])
      }
      if (fs.existsSync(paths.timerPath)) fs.rmSync(paths.timerPath, { force: true })
      if (fs.existsSync(paths.servicePath)) fs.rmSync(paths.servicePath, { force: true })
    } else if (backend === "launchd") {
      const plistPath = launchdPlistPath(homeDir)
      if (values["dry-run"]) {
        stdout(`[dry-run] Would run: launchctl unload -w ${plistPath}\n`)
        stdout(`[dry-run] Would remove: ${plistPath}\n`)
        return 0
      }

      if (fs.existsSync(plistPath)) {
        exec("launchctl", ["unload", "-w", plistPath])
        fs.rmSync(plistPath, { force: true })
      }
    } else {
      if (values["dry-run"]) {
        stdout("[dry-run] Would remove `# mi-share-auto-sync` block from crontab.\n")
        return 0
      }
      if (which("crontab")) {
        const current = exec("crontab", ["-l"])
        if (current.ok && current.stdout.includes(CRON_MARKER_START)) {
          const cleaned = removeCronBlock(current.stdout)
          exec("crontab", ["-"], { input: cleaned })
        }
      }
    }

    saveConfig(
      {
        ...cfg,
        autoSync: { ...prev, enabled: false, backend },
      },
      homeDir,
    )
    stdout(`Background auto-sync disabled (${backend}).\n`)
    return 0
  }

  // ── `skills auto status` ────────────────────────────────────────────────
  if (sub === "status") {
    const cfg = loadConfig(homeDir)
    const autoCfg = cfg.autoSync ?? defaultAutoSyncConfig()
    const backend: AutoSyncBackend = autoCfg.backend ?? resolveDefaultBackend(platform)
    const systemdPaths = systemdUnitPaths(homeDir)
    const plistPath = launchdPlistPath(homeDir)
    const installedFiles =
      backend === "systemd"
        ? [systemdPaths.servicePath, systemdPaths.timerPath].filter((p) => fs.existsSync(p))
        : backend === "launchd"
          ? [plistPath].filter((p) => fs.existsSync(p))
          : []

    const payload = {
      enabled: autoCfg.enabled,
      interval: autoCfg.interval,
      mode: autoCfg.mode,
      backend,
      installedFiles,
      lastRunAt: autoCfg.lastRunAt ?? null,
      lastStatus: autoCfg.lastStatus ?? null,
      lastError: autoCfg.lastError ?? null,
      hygieneNudges: Boolean(autoCfg.hygieneNudges),
      lastHygieneNudgeAt: autoCfg.lastHygieneNudgeAt ?? null,
      autoUpdateEnabled: Boolean(cfg.autoUpdate?.enabled),
      notificationsEnabled: Boolean(cfg.notifications?.enabled),
    }

    if (values.json) {
      stdout(`${JSON.stringify(payload, null, 2)}\n`)
      return 0
    }

    const color = !options.writeStdout && supportsColor(process.stdout)
    const paint = (code: string, text: string) => (color ? `\x1b[${code}m${text}\x1b[0m` : text)
    const bold = (t: string) => paint("1", t)
    const dim = (t: string) => paint("2", t)
    const green = (t: string) => paint("32", t)
    const yellow = (t: string) => paint("33", t)
    const red = (t: string) => paint("31", t)

    stdout(`${bold("skills auto status")}\n`)
    stdout(`  ${dim("Auto-sync:")}     ${autoCfg.enabled ? green("enabled") : dim("disabled (opt-in; run `skills auto on`)")}\n`)
    stdout(`  ${dim("Schedule:")}      ${autoCfg.interval} ${dim(`(${autoCfg.mode})`)}\n`)
    stdout(`  ${dim("Backend:")}       ${backend}${installedFiles.length > 0 ? dim(` (${installedFiles.length} unit file(s) installed)`) : ""}\n`)
    stdout(`  ${dim("Last run:")}      ${autoCfg.lastRunAt ?? dim("never")}\n`)
    if (autoCfg.lastStatus) {
      const statusStyled = autoCfg.lastStatus === "ok" ? green("ok") : red("error")
      stdout(`  ${dim("Last status:")}   ${statusStyled}${autoCfg.lastError ? ` ${yellow(`(${autoCfg.lastError})`)}` : ""}\n`)
    }
    stdout(`  ${dim("Hygiene nudge:")} ${autoCfg.hygieneNudges ? green("enabled (max once per 7d)") : dim("disabled (opt-in; pass `--hygiene`)")}\n`)
    stdout(`  ${dim("Auto-update:")}   ${cfg.autoUpdate?.enabled ? green(`enabled (every ${cfg.autoUpdate.checkIntervalHours}h)`) : dim("disabled")}\n`)
    stdout(`  ${dim("Notifications:")} ${cfg.notifications?.enabled ? green(`enabled (${cfg.notifications.channels.join(", ")})`) : dim("disabled")}\n`)
    return 0
  }

  // ── `skills auto run` ───────────────────────────────────────────────────
  if (sub === "run") {
    const cycle = await runAutoCycle({
      homeDir,
      cwd: options.cwd,
      server: values.server,
      dryRun: values["dry-run"],
      hygiene: values.hygiene,
      suppressTerminalOutput: values.json,
      platform,
      fetchFn: options.fetchFn,
      execFn: options.execFn,
      currentVersion: options.currentVersion,
      now: options.now,
      stats: options.stats,
      inventory: options.inventory,
      writeStdout: stdout,
    })

    if (values.json) {
      stdout(`${JSON.stringify(cycle, null, 2)}\n`)
    }

    return cycle.sync.ok ? 0 : 1
  }

  stderr(`skills auto: unknown subcommand "${sub}". Run \`skills auto --help\`.\n`)
  return 2
}
