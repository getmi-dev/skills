// Local config & auth storage for `skills` CLI (~/.config/mi-skills/config.json & auth.json mode 0600).
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { generateDeviceId, generateDeviceKeyPair, generateLocalSeed, type DeviceKeyPair } from "@skills/core"
import {
  ATTESTATION_BASE64URL_PUBKEY_REGEX,
  ATTESTATION_KEY_ID_REGEX,
  isValidDeviceId,
  isValidMachineLabel,
  SHA256_HEX_REGEX,
} from "@skills/shared"

export type AutoSyncInterval = "daily" | "weekly"
export type AutoSyncMode = "anonymous" | "attributed"
export type AutoSyncBackend = "systemd" | "launchd" | "cron"

export interface AutoSyncConfig {
  readonly enabled: boolean
  readonly interval: AutoSyncInterval
  readonly mode: AutoSyncMode
  readonly backend?: AutoSyncBackend
  readonly hygieneNudges?: boolean
  readonly lastHygieneNudgeAt?: string
  readonly lastRunAt?: string
  readonly lastStatus?: "ok" | "error"
  readonly lastError?: string
}

export interface AutoUpdateConfig {
  readonly enabled: boolean
  readonly checkIntervalHours: number
  readonly lastCheckedAt?: string
  readonly latestVersion?: string
}

export type NotificationChannel = "terminal" | "osc9" | "desktop"

export const NOTIFICATION_CHANNELS: ReadonlyArray<NotificationChannel> = ["terminal", "osc9", "desktop"]

export interface NotificationEventsConfig {
  readonly weeklyRecap: boolean
  readonly streakAtRisk: boolean
  readonly upstreamDrift: boolean
  readonly forkAlert: boolean
  readonly updateAvailable: boolean
}

export type NotificationEventKey = keyof NotificationEventsConfig

export const NOTIFICATION_EVENT_KEYS: ReadonlyArray<NotificationEventKey> = [
  "weeklyRecap",
  "streakAtRisk",
  "upstreamDrift",
  "forkAlert",
  "updateAvailable",
]

export interface NotificationsConfig {
  readonly enabled: boolean
  readonly channels: ReadonlyArray<NotificationChannel>
  readonly events: NotificationEventsConfig
  readonly lastNotifiedAt?: Readonly<Record<string, string>>
}

export interface SkillsConfig {
  readonly server: string
  readonly defaultMode: "attributed" | "anonymous"
  readonly hideCost: boolean
  readonly leaderboardOptIn: boolean
  readonly localSeed: string
  readonly deviceId: string
  readonly machineLabel?: string
  readonly lastRollupHash?: string
  readonly autoSync?: AutoSyncConfig
  readonly autoUpdate?: AutoUpdateConfig
  readonly notifications?: NotificationsConfig
}

export interface SkillsAuth {
  readonly handle?: string
  readonly accessToken?: string
}

export function defaultAutoSyncConfig(): AutoSyncConfig {
  return {
    enabled: false,
    interval: "daily",
    mode: "anonymous",
  }
}

export function defaultAutoUpdateConfig(): AutoUpdateConfig {
  return {
    enabled: false,
    checkIntervalHours: 24,
  }
}

export function defaultNotificationEventsConfig(): NotificationEventsConfig {
  return {
    weeklyRecap: true,
    streakAtRisk: true,
    upstreamDrift: true,
    forkAlert: true,
    updateAvailable: true,
  }
}

export function defaultNotificationsConfig(): NotificationsConfig {
  return {
    enabled: false,
    channels: ["terminal"],
    events: defaultNotificationEventsConfig(),
  }
}

export function configDir(homeDir = os.homedir()): string {
  return path.join(homeDir, ".config", "mi-skills")
}

function sanitizeAutoSync(raw: unknown): AutoSyncConfig | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined
  const obj = raw as Record<string, unknown>
  const interval: AutoSyncInterval = obj.interval === "weekly" ? "weekly" : "daily"
  const mode: AutoSyncMode = obj.mode === "attributed" ? "attributed" : "anonymous"
  const backend: AutoSyncBackend | undefined =
    obj.backend === "systemd" || obj.backend === "launchd" || obj.backend === "cron" ? obj.backend : undefined
  const hygieneNudges = typeof obj.hygieneNudges === "boolean" ? obj.hygieneNudges : undefined
  const lastHygieneNudgeAt =
    typeof obj.lastHygieneNudgeAt === "string" && obj.lastHygieneNudgeAt ? obj.lastHygieneNudgeAt : undefined
  const lastRunAt = typeof obj.lastRunAt === "string" && obj.lastRunAt ? obj.lastRunAt : undefined
  const lastStatus: "ok" | "error" | undefined =
    obj.lastStatus === "ok" || obj.lastStatus === "error" ? obj.lastStatus : undefined
  const lastError = typeof obj.lastError === "string" && obj.lastError ? obj.lastError : undefined

  return {
    enabled: Boolean(obj.enabled),
    interval,
    mode,
    ...(backend ? { backend } : {}),
    ...(hygieneNudges !== undefined ? { hygieneNudges } : {}),
    ...(lastHygieneNudgeAt ? { lastHygieneNudgeAt } : {}),
    ...(lastRunAt ? { lastRunAt } : {}),
    ...(lastStatus ? { lastStatus } : {}),
    ...(lastError ? { lastError } : {}),
  }
}

