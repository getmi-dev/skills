import { parseArgs } from "node:util"
import {
  buildUploadPayload,
  buildWeeklyBackfillPayloads,
  collectAllHarnesses,
  detectInstalledHarnesses,
  discoverLocalSkills,
  formatBackfillPreview,
  formatUploadPreview,
  parseBackfillWeeks,
  parsePeriod,
  readStats,
  signRollupPayload,
  startOfIsoWeekUtc,
} from "@mi-share/core"
import { isValidMachineLabel, scanIngestPayload, type BackfillBatchUploadPayload, type PublicStatsUploadPayload } from "@mi-share/shared"
import { loadAuth, loadConfig, loadOrCreateDeviceKeyPair, saveConfig } from "./config"

export const SHARE_HELP = `mi-share share [options]

Build, privacy-scan, and upload your opt-in weekly agentic stats rollup to Mi Skills.
Zero prompts, zero source code, zero file paths, zero secrets/PII ever leave your machine.

Options:
      --period <period>         Window to upload (default: 7d)
      --backfill [weeks]        Import historical ISO weeks from local logs (default: 12w, max: 16w)
      --device-label <label>    Safe label for this machine (e.g. work-laptop, max 32 chars)
      --anonymous               Contribute anonymously to global community benchmarks only
      --attributed              Attach to your public /u/<handle> profile (requires login)
      --hide-cost               Omit USD spend fields from the upload
      --leaderboard             Opt into community leaderboards & badges (attributed mode)
      --org <slug>              Upload strictly to a private GitHub Organization workspace
      --dry-run                 Preview the exact JSON payload without sending
      --server <url>            Override Mi Skills API server URL
  -h, --help                    Show this help`

export interface RunShareOptions {
  readonly homeDir?: string
  readonly fetchFn?: typeof fetch
}

