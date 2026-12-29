import { parseArgs } from "node:util"
import {
  buildIsoWeekUploadPayload,
  buildWeeklyBackfillPayloads,
  collectAllHarnesses,
  DEFAULT_BACKFILL_WEEKS,
  detectInstalledHarnesses,
  discoverLocalSkills,
  formatBackfillPreview,
  formatUploadPreview,
  MAX_BACKFILL_WEEKS,
  parseBackfillWeeks,
  parsePeriod,
  signRollupPayload,
  startOfIsoWeekUtc,
  type WeeklyBackfillEntry,
} from "@mi-share/core"
import {
  isValidMachineLabel,
  scanIngestPayload,
  validateStatsInvariants,
  type BackfillBatchUploadPayload,
  type PublicStatsUploadPayload,
} from "@mi-share/shared"
import pkg from "../package.json"
import {
  configDir,
  loadAuth,
  loadConfig,
  loadDeviceKeyPair,
  loadOrCreateDeviceKeyPair,
  resolveAuthToken,
  resolveServerUrl,
  saveConfig,
} from "./config"
import {
  createCollectProgressUpdater,
  createProgressTracker,
  formatCount,
  shortServerLabel,
  summarizeCollectorDataset,
  summarizeInventory,
} from "./progress"

export const SHARE_HELP = `skills share [options]

Build, privacy-scan, invariant-check, Ed25519-sign, and upload your opt-in weekly stats rollups
to Skills. Zero prompts, zero source code, zero file paths, zero secrets/PII ever leave your machine.

By default, \`skills share\` backfills up to ${DEFAULT_BACKFILL_WEEKS} ISO weeks (filling any gaps idempotently, max ${MAX_BACKFILL_WEEKS}w).

Options:
      --weeks <n>               Number of ISO weeks to backfill & sync (default: ${DEFAULT_BACKFILL_WEEKS}, max: ${MAX_BACKFILL_WEEKS})
      --backfill [weeks]        Alias for --weeks (e.g. --backfill 16w)
      --current-week            Upload only the current UTC ISO week
      --week <YYYY-Www>         Upload only one specific UTC ISO week
      --period <period>         Legacy window shorthand (<=7d: current week; >7d: backfill weeks)
      --device-label <label>    Safe label for this machine (e.g. work-laptop, max 32 chars)
      --anonymous               Contribute anonymously to global community benchmarks only
      --attributed              Attach to your public /u/<handle> profile (requires login)
      --hide-cost               Omit USD spend fields from the upload
      --show-cost               Include USD spend fields in the upload
      --leaderboard             Opt into community leaderboards & badges (attributed mode)
      --no-leaderboard          Opt out of community leaderboards
      --org <slug>              Upload strictly to a private GitHub Organization workspace
      --dry-run                 Preview the exact payload(s) without sending
      --server <url>            One-off Skills API server URL override
      --format <fmt>            text | json (default: text)
      --json                    Shortcut for --format json
  -h, --help                    Show this help`

export const STATUS_HELP = `skills status [options]

Show detected harness CLIs, local 30-day log sources, local skill/agent/rule
inventory, device signing key, and authentication state.

Options:
      --verify                  Verify saved credentials and trust status against the server
      --server <url>            Override Skills API server URL (used with --verify)
      --format <fmt>            text | json (default: text)
      --json                    Shortcut for --format json
  -h, --help                    Show this help`

export interface RunShareOptions {
  readonly homeDir?: string
  readonly fetchFn?: typeof fetch
  readonly nowMs?: number
}

interface RegisterDeviceResult {
  readonly synced: boolean
  readonly lastRollupHash?: string
}

async function registerDeviceAndSyncChain(
  fetchImpl: typeof fetch,
  serverBase: string,
  token: string,
  deviceKeyPair: { readonly keyId: string; readonly publicKey: string },
  deviceId: string,
): Promise<RegisterDeviceResult> {
  try {
    const res = await fetchImpl(`${serverBase}/api/v1/devices/register`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        keyId: deviceKeyPair.keyId,
        deviceId,
        publicKey: deviceKeyPair.publicKey,
      }),
    })
    if (!res.ok) return { synced: false }
    const data = (await res.json()) as {
      deviceKey?: { readonly lastRollupHash?: string | null }
    }
    if (data && typeof data === "object" && data.deviceKey && "lastRollupHash" in data.deviceKey) {
      const hash = data.deviceKey.lastRollupHash
      return {
        synced: true,
        ...(typeof hash === "string" && hash.length === 64 ? { lastRollupHash: hash } : {}),
      }
    }
    return { synced: false }
  } catch {
    return { synced: false }
  }
}