function sanitizeAutoUpdate(raw: unknown): AutoUpdateConfig | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined
  const obj = raw as Record<string, unknown>
  const rawInterval = Number(obj.checkIntervalHours)
  const checkIntervalHours =
    Number.isFinite(rawInterval) && rawInterval >= 1 && rawInterval <= 720 ? Math.floor(rawInterval) : 24
  const lastCheckedAt = typeof obj.lastCheckedAt === "string" && obj.lastCheckedAt ? obj.lastCheckedAt : undefined
  const latestVersion = typeof obj.latestVersion === "string" && obj.latestVersion ? obj.latestVersion : undefined

  return {
    enabled: Boolean(obj.enabled),
    checkIntervalHours,
    ...(lastCheckedAt ? { lastCheckedAt } : {}),
    ...(latestVersion ? { latestVersion } : {}),
  }
}

function sanitizeNotifications(raw: unknown): NotificationsConfig | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined
  const obj = raw as Record<string, unknown>
  const rawChannels = Array.isArray(obj.channels) ? obj.channels : ["terminal"]
  const validChannels: NotificationChannel[] = []
  for (const ch of rawChannels) {
    if (
      (ch === "terminal" || ch === "osc9" || ch === "desktop") &&
      !validChannels.includes(ch)
    ) {
      validChannels.push(ch)
    }
  }
  const channels: ReadonlyArray<NotificationChannel> = validChannels.length > 0 ? validChannels : ["terminal"]

  const defaults = defaultNotificationEventsConfig()
  const rawEvents =
    obj.events && typeof obj.events === "object" && !Array.isArray(obj.events)
      ? (obj.events as Record<string, unknown>)
      : {}
  const events: NotificationEventsConfig = {
    weeklyRecap: typeof rawEvents.weeklyRecap === "boolean" ? rawEvents.weeklyRecap : defaults.weeklyRecap,
    streakAtRisk: typeof rawEvents.streakAtRisk === "boolean" ? rawEvents.streakAtRisk : defaults.streakAtRisk,
    upstreamDrift: typeof rawEvents.upstreamDrift === "boolean" ? rawEvents.upstreamDrift : defaults.upstreamDrift,
    forkAlert: typeof rawEvents.forkAlert === "boolean" ? rawEvents.forkAlert : defaults.forkAlert,
    updateAvailable: typeof rawEvents.updateAvailable === "boolean" ? rawEvents.updateAvailable : defaults.updateAvailable,
  }

  let lastNotifiedAt: Record<string, string> | undefined
  if (obj.lastNotifiedAt && typeof obj.lastNotifiedAt === "object" && !Array.isArray(obj.lastNotifiedAt)) {
    const entries: Record<string, string> = {}
    for (const [k, v] of Object.entries(obj.lastNotifiedAt as Record<string, unknown>)) {
      if (typeof v === "string" && v) entries[k] = v
    }
    if (Object.keys(entries).length > 0) lastNotifiedAt = entries
  }

  return {
    enabled: Boolean(obj.enabled),
    channels,
    events,
    ...(lastNotifiedAt ? { lastNotifiedAt } : {}),
  }
}

export const DEFAULT_SERVER_URL = "https://skills.getmi.dev"

export function resolveEnvServer(): string | undefined {
  const raw = process.env.SKILLS_SERVER ?? process.env.MI_SKILLS_SERVER ?? process.env.MI_HUB_SERVER
  const trimmed = raw?.trim()
  return trimmed ? trimmed.replace(/\/$/, "") : undefined
}

export function resolveServerUrl(cfg: Pick<SkillsConfig, "server">, override?: string): string {
  return (override?.trim() || resolveEnvServer() || cfg.server || DEFAULT_SERVER_URL).replace(/\/$/, "")
}

