// Auto-detects already-installed harness CLIs (claude, codex, opencode, pi, copilot, cursor-agent, agy, mi)
// so `mi-share improve --ai` and `--agent` work standalone without requiring API keys or mi-code.
import { spawn, spawnSync } from "node:child_process"

export interface DetectedHarnessCli {
  readonly id: string
  readonly name: string
  readonly binary: string
  readonly binaryPath: string
  readonly supportsOneShot: boolean
  readonly supportsInteractive: boolean
}

const HARNESS_SPECS: ReadonlyArray<{
  readonly id: string
  readonly name: string
  readonly binary: string
  readonly supportsOneShot: boolean
  readonly supportsInteractive: boolean
}> = [
  { id: "claude", name: "Claude Code", binary: "claude", supportsOneShot: true, supportsInteractive: true },
  { id: "codex", name: "Codex CLI", binary: "codex", supportsOneShot: true, supportsInteractive: true },
  { id: "opencode", name: "OpenCode", binary: "opencode", supportsOneShot: true, supportsInteractive: true },
  { id: "pi", name: "Pi", binary: "pi", supportsOneShot: true, supportsInteractive: true },
  { id: "copilot", name: "GitHub Copilot CLI", binary: "copilot", supportsOneShot: true, supportsInteractive: true },
  { id: "cursor", name: "Cursor Agent", binary: "cursor-agent", supportsOneShot: true, supportsInteractive: true },
  { id: "antigravity", name: "Antigravity", binary: "agy", supportsOneShot: false, supportsInteractive: true },
  { id: "mi", name: "Mi", binary: "mi", supportsOneShot: false, supportsInteractive: true },
]

export function detectInstalledHarnesses(): DetectedHarnessCli[] {
  const found: DetectedHarnessCli[] = []
  for (const spec of HARNESS_SPECS) {
    const resolved = Bun.which(spec.binary)
    if (resolved) {
      found.push({
        id: spec.id,
        name: spec.name,
        binary: spec.binary,
        binaryPath: resolved,
        supportsOneShot: spec.supportsOneShot,
        supportsInteractive: spec.supportsInteractive,
      })
    }
  }
  return found
}

export function parseHarnessSpec(raw?: string): { readonly harness?: string; readonly model?: string } {
  if (!raw?.trim()) return {}
  const trimmed = raw.trim()
  const idx = trimmed.indexOf("/")
  if (idx < 0) return { harness: trimmed.toLowerCase() }
  return {
    harness: trimmed.slice(0, idx).trim().toLowerCase(),
    model: trimmed.slice(idx + 1).trim() || undefined,
  }
}

export interface OneShotResult {
  readonly reply: string
  readonly harness: string
  readonly model?: string
}

/**
 * Runs a read-only one-shot synthesis prompt through an already-installed harness CLI.
 * Zero extra API keys required—reuses the user's existing harness authentication.
 */
export async function runOneShotSynthesis(input: {
  readonly prompt: string
  readonly cwd: string
  readonly harnessSpec?: string
  readonly signal?: AbortSignal
}): Promise<OneShotResult> {
  const { harness: requested, model } = parseHarnessSpec(input.harnessSpec)
  const installed = detectInstalledHarnesses().filter((h) => h.supportsOneShot)
  if (installed.length === 0) {
    throw new Error(
      "No supported one-shot harness CLI found on PATH (checked: claude, codex, opencode, pi, copilot, cursor-agent).",
    )
  }

  const chosen = requested
    ? installed.find((h) => h.id === requested || h.binary === requested)
    : installed[0]
  if (!chosen) {
    throw new Error(
      `Harness "${requested}" is not installed or does not support --ai one-shot synthesis (available: ${installed.map((h) => h.id).join(", ")}).`,
    )
  }

  const { args, stdin } = buildOneShotInvocation(chosen.id, input.prompt, model)
  const reply = await execWithStdin(chosen.binaryPath, args, {
    cwd: input.cwd,
    stdin,
    signal: input.signal,
  })

  return {
    reply,
    harness: chosen.id,
    ...(model ? { model } : {}),
  }
}

