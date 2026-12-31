import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { formatRecommendations, discoverLocalSkills } from "@mi-share/core"
import { scanIngestPayload, type PeerRecommendation, type RecommendationsRequest } from "@mi-share/shared"
import { captureStdout, makeTestStats, TEST_DAY_MS, TEST_NOW_MS } from "../../core/test/helpers"
import { handleMcpMessage, runImprove, runRecommend } from "../src/index"

const tempDirs: string[] = []
function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "skills-rec-mcp-"))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

function writeSkill(dir: string, slug: string, body: string, ageDays = 45): string {
  const skillDir = path.join(dir, slug)
  mkdirSync(skillDir, { recursive: true })
  const file = path.join(skillDir, "SKILL.md")
  writeFileSync(file, body, "utf8")
  const mtime = new Date(TEST_NOW_MS - ageDays * TEST_DAY_MS)
  utimesSync(file, mtime, mtime)
  return file
}

function sampleRecStats() {
  return makeTestStats({
    sessions: 4,
    turns: 24,
    harnesses: [{ harness: "claude", turns: 24, model: "claude-sonnet-4-5" }],
    skillUses: [{ name: "local-lint", uses: 2 }],
    tools: {
      total: 30,
      errors: 3,
      totalMs: 5_000,
      avgPerTurn: 1.25,
      byTool: [],
      mcpServers: [{ server: "github", calls: 8, errors: 0, tools: 3, sessions: 2, ms: 100 }],
      topBash: [{ prefix: "pytest", calls: 12, errors: 1, sessions: 3 }],
    },
    friction: {
      denied: [],
      approved: [],
      failedCommands: [{ key: "pytest /home/alice/secret-repo/test_a.py", count: 3, sessions: 2 }],
      rereadFiles: [],
    },
  })
}

const SAMPLE_RECOMMENDATION: PeerRecommendation = {
  item: {
    id: "cat_pytest_1",
    slug: "python-pytest",
    name: "python-pytest",
    kind: "skill",
    description: "Pytest fixtures, parametrize, and async testing patterns.",
    githubRepo: "acme/agent-skills",
    githubUrl: "https://github.com/acme/agent-skills/blob/main/skills/python-pytest/SKILL.md",
    authorHandle: "alice",
    invocations: 180,
    uniqueUsers: 14,
    steeredRate: 0.04,
    diffKeptRate: 0.92,
    stars: 42,
    qualityScore: 88,
    telemetryConfidence: "verified",
  },
  score: 0.87,
  reasonKind: "friction_match",
  reason: "Peers running pytest cut steering to 4% with python-pytest.",
  matchingPeers: 9,
  matchedSignals: ["pytest", "claude"],
}

