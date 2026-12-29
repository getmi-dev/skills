// CLI RFC 8628 device-flow authentication (`skills login` / `skills logout` / `skills whoami`) powered by Better Auth.
import { spawn } from "node:child_process"
import { parseArgs } from "node:util"
import { loadAuth, loadConfig, resolveAuthToken, resolveServerUrl, saveAuth, saveConfig } from "./config"
import { createProgressTracker, shortServerLabel } from "./progress"

export const LOGIN_HELP = `skills login [options]

Sign in with GitHub via browser device flow to claim your /u/<handle> profile,
submit GitHub skill repos, and share stats.

Options:
      --server <url>   Target Skills server (also saves as default server)
      --no-open        Print the verification URL without opening a browser
  -h, --help           Show this help`

const CLI_CLIENT_ID = "skills-cli"
const DEVICE_GRANT_TYPE = "urn:ietf:params:oauth:grant-type:device_code"

function tryOpenBrowser(url: string): boolean {
  if (!process.stdout.isTTY || process.env.CI) return false
  const cmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open"
  const args = process.platform === "win32" ? ["/c", "start", "", url] : [url]
  try {
    const child = spawn(cmd, args, { stdio: "ignore", detached: true })
    child.unref()
    return true
  } catch {
    return false
  }
}

export interface LoginOptions {
  readonly homeDir?: string
  readonly fetchFn?: typeof fetch
  readonly sleepFn?: (ms: number) => Promise<void>
}

export async function runLogin(argv: string[], options: LoginOptions = {}): Promise<number> {
  let values: { server?: string; "no-open": boolean; help: boolean }
  try {
    const parsed = parseArgs({
      args: argv,
      allowPositionals: false,
      options: {
        server: { type: "string" },
        "no-open": { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    })
    values = parsed.values as typeof values
  } catch (error) {
    console.error(`skills login: ${error instanceof Error ? error.message : String(error)}`)
    console.error("Run `skills login --help` for usage.")
    return 2
  }

  if (values.help) {
    console.log(LOGIN_HELP)
    return 0
  }

  const cfg = loadConfig(options.homeDir)
  const server = resolveServerUrl(cfg, values.server)
  if (values.server) saveConfig({ ...cfg, server }, options.homeDir)
  const fetchFn = options.fetchFn ?? fetch
  const sleepFn = options.sleepFn ?? ((ms: number) => Bun.sleep(ms))

  let started: {
    device_code: string
    user_code: string
    verification_uri: string
    verification_uri_complete?: string
    expires_in: number
    interval?: number
  }

  const progress = createProgressTracker()
  const initStep = progress.start("Requesting device login code", shortServerLabel(server))
  try {
    const res = await fetchFn(`${server}/api/auth/device/code`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ client_id: CLI_CLIENT_ID }),
    })
    if (!res.ok) {
      const body = await res.text().catch(() => "")
      initStep.fail(`HTTP ${res.status}`)
      progress.finish()
      console.error(`skills login: server returned HTTP ${res.status}${body ? `: ${body.slice(0, 180)}` : ""}`)
      return 1
    }
    started = (await res.json()) as typeof started
    initStep.succeed(shortServerLabel(server), "Device code ready")
    progress.finish()
  } catch (error) {
    initStep.fail(error instanceof Error ? error.message : String(error))
    progress.finish()
    console.error(`skills login: could not reach ${server} (${error instanceof Error ? error.message : String(error)})`)
    return 1
  }

  const verificationUrl =
    started.verification_uri_complete ??
    `${started.verification_uri.startsWith("http") ? started.verification_uri : `${server}${started.verification_uri}`}?user_code=${encodeURIComponent(started.user_code)}`

  const opened = !values["no-open"] && tryOpenBrowser(verificationUrl)
  console.log(opened ? "Opened browser to approve CLI login:" : "Open this URL in your browser to approve CLI login:")
  console.log(`  ${verificationUrl}`)
  console.log(`\nOne-time code: ${started.user_code}`)

  const pollProgress = createProgressTracker()
  const waitStep = pollProgress.start("Waiting for browser approval", `code ${started.user_code}`)
  if (!pollProgress.enabled) {
    console.log("Waiting for approval...")
  }

  const deadline = Date.now() + (started.expires_in || 900) * 1000
  let intervalMs = Math.max(2000, (started.interval || 3) * 1000)
  let consecutiveErrors = 0

  while (Date.now() < deadline) {
    await sleepFn(intervalMs)
    try {
      const pollRes = await fetchFn(`${server}/api/auth/device/token`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({
          grant_type: DEVICE_GRANT_TYPE,
          device_code: started.device_code,
          client_id: CLI_CLIENT_ID,
        }),
      })
      if (pollRes.status >= 500) {
        consecutiveErrors++
        if (consecutiveErrors >= 5) {
          waitStep.fail(`HTTP ${pollRes.status}`)
          pollProgress.finish()
          console.error(`skills login: server returned HTTP ${pollRes.status} repeatedly while polling.`)
          return 1
        }
        continue
      }
      consecutiveErrors = 0

      let data: {
        access_token?: string
        error?: string
        error_description?: string
      }
      try {
        data = (await pollRes.json()) as typeof data
      } catch {
        waitStep.fail(`HTTP ${pollRes.status}`)
        pollProgress.finish()
        console.error(`skills login: unexpected non-JSON response (HTTP ${pollRes.status}) from ${server}.`)
        return 1
      }

      if (data.access_token) {
        waitStep.update({ label: "Fetching account profile", detail: shortServerLabel(server), immediate: true })
        let handle = "github-user"
        let displayName = handle
        try {
          const meRes = await fetchFn(`${server}/api/auth/me`, {
            headers: { authorization: `Bearer ${data.access_token}`, accept: "application/json" },
          })
          if (meRes.ok) {
            const me = (await meRes.json()) as { user?: { handle?: string; displayName?: string } | null }
            if (me.user?.handle) {
              handle = me.user.handle
              displayName = me.user.displayName || handle
            }
          }
        } catch {}

        saveAuth({ handle, accessToken: data.access_token }, options.homeDir)
        waitStep.succeed(`@${handle}`, "Approved CLI login")
        pollProgress.finish({ blankLine: false })
        console.log(`Signed in as @${handle} (${displayName}). Credentials saved to ~/.config/mi-skills/auth.json (0600).`)
        return 0
      }

      if (data.error === "authorization_pending") continue
      if (data.error === "slow_down") {
        intervalMs += 2000
        continue
      }
      if (data.error === "access_denied") {
        waitStep.fail("denied")
        pollProgress.finish()
        console.error("skills login: authorization was denied.")
        return 1
      }
      if (data.error === "expired_token") {
        waitStep.fail("expired")
        pollProgress.finish()
        console.error("skills login: device code expired. Please run `skills login` again.")
        return 1
      }
      if (data.error) {
        waitStep.fail(data.error_description || data.error)
        pollProgress.finish()
        console.error(`skills login: ${data.error_description || data.error}`)
        return 1
      }
    } catch (error) {
      consecutiveErrors++
      if (consecutiveErrors >= 5) {
        waitStep.fail(error instanceof Error ? error.message : String(error))
        pollProgress.finish()
        console.error(`skills login: lost connection to ${server} (${error instanceof Error ? error.message : String(error)})`)
        return 1
      }
    }
  }

  waitStep.fail("timed out")
  pollProgress.finish()
  console.error("skills login: timed out waiting for approval.")
  return 1
}

