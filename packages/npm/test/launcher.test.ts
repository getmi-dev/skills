import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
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

  test("runs main() when invoked through an npx/bunx-style symlink", () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "mi-skills-symlink-"))
    try {
      const fakeBin = path.join(tmp, "fake-skills")
      writeFileSync(fakeBin, "#!/bin/sh\necho \"FAKE_SKILLS:$*\"\n")
      chmodSync(fakeBin, 0o755)

      const symlinkPath = path.join(tmp, "skills")
      symlinkSync(path.resolve(import.meta.dir, "../bin/skills.mjs"), symlinkPath)

      const res = spawnSync("node", [symlinkPath, "--version"], {
        env: { ...process.env, MI_SKILLS_BIN: fakeBin },
        encoding: "utf8",
      })
      expect(res.status).toBe(0)
      expect(res.stdout.trim()).toBe("FAKE_SKILLS:--version")
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
