#!/usr/bin/env bun
// Builds a standalone compiled `skills` CLI binary + tarball for release distribution.
// Usage: bun run scripts/build-cli.ts [--target linux-x64|linux-arm64|darwin-arm64|darwin-x64]
import { spawnSync } from "node:child_process"
import { chmodSync, mkdirSync, readFileSync, rmSync } from "node:fs"
import path from "node:path"
import { parseArgs } from "node:util"

const { values } = parseArgs({
  args: process.argv.slice(2),
  options: {
    target: { type: "string" },
  },
})

const root = path.resolve(import.meta.dir, "..")
const cliPkg = JSON.parse(readFileSync(path.join(root, "packages/cli/package.json"), "utf8")) as {
  version: string
}
const version = cliPkg.version

const detectedOs = process.platform === "darwin" ? "darwin" : "linux"
const detectedArch = process.arch === "arm64" ? "arm64" : "x64"
const target = values.target ?? `${detectedOs}-${detectedArch}`

const BUN_TARGETS: Record<string, string> = {
  "linux-x64": "bun-linux-x64",
  "linux-arm64": "bun-linux-arm64",
  "darwin-arm64": "bun-darwin-arm64",
  "darwin-x64": "bun-darwin-x64",
}

const bunTarget = BUN_TARGETS[target]
if (!bunTarget) {
  console.error(`Unsupported target: ${target}. Expected one of: ${Object.keys(BUN_TARGETS).join(", ")}`)
  process.exit(2)
}

const distDir = path.join(root, "dist")
const stageName = `skills-${version}-${target}`
const stageDir = path.join(distDir, stageName)
const binPath = path.join(stageDir, "skills")
const tarballPath = path.join(distDir, `${stageName}.tar.gz`)

rmSync(stageDir, { recursive: true, force: true })
mkdirSync(stageDir, { recursive: true })

const compileArgs = [
  "build",
  path.join(root, "packages/cli/src/main.ts"),
  "--compile",
  `--target=${bunTarget}`,
  "--outfile",
  binPath,
]

const res = spawnSync("bun", compileArgs, { cwd: root, stdio: "inherit" })
if (res.status !== 0) {
  process.exit(res.status ?? 1)
}
chmodSync(binPath, 0o755)

const tarRes = spawnSync("tar", ["-czf", tarballPath, "-C", distDir, stageName], { stdio: "inherit" })
if (tarRes.status !== 0) {
  process.exit(tarRes.status ?? 1)
}

console.log(`Built ${tarballPath}`)