export function loadConfig(homeDir = os.homedir()): SkillsConfig {
  const dir = configDir(homeDir)
  const file = path.join(dir, "config.json")
  const defaults: SkillsConfig = {
    server: DEFAULT_SERVER_URL,
    defaultMode: "anonymous",
    hideCost: false,
    leaderboardOptIn: false,
    localSeed: generateLocalSeed(),
    deviceId: generateDeviceId(),
  }
  if (!existsSync(file)) {
    try {
      saveConfig(defaults, homeDir)
    } catch {}
    return defaults
  }
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<SkillsConfig>
    const hasValidSeed = typeof parsed.localSeed === "string" && parsed.localSeed.length >= 16
    const hasValidDevice = typeof parsed.deviceId === "string" && isValidDeviceId(parsed.deviceId)
    const machineLabel =
      typeof parsed.machineLabel === "string" && isValidMachineLabel(parsed.machineLabel.trim())
        ? parsed.machineLabel.trim()
        : undefined
    const lastRollupHash =
      typeof parsed.lastRollupHash === "string" && SHA256_HEX_REGEX.test(parsed.lastRollupHash.trim())
        ? parsed.lastRollupHash.trim().toLowerCase()
        : undefined
    const autoSync = sanitizeAutoSync(parsed.autoSync)
    const autoUpdate = sanitizeAutoUpdate(parsed.autoUpdate)
    const notifications = sanitizeNotifications(parsed.notifications)
    const resolved: SkillsConfig = {
      server: typeof parsed.server === "string" && parsed.server ? parsed.server : defaults.server,
      defaultMode: parsed.defaultMode === "attributed" ? "attributed" : "anonymous",
      hideCost: Boolean(parsed.hideCost),
      leaderboardOptIn: Boolean(parsed.leaderboardOptIn),
      localSeed: hasValidSeed ? parsed.localSeed! : defaults.localSeed,
      deviceId: hasValidDevice ? parsed.deviceId!.toLowerCase() : defaults.deviceId,
      ...(machineLabel ? { machineLabel } : {}),
      ...(lastRollupHash ? { lastRollupHash } : {}),
      ...(autoSync ? { autoSync } : {}),
      ...(autoUpdate ? { autoUpdate } : {}),
      ...(notifications ? { notifications } : {}),
    }
    if (!hasValidSeed || !hasValidDevice) {
      try {
        saveConfig(resolved, homeDir)
      } catch {}
    }
    return resolved
  } catch {
    try {
      saveConfig(defaults, homeDir)
    } catch {}
    return defaults
  }
}

export function saveConfig(config: SkillsConfig, homeDir = os.homedir()): void {
  const dir = configDir(homeDir)
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, "config.json"), `${JSON.stringify(config, null, 2)}\n`, "utf8")
}

export function loadAuth(homeDir = os.homedir()): SkillsAuth {
  const file = path.join(configDir(homeDir), "auth.json")
  if (!existsSync(file)) return {}
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<SkillsAuth>
    return {
      ...(typeof parsed.handle === "string" ? { handle: parsed.handle } : {}),
      ...(typeof parsed.accessToken === "string" ? { accessToken: parsed.accessToken } : {}),
    }
  } catch {
    return {}
  }
}

export function resolveAuthToken(homeDir = os.homedir()): string | undefined {
  const auth = loadAuth(homeDir)
  return auth.accessToken ?? process.env.SKILLS_API_KEY ?? process.env.MI_SKILLS_API_KEY ?? process.env.MI_HUB_API_KEY ?? undefined
}

export function saveAuth(auth: SkillsAuth, homeDir = os.homedir()): void {
  const dir = configDir(homeDir)
  mkdirSync(dir, { recursive: true })
  const file = path.join(dir, "auth.json")
  writeFileSync(file, `${JSON.stringify(auth, null, 2)}\n`, { encoding: "utf8", mode: 0o600 })
  try {
    chmodSync(file, 0o600)
  } catch {}
}

export function deviceKeyPath(homeDir = os.homedir()): string {
  return path.join(configDir(homeDir), "device-key.json")
}

export function loadDeviceKeyPair(homeDir = os.homedir()): DeviceKeyPair | null {
  const file = deviceKeyPath(homeDir)
  if (!existsSync(file)) return null
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<DeviceKeyPair>
    if (
      typeof parsed.keyId === "string" &&
      ATTESTATION_KEY_ID_REGEX.test(parsed.keyId) &&
      typeof parsed.publicKey === "string" &&
      ATTESTATION_BASE64URL_PUBKEY_REGEX.test(parsed.publicKey) &&
      typeof parsed.privateKey === "string" &&
      parsed.privateKey.length >= 40
    ) {
      return {
        keyId: parsed.keyId,
        publicKey: parsed.publicKey,
        privateKey: parsed.privateKey,
        algorithm: "Ed25519",
        createdAt: typeof parsed.createdAt === "string" ? parsed.createdAt : new Date().toISOString(),
      }
    }
    return null
  } catch {
    return null
  }
}

export function saveDeviceKeyPair(keyPair: DeviceKeyPair, homeDir = os.homedir()): void {
  const dir = configDir(homeDir)
  mkdirSync(dir, { recursive: true })
  const file = deviceKeyPath(homeDir)
  writeFileSync(file, `${JSON.stringify(keyPair, null, 2)}\n`, { encoding: "utf8", mode: 0o600 })
  try {
    chmodSync(file, 0o600)
  } catch {}
}

export async function loadOrCreateDeviceKeyPair(homeDir = os.homedir()): Promise<DeviceKeyPair> {
  const existing = loadDeviceKeyPair(homeDir)
  if (existing) return existing
  const created = await generateDeviceKeyPair()
  try {
    saveDeviceKeyPair(created, homeDir)
  } catch {}
  return created
}
