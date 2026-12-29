import { describe, expect, test } from "bun:test"
import {
  computeLineDiff,
  findSimilarDocs,
  isoWeekFromDate,
  isValidDeviceId,
  isValidMachineLabel,
  sanitizeCommandPrefix,
  scanCatalogContent,
  scanIngestPayload,
} from "../src/index"

describe("@mi-share/shared", () => {
  test("scanIngestPayload accepts clean aggregate payload including numeric time.prompts", () => {
    const res = scanIngestPayload({
      schemaVersion: 1,
      week: "2026-W52",
      contributorHash: "abc123def456",
      mode: "anonymous",
      time: { prompts: 12, promptWaitMs: 4200 },
      friction: { denied: [], failedCommands: [{ key: "bun test", count: 3, sessions: 2 }] },
    })
    expect(res.ok).toBe(true)
    expect(res.findings).toHaveLength(0)
  })

  test("scanIngestPayload rejects prompts, home paths, emails, and secrets", () => {
    const res = scanIngestPayload({
      prompt: "do not upload me",
      note: "Contact alice@example.com about /home/alice/secret-repo",
      token: "ghp_1234567890abcdefghij1234567890abcd",
    })
    expect(res.ok).toBe(false)
    const codes = res.findings.map((f) => f.code)
    expect(codes).toContain("forbidden_field")
    expect(codes).toContain("pii_email")
    expect(codes).toContain("pii_home_path")
    expect(codes).toContain("github_token")
  })

  test("scanCatalogContent blocks API keys and PEM keys", () => {
    const res = scanCatalogContent({
      content: "Use key sk-ant-api03-1234567890abcdefghijklmnop in header",
    })
    expect(res.ok).toBe(false)
    expect(res.findings[0]?.code).toBe("openai_key")
  })

  test("computeLineDiff produces accurate add/remove/context lines", () => {
    const diff = computeLineDiff("line1\nline2\nline3", "line1\nline2-edited\nline3\nline4")
    expect(diff.some((d) => d.type === "remove" && d.text === "line2")).toBe(true)
    expect(diff.some((d) => d.type === "add" && d.text === "line2-edited")).toBe(true)
    expect(diff.some((d) => d.type === "add" && d.text === "line4")).toBe(true)
  })

  test("findSimilarDocs detects overlapping skills by domain tokens", () => {
    const docs = [
      {
        id: "a",
        slug: "python-pytest",
        name: "python-pytest",
        description: "Write Python unit tests with pytest fixtures and coverage",
        content: "Use pytest fixtures, parametrize, pytest-mock, and pytest-cov for Python test suites.",
      },
      {
        id: "b",
        slug: "pytest-testing",
        name: "pytest-testing",
        description: "Pytest best practices for Python fixtures and mocking",
        content: "Prefer pytest fixtures, parametrize, and pytest-mock when testing Python modules.",
      },
      {
        id: "c",
        slug: "docker-deploy",
        name: "docker-deploy",
        description: "Build and push Docker containers to NAS",
        content: "Use docker compose up -d and verify container healthchecks.",
      },
    ]
    const matches = findSimilarDocs(docs[0]!, docs, { minScore: 0.2 })
    expect(matches.map((m) => m.id)).toEqual(["b"])
    expect(matches[0]!.sharedTokens).toContain("pytest")
  })

  test("sanitizeCommandPrefix strips paths, args, env vars, and wrappers", () => {
    expect(sanitizeCommandPrefix("API_KEY=secret sudo git push origin main")).toBe("git push")
    expect(sanitizeCommandPrefix("cd /tmp/repo && bun test packages/core/test/foo.test.ts")).toBe("bun test")
    expect(sanitizeCommandPrefix("./scripts/deploy.sh --prod")).toBe("script")
  })

  test("isoWeekFromDate formats UTC ISO week", () => {
    expect(isoWeekFromDate(new Date("2026-12-27T12:00:00Z"))).toBe("2026-W52")
  })

  test("validates deviceId and machineLabel and rejects unsafe values in scanIngestPayload", () => {
    expect(isValidDeviceId("a1b2c3d4e5f60718")).toBe(true)
    expect(isValidDeviceId("deadbeef")).toBe(true)
    expect(isValidDeviceId("00:11:22:33:44:55")).toBe(false)
    expect(isValidDeviceId("work-laptop.local")).toBe(false)
    expect(isValidDeviceId("/home/alice")).toBe(false)

    expect(isValidMachineLabel("work-laptop")).toBe(true)
    expect(isValidMachineLabel("linux-desktop")).toBe(true)
    expect(isValidMachineLabel("MacBook Pro 2")).toBe(true)
    expect(isValidMachineLabel("00-11-22-33-44-55")).toBe(false)
    expect(isValidMachineLabel("/Users/alice/dev")).toBe(false)
    expect(isValidMachineLabel("alice@example.com")).toBe(false)
    expect(isValidMachineLabel("a".repeat(33))).toBe(false)
    expect(isValidMachineLabel("-leading-dash")).toBe(false)
    expect(isValidMachineLabel("AKIA1234567890123456")).toBe(false)

    const validScan = scanIngestPayload({
      schemaVersion: 1,
      week: "2026-W52",
      contributorHash: "abc123def456",
      deviceId: "a1b2c3d4e5f60718",
      machineLabel: "linux-desktop",
      mode: "attributed",
      skills: [{ slug: "pytest", kind: "skill", contentHash: "a".repeat(64), invocations: 1, sessions: 1, harnesses: ["codex"] }],
    })
    expect(validScan.ok).toBe(true)
    expect(validScan.findings).toHaveLength(0)

    const invalidScan = scanIngestPayload({
      schemaVersion: 1,
      week: "2026-W52",
      contributorHash: "abc123def456",
      deviceId: "alice@example.com",
      machineLabel: "/home/alice/work",
      mode: "attributed",
      skills: [{ slug: "pytest", kind: "skill", contentHash: "not-a-sha256", invocations: 1, sessions: 1, harnesses: ["codex"] }],
    })
    expect(invalidScan.ok).toBe(false)
    const codes = invalidScan.findings.map((f) => f.code)
    expect(codes).toContain("invalid_device_id")
    expect(codes).toContain("invalid_machine_label")
    expect(codes).toContain("invalid_skill_content_hash")
    expect(codes).toContain("pii_email")
    expect(codes).toContain("pii_home_path")
  })
})
