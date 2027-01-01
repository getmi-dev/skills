// Configurable terminal, OSC 9, and desktop notifications (`skills notify`).
import { spawnSync } from "node:child_process"
import { parseArgs } from "node:util"
import { discoverLocalSkills, parsePeriod, readStats, type LocalSkillInventory, type Stats } from "@skills/core"
import type { AuthorTelemetryResponse, CatalogItem } from "@skills/shared"
import {
  defaultNotificationsConfig,
  loadAuth,
  loadConfig,
  NOTIFICATION_CHANNELS,
  NOTIFICATION_EVENT_KEYS,
  resolveServerUrl,
  saveConfig,
  type SkillsConfig,
  type NotificationChannel,
  type NotificationEventKey,
  type NotificationEventsConfig,
} from "./config"
import {
  fetchCliVersionMeta,
  getCurrentCliVersion,
  isNewerVersion,
  type CommandExecResult,
  type UpdateExecFn,
  type UpdateFetchFn,
} from "./update"

export const DEFAULT_NOTIFICATION_COOLDOWN_MS = 24 * 60 * 60 * 1000
export const HYGIENE_NUDGE_COOLDOWN_MS = 7 * 24 * 60 * 60 * 1000

export const NOTIFY_HELP = `skills notify <subcommand> [options]

Opt-in terminal, OSC 9, and desktop notifications for Skills events. Disabled by default.

Subcommands:
  on                             Enable notifications
  off                            Disable notifications
  status [--json]                Show notification status, channels, events, and cooldowns
  config [options]               Configure enabled channels and event types
  check [--server URL] [--dry-run] Evaluate pending notices (with 24h per-event cooldown)
  test [--dry-run]               Send a test notice to enabled channels
  shell-hook [--shell bash|zsh|fish] Print a lightweight non-blocking shell hook snippet

Options:
      --channels <list>          Comma-separated: ${NOTIFICATION_CHANNELS.join(",")}
      --events <list>            Comma-separated: ${NOTIFICATION_EVENT_KEYS.join(",")} (or all|none)
      --server <url>             Override Skills server URL (for \`check\`)
      --shell <name>             Shell dialect for \`shell-hook\` (bash | zsh | fish)
      --dry-run                  Preview notices without sending or updating cooldown timestamps
      --json                     Output JSON (for \`status\` and \`check\`)
  -h, --help                     Show this help`

export type NoticeKind = NotificationEventKey | "hygiene" | "test"

export interface NotificationItem {
  readonly event: NoticeKind
  readonly title: string
  readonly message: string
}

export interface DispatchChannelResult {
  readonly channel: NotificationChannel
  readonly ok: boolean
  readonly error?: string
}

export interface NotifyOptions {
  readonly homeDir?: string
  readonly cwd?: string
  readonly platform?: NodeJS.Platform
  readonly fetchFn?: UpdateFetchFn
  readonly execFn?: UpdateExecFn
  readonly currentVersion?: string
  readonly cooldownMs?: number
  readonly now?: () => Date
  readonly stats?: Stats
  readonly inventory?: LocalSkillInventory
  readonly writeStdout?: (chunk: string) => void
  readonly writeStderr?: (chunk: string) => void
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

// ── Channel Formatting & Senders ─────────────────────────────────────────────

/** Strips terminal escape/control sequences so OSC 9 output can never inject escape codes. */
export function sanitizeOsc9Text(text: string): string {
  return text
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[\x00-\x1f\x7f]/g, "")
    .replace(/\s{2,}/g, " ")
    .trim()
    .slice(0, 240)
}

export function formatOsc9Sequence(message: string): string {
  return `\x1b]9;${sanitizeOsc9Text(message)}\x07`
}

