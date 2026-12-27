// Scoped Personal API Key management (`mi-share keys create|list|revoke`).
import { parseArgs } from "node:util"
import {
  API_KEY_SCOPES,
  isApiKeyScope,
  type ApiKeyScope,
  type ApiKeySummary,
  type CreateApiKeyResponse,
} from "@mi-share/shared"
import { loadAuth, loadConfig } from "./config"

export const KEYS_HELP = `mi-share keys <subcommand> [options]

Manage scoped personal API keys (\`mish_...\`) for Mi Skills custom app integrations.

Subcommands:
  create --name <name> [--scopes <csv>]   Create a new scoped API key (raw key shown once)
  list                                    List your personal API keys (never shows raw key or hash)
  revoke <id>                             Revoke an API key by ID

Options:
      --name <name>        Key label for \`create\` (1-64 characters)
      --scopes <list>      Comma-separated scopes (${API_KEY_SCOPES.join(",")})
      --server <url>       Override Mi Skills server URL
      --format <fmt>       text | json (default: text)
  -h, --help               Show this help`

export interface KeysCliOptions {
  readonly homeDir?: string
  readonly fetchFn?: typeof fetch
}

function parseScopeList(rawValues: ReadonlyArray<string> | undefined): { ok: true; scopes?: ApiKeyScope[] } | { ok: false; error: string } {
  if (!rawValues || rawValues.length === 0) return { ok: true }
  const parts = rawValues
    .flatMap((v) => v.split(","))
    .map((s) => s.trim())
    .filter(Boolean)
  if (parts.length === 0) {
    return { ok: false, error: `At least one scope is required (${API_KEY_SCOPES.join(", ")}).` }
  }
  const scopes: ApiKeyScope[] = []
  for (const part of parts) {
    if (!isApiKeyScope(part)) {
      return { ok: false, error: `Invalid scope "${part}". Valid scopes: ${API_KEY_SCOPES.join(", ")}.` }
    }
    if (!scopes.includes(part)) scopes.push(part)
  }
  return { ok: true, scopes }
}

export async function runKeys(argv: string[], options: KeysCliOptions = {}): Promise<number> {
  let values: {
    name?: string
    scopes?: string[]
    server?: string
    format: string
    help: boolean
  }
  let positionals: string[]
  try {
    const parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        name: { type: "string" },
        scopes: { type: "string", multiple: true },
        server: { type: "string" },
        format: { type: "string", default: "text" },
        help: { type: "boolean", short: "h", default: false },
      },
    })
    values = parsed.values as typeof values
    positionals = parsed.positionals
  } catch (error) {
    console.error(`mi-share keys: ${error instanceof Error ? error.message : String(error)}`)
    console.error("Run `mi-share keys --help` for usage.")
    return 2
  }

  if (values.help || positionals.length === 0) {
    console.log(KEYS_HELP)
    return 0
  }

  if (values.format !== "text" && values.format !== "json") {
    console.error(`mi-share keys: unknown format "${values.format}" (use text or json).`)
    return 2
  }

  const sub = positionals[0]!
  const cfg = loadConfig(options.homeDir)
  const auth = loadAuth(options.homeDir)
  const token = auth.accessToken ?? process.env.MI_SKILLS_API_KEY ?? process.env.MI_HUB_API_KEY
  const server = (values.server ?? cfg.server).replace(/\/$/, "")
  const fetchFn = options.fetchFn ?? fetch

  if (!token) {
    console.error("mi-share keys: authentication required. Run `mi-share login` first (or set MI_SKILLS_API_KEY).")
    return 1
  }

  const headers: Record<string, string> = {
    accept: "application/json",
    authorization: `Bearer ${token}`,
  }

  if (sub === "create") {
    const name = values.name?.trim()
    if (!name) {
      console.error("mi-share keys create: `--name <name>` is required.")
      return 2
    }
    const parsedScopes = parseScopeList(values.scopes)
    if (!parsedScopes.ok) {
      console.error(`mi-share keys create: ${parsedScopes.error}`)
      return 2
    }

    try {
      const res = await fetchFn(`${server}/api/v1/keys`, {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({
          name,
          ...(parsedScopes.scopes ? { scopes: parsedScopes.scopes } : {}),
        }),
      })
      const data = (await res.json()) as CreateApiKeyResponse | { error?: string }
      if (!res.ok || !("ok" in data)) {
        console.error(`mi-share keys create: ${"error" in data && data.error ? data.error : `HTTP ${res.status}`}`)
        return 1
      }
      if (values.format === "json") {
        process.stdout.write(`${JSON.stringify(data, null, 2)}\n`)
        return 0
      }
      console.log(`Created API key "${data.apiKey.name}" (${data.apiKey.id})`)
      console.log(`Scopes: ${data.apiKey.scopes.join(", ")}`)
      console.log(`Key (save now — shown once): ${data.key}`)
      return 0
    } catch (error) {
      console.error(`mi-share keys create: could not reach ${server} (${error instanceof Error ? error.message : String(error)})`)
      return 1
    }
  }

  if (sub === "list") {
    try {
      const res = await fetchFn(`${server}/api/v1/keys`, { headers })
      const data = (await res.json()) as { keys?: ApiKeySummary[]; error?: string }
      if (!res.ok || !Array.isArray(data.keys)) {
        console.error(`mi-share keys list: ${data.error || `HTTP ${res.status}`}`)
        return 1
      }
      if (values.format === "json") {
        process.stdout.write(`${JSON.stringify(data, null, 2)}\n`)
        return 0
      }
      if (data.keys.length === 0) {
        console.log("No personal API keys found. Create one with `mi-share keys create --name <name>`.")
        return 0
      }
      console.log(`Personal API keys (${data.keys.length}):\n`)
      for (const k of data.keys) {
        const status = k.revokedAt ? "revoked" : "active"
        const used = k.lastUsedAt ? `last used ${k.lastUsedAt}` : "never used"
        console.log(
          `  ${k.id.padEnd(26)} ${k.keyPrefix.padEnd(14)} ${status.padEnd(8)} ${k.name.padEnd(20)} [${k.scopes.join(", ")}] (${used})`,
        )
      }
      return 0
    } catch (error) {
      console.error(`mi-share keys list: could not reach ${server} (${error instanceof Error ? error.message : String(error)})`)
      return 1
    }
  }

  if (sub === "revoke") {
    const id = positionals[1]?.trim()
    if (!id) {
      console.error("mi-share keys revoke: provide a key ID (`mi-share keys revoke <id>`).")
      return 2
    }
    try {
      const res = await fetchFn(`${server}/api/v1/keys/${encodeURIComponent(id)}`, {
        method: "DELETE",
        headers,
      })
      const data = (await res.json()) as { ok?: boolean; id?: string; revokedAt?: string; error?: string }
      if (!res.ok) {
        console.error(`mi-share keys revoke: ${data.error || `HTTP ${res.status}`}`)
        return 1
      }
      if (values.format === "json") {
        process.stdout.write(`${JSON.stringify(data, null, 2)}\n`)
        return 0
      }
      console.log(`Revoked API key ${data.id ?? id}${data.revokedAt ? ` at ${data.revokedAt}` : ""}.`)
      return 0
    } catch (error) {
      console.error(`mi-share keys revoke: could not reach ${server} (${error instanceof Error ? error.message : String(error)})`)
      return 1
    }
  }

  console.error(`mi-share keys: unknown subcommand "${sub}". Run \`mi-share keys --help\`.`)
  return 2
}