export function runLogout(homeDir?: string): number {
  saveAuth({}, homeDir)
  console.log("Signed out. Cleared ~/.config/mi-skills/auth.json.")
  return 0
}

export async function runWhoami(
  argv: string[],
  options: { readonly homeDir?: string; readonly fetchFn?: typeof fetch } = {},
): Promise<number> {
  let values: { server?: string; format: string; help: boolean }
  try {
    const parsed = parseArgs({
      args: argv,
      allowPositionals: false,
      options: {
        server: { type: "string" },
        format: { type: "string", default: "text" },
        help: { type: "boolean", short: "h", default: false },
      },
    })
    values = parsed.values as typeof values
  } catch (error) {
    console.error(`skills whoami: ${error instanceof Error ? error.message : String(error)}`)
    return 2
  }
  if (values.help) {
    console.log("skills whoami [--server <url>] [--format text|json]\n\nVerify current CLI credentials against the Skills server.")
    return 0
  }
  const cfg = loadConfig(options.homeDir)
  const auth = loadAuth(options.homeDir)
  const token = resolveAuthToken(options.homeDir)
  const server = resolveServerUrl(cfg, values.server)
  const fetchFn = options.fetchFn ?? fetch

  if (!token) {
    if (values.format === "json") {
      process.stdout.write(`${JSON.stringify({ authenticated: false, server }, null, 2)}\n`)
    } else {
      console.log(`Not signed in (server: ${server}). Run \`skills login\` to authenticate.`)
    }
    return 1
  }

  const progress = createProgressTracker({ enabled: values.format === "text" })
  const step = progress.start("Verifying credentials", shortServerLabel(server))
  try {
    const res = await fetchFn(`${server}/api/auth/me`, {
      headers: { authorization: `Bearer ${token}`, accept: "application/json" },
    })
    const data = (await res.json()) as {
      authenticated?: boolean
      authMethod?: string
      scopes?: string[]
      user?: { handle: string; displayName?: string; githubUrl?: string } | null
      error?: string
    }
    if (!res.ok || !data.authenticated || !data.user) {
      step.fail(data.error || `HTTP ${res.status}`)
      progress.finish()
      if (values.format === "json") {
        process.stdout.write(`${JSON.stringify({ authenticated: false, server, error: data.error || `HTTP ${res.status}` }, null, 2)}\n`)
      } else {
        console.error(`skills whoami: saved credentials rejected by ${server} (${data.error || `HTTP ${res.status}`}). Run \`skills login\`.`)
      }
      return 1
    }
    step.succeed(`@${data.user.handle}`, "Verified credentials")
    progress.finish()
    if (values.format === "json") {
      process.stdout.write(`${JSON.stringify({ server, ...data }, null, 2)}\n`)
      return 0
    }
    const source = auth.accessToken ? "cli login" : "MI_SKILLS_API_KEY"
    console.log(`@${data.user.handle}${data.user.displayName ? ` (${data.user.displayName})` : ""}`)
    console.log(`  Server: ${server}`)
    console.log(`  Auth:   ${data.authMethod ?? source}${data.scopes?.length ? ` [${data.scopes.join(", ")}]` : ""}`)
    if (data.user.githubUrl) console.log(`  GitHub: ${data.user.githubUrl}`)
    return 0
  } catch (error) {
    step.fail(error instanceof Error ? error.message : String(error))
    progress.finish()
    console.error(`skills whoami: could not reach ${server} (${error instanceof Error ? error.message : String(error)})`)
    return 1
  }
}
