#!/usr/bin/env node
// Zero-dependency cross-runtime launcher for `@getmi/skills` (`npx`, `bunx`, `pnpm dlx`, `yarn dlx`).
// Downloads, SHA-256 verifies, and caches the matching prebuilt binary from GitHub Releases, then execs it.
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const REPO = process.env.MI_SKILLS_REPO || "getmi-dev/skills"

export function resolveTarget(platform = process.platform, arch = process.arch) {
  let osPart
  if (platform === "darwin") osPart = "darwin"
  else if (platform === "linux") osPart = "linux"
  else return null

  let archPart
  if (arch === "arm64") archPart = "arm64"
  else if (arch === "x64") archPart = "x64"
  else return null

  return `${osPart}-${archPart}`
}

export function resolveCacheDir(env = process.env, homedir = os.homedir()) {
  if (env.MI_SKILLS_CACHE_DIR) return env.MI_SKILLS_CACHE_DIR
  if (env.XDG_CACHE_HOME) return path.join(env.XDG_CACHE_HOME, "mi-skills")
  return path.join(homedir, ".cache", "mi-skills")
}

export function parseExpectedSha256(sumsText, archiveName) {
  for (const rawLine of sumsText.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    const match = /^([a-f0-9]{64})\s+\*?(.+)$/i.exec(line)
    if (!match) continue
    const [, hash, filename] = match
    if (filename.trim() === archiveName) return hash.toLowerCase()
  }
  return null
}

export function sha256Buffer(buf) {
  return createHash("sha256").update(buf).digest("hex").toLowerCase()
}

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B"
  if (bytes < 1024) return `${Math.round(bytes)} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

export function formatDownloadProgressLine(label, receivedBytes, totalBytes, elapsedMs, options = {}) {
  const spinnerFrames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"]
  const frame = spinnerFrames[(options.frame ?? 0) % spinnerFrames.length]
  const color = Boolean(options.color)
  const accent = color ? "\x1b[38;2;92;158;255m" : ""
  const dim = color ? "\x1b[2m" : ""
  const reset = color ? "\x1b[0m" : ""
  const elapsed = elapsedMs >= 200 ? ` ${dim}${(elapsedMs / 1000).toFixed(1)}s${reset}` : ""

  if (totalBytes > 0) {
    const width = options.width ?? 12
    const ratio = Math.max(0, Math.min(1, receivedBytes / totalBytes))
    const filled = Math.round(ratio * width)
    const empty = Math.max(0, width - filled)
    const pct = Math.round(ratio * 100)
    const filledStr = "━".repeat(filled)
    const emptyStr = empty > 0 ? (filled > 0 && filled < width ? `╺${"─".repeat(empty - 1)}` : "─".repeat(empty)) : ""
    const bar = color
      ? `${filledStr ? `${accent}${filledStr}${reset}` : ""}${emptyStr ? `${dim}${emptyStr}${reset}` : ""}`
      : `[${"=".repeat(filled)}${"-".repeat(empty)}]`
    return `${accent}${frame}${reset} ${label} ${bar} ${dim}${pct}% (${formatBytes(receivedBytes)} / ${formatBytes(totalBytes)})${reset}${elapsed}`
  }

  return `${accent}${frame}${reset} ${label} ${dim}${formatBytes(receivedBytes)}${reset}${elapsed}`
}

async function readResponseWithProgress(res, label, stream = process.stderr, env = process.env) {
  const interactive = Boolean(stream.isTTY) && env.TERM !== "dumb" && env.MI_SKILLS_NO_PROGRESS !== "1"
  const color = interactive && !(env.NO_COLOR !== undefined && env.NO_COLOR !== "") && env.FORCE_COLOR !== "0"
  const totalBytes = Number(res.headers.get("content-length") || 0)

  if (!interactive || !res.body || typeof res.body.getReader !== "function") {
    return Buffer.from(await res.arrayBuffer())
  }

  const reader = res.body.getReader()
  const chunks = []
  let receivedBytes = 0
  let frame = 0
  const startedAt = Date.now()
  let lastDraw = 0

  const draw = (force = false) => {
    const now = Date.now()
    if (!force && now - lastDraw < 80) return
    lastDraw = now
    const line = formatDownloadProgressLine(label, receivedBytes, totalBytes, now - startedAt, { frame: frame++, color })
    stream.write(`\r\x1b[2K${line}`)
  }

  stream.write("\x1b[?25l")
  draw(true)
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (value) {
        chunks.push(value)
        receivedBytes += value.byteLength
        draw(false)
      }
    }
    const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1)
    const green = color ? "\x1b[32m" : ""
    const dim = color ? "\x1b[2m" : ""
    const reset = color ? "\x1b[0m" : ""
    stream.write(`\r\x1b[2K${green}✓${reset} Downloaded ${label} ${dim}· ${formatBytes(receivedBytes)}  ${elapsed}s${reset}\n`)
    return Buffer.concat(chunks)
  } finally {
    stream.write("\x1b[?25h")
  }
}

function readPackageVersion() {
  const pkgPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../package.json")
  const raw = JSON.parse(readFileSync(pkgPath, "utf8"))
  return String(raw.binaryVersion || raw.version || "0.1.0")
}

async function fetchLatestReleaseVersion(fetchFn = fetch) {
  try {
    const res = await fetchFn(`https://api.github.com/repos/${REPO}/releases/latest`, {
      headers: {
        accept: "application/vnd.github+json",
        "user-agent": "getmi-skills-npm-launcher/1.0",
      },
    })
    if (!res.ok) return null
    const data = await res.json()
    if (typeof data?.tag_name === "string" && data.tag_name.trim()) {
      return data.tag_name.trim().replace(/^v/, "")
    }
  } catch {}
  return null
}

