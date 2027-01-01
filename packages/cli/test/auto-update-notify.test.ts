import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import type { LocalSkillInventory, Stats } from "@skills/core"
import type { PublicStatsUploadPayload } from "@skills/shared"
import {
  CRON_MARKER_START,
  generateCronBlock,
  generateLaunchdPlist,
  generateSystemdService,
  generateSystemdTimer,
  launchdPlistPath,
  removeCronBlock,
  resolveSkillsExecPath,
  runAuto,
  SYSTEMD_TIMER_NAME,
  systemdUnitPaths,
  upsertCronBlock,
} from "../src/auto"
import { loadConfig, saveAuth, saveConfig } from "../src/config"
import { runCli } from "../src/index"
import {
  collectOfflineNotices,
  dispatchNotifications,
  formatOsc9Sequence,
  generateShellHook,
  runNotify,
  sanitizeOsc9Text,
} from "../src/notify"
import { runStats } from "../src/stats"
import { compareSemver, isNewerVersion, parseSemver, runUpdate } from "../src/update"

const tempDirs: string[] = []
function makeTempHome(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "skills-auto-test-"))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

function makeStubStats(overrides: { turns?: number; activeDays?: number; streak?: number; todayTurns?: number } = {}): Stats {
  const turns = overrides.turns ?? 24
  const activeDays = overrides.activeDays ?? 4
  const streak = overrides.streak ?? 4
  const todayTurns = overrides.todayTurns ?? 0
  return {
    until: Date.parse("2026-12-27T16:00:00.000Z"),
    hasMiEnrichment: false,
    collectorSources: [],
    sessions: 3,
    turns,
    agentMs: 300_000,
    usage: [],
    switches: [],
    tools: { total: 40, errors: 1, totalMs: 10_000, avgPerTurn: 1.6, byTool: [], mcpServers: [], topBash: [] },
    skills: { total: 2, unique: 1, bySkill: [] },
    agents: { modes: [], subagents: [] },
    projects: [],
    activity: {
      activeDays,
      totalDays: 7,
      currentStreakDays: streak,
      longestStreakDays: streak,
      byWeekday: [0, 5, 5, 5, 5, 4, 0],
      byHour: new Array<number>(24).fill(0),
      recentDays: [
        { date: "2026-12-26", turns: 8 },
        { date: "2026-12-27", turns: todayTurns },
      ],
    },
    efficiency: {
      avgTurnMs: 12_500,
      avgToolsPerTurn: 1.6,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      uncachedInputTokens: 0,
      reasoningTokens: 0,
      editedFiles: [],
    },
    quality: { steered: 1, turnsPerSession: 8, changedFiles: 5 },
    time: {
      prompts: 0,
      promptWaitMs: 0,
      promptsTimed: 0,
      questions: 0,
      questionWaitMs: 0,
      interrupted: { turns: 0, ms: 0 },
      failed: { turns: 0, ms: 0 },
      looping: 0,
    },
    friction: { denied: [], approved: [], failedCommands: [], rereadFiles: [] },
    subagents: { total: 0, crossHarness: 0, targets: [] },
    insights: [],
  }
}

function makeStubInventory(): LocalSkillInventory {
  const skill = {
    id: "local-python-pytest",
    slug: "python-pytest",
    name: "python-pytest",
    kind: "skill" as const,
    description: "Pytest workflow skill",
    origin: "shared" as const,
    filePath: "/tmp/python-pytest/SKILL.md",
    realPath: "/tmp/python-pytest/SKILL.md",
    contentHash: "local_hash_old_111",
    content: "Always run pytest -q",
    githubRepo: "mi-community/agent-skills",
    githubPath: "skills/python-pytest/SKILL.md",
    githubUrl: "https://github.com/mi-community/agent-skills/blob/main/skills/python-pytest/SKILL.md",
    tags: ["python", "pytest"],
  }
  return {
    skills: [skill],
    agents: [],
    rules: [],
    mcpServers: [],
    bySlug: new Map([[skill.slug, skill]]),
    agentsBySlug: new Map(),
    rulesBySlug: new Map(),
    overlaps: [],
    agentOverlaps: [],
    ruleOverlaps: [],
  }
}

describe("config opt-in defaults", () => {
  test("autoSync, autoUpdate, and notifications are disabled/omitted by default", () => {
    const home = makeTempHome()
    const cfg = loadConfig(home)
    expect(cfg.autoSync).toBeUndefined()
    expect(cfg.autoUpdate).toBeUndefined()
    expect(cfg.notifications).toBeUndefined()
  })
})