function buildOneShotInvocation(
  harnessId: string,
  prompt: string,
  model?: string,
): { readonly args: string[]; readonly stdin?: string } {
  switch (harnessId) {
    case "claude":
      return {
        args: [
          "-p",
          "--output-format",
          "text",
          ...(model ? ["--model", model] : []),
        ],
        stdin: prompt,
      }
    case "codex":
      return {
        args: [
          "exec",
          "--sandbox",
          "read-only",
          ...(model ? ["-m", model] : []),
          "-",
        ],
        stdin: prompt,
      }
    case "opencode":
      return {
        args: [
          "run",
          ...(model ? ["-m", model] : []),
          prompt,
        ],
      }
    case "pi":
      return {
        args: [
          "-p",
          ...(model ? ["--model", model] : []),
          prompt,
        ],
      }
    case "copilot":
      return {
        args: [
          "-p",
          prompt,
          ...(model ? ["--model", model] : []),
        ],
      }
    case "cursor":
      return {
        args: [
          "-p",
          prompt,
          ...(model ? ["--model", model] : []),
        ],
      }
    default:
      throw new Error(`Unsupported one-shot harness: ${harnessId}`)
  }
}

function execWithStdin(
  binary: string,
  args: ReadonlyArray<string>,
  options: { readonly cwd: string; readonly stdin?: string; readonly signal?: AbortSignal },
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, {
      cwd: options.cwd,
      stdio: ["pipe", "pipe", "pipe"],
      env: process.env,
    })

    let stdout = ""
    let stderr = ""
    child.stdout.setEncoding("utf8")
    child.stderr.setEncoding("utf8")
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk
    })
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk
    })

    const onAbort = () => {
      child.kill("SIGTERM")
      reject(new Error("Synthesis cancelled"))
    }
    if (options.signal) {
      if (options.signal.aborted) return onAbort()
      options.signal.addEventListener("abort", onAbort, { once: true })
    }

    child.on("error", (err) => {
      options.signal?.removeEventListener("abort", onAbort)
      reject(err)
    })

    child.on("close", (code) => {
      options.signal?.removeEventListener("abort", onAbort)
      if (code !== 0) {
        reject(new Error(stderr.trim() || `${binary} exited with status ${code}`))
      } else {
        resolve(stdout.trim())
      }
    })

    if (options.stdin !== undefined) {
      child.stdin.write(options.stdin)
    }
    child.stdin.end()
  })
}

/**
 * Launches an interactive investigation session in an installed harness CLI with the mined dossier prompt.
 */
export function launchInteractiveAgent(input: {
  readonly prompt: string
  readonly cwd: string
  readonly harnessSpec?: string
}): { readonly exitCode: number; readonly harness: string } {
  const { harness: requested, model } = parseHarnessSpec(input.harnessSpec)
  const installed = detectInstalledHarnesses().filter((h) => h.supportsInteractive)
  if (installed.length === 0) {
    throw new Error("No interactive harness CLI found on PATH.")
  }

  // Prefer `claude` / `codex` / `opencode` / `pi` / `mi` cleanly
  const chosen = requested
    ? installed.find((h) => h.id === requested || h.binary === requested)
    : installed[0]
  if (!chosen) {
    throw new Error(`Harness "${requested}" not found on PATH (available: ${installed.map((h) => h.id).join(", ")}).`)
  }

  let args: string[]
  switch (chosen.id) {
    case "claude":
      args = [...(model ? ["--model", model] : []), input.prompt]
      break
    case "codex":
      args = [...(model ? ["-m", model] : []), input.prompt]
      break
    case "opencode":
      args = [...(model ? ["-m", model] : []), "--prompt", input.prompt]
      break
    case "pi":
      args = [...(model ? ["--model", model] : []), input.prompt]
      break
    case "copilot":
      args = ["-i", input.prompt, ...(model ? ["--model", model] : [])]
      break
    case "cursor":
      args = [...(model ? ["--model", model] : []), input.prompt]
      break
    default:
      args = [input.prompt]
      break
  }

  const res = spawnSync(chosen.binaryPath, args, {
    cwd: input.cwd,
    stdio: "inherit",
    env: process.env,
  })
  return { exitCode: res.status ?? 0, harness: chosen.id }
}