export function escapeAppleScriptString(value: string): string {
  return sanitizeOsc9Text(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"')
}

export function formatTerminalNotices(notices: ReadonlyArray<NotificationItem>): string {
  if (notices.length === 0) return ""
  const lines = notices.map((n) => `  • [${n.event}] ${n.message}`)
  return `Skills notices:\n${lines.join("\n")}\n`
}

export function sendDesktopNotification(
  notice: NotificationItem,
  options: { readonly platform?: NodeJS.Platform; readonly execFn?: UpdateExecFn } = {},
): DispatchChannelResult {
  const platform = options.platform ?? process.platform
  const exec = options.execFn ?? defaultExec
  const cleanTitle = sanitizeOsc9Text(notice.title) || "Skills"
  const cleanBody = sanitizeOsc9Text(notice.message)

  if (platform === "linux") {
    const res = exec("notify-send", ["--app-name=skills", cleanTitle, cleanBody])
    return res.ok
      ? { channel: "desktop", ok: true }
      : { channel: "desktop", ok: false, error: res.stderr.trim() || `notify-send exited ${res.code}` }
  }

  if (platform === "darwin") {
    const script = `display notification "${escapeAppleScriptString(cleanBody)}" with title "${escapeAppleScriptString(cleanTitle)}"`
    const res = exec("osascript", ["-e", script])
    return res.ok
      ? { channel: "desktop", ok: true }
      : { channel: "desktop", ok: false, error: res.stderr.trim() || `osascript exited ${res.code}` }
  }

  return {
    channel: "desktop",
    ok: false,
    error: `Desktop notifications are unsupported on platform "${platform}".`,
  }
}

export function dispatchNotifications(
  notices: ReadonlyArray<NotificationItem>,
  channels: ReadonlyArray<NotificationChannel>,
  options: {
    readonly platform?: NodeJS.Platform
    readonly execFn?: UpdateExecFn
    readonly writeStdout?: (chunk: string) => void
  } = {},
): ReadonlyArray<DispatchChannelResult> {
  if (notices.length === 0 || channels.length === 0) return []
  const writeStdout = options.writeStdout ?? ((chunk: string) => process.stdout.write(chunk))
  const results: DispatchChannelResult[] = []

  if (channels.includes("terminal")) {
    writeStdout(formatTerminalNotices(notices))
    results.push({ channel: "terminal", ok: true })
  }

  if (channels.includes("osc9")) {
    for (const notice of notices) {
      writeStdout(formatOsc9Sequence(`${notice.title}: ${notice.message}`))
    }
    results.push({ channel: "osc9", ok: true })
  }

  if (channels.includes("desktop")) {
    for (const notice of notices) {
      results.push(sendDesktopNotification(notice, { platform: options.platform, execFn: options.execFn }))
    }
  }

  return results
}

// ── Cooldown & Notice Evaluation ─────────────────────────────────────────────

export function isTimestampInCooldown(
  timestamp: string | undefined,
  nowMs: number,
  cooldownMs: number,
): boolean {
  if (!timestamp) return false
  const prevMs = Date.parse(timestamp)
  if (!Number.isFinite(prevMs)) return false
  return nowMs - prevMs < cooldownMs
}

export function isEventInCooldown(
  lastNotifiedAt: Readonly<Record<string, string>> | undefined,
  event: NotificationEventKey,
  nowMs: number,
  cooldownMs = DEFAULT_NOTIFICATION_COOLDOWN_MS,
): boolean {
  return isTimestampInCooldown(lastNotifiedAt?.[event], nowMs, cooldownMs)
}

export function isStreakAtRisk(stats: Stats): boolean {
  const streak = stats.activity.currentStreakDays
  if (streak < 1) return false
  const today = stats.activity.recentDays.at(-1)
  return Boolean(today && today.turns === 0)
}

/**
 * Pure, zero-network offline notice collector used by `skills stats` banner hook.
 * Returns only cached/local notices when `notifications.enabled` is true.
 */
export function collectOfflineNotices(
  cfg: SkillsConfig,
  stats: Stats,
  options: { readonly currentVersion?: string } = {},
): ReadonlyArray<NotificationItem> {
  const notifyCfg = cfg.notifications
  if (!notifyCfg?.enabled) return []

  const notices: NotificationItem[] = []
  const currentVersion = options.currentVersion ?? getCurrentCliVersion()

  if (
    notifyCfg.events.updateAvailable &&
    cfg.autoUpdate?.latestVersion &&
    isNewerVersion(cfg.autoUpdate.latestVersion, currentVersion)
  ) {
    notices.push({
      event: "updateAvailable",
      title: "Skills CLI Update",
      message: `CLI update available: v${currentVersion} -> v${cfg.autoUpdate.latestVersion} (run \`skills update --apply\`).`,
    })
  }

  if (notifyCfg.events.streakAtRisk && isStreakAtRisk(stats)) {
    const days = stats.activity.currentStreakDays
    notices.push({
      event: "streakAtRisk",
      title: "Skills Streak",
      message: `Your ${days}-day streak is at risk — no agent turns logged today yet.`,
    })
  }

  return notices
}

async function fetchJsonQuiet<T>(url: string, fetchFn: UpdateFetchFn): Promise<T | null> {
  try {
    const res = await fetchFn(url, {
      headers: { accept: "application/json" },
      ...(typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
        ? { signal: AbortSignal.timeout(6_000) }
        : {}),
    })
    if (!res.ok) return null
    return (await res.json()) as T
  } catch {
    return null
  }
}

export interface EvaluateNoticesResult {
  readonly allCandidateNotices: ReadonlyArray<NotificationItem>
  readonly pendingNotices: ReadonlyArray<NotificationItem>
  readonly suppressedByCooldown: ReadonlyArray<NotificationEventKey>
}

export async function evaluatePendingNotices(options: {
  readonly homeDir?: string
  readonly cwd?: string
  readonly server?: string
  readonly fetchFn?: UpdateFetchFn
  readonly currentVersion?: string
  readonly cooldownMs?: number
  readonly now?: () => Date
  readonly stats?: Stats
  readonly inventory?: LocalSkillInventory
} = {}): Promise<EvaluateNoticesResult> {
  const cfg = loadConfig(options.homeDir)
  const auth = loadAuth(options.homeDir)
  const notifyCfg = cfg.notifications ?? defaultNotificationsConfig()
  const nowDate = options.now ? options.now() : new Date()
  const nowMs = nowDate.getTime()
  const cooldownMs = options.cooldownMs ?? DEFAULT_NOTIFICATION_COOLDOWN_MS
  const server = resolveServerUrl(cfg, options.server)
  const fetchFn = options.fetchFn ?? fetch
  const currentVersion = options.currentVersion ?? getCurrentCliVersion()

  const needStats = notifyCfg.events.weeklyRecap || notifyCfg.events.streakAtRisk
  const stats =
    options.stats ??
    (needStats
      ? readStats({
          since: parsePeriod("7d", nowMs),
          now: nowMs,
          ...(options.homeDir ? { homeDir: options.homeDir } : {}),
          checkDiffKept: false,
        })
      : undefined)

  const candidates: NotificationItem[] = []

  // 1. Weekly recap ready
  if (notifyCfg.events.weeklyRecap && stats && stats.turns > 0) {
    candidates.push({
      event: "weeklyRecap",
      title: "Skills Weekly Recap",
      message: `Weekly recap ready: ${stats.turns} turns across ${stats.activity.activeDays} active day(s) — run \`skills stats --period 7d\`.`,
    })
  }

  // 2. Streak at risk
  if (notifyCfg.events.streakAtRisk && stats && isStreakAtRisk(stats)) {
    const days = stats.activity.currentStreakDays
    candidates.push({
      event: "streakAtRisk",
      title: "Skills Streak",
      message: `Your ${days}-day streak is at risk — no agent turns logged today yet.`,
    })
  }

  // 3. Upstream skill drift on local linked skills
  if (notifyCfg.events.upstreamDrift) {
    const inventory =
      options.inventory ??
      discoverLocalSkills({
        ...(options.cwd ? { directory: options.cwd } : {}),
        ...(options.homeDir ? { homeDir: options.homeDir } : {}),
      })
    const linkedSkills = inventory.skills.filter((s) => Boolean(s.githubRepo))
    if (linkedSkills.length > 0) {
      const catalog = await fetchJsonQuiet<{ items?: CatalogItem[] }>(`${server}/api/v1/catalog`, fetchFn)
      if (catalog?.items && Array.isArray(catalog.items)) {
        const driftedSlugs: string[] = []
        for (const localSkill of linkedSkills) {
          const match = catalog.items.find(
            (item) =>
              item.slug === localSkill.slug &&
              (!item.githubRepo ||
                item.githubRepo.toLowerCase() === localSkill.githubRepo?.toLowerCase()),
          )
          if (!match) continue
          const hashDiffers =
            Boolean(match.contentHash) &&
            Boolean(localSkill.contentHash) &&
            match.contentHash !== localSkill.contentHash
          if (match.baseDrifted || hashDiffers) {
            if (!driftedSlugs.includes(localSkill.slug)) driftedSlugs.push(localSkill.slug)
          }
        }
        if (driftedSlugs.length > 0) {
          const preview = driftedSlugs.slice(0, 3).join(", ")
          const suffix = driftedSlugs.length > 3 ? ` (+${driftedSlugs.length - 3} more)` : ""
          candidates.push({
            event: "upstreamDrift",
            title: "Skills Drift",
            message: `Upstream drift on ${driftedSlugs.length} linked skill(s): ${preview}${suffix} — run \`skills skills inspect ${driftedSlugs[0]}\`.`,
          })
        }
      }
    }
  }

  // 4. Fork alert for signed-in skill authors
  if (notifyCfg.events.forkAlert && auth.handle) {
    const telemetry = await fetchJsonQuiet<AuthorTelemetryResponse>(
      `${server}/api/v1/profiles/${encodeURIComponent(auth.handle)}/author-telemetry`,
      fetchFn,
    )
    if (telemetry?.skills && Array.isArray(telemetry.skills)) {
      const forked = telemetry.skills.filter((s) => s.forkCount > 0)
      if (forked.length > 0) {
        const top = forked[0]!
        candidates.push({
          event: "forkAlert",
          title: "Skills Fork Alert",
          message: top.bestForkSummary
            ? `Fork alert for ${top.slug}: ${top.bestForkSummary}`
            : `Fork alert: ${forked.length} of your published skill(s) have active community forks (${top.slug}).`,
        })
      }
    }
  }

  // 5. CLI update available (cached or live version endpoint)
  if (notifyCfg.events.updateAvailable) {
    let latestVersion = cfg.autoUpdate?.latestVersion
    if (!latestVersion || !isNewerVersion(latestVersion, currentVersion)) {
      const meta = await fetchCliVersionMeta(server, fetchFn)
      if (meta.ok) {
        latestVersion = meta.data.cliVersion
      }
    }
    if (latestVersion && isNewerVersion(latestVersion, currentVersion)) {
      candidates.push({
        event: "updateAvailable",
        title: "Skills CLI Update",
        message: `CLI update available: v${currentVersion} -> v${latestVersion} — run \`skills update --apply\`.`,
      })
    }
  }

  const pendingNotices: NotificationItem[] = []
  const suppressedByCooldown: NotificationEventKey[] = []

  for (const notice of candidates) {
    const key = notice.event as NotificationEventKey
    if (isEventInCooldown(notifyCfg.lastNotifiedAt, key, nowMs, cooldownMs)) {
      suppressedByCooldown.push(key)
    } else {
      pendingNotices.push(notice)
    }
  }

  return {
    allCandidateNotices: candidates,
    pendingNotices,
    suppressedByCooldown,
  }
}

export async function runNotifyCheckCycle(options: {
  readonly homeDir?: string
  readonly cwd?: string
  readonly server?: string
  readonly dryRun?: boolean
  readonly platform?: NodeJS.Platform
  readonly fetchFn?: UpdateFetchFn
  readonly execFn?: UpdateExecFn
  readonly currentVersion?: string
  readonly cooldownMs?: number
  readonly now?: () => Date
  readonly stats?: Stats
  readonly inventory?: LocalSkillInventory
  readonly writeStdout?: (chunk: string) => void
} = {}): Promise<{
  readonly pending: ReadonlyArray<NotificationItem>
  readonly suppressed: ReadonlyArray<NotificationEventKey>
  readonly dispatchResults: ReadonlyArray<DispatchChannelResult>
}> {
  const cfg = loadConfig(options.homeDir)
  const notifyCfg = cfg.notifications ?? defaultNotificationsConfig()
  const nowDate = options.now ? options.now() : new Date()
  const nowIso = nowDate.toISOString()

  const evaluated = await evaluatePendingNotices({
    homeDir: options.homeDir,
    cwd: options.cwd,
    server: options.server,
    fetchFn: options.fetchFn,
    currentVersion: options.currentVersion,
    cooldownMs: options.cooldownMs,
    now: () => nowDate,
    stats: options.stats,
    inventory: options.inventory,
  })

  if (options.dryRun || evaluated.pendingNotices.length === 0) {
    return {
      pending: evaluated.pendingNotices,
      suppressed: evaluated.suppressedByCooldown,
      dispatchResults: [],
    }
  }

  const dispatchResults = dispatchNotifications(evaluated.pendingNotices, notifyCfg.channels, {
    platform: options.platform,
    execFn: options.execFn,
    writeStdout: options.writeStdout,
  })

  const nextLastNotified: Record<string, string> = { ...(notifyCfg.lastNotifiedAt ?? {}) }
  for (const notice of evaluated.pendingNotices) {
    nextLastNotified[notice.event] = nowIso
  }

  saveConfig(
    {
      ...cfg,
      notifications: {
        ...notifyCfg,
        lastNotifiedAt: nextLastNotified,
      },
    },
    options.homeDir,
  )

  return {
    pending: evaluated.pendingNotices,
    suppressed: evaluated.suppressedByCooldown,
    dispatchResults,
  }
}

// ── Shell Hook Generator ─────────────────────────────────────────────────────

export type ShellDialect = "bash" | "zsh" | "fish"

export function generateShellHook(shell: ShellDialect): string {
  if (shell === "bash") {
    return `# Skills non-blocking notification hook (add to ~/.bashrc)
_skills_notify_hook() {
  local stamp="\${XDG_CACHE_HOME:-\$HOME/.cache}/mi-skills-notify.stamp"
  local now
  now=$(date +%s 2>/dev/null || echo 0)
  local prev=0
  [[ -f "$stamp" ]] && prev=$(cat "$stamp" 2>/dev/null || echo 0)
  if (( now - prev >= 3600 )); then
    mkdir -p "\$(dirname "$stamp")" 2>/dev/null
    printf '%s' "$now" > "$stamp" 2>/dev/null
    if command -v mi-skills >/dev/null 2>&1; then
      (mi-skills notify check >/dev/null 2>&1 &)
    elif command -v skills >/dev/null 2>&1; then
      (skills notify check >/dev/null 2>&1 &)
    fi
  fi
}
PROMPT_COMMAND="_skills_notify_hook\${PROMPT_COMMAND:+;\$PROMPT_COMMAND}"
`
  }

  if (shell === "zsh") {
    return `# Skills non-blocking notification hook (add to ~/.zshrc)
_skills_notify_hook() {
  local stamp="\${XDG_CACHE_HOME:-\$HOME/.cache}/mi-skills-notify.stamp"
  local now=\${EPOCHSECONDS:-\$(date +%s)}
  local prev=0
  [[ -f "$stamp" ]] && prev=\$(<"$stamp")
  if (( now - prev >= 3600 )); then
    mkdir -p "\${stamp:h}" 2>/dev/null
    print -n -- "$now" > "$stamp" 2>/dev/null
    if (( $+commands[mi-skills] )); then
      (mi-skills notify check >/dev/null 2>&1 &)
    elif (( $+commands[skills] )); then
      (skills notify check >/dev/null 2>&1 &)
    fi
  fi
}
autoload -Uz add-zsh-hook
add-zsh-hook precmd _skills_notify_hook
`
  }

  return `# Skills non-blocking notification hook (add to ~/.config/fish/config.fish)
function _skills_notify_hook --on-event fish_prompt
  set -l cache_dir (set -q XDG_CACHE_HOME; and echo $XDG_CACHE_HOME; or echo $HOME/.cache)
  set -l stamp "$cache_dir/mi-skills-notify.stamp"
  set -l now (date +%s)
  set -l prev 0
  if test -f "$stamp"
    set prev (cat "$stamp" 2>/dev/null; or echo 0)
  end
  if test (math "$now - $prev") -ge 3600
    mkdir -p "$cache_dir" 2>/dev/null
    printf '%s' "$now" > "$stamp" 2>/dev/null
    if type -q mi-skills
      mi-skills notify check >/dev/null 2>&1 &
      disown 2>/dev/null
    else if type -q skills
      skills notify check >/dev/null 2>&1 &
      disown 2>/dev/null
    end
  end
end
`
}

// ── CLI Entrypoint ───────────────────────────────────────────────────────────

function detectDefaultShell(): ShellDialect {
  const shellEnv = (process.env.SHELL ?? "").toLowerCase()
  if (shellEnv.endsWith("/fish")) return "fish"
  if (shellEnv.endsWith("/bash")) return "bash"
  return "zsh"
}

export async function runNotify(argv: string[], options: NotifyOptions = {}): Promise<number> {
  const stdout = options.writeStdout ?? ((chunk: string) => process.stdout.write(chunk))
  const stderr = options.writeStderr ?? ((chunk: string) => process.stderr.write(chunk))

  let values: {
    channels?: string
    events?: string
    server?: string
    shell?: string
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
        channels: { type: "string" },
        events: { type: "string" },
        server: { type: "string" },
        shell: { type: "string" },
        "dry-run": { type: "boolean", default: false },
        json: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    })
    values = parsed.values
    positionals = parsed.positionals
  } catch (error) {
    stderr(`skills notify: ${error instanceof Error ? error.message : String(error)}\n`)
    stderr("Run `skills notify --help` for usage.\n")
    return 2
  }

  if (values.help || positionals.length === 0) {
    stdout(`${NOTIFY_HELP}\n`)
    return 0
  }

  const sub = positionals[0]!
  const cfg = loadConfig(options.homeDir)
  const prev = cfg.notifications ?? defaultNotificationsConfig()

  if (sub === "on") {
    const next = { ...prev, enabled: true }
    saveConfig({ ...cfg, notifications: next }, options.homeDir)
    stdout(`Notifications enabled (channels: ${next.channels.join(", ")}).\n`)
    return 0
  }

  if (sub === "off") {
    const next = { ...prev, enabled: false }
    saveConfig({ ...cfg, notifications: next }, options.homeDir)
    stdout("Notifications disabled.\n")
    return 0
  }

  if (sub === "status") {
    if (values.json) {
      stdout(`${JSON.stringify(prev, null, 2)}\n`)
      return 0
    }
    const enabledEvents = NOTIFICATION_EVENT_KEYS.filter((k) => prev.events[k])
    stdout("skills notify status\n")
    stdout(`  Enabled:  ${prev.enabled ? "yes" : "no (opt-in; run \`skills notify on\`)"}\n`)
    stdout(`  Channels: ${prev.channels.join(", ")}\n`)
    stdout(`  Events:   ${enabledEvents.length > 0 ? enabledEvents.join(", ") : "none"}\n`)
    const notifiedKeys = Object.entries(prev.lastNotifiedAt ?? {})
    if (notifiedKeys.length > 0) {
      stdout("  Last sent:\n")
      for (const [k, ts] of notifiedKeys) {
        stdout(`    - ${k}: ${ts}\n`)
      }
    }
    return 0
  }

  if (sub === "config") {
    if (values.channels === undefined && values.events === undefined) {
      stderr("skills notify config: specify --channels and/or --events. Run `skills notify --help`.\n")
      return 2
    }

    let channels = prev.channels
    if (values.channels !== undefined) {
      const requested = values.channels
        .split(",")
        .map((c) => c.trim())
        .filter(Boolean)
      if (requested.length === 0) {
        stderr(`skills notify config: --channels must include at least one of ${NOTIFICATION_CHANNELS.join(", ")}.\n`)
        return 2
      }
      const parsedChannels: NotificationChannel[] = []
      for (const ch of requested) {
        if (!(NOTIFICATION_CHANNELS as ReadonlyArray<string>).includes(ch)) {
          stderr(`skills notify config: unknown channel "${ch}" (use ${NOTIFICATION_CHANNELS.join(", ")}).\n`)
          return 2
        }
        if (!parsedChannels.includes(ch as NotificationChannel)) {
          parsedChannels.push(ch as NotificationChannel)
        }
      }
      channels = parsedChannels
    }

    let events: NotificationEventsConfig = prev.events
    if (values.events !== undefined) {
      const raw = values.events.trim()
      if (raw === "all") {
        events = {
          weeklyRecap: true,
          streakAtRisk: true,
          upstreamDrift: true,
          forkAlert: true,
          updateAvailable: true,
        }
      } else if (raw === "none" || raw === "") {
        events = {
          weeklyRecap: false,
          streakAtRisk: false,
          upstreamDrift: false,
          forkAlert: false,
          updateAvailable: false,
        }
      } else {
        const requested = raw
          .split(",")
          .map((e) => e.trim())
          .filter(Boolean)
        for (const ev of requested) {
          if (!(NOTIFICATION_EVENT_KEYS as ReadonlyArray<string>).includes(ev)) {
            stderr(`skills notify config: unknown event "${ev}" (use ${NOTIFICATION_EVENT_KEYS.join(", ")}).\n`)
            return 2
          }
        }
        const selected = new Set(requested)
        events = {
          weeklyRecap: selected.has("weeklyRecap"),
          streakAtRisk: selected.has("streakAtRisk"),
          upstreamDrift: selected.has("upstreamDrift"),
          forkAlert: selected.has("forkAlert"),
          updateAvailable: selected.has("updateAvailable"),
        }
      }
    }

    const next = { ...prev, channels, events }
    saveConfig({ ...cfg, notifications: next }, options.homeDir)
    const activeEvents = NOTIFICATION_EVENT_KEYS.filter((k) => events[k])
    stdout(`Updated notification config: channels=[${channels.join(", ")}] events=[${activeEvents.join(", ") || "none"}].\n`)
    return 0
  }

  if (sub === "check") {
    if (!prev.enabled && !values["dry-run"]) {
      stdout("Notifications are disabled. Run `skills notify on` to enable, or pass `--dry-run` to preview.\n")
      return 0
    }

    const cycle = await runNotifyCheckCycle({
      homeDir: options.homeDir,
      cwd: options.cwd,
      server: values.server,
      dryRun: values["dry-run"],
      platform: options.platform,
      fetchFn: options.fetchFn,
      execFn: options.execFn,
      currentVersion: options.currentVersion,
      cooldownMs: options.cooldownMs,
      now: options.now,
      stats: options.stats,
      inventory: options.inventory,
      writeStdout: stdout,
    })

    if (values.json) {
      stdout(`${JSON.stringify(cycle, null, 2)}\n`)
      return 0
    }

    if (cycle.pending.length === 0) {
      const sup = cycle.suppressed.length > 0 ? ` (${cycle.suppressed.length} suppressed by cooldown)` : ""
      stdout(`No pending notifications${sup}.\n`)
      return 0
    }

    if (values["dry-run"]) {
      stdout(`[dry-run] ${cycle.pending.length} pending notification(s):\n`)
      stdout(formatTerminalNotices(cycle.pending))
    } else if (!prev.channels.includes("terminal")) {
      stdout(`Dispatched ${cycle.pending.length} notification(s) via ${prev.channels.join(", ")}.\n`)
    }
    return 0
  }

  if (sub === "test") {
    const notice: NotificationItem = {
      event: "test",
      title: "Skills",
      message: "Test notification from skills CLI.",
    }
    if (values["dry-run"]) {
      stdout(`[dry-run] Would send test notification to channels: ${prev.channels.join(", ")}\n`)
      stdout(formatTerminalNotices([notice]))
      return 0
    }
    const results = dispatchNotifications([notice], prev.channels, {
      platform: options.platform,
      execFn: options.execFn,
      writeStdout: stdout,
    })
    const failures = results.filter((r) => !r.ok)
    if (!prev.channels.includes("terminal")) {
      stdout(`Sent test notification to ${prev.channels.join(", ")}.\n`)
    }
    for (const fail of failures) {
      stderr(`skills notify test (${fail.channel}): ${fail.error ?? "failed"}\n`)
    }
    return failures.length === results.length && results.length > 0 ? 1 : 0
  }

  if (sub === "shell-hook") {
    const shell = (values.shell ?? detectDefaultShell()).toLowerCase()
    if (shell !== "bash" && shell !== "zsh" && shell !== "fish") {
      stderr(`skills notify shell-hook: unsupported shell "${shell}" (use bash, zsh, or fish).\n`)
      return 2
    }
    stdout(generateShellHook(shell))
    return 0
  }

  stderr(`skills notify: unknown subcommand "${sub}". Run \`skills notify --help\`.\n`)
  return 2
}