describe("skills recommend CLI, improve advisory apply, and MCP tools", () => {
  test("skills recommend --json sends sanitized behavioral signals and returns peer recommendations", async () => {
    const home = makeTempDir()
    const cwd = makeTempDir()
    writeSkill(path.join(home, ".agents", "skills"), "local-lint", "---\nname: local-lint\n---\nRun linter.\n")

    const captured: { body?: RecommendationsRequest } = {}
    const { code, stdout } = await captureStdout(() =>
      runRecommend(["--json", "--limit", "5", "--server", "https://skills.example"], cwd, {
        homeDir: home,
        nowMs: TEST_NOW_MS,
        statsOverride: sampleRecStats(),
        fetchFn: async (input, init) => {
          if (String(input).endsWith("/api/v1/recommendations")) {
            captured.body = JSON.parse(String(init?.body ?? "{}")) as RecommendationsRequest
            return new Response(JSON.stringify({ weeks: 4, peerPoolSize: 12, items: [SAMPLE_RECOMMENDATION] }), {
              status: 200,
              headers: { "content-type": "application/json" },
            })
          }
          return new Response("not found", { status: 404 })
        },
      }),
    )
    const parsed = JSON.parse(stdout) as { ok: boolean; peerPoolSize: number; items: PeerRecommendation[] }

    expect({
      code,
      ok: parsed.ok,
      peerPoolSize: parsed.peerPoolSize,
      topSlug: parsed.items[0]?.item.slug,
      scanOk: scanIngestPayload(captured.body).ok,
      topBashPrefixes: captured.body?.topBashPrefixes,
      mcpServers: captured.body?.mcpServers,
      failedCommands: captured.body?.failedCommands,
      leaksPath: JSON.stringify(captured.body).includes("/home/alice"),
    }).toEqual({
      code: 0,
      ok: true,
      peerPoolSize: 12,
      topSlug: "python-pytest",
      scanOk: true,
      topBashPrefixes: ["pytest"],
      mcpServers: ["github"],
      failedCommands: ["pytest"],
      leaksPath: false,
    })
  })

  test("skills recommend --json degrades gracefully when offline", async () => {
    const home = makeTempDir()
    const cwd = makeTempDir()

    const { code, stdout } = await captureStdout(() =>
      runRecommend(["--json", "--server", "http://127.0.0.1:9999"], cwd, {
        homeDir: home,
        nowMs: TEST_NOW_MS,
        statsOverride: sampleRecStats(),
        fetchFn: async () => {
          throw new Error("ECONNREFUSED")
        },
      }),
    )
    const parsed = JSON.parse(stdout) as { ok: boolean; offline: boolean; items: unknown[] }

    expect({ code, ok: parsed.ok, offline: parsed.offline, itemCount: parsed.items.length }).toEqual({
      code: 0,
      ok: false,
      offline: true,
      itemCount: 0,
    })
  })

  test("skills improve --apply all skips advisory hygiene proposals instead of polluting live AGENTS.md", async () => {
    const home = makeTempDir()
    const cwd = makeTempDir()
    // Bloated AGENTS.md + dormant skill -> advisory hygiene proposals only
    const originalAgents = Array.from({ length: 305 }, (_, i) => `- Rule ${i + 1}`).join("\n")
    writeFileSync(path.join(cwd, "AGENTS.md"), originalAgents, "utf8")
    writeSkill(path.join(home, ".agents", "skills"), "dormant-skill", "---\nname: dormant-skill\n---\nUnused.\n", 60)

    const { code, stdout } = await captureStdout(() =>
      runImprove(["--apply", "all", "--format", "json"], cwd, { homeDir: home, nowMs: TEST_NOW_MS }),
    )
    const parsed = JSON.parse(stdout) as {
      applied: unknown[]
      skippedAdvisory?: Array<{ id: string; action: string }>
    }

    expect({
      code,
      appliedCount: parsed.applied.length,
      skippedIds: (parsed.skippedAdvisory ?? []).map((s) => s.id),
      agentsUnchanged: readFileSync(path.join(cwd, "AGENTS.md"), "utf8") === originalAgents,
    }).toEqual({
      code: 0,
      appliedCount: 0,
      skippedIds: ["hygiene-bloated-rule-agents-md", "hygiene-prune-dormant"],
      agentsUnchanged: true,
    })
  })

  test("MCP setup_audit strips markdown content, omits redundant rules.bloated, and handles offline drift", async () => {
    const home = makeTempDir()
    const cwd = makeTempDir()
    writeSkill(
      path.join(home, ".agents", "skills"),
      "dormant-guide",
      "---\nname: dormant-guide\ndescription: Dormant guide\n---\nSECRET_MARKER_BODY_NEVER_IN_AUDIT\n",
      60,
    )
    writeFileSync(
      path.join(home, ".agents", ".skill-lock.json"),
      JSON.stringify({ version: 3, skills: { "dormant-guide": { source: "acme/guides" } } }),
    )

    const res = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "setup_audit",
          arguments: { includeRemoteDrift: true, server: "http://127.0.0.1:9999" },
        },
      },
      {
        cwd,
        homeDir: home,
        fetchFn: (async () => {
          throw new Error("network down")
        }) as unknown as typeof fetch,
      },
    )

    const structured = (res?.result as { structuredContent: Record<string, unknown> }).structuredContent as {
      summary: { totalSkills: number; unusedSkills: number }
      unused: Array<{ slug: string }>
      rules: Record<string, unknown>
      drift: { offline?: boolean }
    }

    expect({
      unusedSlug: structured.unused[0]?.slug,
      hasContentField: "content" in (structured.unused[0] ?? {}),
      hasRedundantBloated: "bloated" in structured.rules,
      leaksBody: JSON.stringify(structured).includes("SECRET_MARKER_BODY_NEVER_IN_AUDIT"),
      driftOffline: Boolean(structured.drift.offline),
    }).toEqual({
      unusedSlug: "dormant-guide",
      hasContentField: false,
      hasRedundantBloated: false,
      leaksBody: false,
      driftOffline: true,
    })
  })

  test("MCP skills_diff resolves same-slug local vs remote automatically and returns compact hunks", async () => {
    const home = makeTempDir()
    const cwd = makeTempDir()
    writeSkill(
      path.join(home, ".agents", "skills"),
      "python-pytest",
      "---\nname: python-pytest\ndescription: Local pytest guide\n---\n# Pytest\nRun pytest with -q.\n",
    )

    const res = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "skills_diff",
          arguments: { a: "python-pytest", b: "python-pytest", server: "https://skills.example" },
        },
      },
      {
        cwd,
        homeDir: home,
        fetchFn: (async (url: string | URL) => {
          if (String(url).endsWith("/api/v1/catalog/python-pytest")) {
            return new Response(
              JSON.stringify({
                item: {
                  id: "cat_pytest_1",
                  slug: "python-pytest",
                  name: "python-pytest",
                  kind: "skill",
                  description: "Community pytest guide",
                  tags: ["python", "pytest"],
                  content: "---\nname: python-pytest\ndescription: Community pytest guide\n---\n# Pytest\nRun pytest with -q and --cov.\nUse parametrize.\n",
                  githubRepo: "acme/agent-skills",
                  githubUrl: "https://github.com/acme/agent-skills",
                },
              }),
              { status: 200 },
            )
          }
          return new Response("not found", { status: 404 })
        }) as unknown as typeof fetch,
      },
    )

    const diffRes = (res?.result as {
      isError: boolean
      structuredContent: {
        ok: boolean
        a: { source: string }
        b: { source: string }
        stats: { addedLines: number; identical: boolean }
        hunks: Array<{ lines: string[] }>
      }
    })

    expect({
      isError: diffRes.isError,
      sourceA: diffRes.structuredContent.a.source,
      sourceB: diffRes.structuredContent.b.source,
      identical: diffRes.structuredContent.stats.identical,
      hasParametrize: diffRes.structuredContent.hunks.some((h) => h.lines.some((l) => l.includes("parametrize"))),
    }).toEqual({
      isError: false,
      sourceA: "local",
      sourceB: "remote",
      identical: false,
      hasParametrize: true,
    })
  })

  test("MCP tools/call catches unexpected thrown errors as JSON-RPC -32603 and suppresses notifications without id", async () => {
    const throwingCtx = {
      get cwd(): string {
        throw new Error("simulated tool failure")
      },
    }
    const errRes = await handleMcpMessage(
      { jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "skills_local_overlaps", arguments: {} } },
      throwingCtx,
    )
    const notifRes = await handleMcpMessage({ jsonrpc: "2.0", method: "ping" })

    expect({
      code: errRes?.error?.code,
      message: errRes?.error?.message,
      notifRes,
    }).toEqual({
      code: -32603,
      message: "simulated tool failure",
      notifRes: null,
    })
  })

  test("MCP skills_diff returns isError: true when a target slug cannot be found", async () => {
    const home = makeTempDir()
    const cwd = makeTempDir()
    const res = await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: { name: "skills_diff", arguments: { a: "missing-a", b: "missing-b", server: "https://skills.example" } },
      },
      {
        cwd,
        homeDir: home,
        fetchFn: (async () => new Response("not found", { status: 404 })) as unknown as typeof fetch,
      },
    )
    const result = res?.result as { isError: boolean; structuredContent: { ok: boolean } }

    expect({ isError: result.isError, ok: result.structuredContent.ok, fileCreated: existsSync(path.join(cwd, "AGENTS.md")) }).toEqual({
      isError: true,
      ok: false,
      fileCreated: false,
    })
  })

  test("unwraps opencode mcp.servers, formats targeted install commands, and supports improve --json", async () => {
    const home = makeTempDir()
    const cwd = makeTempDir()
    const opencodeDir = path.join(home, ".config", "opencode")
    mkdirSync(opencodeDir, { recursive: true })
    writeFileSync(
      path.join(opencodeDir, "opencode.json"),
      JSON.stringify({ mcp: { servers: { browse: { type: "local", command: ["browse"] } } } }),
      "utf8",
    )

    const inventory = discoverLocalSkills({ homeDir: home, directory: cwd })
    const formattedRec = formatRecommendations({ weeks: 4, peerPoolSize: 12, items: [SAMPLE_RECOMMENDATION] }, "text")
    const improveJson = await captureStdout(() =>
      runImprove(["--json"], cwd, { homeDir: home, nowMs: TEST_NOW_MS }),
    )
    const parsedImprove = JSON.parse(improveJson.stdout) as { mode: string }

    expect({
      mcpNames: inventory.mcpServers.map((m) => m.server),
      hasTargetedInstall: formattedRec.includes("skills add acme/agent-skills --skill python-pytest"),
      improveCode: improveJson.code,
      improveMode: parsedImprove.mode,
    }).toEqual({
      mcpNames: ["browse"],
      hasTargetedInstall: true,
      improveCode: 0,
      improveMode: "deterministic",
    })
  })
})
