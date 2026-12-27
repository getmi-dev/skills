// CLI RFC 8628 device-flow authentication (`skills login` / `skills logout`) powered by Better Auth.
import { parseArgs } from "node:util"
import { loadConfig, saveAuth, saveConfig } from "./config"

export const LOGIN_HELP = `skills login [options]

Sign in with GitHub via browser device flow to claim your /u/<handle> profile,
submit GitHub skill repos, and share stats.

Options:
      --server <url>   Target Mi Skills server (default: configured server)
  -h, --help           Show this help`

const CLI_CLIENT_ID = "skills-cli"
const DEVICE_GRANT_TYPE = "urn:ietf:params:oauth:grant-type:device_code"

export async function runLogin(argv: string[]): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    allowPositionals: false,
    options: {
      server: { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
  })

  if (values.help) {
    console.log(LOGIN_HELP)
    return 0
  }

  const cfg = loadConfig()
  const server = (values.server ?? cfg.server).replace(/\/$/, "")
  if (values.server) saveConfig({ ...cfg, server })

  let started: {
    device_code: string
    user_code: string
    verification_uri: string
    verification_uri_complete?: string
    expires_in: number
    interval?: number
  }

  try {
    const res = await fetch(`${server}/api/auth/device/code`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_id: CLI_CLIENT_ID }),
    })
    if (!res.ok) {
      console.error(`skills login: server returned ${res.status}`)
      return 1
    }
    started = (await res.json()) as typeof started
  } catch (error) {
    console.error(`skills login: could not reach ${server} (${error instanceof Error ? error.message : String(error)})`)
    return 1
  }

  const verificationUrl =
    started.verification_uri_complete ??
    `${started.verification_uri.startsWith("http") ? started.verification_uri : `${server}${started.verification_uri}`}?user_code=${encodeURIComponent(started.user_code)}`

  console.log("Open this URL in your browser to approve CLI login:")
  console.log(`  ${verificationUrl}`)
  console.log(`\nOne-time code: ${started.user_code}`)
  console.log("Waiting for approval...")

  const deadline = Date.now() + (started.expires_in || 900) * 1000
  let intervalMs = Math.max(2000, (started.interval || 3) * 1000)

  while (Date.now() < deadline) {
    await Bun.sleep(intervalMs)
    try {
      const pollRes = await fetch(`${server}/api/auth/device/token`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          grant_type: DEVICE_GRANT_TYPE,
          device_code: started.device_code,
          client_id: CLI_CLIENT_ID,
        }),
      })
      const data = (await pollRes.json()) as {
        access_token?: string
        error?: string
        error_description?: string
      }

      if (data.access_token) {
        let handle = "github-user"
        let displayName = handle
        try {
          const meRes = await fetch(`${server}/api/auth/me`, {
            headers: { authorization: `Bearer ${data.access_token}` },
          })
          if (meRes.ok) {
            const me = (await meRes.json()) as { user?: { handle?: string; displayName?: string } | null }
            if (me.user?.handle) {
              handle = me.user.handle
              displayName = me.user.displayName || handle
            }
          }
        } catch {}

        saveAuth({ handle, accessToken: data.access_token })
        console.log(`Signed in as @${handle} (${displayName}). Credentials saved to ~/.config/mi-share/auth.json (0600).`)
        return 0
      }

      if (data.error === "authorization_pending") continue
      if (data.error === "slow_down") {
        intervalMs += 2000
        continue
      }
      if (data.error === "access_denied") {
        console.error("skills login: authorization was denied.")
        return 1
      }
      if (data.error === "expired_token") {
        console.error("skills login: device code expired. Please run `skills login` again.")
        return 1
      }
    } catch {}
  }

  console.error("skills login: timed out waiting for approval.")
  return 1
}

export function runLogout(): number {
  saveAuth({})
  console.log("Signed out. Cleared ~/.config/mi-share/auth.json.")
  return 0
}