export async function runShare(
  argv: string[],
  cwd = process.cwd(),
  options: RunShareOptions = {},
): Promise<number> {
  // Allow `--backfill` both bare (`--backfill` -> "12w") and with a value (`--backfill 8w`)
  const normalizedArgv: string[] = []
  let backfillRequested = false
  let backfillWindowRaw: string | undefined
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === "--backfill") {
      backfillRequested = true
      const next = argv[i + 1]
      if (next && !next.startsWith("-")) {
        backfillWindowRaw = next
        i++
      }
      continue
    }
    if (arg.startsWith("--backfill=")) {
      backfillRequested = true
      backfillWindowRaw = arg.slice("--backfill=".length)
      continue
    }
    normalizedArgv.push(arg)
  }

  const { values } = parseArgs({
    args: normalizedArgv,
    allowPositionals: false,
    options: {
      period: { type: "string", default: "7d" },
      "device-label": { type: "string" },
      anonymous: { type: "boolean", default: false },
      attributed: { type: "boolean", default: false },
      "hide-cost": { type: "boolean" },
      leaderboard: { type: "boolean" },
      org: { type: "string" },
      "dry-run": { type: "boolean", default: false },
      server: { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
  })

  if (values.help) {
    console.log(SHARE_HELP)
    return 0
  }

  const homeDir = options.homeDir
  const cfg = loadConfig(homeDir)
  const auth = loadAuth(homeDir)
  const server = values.server ?? cfg.server
  const mode = values.attributed ? "attributed" : values.anonymous ? "anonymous" : cfg.defaultMode
  const hideCost = values["hide-cost"] ?? cfg.hideCost
  const leaderboardOptIn = values.leaderboard ?? cfg.leaderboardOptIn

  let machineLabel = cfg.machineLabel
  if (values["device-label"] !== undefined) {
    const candidate = values["device-label"].trim()
    if (!isValidMachineLabel(candidate)) {
      console.error(
        "mi-share share: invalid --device-label. Use 1-32 safe characters matching /^[a-zA-Z0-9][a-zA-Z0-9 _-]{0,31}$/ (no paths, emails, secrets, or special characters).",
      )
      return 2
    }
    machineLabel = candidate
  }

  // Persist local seed, opaque deviceId, and machineLabel so multi-machine weekly merging stays stable
  const updatedCfg = {
    ...cfg,
    server,
    defaultMode: mode,
    hideCost,
    leaderboardOptIn,
    ...(machineLabel ? { machineLabel } : {}),
  }
  saveConfig(updatedCfg, homeDir)

  const inventory = discoverLocalSkills({
    directory: cwd,
    ...(homeDir !== undefined ? { homeDir } : {}),
  })
  const deviceKeyPair = await loadOrCreateDeviceKeyPair(homeDir)
  const fetchImpl = options.fetchFn ?? fetch
  const serverBase = server.replace(/\/$/, "")

  if (backfillRequested) {
    const weeks = parseBackfillWeeks(backfillWindowRaw)
    const nowMs = Date.now()
    const oldestStartMs = startOfIsoWeekUtc(nowMs) - (weeks - 1) * 7 * 86_400_000
    const dataset = collectAllHarnesses({
      since: oldestStartMs,
      ...(homeDir !== undefined ? { homeDir } : {}),
    })
    const entries = buildWeeklyBackfillPayloads(dataset, inventory, {
      weeks,
      nowMs,
      mode,
      hideCost,
      leaderboardOptIn,
      localSeed: cfg.localSeed,
      deviceId: cfg.deviceId,
      ...(machineLabel ? { machineLabel } : {}),
    })

    if (entries.length === 0) {
      console.log(`mi-share share --backfill ${weeks}w: no local harness turns found in the last ${weeks} weeks.`)
      return 0
    }

    const failedEntries = entries.filter((e) => !e.scan.ok)
    if (failedEntries.length > 0) {
      console.error("mi-share share --backfill: upload blocked by client-side privacy scanner:")
      for (const e of failedEntries) {
        for (const f of e.scan.findings) console.error(`  - [${e.week}:${f.code}] ${f.message}`)
      }
      return 1
    }

    // Sign chronologically so Ed25519 hash chains verify end-to-end across all backfilled weeks
    let prevHash = cfg.lastRollupHash
    const signedWeeks: PublicStatsUploadPayload[] = []
    for (const e of entries) {
      const signed = await signRollupPayload(e.payload, deviceKeyPair, prevHash)
      const signedScan = scanIngestPayload(signed)
      if (!signedScan.ok) {
        console.error(`mi-share share --backfill: signed payload failed privacy scan on ${e.week}:`)
        for (const f of signedScan.findings) console.error(`  - [${f.code}] ${f.message}`)
        return 1
      }
      signedWeeks.push(signed)
      prevHash = signed.attestation.payloadHash
    }

    process.stdout.write(formatBackfillPreview(entries, { weeksRequested: weeks, mode, hideCost }))
    if (values["dry-run"]) {
      return 0
    }

    if (!auth.accessToken) {
      console.error("skills share --backfill: GitHub login is required to upload. Run `skills login` first (or pass --dry-run).")
      return 1
    }

    if (auth.accessToken) {
      try {
        await fetchImpl(`${serverBase}/api/v1/devices/register`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${auth.accessToken}`,
          },
          body: JSON.stringify({
            keyId: deviceKeyPair.keyId,
            deviceId: cfg.deviceId,
            publicKey: deviceKeyPair.publicKey,
          }),
        })
      } catch {}
    }

    const batchPayload: BackfillBatchUploadPayload = {
      schemaVersion: 1,
      source: "backfill",
      weeks: signedWeeks,
    }

    try {
      const res = await fetchImpl(`${serverBase}/api/v1/ingest/batch`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(auth.accessToken ? { authorization: `Bearer ${auth.accessToken}` } : {}),
        },
        body: JSON.stringify(batchPayload),
      })
      if (!res.ok) {
        const body = await res.text()
        console.error(`mi-share share --backfill: server returned ${res.status}: ${body.slice(0, 240)}`)
        return 1
      }
      const data = (await res.json()) as {
        acceptedWeeks?: number
        totalTurns?: number
        totalSkillsCredited?: number
        profileUrl?: string
      }
      if (prevHash) {
        try {
          saveConfig({ ...updatedCfg, lastRollupHash: prevHash }, homeDir)
        } catch {}
      }
      console.log(
        `Backfilled ${data.acceptedWeeks ?? signedWeeks.length} week(s) (${data.totalTurns ?? 0} turns, ${data.totalSkillsCredited ?? 0} skill signals) to ${server}.`,
      )
      if (data.profileUrl) {
        console.log(`Public profile: ${data.profileUrl}`)
      }
      return 0
    } catch (error) {
      console.error(
        `mi-share share --backfill: could not reach ${server} (${error instanceof Error ? error.message : String(error)}). Run with --dry-run to preview locally.`,
      )
      return 1
    }
  }

  const since = parsePeriod(values.period)
  const stats = readStats({
    ...(since !== undefined ? { since } : {}),
    ...(homeDir !== undefined ? { homeDir } : {}),
  })
  const { payload: unsignedPayload, scan: unsignedScan } = buildUploadPayload(stats, inventory, {
    mode,
    hideCost,
    leaderboardOptIn,
    localSeed: cfg.localSeed,
    deviceId: cfg.deviceId,
    ...(machineLabel ? { machineLabel } : {}),
  })

  if (!unsignedScan.ok) {
    console.error("mi-share share: upload blocked by client-side privacy scanner:")
    for (const f of unsignedScan.findings) console.error(`  - [${f.code}] ${f.message}`)
    return 1
  }

  // Sign rollup payload with local Ed25519 device key & hash-chain from previous upload
  const payload = await signRollupPayload(unsignedPayload, deviceKeyPair, cfg.lastRollupHash)
  const scan = scanIngestPayload(payload)

  if (!scan.ok) {
    console.error("mi-share share: upload blocked by client-side privacy scanner:")
    for (const f of scan.findings) console.error(`  - [${f.code}] ${f.message}`)
    return 1
  }

  if (values["dry-run"]) {
    process.stdout.write(formatUploadPreview(payload, scan))
    return 0
  }

  if (!auth.accessToken) {
    console.error("skills share: GitHub login is required to upload. Run `skills login` first (or pass --dry-run).")
    return 1
  }

  // Best-effort device public key registration when authenticated (gracefully ignored if offline/unauthenticated)
  if (auth.accessToken) {
    try {
      await fetchImpl(`${serverBase}/api/v1/devices/register`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${auth.accessToken}`,
        },
        body: JSON.stringify({
          keyId: deviceKeyPair.keyId,
          deviceId: cfg.deviceId,
          publicKey: deviceKeyPair.publicKey,
        }),
      })
    } catch {
      // Ignore device registration failure when offline or endpoint unavailable
    }
  }

  const orgSlug = values.org?.trim().toLowerCase() || null
  const ingestUrl = orgSlug
    ? `${serverBase}/api/v1/orgs/${encodeURIComponent(orgSlug)}/ingest`
    : `${serverBase}/api/v1/ingest`

  try {
    const res = await fetchImpl(ingestUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(auth.accessToken ? { authorization: `Bearer ${auth.accessToken}` } : {}),
      },
      body: JSON.stringify(payload),
    })
    if (!res.ok) {
      const body = await res.text()
      console.error(`mi-share share: server returned ${res.status}: ${body.slice(0, 240)}`)
      return 1
    }
    const data = await res.json()
    try {
      saveConfig({ ...updatedCfg, lastRollupHash: payload.attestation.payloadHash }, homeDir)
    } catch {}
    if (orgSlug) {
      console.log(`Uploaded ${payload.week} rollup (${payload.turns} turns, ${payload.skills.length} skills) to private org ${orgSlug} on ${server}.`)
      console.log(`Private workspace: ${serverBase}/org/${orgSlug}`)
    } else {
      console.log(`Uploaded ${payload.week} rollup (${payload.turns} turns, ${payload.skills.length} skills) to ${server}.`)
      if (data && typeof data === "object" && "profileUrl" in data && typeof data.profileUrl === "string") {
        console.log(`Public profile: ${data.profileUrl}`)
      }
    }
    return 0
  } catch (error) {
    console.error(
      `mi-share share: could not reach ${server} (${error instanceof Error ? error.message : String(error)}). Run with --dry-run to inspect the payload locally.`,
    )
    return 1
  }
}