describe("semver & skills update", () => {
  test("semver parser and comparator handle stable, v-prefix, and prerelease versions", () => {
    expect(parseSemver("v1.2.3-beta.1+build42")).toEqual({
      major: 1,
      minor: 2,
      patch: 3,
      prerelease: ["beta", 1],
    })
    expect(parseSemver("not-a-version")).toBeNull()
    expect(compareSemver("0.1.0", "0.1.0")).toBe(0)
    expect(compareSemver("0.1.0", "0.2.0")).toBe(-1)
    expect(compareSemver("1.0.0", "0.99.99")).toBe(1)
    expect(compareSemver("0.2.0-beta.1", "0.2.0")).toBe(-1)
    expect(compareSemver("0.2.0-alpha.2", "0.2.0-beta.1")).toBe(-1)
    expect(isNewerVersion("0.2.0", "0.1.0")).toBe(true)
    expect(isNewerVersion("0.1.0", "0.1.0")).toBe(false)
    expect(isNewerVersion("0.1.0-rc.1", "0.1.0")).toBe(false)
  })

  test("update --check updates config metadata, detects newer versions, and handles offline errors gracefully", async () => {
    const home = makeTempHome()
    let out = ""
    let err = ""
    const now = () => new Date("2026-12-27T12:00:00.000Z")

    const code = await runUpdate(["--check", "--server", "https://skills.getmi.dev"], {
      homeDir: home,
      currentVersion: "0.1.0",
      now,
      writeStdout: (c) => {
        out += c
      },
      writeStderr: (c) => {
        err += c
      },
      fetchFn: async (url) => {
        expect(String(url)).toBe("https://skills.getmi.dev/api/v1/meta/version")
        return new Response(
          JSON.stringify({
            cliVersion: "0.3.0",
            minSupportedVersion: "0.2.0",
            releaseUrl: "https://github.com/getmi-dev/skills/releases/tag/v0.3.0",
          }),
          { status: 200 },
        )
      },
    })
    expect(code).toBe(0)
    expect(out).toContain("Update available: v0.1.0 -> v0.3.0")
    expect(out).toContain("below the minimum supported version")
    expect(err).toBe("")

    const saved = loadConfig(home)
    expect(saved.autoUpdate?.enabled).toBe(false)
    expect(saved.autoUpdate?.latestVersion).toBe("0.3.0")
    expect(saved.autoUpdate?.lastCheckedAt).toBe("2026-12-27T12:00:00.000Z")

    // Offline graceful handling
    out = ""
    err = ""
    const offlineCode = await runUpdate(["--check", "--server", "http://127.0.0.1:9999"], {
      homeDir: home,
      currentVersion: "0.1.0",
      writeStdout: (c) => {
        out += c
      },
      writeStderr: (c) => {
        err += c
      },
      fetchFn: async () => {
        throw new Error("ECONNREFUSED")
      },
    })
    expect(offlineCode).toBe(1)
    expect(err).toContain("offline")
  })

  test("update auto on|off|status toggles automatic update checks and validates interval", async () => {
    const home = makeTempHome()
    let out = ""
    let err = ""
    const io = {
      homeDir: home,
      currentVersion: "0.1.0",
      writeStdout: (c: string) => {
        out += c
      },
      writeStderr: (c: string) => {
        err += c
      },
    }

    expect(await runUpdate(["auto", "on", "--interval-hours", "0"], io)).toBe(2)
    expect(err).toContain("--interval-hours")

    out = ""
    expect(await runUpdate(["auto", "on", "--interval-hours", "12"], io)).toBe(0)
    expect(loadConfig(home).autoUpdate).toMatchObject({ enabled: true, checkIntervalHours: 12 })

    out = ""
    expect(await runUpdate(["auto", "status", "--json"], io)).toBe(0)
    const statusJson = JSON.parse(out) as { enabled: boolean; checkIntervalHours: number }
    expect(statusJson.enabled).toBe(true)
    expect(statusJson.checkIntervalHours).toBe(12)

    expect(await runUpdate(["auto", "off"], io)).toBe(0)
    expect(loadConfig(home).autoUpdate?.enabled).toBe(false)
  })

  test("update --apply protects local dev checkouts and runs/dry-runs global upgrade outside dev repos", async () => {
    const home = makeTempHome()
    const calls: Array<{ cmd: string; args: ReadonlyArray<string> }> = []
    let out = ""

    // Local dev checkout should NEVER invoke global package manager
    const devCode = await runUpdate(["--apply"], {
      homeDir: home,
      isDevCheckout: true,
      execFn: (cmd, args) => {
        calls.push({ cmd, args })
        return { ok: true, code: 0, stdout: "", stderr: "" }
      },
      writeStdout: (c) => {
        out += c
      },
    })
    expect(devCode).toBe(0)
    expect(out).toContain("local skills dev checkout")
    expect(calls).toHaveLength(0)

    // Non-dev --dry-run prints command without executing
    out = ""
    const dryCode = await runUpdate(["--apply", "--dry-run"], {
      homeDir: home,
      isDevCheckout: false,
      whichFn: (bin) => (bin === "bun" ? "/usr/local/bin/bun" : null),
      execFn: (cmd, args) => {
        calls.push({ cmd, args })
        return { ok: true, code: 0, stdout: "", stderr: "" }
      },
      writeStdout: (c) => {
        out += c
      },
    })
    expect(dryCode).toBe(0)
    expect(out).toContain("[dry-run] Would run: bun add -g @getmi/skills@latest")
    expect(calls).toHaveLength(0)

    // Non-dev real apply runs mocked execFn
    out = ""
    const applyCode = await runUpdate(["--apply"], {
      homeDir: home,
      isDevCheckout: false,
      whichFn: () => null,
      execFn: (cmd, args) => {
        calls.push({ cmd, args })
        return { ok: true, code: 0, stdout: "upgraded", stderr: "" }
      },
      writeStdout: (c) => {
        out += c
      },
    })
    expect(applyCode).toBe(0)
    expect(calls).toEqual([{ cmd: "npm", args: ["install", "-g", "@getmi/skills@latest"] }])
  })
})

