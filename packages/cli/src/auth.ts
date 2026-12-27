// CLI device-flow authentication (`mi-share login` / `mi-share logout`).
import { parseArgs } from "node:util"
import { loadConfig, saveAuth, saveConfig } from "./config"

export const LOGIN_HELP = `mi-share login [options]

Sign in with GitHub via browser device flow to claim your /u/<handle> profile,
submit GitHub skill repos, and share attributed stats.

Options:
      --server <url>   Target mi-share server (default: configured server)
  -h, --help           Show this help`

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
    deviceCode: string
    userCode: string
    verificationUri: string
    expiresInSeconds: number
    intervalSeconds: number
  }

  try {
    const res = await fetch(`${server}/api/auth/device/start`, {
      method: "POST",
      headers: { "content-type": "application/json" },
    })
    if (!res.ok) {
      console.error(`mi-share login: server returned ${res.status}`)
      return 1
    }
    started = (await res.json()) as typeof started
  } catch (error) {
    console.error(`mi-share login: could not reach ${server} (${error instanceof Error ? error.message : String(error)})`)
    return 1
  }

  console.log("Open this URL in your browser to approve CLI login:")
  console.log(`  ${started.verificationUri}`)
  console.log(`\nOne-time code: ${started.userCode}`)
  console.log("Waiting for approval...")

  const deadline = Date.now() + started.expiresInSeconds * 1000
  const intervalMs = Math.max(1500, (started.intervalSeconds || 3) * 1000)

  while (Date.now() < deadline) {
    await Bun.sleep(intervalMs)
    try {
      const pollRes = await fetch(`${server}/api/auth/device/poll`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ deviceCode: started.deviceCode }),
      })
      if (!pollRes.ok) continue
      const data = (await pollRes.json()) as
        | { status: "pending" }
        | { status: "expired" }
        | { status: "approved"; accessToken: string; handle: string; displayName: string }

      if (data.status === "expired") {
        console.error("mi-share login: device code expired. Please run `mi-share login` again.")
        return 1
      }
      if (data.status === "approved") {
        saveAuth({ handle: data.handle, accessToken: data.accessToken })
        console.log(`Signed in as @${data.handle} (${data.displayName}). Credentials saved to ~/.config/mi-share/auth.json (0600).`)
        return 0
      }
    } catch {}
  }

  console.error("mi-share login: timed out waiting for approval.")
  return 1
}

export function runLogout(): number {
  saveAuth({})
  console.log("Signed out. Cleared ~/.config/mi-share/auth.json.")
  return 0
}
