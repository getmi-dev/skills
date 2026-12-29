import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { generateDeviceKeyPair } from "@mi-share/core"
import { runWhoami } from "../src/auth"
import {
  configDir,
  deviceKeyPath,
  loadAuth,
  loadConfig,
  loadDeviceKeyPair,
  resolveServerUrl,
  saveAuth,
  saveDeviceKeyPair,
} from "../src/config"
import { runClaim, runConfig, runOrgs } from "../src/manage"

const tempDirs: string[] = []
function makeTempHome(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "skills-manage-test-"))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

describe("skills CLI: config, claim, orgs, and whoami commands", () => {
  test("skills config show/get/set/reset-server validates and persists settings", () => {
    const home = makeTempHome()
    expect(runConfig(["set", "server", "http://localhost:8787"], { homeDir: home })).toBe(0)
    expect(loadConfig(home).server).toBe("http://localhost:8787")

    expect(runConfig(["set", "defaultMode", "attributed"], { homeDir: home })).toBe(0)
    expect(runConfig(["set", "hideCost", "true"], { homeDir: home })).toBe(0)
    expect(runConfig(["set", "machineLabel", "work-laptop"], { homeDir: home })).toBe(0)
    expect(loadConfig(home)).toMatchObject({
      defaultMode: "attributed",
      hideCost: true,
      machineLabel: "work-laptop",
    })

    // Rejects invalid values
    expect(runConfig(["set", "server", "ftp://bad"], { homeDir: home })).toBe(2)
    expect(runConfig(["set", "defaultMode", "bogus"], { homeDir: home })).toBe(2)
    expect(runConfig(["set", "machineLabel", "/etc/passwd"], { homeDir: home })).toBe(2)

    expect(runConfig(["reset-server"], { homeDir: home })).toBe(0)
    expect(loadConfig(home).server).toBe("https://skills.getmi.dev")
    expect(runConfig(["show", "--json"], { homeDir: home })).toBe(0)
  })

  test("env server override takes precedence over config.json without persisting to disk", () => {
    const home = makeTempHome()
    const prev = process.env.MI_SKILLS_SERVER
    process.env.MI_SKILLS_SERVER = "http://127.0.0.1:8799/"
    try {
      const cfg = loadConfig(home)
      expect(cfg.server).toBe("https://skills.getmi.dev")
      expect(resolveServerUrl(cfg)).toBe("http://127.0.0.1:8799")
      expect(resolveServerUrl(cfg, "https://custom.example/")).toBe("https://custom.example")

      expect(runConfig(["set", "server", "http://localhost:8787"], { homeDir: home })).toBe(0)
      const updated = loadConfig(home)
      expect(updated.server).toBe("http://localhost:8787")
      expect(resolveServerUrl(updated)).toBe("http://127.0.0.1:8799")
    } finally {
      if (prev === undefined) delete process.env.MI_SKILLS_SERVER
      else process.env.MI_SKILLS_SERVER = prev
    }

    expect(loadConfig(home).server).toBe("http://localhost:8787")
    expect(resolveServerUrl(loadConfig(home))).toBe("http://localhost:8787")
  })

  test("skills claim, orgs, and whoami hit the expected server endpoints with auth", async () => {
    const home = makeTempHome()
    saveAuth({ handle: "sem-dev", accessToken: "mi_share_test_tok" }, home)

    const requests: Array<{ method: string; url: string }> = []
    const mockFetch: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? "GET"
      requests.push({ method, url })

      if (url.endsWith("/api/v1/auth/claimable")) {
        return new Response(
          JSON.stringify({
            items: [{ id: "c1", slug: "my-skill", name: "my-skill", kind: "skill", githubRepo: "sem-dev/skills", stars: 12, invocations: 50, uniqueUsers: 5 }],
          }),
          { status: 200 },
        )
      }
      if (url.endsWith("/api/v1/catalog/claim-repo")) {
        return new Response(JSON.stringify({ ok: true, repo: "sem-dev/skills", claimedCount: 2, items: [] }), { status: 200 })
      }
      if (url.endsWith("/api/v1/catalog/my-skill/claim")) {
        return new Response(JSON.stringify({ ok: true, item: { slug: "my-skill", kind: "skill", githubRepo: "sem-dev/skills" }, method: "github_oauth_owner" }), { status: 200 })
      }
      if (url.endsWith("/api/v1/catalog/my-skill/opt-out")) {
        return new Response(JSON.stringify({ ok: true, repo: "sem-dev/skills", optedOutCount: 1 }), { status: 200 })
      }
      if (url.endsWith("/api/v1/orgs")) {
        return new Response(JSON.stringify({ orgs: [{ slug: "acme", name: "Acme", role: "admin", repoCount: 3, itemCount: 12 }] }), { status: 200 })
      }
      if (url.endsWith("/api/v1/orgs/acme/sync")) {
        return new Response(JSON.stringify({ ok: true, queuedRepos: 3 }), { status: 200 })
      }
      if (url.endsWith("/api/auth/me")) {
        return new Response(JSON.stringify({ authenticated: true, authMethod: "cli_token", user: { handle: "sem-dev", displayName: "Sem" } }), { status: 200 })
      }
      return new Response("not found", { status: 404 })
    }) as unknown as typeof fetch

    expect(await runClaim(["list", "--server", "https://skills.getmi.dev"], { homeDir: home, fetchFn: mockFetch })).toBe(0)
    expect(await runClaim(["repo", "sem-dev/skills", "--server", "https://skills.getmi.dev"], { homeDir: home, fetchFn: mockFetch })).toBe(0)
    expect(await runClaim(["my-skill", "--server", "https://skills.getmi.dev"], { homeDir: home, fetchFn: mockFetch })).toBe(0)
    expect(await runClaim(["opt-out", "my-skill", "--server", "https://skills.getmi.dev"], { homeDir: home, fetchFn: mockFetch })).toBe(0)
    expect(await runOrgs(["list", "--server", "https://skills.getmi.dev"], { homeDir: home, fetchFn: mockFetch })).toBe(0)
    expect(await runOrgs(["sync", "acme", "--server", "https://skills.getmi.dev"], { homeDir: home, fetchFn: mockFetch })).toBe(0)
    expect(await runWhoami(["--server", "https://skills.getmi.dev"], { homeDir: home, fetchFn: mockFetch })).toBe(0)

    expect(requests).toEqual([
      { method: "GET", url: "https://skills.getmi.dev/api/v1/auth/claimable" },
      { method: "POST", url: "https://skills.getmi.dev/api/v1/catalog/claim-repo" },
      { method: "POST", url: "https://skills.getmi.dev/api/v1/catalog/my-skill/claim" },
      { method: "POST", url: "https://skills.getmi.dev/api/v1/catalog/my-skill/opt-out" },
      { method: "GET", url: "https://skills.getmi.dev/api/v1/orgs" },
      { method: "POST", url: "https://skills.getmi.dev/api/v1/orgs/acme/sync" },
      { method: "GET", url: "https://skills.getmi.dev/api/auth/me" },
    ])
  })

  test("stores config, auth, and device keys under ~/.config/mi-skills", async () => {
    const home = makeTempHome()
    expect(configDir(home)).toBe(path.join(home, ".config", "mi-skills"))

    loadConfig(home)
    expect(existsSync(path.join(configDir(home), "config.json"))).toBe(true)

    saveAuth({ handle: "alice", accessToken: "tok_123" }, home)
    expect(loadAuth(home)).toEqual({ handle: "alice", accessToken: "tok_123" })
    const authFile = path.join(configDir(home), "auth.json")
    expect(statSync(authFile).mode & 0o777).toBe(0o600)

    const key = await generateDeviceKeyPair()
    saveDeviceKeyPair(key, home)
    expect(loadDeviceKeyPair(home)?.keyId).toBe(key.keyId)
    expect(statSync(deviceKeyPath(home)).mode & 0o777).toBe(0o600)
  })
})
