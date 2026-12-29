import { describe, expect, test } from "bun:test"
import { parseExpectedSha256, resolveCacheDir, resolveTarget, sha256Buffer } from "../bin/skills.mjs"

describe("@getmi/skills npm launcher helpers", () => {
  test("resolves supported macOS and Linux targets", () => {
    expect(resolveTarget("darwin", "arm64")).toBe("darwin-arm64")
    expect(resolveTarget("darwin", "x64")).toBe("darwin-x64")
    expect(resolveTarget("linux", "x64")).toBe("linux-x64")
    expect(resolveTarget("linux", "arm64")).toBe("linux-arm64")
    expect(resolveTarget("win32", "x64")).toBeNull()
  })

  test("resolves cache directory honoring env overrides", () => {
    expect(resolveCacheDir({ MI_SKILLS_CACHE_DIR: "/tmp/custom" }, "/home/dev")).toBe("/tmp/custom")
    expect(resolveCacheDir({ XDG_CACHE_HOME: "/home/dev/.xdg" }, "/home/dev")).toBe("/home/dev/.xdg/mi-skills")
    expect(resolveCacheDir({}, "/home/dev")).toBe("/home/dev/.cache/mi-skills")
  })

  test("parses SHA256SUMS.txt and verifies buffer hash", () => {
    const buf = Buffer.from("hello-mi-skills")
    const digest = sha256Buffer(buf)
    const sums = `${digest}  skills-0.1.0-linux-x64.tar.gz\n0000000000000000000000000000000000000000000000000000000000000000  other.tar.gz\n`
    expect(parseExpectedSha256(sums, "skills-0.1.0-linux-x64.tar.gz")).toBe(digest)
    expect(parseExpectedSha256(sums, "missing.tar.gz")).toBeNull()
  })
})
