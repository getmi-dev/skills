import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  isValidDeviceId,
  validateStatsInvariants,
  verifyRollupAttestation,
  type BackfillBatchUploadPayload,
  type PublicStatsUploadPayload,
} from "@mi-share/shared"
import { configDir, deviceKeyPath, loadConfig, saveAuth, saveConfig } from "../src/config"
import { runShare, runStatus } from "../src/share"

const tempDirs: string[] = []
function makeTempHome(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "mi-share-cli-share-"))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

describe("mi-share CLI deviceId & --device-label", () => {
  test("loadConfig auto-generates and persists an opaque hex deviceId (never hostname or username)", () => {
    const home = makeTempHome()
    const cfg1 = loadConfig(home)
    expect(isValidDeviceId(cfg1.deviceId)).toBe(true)
    expect(cfg1.deviceId).not.toContain(os.hostname())
    expect(cfg1.deviceId).not.toContain(os.userInfo().username)

    // Persisted on disk and stable across subsequent loads
    const raw = JSON.parse(readFileSync(path.join(configDir(home), "config.json"), "utf8")) as {
      deviceId?: string
    }
    expect(raw.deviceId).toBe(cfg1.deviceId)

    const cfg2 = loadConfig(home)
    expect(cfg2.deviceId).toBe(cfg1.deviceId)
  })

  test("runShare --device-label validates, persists to config.json, and includes deviceId + machineLabel in payload", async () => {
    const home = makeTempHome()
    const origWrite = process.stdout.write.bind(process.stdout)
    const origError = console.error
    let stdout = ""
    let stderr = ""
    process.stdout.write = ((chunk: string | Uint8Array) => {
      stdout += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8")
      return true
    }) as typeof process.stdout.write
    console.error = (...args: unknown[]) => {
      stderr += `${args.map(String).join(" ")}\n`
    }

    try {
      // Invalid labels are rejected before saving or sending
      const badPathCode = await runShare(["--device-label", "/home/alice/dev", "--dry-run"], home, { homeDir: home })
      expect(badPathCode).toBe(2)
      expect(stderr).toContain("invalid --device-label")

      const badEmailCode = await runShare(["--device-label", "alice@example.com", "--dry-run"], home, { homeDir: home })
      expect(badEmailCode).toBe(2)

      const tooLongCode = await runShare(["--device-label", "a".repeat(33), "--dry-run"], home, { homeDir: home })
      expect(tooLongCode).toBe(2)

      // Valid label persists to config.json and appears in dry-run JSON payload
      stdout = ""
      const okCode = await runShare(["--device-label", "work-laptop", "--anonymous", "--dry-run"], home, {
        homeDir: home,
      })
      expect(okCode).toBe(0)

      const saved = loadConfig(home)
      expect(saved.machineLabel).toBe("work-laptop")
      expect(isValidDeviceId(saved.deviceId)).toBe(true)

      const jsonMarker = "Exact JSON payload:\n"
      const idx = stdout.indexOf(jsonMarker)
      expect(idx).toBeGreaterThan(-1)
      const payload = JSON.parse(stdout.slice(idx + jsonMarker.length)) as PublicStatsUploadPayload
      expect(payload.deviceId).toBe(saved.deviceId)
      expect(payload.machineLabel).toBe("work-laptop")

      // Live upload without GitHub login is rejected cleanly (even in --anonymous mode)
      const unauthCode = await runShare(["--anonymous", "--server", "http://localhost:8787"], home, {
        homeDir: home,
        fetchFn: (async () => new Response(JSON.stringify({ ok: true }), { status: 200 })) as unknown as typeof fetch,
      })
      expect(unauthCode).toBe(1)

      // Authenticated anonymous upload reuses persisted machineLabel & deviceId and registers Ed25519 device key
      saveAuth({ handle: "alice", accessToken: "mi_share_test_token_123456" }, home)
      let sentPayload: PublicStatsUploadPayload | null = null
      const uploadCode = await runShare(["--anonymous", "--server", "http://localhost:8787"], home, {
        homeDir: home,
        fetchFn: (async (url: string | URL | Request, init?: RequestInit) => {
          const urlStr = typeof url === "string" ? url : url instanceof URL ? url.toString() : url.url
          if (urlStr.endsWith("/api/v1/devices/register")) {
            return new Response(JSON.stringify({ ok: true }), { status: 201 })
          }
          sentPayload = JSON.parse(String(init?.body ?? "{}")) as PublicStatsUploadPayload
          return new Response(JSON.stringify({ ok: true }), { status: 200 })
        }) as unknown as typeof fetch,
      })
      expect(uploadCode).toBe(0)
      expect(sentPayload).not.toBeNull()
      expect(sentPayload!.deviceId).toBe(saved.deviceId)
      expect(sentPayload!.machineLabel).toBe("work-laptop")
      expect(sentPayload!.attestation).toBeDefined()
      expect((await verifyRollupAttestation(sentPayload!)).ok).toBe(true)

      // Device keypair file created lazily with mode 0600, and lastRollupHash persisted for chaining
      const keyMode = statSync(deviceKeyPath(home)).mode & 0o777
      expect(keyMode).toBe(0o600)
      const afterFirstUpload = loadConfig(home)
      expect(afterFirstUpload.lastRollupHash).toBe(sentPayload!.attestation!.payloadHash)

      // Authenticated second upload registers public key and chains prevRollupHash from first upload
      const calledUrls: string[] = []
      let secondSent: PublicStatsUploadPayload | null = null
      const secondCode = await runShare(["--attributed", "--server", "http://localhost:8787"], home, {
        homeDir: home,
        fetchFn: (async (url: string | URL | Request, init?: RequestInit) => {
          const urlStr = typeof url === "string" ? url : url instanceof URL ? url.toString() : url.url
          calledUrls.push(urlStr)
          if (urlStr.endsWith("/api/v1/devices/register")) {
            return new Response(JSON.stringify({ ok: true }), { status: 201 })
          }
          secondSent = JSON.parse(String(init?.body ?? "{}")) as PublicStatsUploadPayload
          return new Response(JSON.stringify({ ok: true }), { status: 200 })
        }) as unknown as typeof fetch,
      })
      expect(secondCode).toBe(0)
      expect(calledUrls).toEqual([
        "http://localhost:8787/api/v1/devices/register",
        "http://localhost:8787/api/v1/ingest",
      ])
      expect(secondSent!.attestation?.prevRollupHash).toBe(afterFirstUpload.lastRollupHash)
      expect((await verifyRollupAttestation(secondSent!)).ok).toBe(true)
      // One-off --server must NOT overwrite saved default server
      expect(loadConfig(home).server).toBe("https://skills.getmi.dev")
    } finally {
      process.stdout.write = origWrite
      console.error = origError
    }
  })

  test("runShare backfills multi-week logs by default, syncs server deviceKey hash chain, supports --org batch, and passes invariants", async () => {
    const home = makeTempHome()
    saveAuth({ handle: "alice", accessToken: "mi_share_test_token_123456" }, home)
    // Intentionally set a stale local lastRollupHash to prove server sync wins
    const initCfg = loadConfig(home)
    saveConfig({ ...initCfg, lastRollupHash: "0".repeat(64) }, home)

    // Seed native Claude JSONL turns spanning 2 distinct ISO weeks (2026-W52 and 2026-W53)
    const claudeProj = path.join(home, ".claude", "projects", "demo-proj")
    mkdirSync(claudeProj, { recursive: true })
    const lines = [
      JSON.stringify({
        type: "user",
        sessionId: "sess-w52",
        cwd: "/tmp/demo",
        timestamp: "2026-12-22T10:00:00.000Z",
        message: { role: "user", content: "Run tests" },
      }),
      JSON.stringify({
        type: "assistant",
        sessionId: "sess-w52",
        timestamp: "2026-12-22T10:00:05.000Z",
        message: {
          role: "assistant",
          model: "claude-sonnet-4-5",
          usage: { input_tokens: 500, output_tokens: 150 },
          content: [{ type: "text", text: "Done." }],
        },
      }),
      JSON.stringify({
        type: "user",
        sessionId: "sess-w53",
        cwd: "/tmp/demo",
        timestamp: "2026-12-28T09:00:00.000Z",
        message: { role: "user", content: "Check CLI" },
      }),
      JSON.stringify({
        type: "assistant",
        sessionId: "sess-w53",
        timestamp: "2026-12-28T09:00:08.000Z",
        message: {
          role: "assistant",
          model: "claude-sonnet-4-5",
          usage: { input_tokens: 800, output_tokens: 220 },
          content: [{ type: "text", text: "All good." }],
        },
      }),
    ]
    writeFileSync(path.join(claudeProj, "session.jsonl"), `${lines.join("\n")}\n`, "utf8")

    const serverChainHead = "a".repeat(64)
    const calledUrls: string[] = []
    let sentBatch: BackfillBatchUploadPayload | null = null
    const nowMs = Date.parse("2026-12-28T12:00:00.000Z")

    const origLog = console.log
    const origWrite = process.stdout.write.bind(process.stdout)
    console.log = () => {}
    process.stdout.write = (() => true) as typeof process.stdout.write

    try {
      const code = await runShare(["--attributed", "--org", "acme", "--server", "http://localhost:8787"], home, {
        homeDir: home,
        nowMs,
        fetchFn: (async (url: string | URL | Request, init?: RequestInit) => {
          const urlStr = typeof url === "string" ? url : url instanceof URL ? url.toString() : url.url
          calledUrls.push(urlStr)
          if (urlStr.endsWith("/api/v1/devices/register")) {
            return new Response(
              JSON.stringify({ ok: true, deviceKey: { lastRollupHash: serverChainHead } }),
              { status: 200 },
            )
          }
          sentBatch = JSON.parse(String(init?.body ?? "{}")) as BackfillBatchUploadPayload
          return new Response(
            JSON.stringify({
              ok: true,
              acceptedWeeks: sentBatch.weeks.length,
              totalTurns: 2,
              totalSkillsCredited: 0,
              lastPayloadHash: sentBatch.weeks.at(-1)?.attestation?.payloadHash,
            }),
            { status: 200 },
          )
        }) as unknown as typeof fetch,
      })

      expect(code).toBe(0)
      expect(calledUrls).toEqual([
        "http://localhost:8787/api/v1/devices/register",
        "http://localhost:8787/api/v1/orgs/acme/ingest/batch",
      ])
      expect(sentBatch).not.toBeNull()
      expect(sentBatch!.weeks.map((w) => w.week)).toEqual(["2026-W52", "2026-W53"])
      expect(sentBatch!.weeks[0]!.ingestSource).toBe("backfill")
      expect(sentBatch!.weeks[1]!.ingestSource).toBe("live")
      expect(sentBatch!.weeks[0]!.clientVersion).toBeTruthy()
      // Hash chain starts from server's lastRollupHash and links W52 -> W53
      expect(sentBatch!.weeks[0]!.attestation?.prevRollupHash).toBe(serverChainHead)
      expect(sentBatch!.weeks[1]!.attestation?.prevRollupHash).toBe(sentBatch!.weeks[0]!.attestation?.payloadHash)
      for (const w of sentBatch!.weeks) {
        expect((await verifyRollupAttestation(w)).ok).toBe(true)
        expect(validateStatsInvariants(w, { now: new Date(nowMs) }).action).toBe("accept")
      }
      expect(loadConfig(home).lastRollupHash).toBe(sentBatch!.weeks[1]!.attestation?.payloadHash)
    } finally {
      console.log = origLog
      process.stdout.write = origWrite
    }
  })

  test("runStatus --json --verify checks remote trust status cleanly", async () => {
    const home = makeTempHome()
    saveAuth({ handle: "alice", accessToken: "mi_share_tok" }, home)
    let out = ""
    const origWrite = process.stdout.write.bind(process.stdout)
    process.stdout.write = ((chunk: string | Uint8Array) => {
      out += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8")
      return true
    }) as typeof process.stdout.write
    try {
      const code = await runStatus(["--json", "--verify", "--server", "http://localhost:8787"], home, {
        homeDir: home,
        fetchFn: (async () =>
          new Response(
            JSON.stringify({ authenticated: true, user: { handle: "alice", maxTrustTier: 2 } }),
            { status: 200 },
          )) as unknown as typeof fetch,
      })
      expect(code).toBe(0)
      const parsed = JSON.parse(out) as { remoteCheck: { reachable: boolean; authenticated: boolean; maxTrustTier: number } }
      expect(parsed.remoteCheck).toMatchObject({ reachable: true, authenticated: true, maxTrustTier: 2 })
    } finally {
      process.stdout.write = origWrite
    }
  })
})