describe("skills notify & stats offline banner", () => {
  test("OSC 9 sanitizes control sequences and desktop senders invoke platform commands via mocked exec", () => {
    expect(sanitizeOsc9Text("Hello \x1b[31mred\x1b[0m\nworld\x07!")).toBe("Hello red world!")
    expect(formatOsc9Sequence("Skills: Update\nReady")).toBe("\x1b]9;Skills: Update Ready\x07")

    const linuxCalls: Array<{ cmd: string; args: ReadonlyArray<string> }> = []
    let termOut = ""
    dispatchNotifications(
      [{ event: "updateAvailable", title: "Skills", message: "v0.2.0 available" }],
      ["terminal", "osc9", "desktop"],
      {
        platform: "linux",
        writeStdout: (c) => {
          termOut += c
        },
        execFn: (cmd, args) => {
          linuxCalls.push({ cmd, args })
          return { ok: true, code: 0, stdout: "", stderr: "" }
        },
      },
    )
    expect(termOut).toContain("Skills notices:")
    expect(termOut).toContain("\x1b]9;Skills: v0.2.0 available\x07")
    expect(linuxCalls).toEqual([{ cmd: "notify-send", args: ["--app-name=skills", "Skills", "v0.2.0 available"] }])

    const macCalls: Array<{ cmd: string; args: ReadonlyArray<string> }> = []
    dispatchNotifications(
      [{ event: "test", title: 'Mi "Hub"', message: "Streak at risk" }],
      ["desktop"],
      {
        platform: "darwin",
        execFn: (cmd, args) => {
          macCalls.push({ cmd, args })
          return { ok: true, code: 0, stdout: "", stderr: "" }
        },
      },
    )
    expect(macCalls).toEqual([
      {
        cmd: "osascript",
        args: ["-e", 'display notification "Streak at risk" with title "Mi \\"Hub\\""'],
      },
    ])
  })

  test("notify config, test, shell-hook, and check with 24h per-event cooldown", async () => {
    const home = makeTempHome()
    saveAuth({ handle: "sem-dev", accessToken: "mi_share_tok" }, home)

    let out = ""
    let err = ""
    const desktopCalls: Array<{ cmd: string; args: ReadonlyArray<string> }> = []
    const baseOpts = {
      homeDir: home,
      cwd: home,
      platform: "linux" as NodeJS.Platform,
      currentVersion: "0.1.0",
      stats: makeStubStats({ turns: 32, activeDays: 5, streak: 5, todayTurns: 0 }),
      inventory: makeStubInventory(),
      execFn: (cmd: string, args: ReadonlyArray<string>) => {
        desktopCalls.push({ cmd, args })
        return { ok: true, code: 0, stdout: "", stderr: "" }
      },
      writeStdout: (c: string) => {
        out += c
      },
      writeStderr: (c: string) => {
        err += c
      },
      fetchFn: async (url: string | URL) => {
        const s = String(url)
        if (s.endsWith("/api/v1/catalog")) {
          return new Response(
            JSON.stringify({
              items: [
                {
                  slug: "python-pytest",
                  githubRepo: "mi-community/agent-skills",
                  contentHash: "upstream_hash_new_999",
                  baseDrifted: true,
                },
              ],
            }),
            { status: 200 },
          )
        }
        if (s.includes("/author-telemetry")) {
          return new Response(
            JSON.stringify({
              handle: "sem-dev",
              skills: [{ slug: "python-pytest", forkCount: 2, bestForkSummary: "Fork reduced steering by 4%" }],
            }),
            { status: 200 },
          )
        }
        if (s.endsWith("/api/v1/meta/version")) {
          return new Response(
            JSON.stringify({
              cliVersion: "0.2.0",
              minSupportedVersion: "0.1.0",
              releaseUrl: "https://skills.getmi.dev/releases",
            }),
            { status: 200 },
          )
        }
        return new Response("Not found", { status: 404 })
      },
    }

    // Invalid channel/event rejected
    expect(await runNotify(["config", "--channels", "email"], baseOpts)).toBe(2)
    expect(await runNotify(["config", "--events", "bogusEvent"], baseOpts)).toBe(2)

    // Configure & enable
    out = ""
    err = ""
    expect(
      await runNotify(
        [
          "config",
          "--channels",
          "terminal,osc9,desktop",
          "--events",
          "weeklyRecap,streakAtRisk,upstreamDrift,forkAlert,updateAvailable",
        ],
        baseOpts,
      ),
    ).toBe(0)
    expect(await runNotify(["on"], baseOpts)).toBe(0)

    // Dry-run finds all 5 notices without sending desktop alerts or setting lastNotifiedAt
    out = ""
    expect(await runNotify(["check", "--dry-run"], { ...baseOpts, now: () => new Date("2026-12-27T10:00:00.000Z") })).toBe(0)
    expect(out).toContain("[dry-run] 5 pending notification(s)")
    expect(out).toContain("[weeklyRecap]")
    expect(out).toContain("[streakAtRisk]")
    expect(out).toContain("[upstreamDrift]")
    expect(out).toContain("[forkAlert]")
    expect(out).toContain("[updateAvailable]")
    expect(desktopCalls).toHaveLength(0)
    expect(loadConfig(home).notifications?.lastNotifiedAt).toBeUndefined()

    // Real check dispatches to terminal, osc9, and mocked notify-send, and records lastNotifiedAt
    out = ""
    expect(await runNotify(["check"], { ...baseOpts, now: () => new Date("2026-12-27T10:00:00.000Z") })).toBe(0)
    expect(desktopCalls).toHaveLength(5)
    expect(out).toContain("\x1b]9;")
    expect(loadConfig(home).notifications?.lastNotifiedAt?.weeklyRecap).toBe("2026-12-27T10:00:00.000Z")

    // Re-running 2 hours later suppresses all 5 due to 24h cooldown (no spam!)
    out = ""
    desktopCalls.length = 0
    expect(await runNotify(["check"], { ...baseOpts, now: () => new Date("2026-12-27T12:00:00.000Z") })).toBe(0)
    expect(out).toContain("No pending notifications (5 suppressed by cooldown)")
    expect(desktopCalls).toHaveLength(0)

    // Re-running 25 hours later dispatches again
    out = ""
    expect(await runNotify(["check"], { ...baseOpts, now: () => new Date("2026-12-28T11:00:00.000Z") })).toBe(0)
    expect(desktopCalls).toHaveLength(5)

    // notify test dispatches to enabled channels
    out = ""
    desktopCalls.length = 0
    expect(await runNotify(["test"], baseOpts)).toBe(0)
    expect(desktopCalls).toHaveLength(1)
    expect(out).toContain("Test notification from skills CLI.")

    // shell-hook generates snippets for bash, zsh, fish preferring mi-skills with skills fallback
    expect(generateShellHook("bash")).toContain("PROMPT_COMMAND")
    expect(generateShellHook("bash")).toContain("mi-skills notify check")
    expect(generateShellHook("bash")).toContain("skills notify check")
    expect(generateShellHook("zsh")).toContain("add-zsh-hook precmd")
    expect(generateShellHook("zsh")).toContain("mi-skills notify check")
    expect(generateShellHook("zsh")).toContain("skills notify check")
    expect(generateShellHook("fish")).toContain("--on-event fish_prompt")
    expect(generateShellHook("fish")).toContain("mi-skills notify check")
    expect(generateShellHook("fish")).toContain("skills notify check")
    out = ""
    expect(await runNotify(["shell-hook", "--shell", "zsh"], baseOpts)).toBe(0)
    expect(out).toContain("_skills_notify_hook")
    expect(await runNotify(["shell-hook", "--shell", "powershell"], baseOpts)).toBe(2)
  })

  test("skills stats appends cached offline notices when notifications.enabled is true without network calls", async () => {
    const home = makeTempHome()
    const cfg = loadConfig(home)
    saveConfig(
      {
        ...cfg,
        autoUpdate: { enabled: true, checkIntervalHours: 24, latestVersion: "0.9.0" },
        notifications: {
          enabled: true,
          channels: ["terminal"],
          events: {
            weeklyRecap: true,
            streakAtRisk: true,
            upstreamDrift: true,
            forkAlert: true,
            updateAvailable: true,
          },
        },
      },
      home,
    )

    // Pure collector check for both updateAvailable & streakAtRisk
    const offlineNotices = collectOfflineNotices(loadConfig(home), makeStubStats({ streak: 3, todayTurns: 0 }), {
      currentVersion: "0.1.0",
    })
    expect(offlineNotices.map((n) => n.event)).toEqual(["updateAvailable", "streakAtRisk"])

    // Integration check through runStats (format=text, zero network calls)
    const origWrite = process.stdout.write.bind(process.stdout)
    let captured = ""
    process.stdout.write = ((chunk: string | Uint8Array) => {
      captured += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8")
      return true
    }) as typeof process.stdout.write
    try {
      let fetchCalled = false
      const code = await runStats(["--no-diff-kept", "--format", "text"], home, {
        homeDir: home,
        currentVersion: "0.1.0",
        fetchFn: async () => {
          fetchCalled = true
          throw new Error("should not call fetch")
        },
      })
      expect(code).toBe(0)
      expect(fetchCalled).toBe(false)
      expect(captured).toContain("Skills notices:")
      expect(captured).toContain("CLI update available: v0.1.0 -> v0.9.0")

      // JSON format must stay valid JSON with no banner appended
      captured = ""
      const jsonCode = await runStats(["--no-diff-kept", "--format", "json"], home, {
        homeDir: home,
        currentVersion: "0.1.0",
      })
      expect(jsonCode).toBe(0)
      expect(() => JSON.parse(captured)).not.toThrow()
    } finally {
      process.stdout.write = origWrite
    }
  })
})