function periodToWeeks(periodRaw: string, nowMs: number): { readonly singleWeek: boolean; readonly weeks: number } {
  const cleaned = periodRaw.trim().toLowerCase()
  if (cleaned === "all") return { singleWeek: false, weeks: MAX_BACKFILL_WEEKS }
  const since = parsePeriod(periodRaw, nowMs)
  if (since === undefined) return { singleWeek: false, weeks: MAX_BACKFILL_WEEKS }
  const days = Math.max(1, Math.round((nowMs - since) / 86_400_000))
  if (days <= 7) return { singleWeek: true, weeks: 1 }
  return { singleWeek: false, weeks: Math.max(1, Math.min(MAX_BACKFILL_WEEKS, Math.ceil(days / 7))) }
}

export async function runShare(
  argv: string[],
  cwd = process.cwd(),
  options: RunShareOptions = {},
): Promise<number> {
  // Allow `--backfill` both bare (`--backfill` -> "12w") and with a value (`--backfill 8w`)
  const normalizedArgv: string[] = []
  let backfillExplicit = false
  let backfillWindowRaw: string | undefined
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === "--backfill") {
      backfillExplicit = true
      const next = argv[i + 1]
      if (next && !next.startsWith("-")) {
        backfillWindowRaw = next
        i++
      }
      continue
    }
    if (arg.startsWith("--backfill=")) {
      backfillExplicit = true
      backfillWindowRaw = arg.slice("--backfill=".length)
      continue
    }
    normalizedArgv.push(arg)
  }

  let values: {
    weeks?: string
    week?: string
    "current-week": boolean
    period?: string
    "device-label"?: string
    anonymous: boolean
    attributed: boolean
    "hide-cost": boolean
    "show-cost": boolean
    leaderboard: boolean
    "no-leaderboard": boolean
    org?: string
    "dry-run": boolean
    server?: string
    format: string
    json: boolean
    help: boolean
  }

  try {
    const parsed = parseArgs({
      args: normalizedArgv,
      allowPositionals: false,
      options: {
        weeks: { type: "string" },
        week: { type: "string" },
        "current-week": { type: "boolean", default: false },
        period: { type: "string" },
        "device-label": { type: "string" },
        anonymous: { type: "boolean", default: false },
        attributed: { type: "boolean", default: false },
        "hide-cost": { type: "boolean", default: false },
        "show-cost": { type: "boolean", default: false },
        leaderboard: { type: "boolean", default: false },
        "no-leaderboard": { type: "boolean", default: false },
        org: { type: "string" },
        "dry-run": { type: "boolean", default: false },
        server: { type: "string" },
        format: { type: "string", default: "text" },
        json: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    })
    values = parsed.values as typeof values
  } catch (error) {
    console.error(`skills share: ${error instanceof Error ? error.message : String(error)}`)
    console.error("Run `skills share --help` for usage.")
    return 2
  }

  if (values.help) {
    console.log(SHARE_HELP)
    return 0
  }

  const format = values.json ? "json" : values.format
  if (format !== "text" && format !== "json") {
    console.error(`skills share: unknown format "${format}" (use text or json).`)
    return 2
  }
  if (values.anonymous && values.attributed) {
    console.error("skills share: choose either --anonymous or --attributed, not both.")
    return 2
  }
  if (values["hide-cost"] && values["show-cost"]) {
    console.error("skills share: choose either --hide-cost or --show-cost, not both.")
    return 2
  }
  if (values.leaderboard && values["no-leaderboard"]) {
    console.error("skills share: choose either --leaderboard or --no-leaderboard, not both.")
    return 2
  }

  const homeDir = options.homeDir
  const cfg = loadConfig(homeDir)
  const token = resolveAuthToken(homeDir)
  const server = resolveServerUrl(cfg, values.server)
  const mode = values.attributed ? "attributed" : values.anonymous ? "anonymous" : cfg.defaultMode
  const hideCost = values["hide-cost"] ? true : values["show-cost"] ? false : cfg.hideCost
  const leaderboardOptIn = values.leaderboard ? true : values["no-leaderboard"] ? false : cfg.leaderboardOptIn
  const orgSlug = values.org?.trim().toLowerCase() || null

  let machineLabel = cfg.machineLabel
  if (values["device-label"] !== undefined) {
    const candidate = values["device-label"].trim()
    if (!isValidMachineLabel(candidate)) {
      console.error(
        "skills share: invalid --device-label. Use 1-32 safe characters matching /^[a-zA-Z0-9][a-zA-Z0-9 _-]{0,31}$/ (no paths, emails, secrets, or special characters).",
      )
      return 2
    }
    machineLabel = candidate
    // Persist valid machineLabel immediately so future runs reuse the same label
    saveConfig({ ...cfg, machineLabel }, homeDir)
  }

  const progress = createProgressTracker({ enabled: format === "text" })

  const nowMs = options.nowMs ?? Date.now()
  const invStep = progress.start("Scanning local inventory")
  const inventory = discoverLocalSkills({
    directory: cwd,
    ...(homeDir !== undefined ? { homeDir } : {}),
  })
  invStep.succeed(summarizeInventory(inventory), "Local inventory")

  const deviceKeyPair = await loadOrCreateDeviceKeyPair(homeDir)
  const fetchImpl = options.fetchFn ?? fetch

  // Resolve target window: backfill by default (12w, max 16w) unless --week or --current-week is specified
  let singleWeekMode = Boolean(values.week || values["current-week"])
  let weeksRequested = DEFAULT_BACKFILL_WEEKS
  if (values.weeks !== undefined) {
    const parsedWeeks = parseBackfillWeeks(values.weeks)
    weeksRequested = parsedWeeks
    singleWeekMode = false
  } else if (backfillExplicit) {
    weeksRequested = parseBackfillWeeks(backfillWindowRaw)
    singleWeekMode = false
  } else if (values.period !== undefined && !singleWeekMode) {
    try {
      const mapped = periodToWeeks(values.period, nowMs)
      singleWeekMode = mapped.singleWeek
      weeksRequested = mapped.weeks
    } catch (error) {
      progress.finish()
      console.error(`skills share: ${error instanceof Error ? error.message : String(error)}`)
      return 2
    }
  }

  const buildOpts = {
    mode,
    hideCost,
    leaderboardOptIn,
    localSeed: cfg.localSeed,
    deviceId: cfg.deviceId,
    ...(machineLabel ? { machineLabel } : {}),
    clientVersion: pkg.version,
    nowMs,
  } as const

  let entries: ReadonlyArray<WeeklyBackfillEntry>
  if (singleWeekMode) {
    // Collect a slightly wider history window (up to 8 weeks) so streaks stay accurate across week boundaries
    const streakLookbackMs = startOfIsoWeekUtc(nowMs) - 8 * 7 * 86_400_000
    const collectStep = progress.start("Scanning harnesses")
    const dataset = collectAllHarnesses({
      since: streakLookbackMs,
      ...(homeDir !== undefined ? { homeDir } : {}),
      onProgress: createCollectProgressUpdater(collectStep),
    })
    collectStep.succeed(summarizeCollectorDataset(dataset), "Scanned harnesses")

    const rollupStep = progress.start("Building weekly rollup", values.week ?? "current week")
    try {
      const entry = buildIsoWeekUploadPayload(dataset, inventory, {
        ...buildOpts,
        ...(values.week ? { week: values.week } : {}),
      })
      entries = [entry]
      rollupStep.succeed(`${entry.week} · ${formatCount(entry.payload.turns)} turns`, "Built weekly rollup")
    } catch (error) {
      rollupStep.fail(error instanceof Error ? error.message : String(error))
      progress.finish()
      console.error(`skills share: ${error instanceof Error ? error.message : String(error)}`)
      return 2
    }
  } else {
    const oldestStartMs = startOfIsoWeekUtc(nowMs) - (weeksRequested - 1) * 7 * 86_400_000
    // Extra 4 weeks lookback for accurate streaks on the oldest backfilled week
    const collectStep = progress.start("Scanning harnesses")
    const dataset = collectAllHarnesses({
      since: oldestStartMs - 4 * 7 * 86_400_000,
      ...(homeDir !== undefined ? { homeDir } : {}),
      onProgress: createCollectProgressUpdater(collectStep),
    })
    collectStep.succeed(summarizeCollectorDataset(dataset), "Scanned harnesses")

    const rollupStep = progress.start("Building weekly rollups", {
      detail: `${weeksRequested}w window`,
      completed: 0,
      total: weeksRequested,
    })
    const backfilled = buildWeeklyBackfillPayloads(dataset, inventory, {
      ...buildOpts,
      weeks: weeksRequested,
      onProgress: (ev) => {
        rollupStep.update({
          detail: ev.week,
          completed: ev.completed,
          total: ev.total,
        })
      },
    })

    if (backfilled.length === 0) {
      rollupStep.succeed(`0 active weeks in last ${weeksRequested}w`, "Built weekly rollups")
      if (backfillExplicit) {
        progress.finish()
        if (format === "json") {
          process.stdout.write(`${JSON.stringify({ ok: true, acceptedWeeks: 0, weeks: [] }, null, 2)}\n`)
        } else {
          console.log(`skills share: no local harness turns found in the last ${weeksRequested} weeks.`)
        }
        return 0
      }
      // Fall back to a clean current-week 0-turn payload so default dry-run/upload flows remain predictable
      entries = [buildIsoWeekUploadPayload(dataset, inventory, buildOpts)]
    } else {
      entries = backfilled
      const totalTurns = entries.reduce((sum, e) => sum + e.payload.turns, 0)
      rollupStep.succeed(
        `${entries.length} active week${entries.length === 1 ? "" : "s"} · ${formatCount(totalTurns)} turns`,
        "Built weekly rollups",
      )
    }
  }

  // Client-side privacy + invariant gate BEFORE any network request
  const privacyFailed = entries.filter((e) => !e.scan.ok)
  if (privacyFailed.length > 0) {
    progress.finish()
    console.error("skills share: upload blocked by client-side privacy scanner:")
    for (const e of privacyFailed) {
      for (const f of e.scan.findings) console.error(`  - [${e.week}:${f.code}] ${f.message}`)
    }
    return 1
  }

  const invariantRejected = entries.filter((e) => e.invariants.action === "reject")
  if (invariantRejected.length > 0) {
    progress.finish()
    console.error("skills share: upload blocked by client-side invariant validator:")
    for (const e of invariantRejected) {
      for (const f of e.invariants.findings) {
        if (f.severity === "reject") console.error(`  - [${e.week}:${f.code}] ${f.message}`)
      }
    }
    return 1
  }

  if (!values["dry-run"] && !token) {
    progress.finish()
    console.error(
      "skills share: GitHub login is required to upload. Run `skills login` first (or set MI_SKILLS_API_KEY, or pass --dry-run).",
    )
    return 1
  }

  // Register Ed25519 device key first on live upload so we synchronize `prevRollupHash` with the server
  let prevHash: string | undefined = cfg.lastRollupHash
  const signStep = progress.start(
    !values["dry-run"] && token ? "Registering device & signing rollups" : "Signing & verifying rollups",
    { detail: "Ed25519 hash chain", immediate: true },
  )
  if (!values["dry-run"] && token) {
    const reg = await registerDeviceAndSyncChain(fetchImpl, server, token, deviceKeyPair, cfg.deviceId)
    if (reg.synced) {
      prevHash = reg.lastRollupHash
    }
  }

  // Sign chronologically oldest -> newest so Ed25519 hash chains verify end-to-end
  const signedEntries: Array<{
    readonly entry: WeeklyBackfillEntry
    readonly payload: PublicStatsUploadPayload
  }> = []
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]!
    signStep.update({ detail: e.week, completed: i + 1, total: entries.length })
    const signed = await signRollupPayload(e.payload, deviceKeyPair, prevHash)
    const signedScan = scanIngestPayload(signed)
    if (!signedScan.ok) {
      signStep.fail(`privacy scan failed on ${e.week}`)
      progress.finish()
      console.error(`skills share: signed payload failed privacy scan on ${e.week}:`)
      for (const f of signedScan.findings) console.error(`  - [${f.code}] ${f.message}`)
      return 1
    }
    const signedInv = validateStatsInvariants(signed)
    if (signedInv.action === "reject") {
      signStep.fail(`invariant check failed on ${e.week}`)
      progress.finish()
      console.error(`skills share: signed payload failed invariant checks on ${e.week}:`)
      for (const f of signedInv.findings) {
        if (f.severity === "reject") console.error(`  - [${f.code}] ${f.message}`)
      }
      return 1
    }
    signedEntries.push({ entry: e, payload: signed })
    prevHash = signed.attestation.payloadHash
  }
  signStep.succeed(
    `${signedEntries.length} rollup${signedEntries.length === 1 ? "" : "s"} · privacy & invariants passed`,
    "Signed & verified",
  )

  // ── Dry-run preview ────────────────────────────────────────────────────────
  if (values["dry-run"]) {
    progress.finish()
    if (format === "json") {
      if (signedEntries.length === 1) {
        const only = signedEntries[0]!
        process.stdout.write(
          `${JSON.stringify({ dryRun: true, scan: only.entry.scan, invariants: only.entry.invariants, payload: only.payload }, null, 2)}\n`,
        )
      } else {
        process.stdout.write(
          `${JSON.stringify(
            {
              dryRun: true,
              weeksRequested,
              activeWeeks: signedEntries.length,
              weeks: signedEntries.map((s) => s.payload),
            },
            null,
            2,
          )}\n`,
        )
      }
      return 0
    }
    if (signedEntries.length === 1) {
      const only = signedEntries[0]!
      process.stdout.write(formatUploadPreview(only.payload, only.entry.scan, only.entry.invariants))
    } else {
      process.stdout.write(formatBackfillPreview(entries, { weeksRequested, mode, hideCost }))
      process.stdout.write("\nRun without --dry-run to upload all active weeks, or pass --format json to inspect raw payloads.\n")
    }
    return 0
  }

  // ── Live upload ────────────────────────────────────────────────────────────
  const persistAfterUpload = (finalHash: string | undefined) => {
    try {
      const latestCfg = loadConfig(homeDir)
      saveConfig(
        {
          ...latestCfg,
          defaultMode: mode,
          hideCost,
          leaderboardOptIn,
          ...(machineLabel ? { machineLabel } : {}),
          ...(finalHash ? { lastRollupHash: finalHash } : {}),
        },
        homeDir,
      )
    } catch {}
  }

  const serverLabel = shortServerLabel(server)
  if (signedEntries.length === 1) {
    const only = signedEntries[0]!.payload
    const ingestUrl = orgSlug
      ? `${server}/api/v1/orgs/${encodeURIComponent(orgSlug)}/ingest`
      : `${server}/api/v1/ingest`
    const uploadStep = progress.start(
      `Uploading ${only.week} rollup`,
      orgSlug ? `org ${orgSlug} on ${serverLabel}` : serverLabel,
    )
    try {
      const res = await fetchImpl(ingestUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(only),
      })
      if (!res.ok) {
        const body = await res.text()
        uploadStep.fail(`HTTP ${res.status}`)
        progress.finish()
        console.error(`skills share: server returned HTTP ${res.status}: ${body.slice(0, 320)}`)
        return 1
      }
      const data = (await res.json()) as {
        ok?: boolean
        week?: string
        turns?: number
        skillsCredited?: number
        trustTier?: number
        quarantined?: boolean
        quarantineReason?: string
        payloadHash?: string
        profileUrl?: string
      }
      persistAfterUpload(data.payloadHash ?? only.attestation?.payloadHash)
      uploadStep.succeed(
        orgSlug ? `org ${orgSlug} · ${formatCount(only.turns)} turns` : `${serverLabel} · ${formatCount(only.turns)} turns`,
        `Uploaded ${only.week}`,
      )
      progress.finish()

      if (format === "json") {
        process.stdout.write(`${JSON.stringify(data, null, 2)}\n`)
        return 0
      }

      const tierNote = data.trustTier !== undefined ? ` · Tier ${data.trustTier}` : ""
      if (orgSlug) {
        console.log(
          `Uploaded ${only.week} rollup (${only.turns} turns, ${data.skillsCredited ?? only.skills.length} skills${tierNote}) to private org ${orgSlug} on ${server}.`,
        )
        console.log(`Private workspace: ${server}/org/${orgSlug}`)
      } else {
        console.log(
          `Uploaded ${only.week} rollup (${only.turns} turns, ${data.skillsCredited ?? only.skills.length} skills${tierNote}) to ${server}.`,
        )
        if (data.profileUrl) {
          console.log(`Public profile: ${data.profileUrl}`)
        }
      }
      if (data.quarantined) {
        console.warn(
          `Warning: server accepted rollup in quarantine${data.quarantineReason ? ` (${data.quarantineReason})` : ""}. It will not affect public aggregates until resolved.`,
        )
      }
      return 0
    } catch (error) {
      uploadStep.fail(error instanceof Error ? error.message : String(error))
      progress.finish()
      console.error(
        `skills share: could not reach ${server} (${error instanceof Error ? error.message : String(error)}). Run with --dry-run to inspect locally.`,
      )
      return 1
    }
  }

  // Multi-week backfill upload
  const batchPayload: BackfillBatchUploadPayload = {
    schemaVersion: 1,
    source: "backfill",
    weeks: signedEntries.map((s) => s.payload),
  }
  const batchUrl = orgSlug
    ? `${server}/api/v1/orgs/${encodeURIComponent(orgSlug)}/ingest/batch`
    : `${server}/api/v1/ingest/batch`

  const uploadStep = progress.start(
    `Uploading ${signedEntries.length} weekly rollups`,
    orgSlug ? `org ${orgSlug} on ${serverLabel}` : serverLabel,
  )

  try {
    const res = await fetchImpl(batchUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(batchPayload),
    })
    if (!res.ok) {
      const body = await res.text()
      uploadStep.fail(`HTTP ${res.status}`)
      progress.finish()
      console.error(`skills share: server returned HTTP ${res.status}: ${body.slice(0, 320)}`)
      return 1
    }
    const data = (await res.json()) as {
      ok?: boolean
      acceptedWeeks?: number
      totalTurns?: number
      totalSkillsCredited?: number
      quarantinedWeeks?: number
      lastPayloadHash?: string
      profileUrl?: string
      results?: Array<{ week: string; quarantined?: boolean; quarantineReason?: string; trustTier?: number }>
    }
    persistAfterUpload(data.lastPayloadHash ?? prevHash)
    const syncedWeeks = data.acceptedWeeks ?? signedEntries.length
    uploadStep.succeed(
      orgSlug ? `org ${orgSlug} on ${serverLabel}` : serverLabel,
      `Synced ${syncedWeeks} week${syncedWeeks === 1 ? "" : "s"}`,
    )
    progress.finish()

    if (format === "json") {
      process.stdout.write(`${JSON.stringify(data, null, 2)}\n`)
      return 0
    }

    process.stdout.write(formatBackfillPreview(entries, { weeksRequested, mode, hideCost }))
    process.stdout.write("\n")

    const scopeMsg = orgSlug ? ` to private org ${orgSlug} on ${server}` : ` to ${server}`
    console.log(
      `Synced ${data.acceptedWeeks ?? signedEntries.length} week(s) (${data.totalTurns ?? 0} turns, ${data.totalSkillsCredited ?? 0} skill signals)${scopeMsg}.`,
    )
    if (orgSlug) {
      console.log(`Private workspace: ${server}/org/${orgSlug}`)
    } else if (data.profileUrl) {
      console.log(`Public profile: ${data.profileUrl}`)
    }
    const quarantined = (data.results ?? []).filter((r) => r.quarantined)
    if (quarantined.length > 0 || (data.quarantinedWeeks ?? 0) > 0) {
      const detail = quarantined
        .map((r) => `${r.week}${r.quarantineReason ? `:${r.quarantineReason}` : ""}`)
        .join(", ")
      console.warn(
        `Warning: ${quarantined.length || data.quarantinedWeeks} week(s) quarantined by server${detail ? ` (${detail})` : ""}.`,
      )
    }
    return 0
  } catch (error) {
    uploadStep.fail(error instanceof Error ? error.message : String(error))
    progress.finish()
    console.error(
      `skills share: could not reach ${server} (${error instanceof Error ? error.message : String(error)}). Run with --dry-run to preview locally.`,
    )
    return 1
  }
}