async function ensureBinary(version, target, fetchFn = fetch) {
  if (process.env.MI_SKILLS_BIN && existsSync(process.env.MI_SKILLS_BIN)) {
    return process.env.MI_SKILLS_BIN
  }

  const cacheRoot = path.join(resolveCacheDir(), "bin")
  const cachedBin = path.join(cacheRoot, `v${version}-${target}`, "skills")
  if (existsSync(cachedBin)) {
    return cachedBin
  }

  let effectiveVersion = version
  let archiveName = `skills-${effectiveVersion}-${target}.tar.gz`
  let baseUrl = `https://github.com/${REPO}/releases/download/v${effectiveVersion}`
  const interactive = Boolean(process.stderr.isTTY) && process.env.TERM !== "dumb" && process.env.MI_SKILLS_NO_PROGRESS !== "1"
  const useColor = interactive && !(process.env.NO_COLOR !== undefined && process.env.NO_COLOR !== "") && process.env.FORCE_COLOR !== "0"

  if (!interactive) {
    process.stderr.write(`Downloading @getmi/skills v${effectiveVersion} (${target})...\n`)
  } else {
    const accent = useColor ? "\x1b[38;2;92;158;255m" : ""
    const reset = useColor ? "\x1b[0m" : ""
    process.stderr.write(`\r\x1b[2K${accent}⠋${reset} Connecting to download @getmi/skills v${effectiveVersion} (${target})...`)
  }
  let archiveRes = await fetchFn(`${baseUrl}/${archiveName}`, { redirect: "follow" })

  if (archiveRes.status === 404) {
    const latest = await fetchLatestReleaseVersion(fetchFn)
    if (latest && latest !== effectiveVersion) {
      effectiveVersion = latest
      archiveName = `skills-${effectiveVersion}-${target}.tar.gz`
      baseUrl = `https://github.com/${REPO}/releases/download/v${effectiveVersion}`
      const latestCached = path.join(cacheRoot, `v${effectiveVersion}-${target}`, "skills")
      if (existsSync(latestCached)) {
        if (interactive) process.stderr.write("\r\x1b[2K")
        return latestCached
      }
      archiveRes = await fetchFn(`${baseUrl}/${archiveName}`, { redirect: "follow" })
    }
  }

  if (!archiveRes.ok) {
    if (interactive) process.stderr.write("\r\x1b[2K")
    throw new Error(
      `Failed to download ${baseUrl}/${archiveName} (HTTP ${archiveRes.status}). Install via: brew install getmi-dev/tap/skills`,
    )
  }

  const label = `@getmi/skills v${effectiveVersion} (${target})`
  const archiveBytes = await readResponseWithProgress(archiveRes, label)

  const extractStart = Date.now()
  if (interactive) {
    const accent = useColor ? "\x1b[38;2;92;158;255m" : ""
    const reset = useColor ? "\x1b[0m" : ""
    process.stderr.write(`\r\x1b[2K${accent}⠋${reset} Verifying SHA-256 & extracting ${label}...`)
  }

  // Verify SHA-256 against SHA256SUMS.txt when published with the release
  try {
    const sumsRes = await fetchFn(`${baseUrl}/SHA256SUMS.txt`, { redirect: "follow" })
    if (sumsRes.ok) {
      const sumsText = await sumsRes.text()
      const expected = parseExpectedSha256(sumsText, archiveName)
      if (expected) {
        const actual = sha256Buffer(archiveBytes)
        if (actual !== expected) {
          if (interactive) process.stderr.write("\r\x1b[2K")
          throw new Error(`SHA-256 mismatch for ${archiveName} (expected ${expected}, got ${actual})`)
        }
      }
    }
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("SHA-256 mismatch")) throw err
  }

  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "mi-skills-npm-"))
  try {
    const archivePath = path.join(tmpDir, archiveName)
    writeFileSync(archivePath, archiveBytes)

    const tar = spawnSync("tar", ["-xzf", archivePath, "-C", tmpDir], { stdio: "pipe" })
    if (tar.status !== 0) {
      if (interactive) process.stderr.write("\r\x1b[2K")
      throw new Error(`Failed to extract ${archiveName}: ${tar.stderr?.toString() || "tar error"}`)
    }

    const extractedBin = path.join(tmpDir, `skills-${effectiveVersion}-${target}`, "skills")
    if (!existsSync(extractedBin)) {
      if (interactive) process.stderr.write("\r\x1b[2K")
      throw new Error(`Extracted archive did not contain expected binary at ${extractedBin}`)
    }
    chmodSync(extractedBin, 0o755)

    const finalDir = path.join(cacheRoot, `v${effectiveVersion}-${target}`)
    mkdirSync(finalDir, { recursive: true })
    const finalBin = path.join(finalDir, "skills")
    try {
      renameSync(extractedBin, finalBin)
    } catch {
      // Cross-device rename fallback
      writeFileSync(finalBin, readFileSync(extractedBin))
      chmodSync(finalBin, 0o755)
    }
    if (interactive) {
      const green = useColor ? "\x1b[32m" : ""
      const dim = useColor ? "\x1b[2m" : ""
      const reset = useColor ? "\x1b[0m" : ""
      const elapsed = ((Date.now() - extractStart) / 1000).toFixed(1)
      process.stderr.write(`\r\x1b[2K${green}✓${reset} Verified & cached ${label}  ${dim}${elapsed}s${reset}\n`)
    }
    return finalBin
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
}

async function main() {
  const target = resolveTarget()
  if (!target) {
    process.stderr.write(
      `Unsupported platform/arch: ${process.platform}-${process.arch} (macOS & Linux arm64/x64 are supported).\n`,
    )
    process.exit(1)
  }

  const version = readPackageVersion()
  let binPath
  try {
    binPath = await ensureBinary(version, target)
  } catch (err) {
    process.stderr.write(`@getmi/skills: ${err instanceof Error ? err.message : String(err)}\n`)
    process.exit(1)
  }

  const res = spawnSync(binPath, process.argv.slice(2), { stdio: "inherit" })
  if (res.error) {
    process.stderr.write(`@getmi/skills: ${res.error.message}\n`)
    process.exit(1)
  }
  process.exit(res.status ?? 0)
}

function isExecutedDirectly() {
  if (!process.argv[1]) return false
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])
  } catch {
    return import.meta.url === `file://${process.argv[1]}`
  }
}

if (isExecutedDirectly()) {
  main()
}