describe("skills auto (systemd, launchd, cron & quiet cycle)", () => {
  test("pure unit generators produce valid systemd, launchd, and cron artifacts", () => {
    const svc = generateSystemdService({ execPath: "/usr/local/bin/skills" })
    expect(svc).toContain("Type=oneshot")
    expect(svc).toContain("ExecStart=/usr/local/bin/skills auto run")

    expect(generateSystemdTimer("daily")).toContain("OnCalendar=daily")
    expect(generateSystemdTimer("weekly")).toContain("OnCalendar=weekly")

    const plistDaily = generateLaunchdPlist({ execPath: "/opt/bin/skills", interval: "daily", homeDir: "/tmp/h" })
    expect(plistDaily).toContain("<string>dev.getmi.mi-share.sync</string>")
    expect(plistDaily).toContain("<string>/opt/bin/skills</string>")
    expect(plistDaily).not.toContain("<key>Weekday</key>")

    const plistWeekly = generateLaunchdPlist({ execPath: "/opt/bin/skills", interval: "weekly", homeDir: "/tmp/h" })
    expect(plistWeekly).toContain("<key>Weekday</key>")

    const cronBlock = generateCronBlock({ execPath: "/usr/local/bin/skills", interval: "weekly" })
    expect(cronBlock).toContain(CRON_MARKER_START)
    expect(cronBlock).toContain("15 9 * * 1 /usr/local/bin/skills auto run")

    const existing = "0 2 * * * /usr/bin/backup\n"
    const merged = upsertCronBlock(existing, cronBlock)
    expect(merged).toContain("/usr/bin/backup")
    expect(merged).toContain(CRON_MARKER_START)
    expect(removeCronBlock(merged)).toBe("0 2 * * * /usr/bin/backup\n")
  })

  test("resolveSkillsExecPath prefers mi-skills and verifies skills binary before scheduling it", () => {
    // Prefers unambiguous mi-skills binary when both exist
    expect(
      resolveSkillsExecPath(
        (bin) => (bin === "mi-skills" ? "/usr/local/bin/mi-skills" : "/usr/local/bin/skills"),
        () => ({ ok: true, code: 0, stdout: "", stderr: "" }),
      ),
    ).toBe("/usr/local/bin/mi-skills")

    // Uses skills when mi-skills is absent and `skills auto --help` succeeds
    expect(
      resolveSkillsExecPath(
        (bin) => (bin === "skills" ? "/opt/homebrew/bin/skills" : null),
        (cmd, args) => ({ ok: cmd === "/opt/homebrew/bin/skills" && args[0] === "auto", code: 0, stdout: "", stderr: "" }),
      ),
    ).toBe("/opt/homebrew/bin/skills")

    // Refuses to schedule an unrelated `skills` binary (e.g. Vercel's skills) when `skills auto --help` fails
    expect(
      resolveSkillsExecPath(
        (bin) => (bin === "skills" ? "/usr/local/bin/skills" : null),
        () => ({ ok: false, code: 1, stdout: "", stderr: "unknown command: auto" }),
      ),
    ).toBe("mi-skills")
  })

  test("Linux systemd auto on/status/off writes only inside temp home and falls back to cron if systemctl unavailable", async () => {
    const home = makeTempHome()
    const commands: Array<{ cmd: string; args: ReadonlyArray<string> }> = []
    let out = ""
    const paths = systemdUnitPaths(home)

    // --dry-run does not write files or invoke systemctl
    const dryCode = await runAuto(["on", "--weekly", "--anonymous", "--dry-run"], {
      homeDir: home,
      platform: "linux",
      execPath: "/usr/local/bin/skills",
      whichFn: (bin) => (bin === "systemctl" ? "/usr/bin/systemctl" : null),
      execFn: (cmd, args) => {
        commands.push({ cmd, args })
        return { ok: true, code: 0, stdout: "", stderr: "" }
      },
      writeStdout: (c) => {
        out += c
      },
    })
    expect(dryCode).toBe(0)
    expect(out).toContain("[dry-run] Would write")
    expect(existsSync(paths.servicePath)).toBe(false)
    expect(commands).toHaveLength(0)

    // Real on installs units in temp home and runs mocked systemctl
    out = ""
    const onCode = await runAuto(["on", "--weekly", "--anonymous"], {
      homeDir: home,
      platform: "linux",
      execPath: "/usr/local/bin/skills",
      whichFn: (bin) => (bin === "systemctl" ? "/usr/bin/systemctl" : null),
      execFn: (cmd, args) => {
        commands.push({ cmd, args })
        return { ok: true, code: 0, stdout: "", stderr: "" }
      },
      writeStdout: (c) => {
        out += c
      },
    })
    expect(onCode).toBe(0)
    expect(existsSync(paths.servicePath)).toBe(true)
    expect(existsSync(paths.timerPath)).toBe(true)
    expect(readFileSync(paths.timerPath, "utf8")).toContain("OnCalendar=weekly")
    expect(commands).toEqual([
      { cmd: "systemctl", args: ["--user", "daemon-reload"] },
      { cmd: "systemctl", args: ["--user", "enable", "--now", SYSTEMD_TIMER_NAME] },
    ])
    expect(loadConfig(home).autoSync).toMatchObject({
      enabled: true,
      interval: "weekly",
      mode: "anonymous",
      backend: "systemd",
    })

    // status --json
    out = ""
    expect(await runAuto(["status", "--json"], { homeDir: home, platform: "linux", writeStdout: (c) => (out += c) })).toBe(0)
    const status = JSON.parse(out) as { enabled: boolean; installedFiles: string[]; backend: string }
    expect(status.enabled).toBe(true)
    expect(status.backend).toBe("systemd")
    expect(status.installedFiles).toHaveLength(2)

    // off removes unit files and calls mocked systemctl disable
    commands.length = 0
    expect(
      await runAuto(["off"], {
        homeDir: home,
        platform: "linux",
        whichFn: (bin) => (bin === "systemctl" ? "/usr/bin/systemctl" : null),
        execFn: (cmd, args) => {
          commands.push({ cmd, args })
          return { ok: true, code: 0, stdout: "", stderr: "" }
        },
        writeStdout: () => {},
      }),
    ).toBe(0)
    expect(existsSync(paths.servicePath)).toBe(false)
    expect(existsSync(paths.timerPath)).toBe(false)
    expect(commands[0]).toEqual({ cmd: "systemctl", args: ["--user", "disable", "--now", SYSTEMD_TIMER_NAME] })
    expect(loadConfig(home).autoSync?.enabled).toBe(false)

    // Fallback to cron instructions when systemctl is missing
    out = ""
    const fallbackCode = await runAuto(["on", "--daily"], {
      homeDir: home,
      platform: "linux",
      execPath: "/usr/local/bin/skills",
      whichFn: () => null,
      writeStdout: (c) => {
        out += c
      },
    })
    expect(fallbackCode).toBe(0)
    expect(out).toContain("falling back to cron instructions")
    expect(out).toContain(CRON_MARKER_START)
    expect(loadConfig(home).autoSync?.backend).toBe("cron")
  })

  test("macOS launchd auto on/off writes and unloads plist inside temp home only", async () => {
    const home = makeTempHome()
    const commands: Array<{ cmd: string; args: ReadonlyArray<string> }> = []
    const plist = launchdPlistPath(home)

    const onCode = await runAuto(["on", "--daily", "--anonymous"], {
      homeDir: home,
      platform: "darwin",
      execPath: "/opt/homebrew/bin/skills",
      execFn: (cmd, args) => {
        commands.push({ cmd, args })
        return { ok: true, code: 0, stdout: "", stderr: "" }
      },
      writeStdout: () => {},
    })
    expect(onCode).toBe(0)
    expect(existsSync(plist)).toBe(true)
    expect(readFileSync(plist, "utf8")).toContain("dev.getmi.mi-share.sync")
    expect(commands).toEqual([{ cmd: "launchctl", args: ["load", "-w", plist] }])

    commands.length = 0
    const offCode = await runAuto(["off"], {
      homeDir: home,
      platform: "darwin",
      execFn: (cmd, args) => {
        commands.push({ cmd, args })
        return { ok: true, code: 0, stdout: "", stderr: "" }
      },
      writeStdout: () => {},
    })
    expect(offCode).toBe(0)
    expect(existsSync(plist)).toBe(false)
    expect(commands).toEqual([{ cmd: "launchctl", args: ["unload", "-w", plist] }])
  })

  test("cron backend auto on/off upserts and removes # mi-share-auto-sync block via mocked crontab", async () => {
    const home = makeTempHome()
    let crontabState = "0 3 * * * /usr/local/bin/other-job\n"
    const execFn = (cmd: string, args: ReadonlyArray<string>, opts?: { readonly input?: string }) => {
      expect(cmd).toBe("crontab")
      if (args[0] === "-l") return { ok: true, code: 0, stdout: crontabState, stderr: "" }
      if (args[0] === "-") {
        crontabState = opts?.input ?? ""
        return { ok: true, code: 0, stdout: "", stderr: "" }
      }
      return { ok: false, code: 1, stdout: "", stderr: "unexpected" }
    }

    const onCode = await runAuto(["on", "--weekly", "--backend", "cron"], {
      homeDir: home,
      execPath: "/usr/local/bin/skills",
      whichFn: (bin) => (bin === "crontab" ? "/usr/bin/crontab" : null),
      execFn,
      writeStdout: () => {},
    })
    expect(onCode).toBe(0)
    expect(crontabState).toContain("/usr/local/bin/other-job")
    expect(crontabState).toContain(CRON_MARKER_START)
    expect(crontabState).toContain("15 9 * * 1 /usr/local/bin/skills auto run")

    const offCode = await runAuto(["off", "--backend", "cron"], {
      homeDir: home,
      whichFn: (bin) => (bin === "crontab" ? "/usr/bin/crontab" : null),
      execFn,
      writeStdout: () => {},
    })
    expect(offCode).toBe(0)
    expect(crontabState).toBe("0 3 * * * /usr/local/bin/other-job\n")
  })

  test("auto run executes quiet cycle (sync + update check + notifications) and records lastRunAt/lastStatus", async () => {
    const home = makeTempHome()
    const cfg = loadConfig(home)
    saveConfig(
      {
        ...cfg,
        server: "https://skills.getmi.dev",
        autoSync: { enabled: true, interval: "daily", mode: "anonymous", backend: "systemd" },
        autoUpdate: { enabled: true, checkIntervalHours: 24 },
        notifications: {
          enabled: true,
          channels: ["terminal"],
          events: {
            weeklyRecap: true,
            streakAtRisk: true,
            upstreamDrift: false,
            forkAlert: false,
            updateAvailable: true,
          },
        },
      },
      home,
    )

    let uploadedPayload: PublicStatsUploadPayload | null = null
    let out = ""
    const runCode = await runAuto(["run"], {
      homeDir: home,
      cwd: home,
      currentVersion: "0.1.0",
      now: () => new Date("2026-12-27T15:00:00.000Z"),
      stats: makeStubStats({ turns: 18, activeDays: 3, streak: 3, todayTurns: 0 }),
      inventory: makeStubInventory(),
      writeStdout: (c) => {
        out += c
      },
      fetchFn: async (url, init) => {
        const s = String(url)
        if (s.endsWith("/api/v1/ingest")) {
          uploadedPayload = JSON.parse(String(init?.body ?? "{}")) as PublicStatsUploadPayload
          return new Response(JSON.stringify({ ok: true }), { status: 200 })
        }
        if (s.endsWith("/api/v1/meta/version")) {
          return new Response(
            JSON.stringify({
              cliVersion: "0.2.5",
              minSupportedVersion: "0.1.0",
              releaseUrl: "https://skills.getmi.dev/releases",
            }),
            { status: 200 },
          )
        }
        return new Response("Not found", { status: 404 })
      },
    })

    expect(runCode).toBe(0)
    expect(uploadedPayload).not.toBeNull()
    expect(uploadedPayload!.mode).toBe("anonymous")
    expect(uploadedPayload!.turns).toBe(18)
    expect(out).toContain("v0.1.0 -> v0.2.5")
    expect(out).toContain("streak is at risk")

    const after = loadConfig(home)
    expect(after.autoSync?.lastRunAt).toBe("2026-12-27T15:00:00.000Z")
    expect(after.autoSync?.lastStatus).toBe("ok")
    expect(after.autoSync?.lastError).toBeUndefined()
    expect(after.autoUpdate?.latestVersion).toBe("0.2.5")
    expect(after.autoUpdate?.lastCheckedAt).toBe("2026-12-27T15:00:00.000Z")
    expect(after.notifications?.lastNotifiedAt?.updateAvailable).toBe("2026-12-27T15:00:00.000Z")

    // Error path records lastStatus="error" and lastError
    const errCode = await runAuto(["run"], {
      homeDir: home,
      cwd: home,
      currentVersion: "0.1.0",
      now: () => new Date("2026-12-27T16:00:00.000Z"),
      stats: makeStubStats({ turns: 18 }),
      inventory: makeStubInventory(),
      writeStdout: () => {},
      fetchFn: async (url) => {
        if (String(url).endsWith("/api/v1/ingest")) {
          return new Response("upstream unavailable", { status: 503 })
        }
        return new Response("Not found", { status: 404 })
      },
    })
    expect(errCode).toBe(1)
    const afterErr = loadConfig(home)
    expect(afterErr.autoSync?.lastStatus).toBe("error")
    expect(afterErr.autoSync?.lastError).toContain("HTTP 503")
  })

  test("root CLI dispatches auto, update, and notify --help cleanly", async () => {
    const origWrite = process.stdout.write.bind(process.stdout)
    let out = ""
    process.stdout.write = ((chunk: string | Uint8Array) => {
      out += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8")
      return true
    }) as typeof process.stdout.write
    try {
      expect(await runCli(["auto", "--help"])).toBe(0)
      expect(await runCli(["update", "--help"])).toBe(0)
      expect(await runCli(["notify", "--help"])).toBe(0)
      expect(out).toContain("skills auto")
      expect(out).toContain("skills update")
      expect(out).toContain("skills notify")
    } finally {
      process.stdout.write = origWrite
    }
  })
})