export async function runStatus(
  argvOrCwd: string[] | string = process.cwd(),
  cwdArg?: string,
  options: { readonly homeDir?: string; readonly fetchFn?: typeof fetch } = {},
): Promise<number> {
  const argv = Array.isArray(argvOrCwd) ? argvOrCwd : []
  const cwd = Array.isArray(argvOrCwd) ? (cwdArg ?? process.cwd()) : argvOrCwd

  let values: { verify: boolean; server?: string; format: string; json: boolean; help: boolean }
  try {
    const parsed = parseArgs({
      args: argv,
      allowPositionals: false,
      options: {
        verify: { type: "boolean", default: false },
        server: { type: "string" },
        format: { type: "string", default: "text" },
        json: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    })
    values = parsed.values as typeof values
  } catch (error) {
    console.error(`skills status: ${error instanceof Error ? error.message : String(error)}`)
    console.error("Run `skills status --help` for usage.")
    return 2
  }

  if (values.help) {
    console.log(STATUS_HELP)
    return 0
  }

  const format = values.json ? "json" : values.format
  if (format !== "text" && format !== "json") {
    console.error(`skills status: unknown format "${format}" (use text or json).`)
    return 2
  }

  const progress = createProgressTracker({ enabled: format === "text" })

  const cfg = loadConfig(options.homeDir)
  const auth = loadAuth(options.homeDir)
  const token = resolveAuthToken(options.homeDir)
  const deviceKey = loadDeviceKeyPair(options.homeDir)
  const server = resolveServerUrl(cfg, values.server)
  const clis = detectInstalledHarnesses()
  const since30d = parsePeriod("30d")

  const collectStep = progress.start("Scanning 30d harness logs")
  const dataset = collectAllHarnesses({
    ...(since30d !== undefined ? { since: since30d } : {}),
    ...(options.homeDir ? { homeDir: options.homeDir } : {}),
    onProgress: createCollectProgressUpdater(collectStep, "Scanning 30d logs"),
  })
  collectStep.succeed(summarizeCollectorDataset(dataset), "Scanned 30d harness logs")

  const invStep = progress.start("Scanning local inventory")
  const inventory = discoverLocalSkills({
    directory: cwd,
    ...(options.homeDir ? { homeDir: options.homeDir } : {}),
  })
  invStep.succeed(summarizeInventory(inventory), "Local inventory")

  let remoteCheck: {
    readonly reachable: boolean
    readonly authenticated?: boolean
    readonly handle?: string
    readonly maxTrustTier?: number
    readonly error?: string
  } | null = null

  if (values.verify) {
    const fetchFn = options.fetchFn ?? fetch
    const verifyStep = progress.start("Verifying credentials", shortServerLabel(server))
    try {
      const headers: Record<string, string> = {
        accept: "application/json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      }
      const res = await fetchFn(`${server}/api/v1/trust/status`, { headers })
      if (!res.ok) {
        remoteCheck = { reachable: true, authenticated: false, error: `HTTP ${res.status}` }
        verifyStep.warn(`HTTP ${res.status}`, "Server verification")
      } else {
        const data = (await res.json()) as {
          authenticated?: boolean
          user?: { handle?: string; maxTrustTier?: number }
        }
        remoteCheck = {
          reachable: true,
          authenticated: Boolean(data.authenticated),
          ...(data.user?.handle ? { handle: data.user.handle } : {}),
          ...(data.user?.maxTrustTier !== undefined ? { maxTrustTier: data.user.maxTrustTier } : {}),
        }
        if (remoteCheck.authenticated) {
          verifyStep.succeed(`@${remoteCheck.handle ?? auth.handle ?? "user"}`, "Verified credentials")
        } else {
          verifyStep.warn("not authenticated", "Server verification")
        }
      }
    } catch (error) {
      remoteCheck = {
        reachable: false,
        error: error instanceof Error ? error.message : String(error),
      }
      verifyStep.fail(remoteCheck.error ?? "unreachable", "Server verification")
    }
  }

  progress.finish()

  if (format === "json") {
    process.stdout.write(
      `${JSON.stringify(
        {
          version: pkg.version,
          server,
          configDir: configDir(options.homeDir),
          auth: {
            signedIn: Boolean(token),
            handle: auth.handle ?? null,
            source: auth.accessToken ? "cli_login" : token ? "env_api_key" : null,
          },
          device: {
            deviceId: cfg.deviceId,
            machineLabel: cfg.machineLabel ?? null,
            keyId: deviceKey?.keyId ?? null,
            lastRollupHash: cfg.lastRollupHash ?? null,
          },
          uploadPrefs: {
            defaultMode: cfg.defaultMode,
            hideCost: cfg.hideCost,
            leaderboardOptIn: cfg.leaderboardOptIn,
            autoSyncEnabled: Boolean(cfg.autoSync?.enabled),
          },
          harnesses: clis.map((c) => c.id),
          hasMiEnrichment: dataset.hasMiEnrichment,
          sources: dataset.sources,
          inventory: {
            skills: inventory.skills.length,
            linkedSkills: inventory.skills.filter((s) => s.githubRepo).length,
            agents: inventory.agents.length,
            linkedAgents: inventory.agents.filter((a) => a.githubRepo).length,
            rules: inventory.rules.length,
            linkedRules: inventory.rules.filter((r) => r.githubRepo).length,
            mcpServers: inventory.mcpServers.length,
            overlaps: inventory.overlaps.length,
            agentOverlaps: inventory.agentOverlaps.length,
            ruleOverlaps: inventory.ruleOverlaps.length,
          },
          ...(remoteCheck ? { remoteCheck } : {}),
        },
        null,
        2,
      )}\n`,
    )
    return 0
  }

  const authSummary = auth.handle
    ? `@${auth.handle} (signed in)`
    : token
      ? "API key via environment (MI_SKILLS_API_KEY)"
      : "not signed in (run `skills login` to share stats or submit repos)"

  console.log(`skills status (v${pkg.version})`)
  console.log(`  Server:       ${server}`)
  console.log(`  Config:       ${configDir(options.homeDir)}`)
  console.log(`  Auth:         ${authSummary}`)
  console.log(
    `  Device:       ${cfg.machineLabel ? `${cfg.machineLabel} (${cfg.deviceId.slice(0, 8)}…)` : `${cfg.deviceId.slice(0, 8)}… (unlabeled; set with --device-label)`}${deviceKey ? ` · Ed25519 ${deviceKey.keyId.slice(0, 12)}…` : ""}`,
  )
  console.log(
    `  Upload prefs: mode=${cfg.defaultMode}, hideCost=${cfg.hideCost}, leaderboard=${cfg.leaderboardOptIn}, autoSync=${cfg.autoSync?.enabled ? `${cfg.autoSync.interval}` : "off"}`,
  )
  if (remoteCheck) {
    const remoteLine = !remoteCheck.reachable
      ? `unreachable (${remoteCheck.error})`
      : remoteCheck.authenticated
        ? `verified as @${remoteCheck.handle ?? auth.handle ?? "user"}${remoteCheck.maxTrustTier !== undefined ? ` (Tier ${remoteCheck.maxTrustTier})` : ""}`
        : `reachable, not authenticated${remoteCheck.error ? ` (${remoteCheck.error})` : ""}`
    console.log(`  Server check: ${remoteLine}`)
  }
  console.log(`  Harnesses:    ${clis.length ? clis.map((c) => c.id).join(", ") : "none detected on PATH"}`)
  console.log("\n30-DAY LOCAL LOG SOURCES")
  for (const s of dataset.sources) {
    const err = s.error ? ` [error: ${s.error}]` : ""
    console.log(`  ${s.source.padEnd(14)} ${String(s.sessions).padStart(5)} sessions  ${String(s.turns).padStart(6)} turns${err}`)
  }
  console.log(
    `\nLOCAL INVENTORY\n  ${inventory.skills.length} skills (${inventory.skills.filter((s) => s.githubRepo).length} linked to GitHub) · ${inventory.agents.length} agents · ${inventory.rules.length} rule files · ${inventory.mcpServers.length} MCP servers · ${inventory.overlaps.length + inventory.agentOverlaps.length + inventory.ruleOverlaps.length} overlap(s)`,
  )
  return 0
}