export function runStatus(cwd = process.cwd()): number {
  const cfg = loadConfig()
  const auth = loadAuth()
  const clis = detectInstalledHarnesses()
  const since30d = parsePeriod("30d")
  const dataset = collectAllHarnesses({ ...(since30d !== undefined ? { since: since30d } : {}) })
  const inventory = discoverLocalSkills({ directory: cwd })

  console.log("mi-share status")
  console.log(`  Server:       ${cfg.server}`)
  console.log(`  Auth:         ${auth.handle ? `@${auth.handle} (signed in)` : "not signed in (anonymous browsing/uploads available)"}`)
  console.log(`  Device:       ${cfg.machineLabel ? `${cfg.machineLabel} (${cfg.deviceId.slice(0, 8)}…)` : `${cfg.deviceId.slice(0, 8)}… (unlabeled; set with --device-label)`}`)
  console.log(`  Upload prefs: mode=${cfg.defaultMode}, hideCost=${cfg.hideCost}, leaderboard=${cfg.leaderboardOptIn}`)
  console.log(`  Harnesses:    ${clis.length ? clis.map((c) => c.id).join(", ") : "none detected on PATH"}`)
  console.log(`  mi.db enrich: ${dataset.hasMiEnrichment ? "active" : "not found (running pure native collectors)"}`)
  console.log("\n30-DAY LOCAL LOG SOURCES")
  for (const s of dataset.sources) {
    const dedup = s.skippedDuplicates ? ` (${s.skippedDuplicates} deduped via mi.db)` : ""
    const err = s.error ? ` [error: ${s.error}]` : ""
    console.log(`  ${s.source.padEnd(14)} ${String(s.sessions).padStart(5)} sessions  ${String(s.turns).padStart(6)} turns${dedup}${err}`)
  }
  console.log(
    `\nLOCAL INVENTORY\n  ${inventory.skills.length} skills (${inventory.skills.filter((s) => s.githubRepo).length} linked to GitHub) · ${inventory.agents.length} agents · ${inventory.rules.length} rule files · ${inventory.mcpServers.length} MCP servers · ${inventory.overlaps.length} skill overlap(s)`,
  )
  return 0
}
