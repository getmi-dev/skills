import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { isValidDeviceId, verifyRollupAttestation, type PublicStatsUploadPayload } from "@mi-share/shared"
import { configDir, deviceKeyPath, loadConfig, saveAuth } from "../src/config"
import { runShare } from "../src/share"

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
    } finally {
      process.stdout.write = origWrite
      console.error = origError
    }
  })
})
