// Outbound HMAC-SHA256 Webhook management (`mi-share webhooks create|list|delete|test`).
import { parseArgs } from "node:util"
import {
  isWebhookSubscriptionEvent,
  WEBHOOK_SUBSCRIPTION_EVENTS,
  type CreateWebhookResponse,
  type WebhookDeliveryRecord,
  type WebhookSubscriptionEvent,
  type WebhookSummary,
} from "@mi-share/shared"
import { loadAuth, loadConfig, resolveServerUrl } from "./config"

export const WEBHOOKS_HELP = `mi-share webhooks <subcommand> [options]

Manage outbound HMAC-SHA256 webhooks on Skills.

Subcommands:
  create --url <url> [--events <csv>]   Register a webhook (signing secret shown once)
  list                                  List your registered webhooks
  delete <id>                           Delete a webhook by ID
  test <id>                             Send a signed \`webhook.test\` event to a webhook

Options:
      --url <url>          Target HTTPS URL (or http://localhost / http://127.0.0.1 for local dev)
      --events <list>      Comma-separated events (${WEBHOOK_SUBSCRIPTION_EVENTS.join(",")})
      --server <url>       Override Skills server URL
      --format <fmt>       text | json (default: text)
  -h, --help               Show this help`

export interface WebhooksCliOptions {
  readonly homeDir?: string
  readonly fetchFn?: typeof fetch
}

function parseEventList(
  rawValues: ReadonlyArray<string> | undefined,
): { ok: true; events?: WebhookSubscriptionEvent[] } | { ok: false; error: string } {
  if (!rawValues || rawValues.length === 0) return { ok: true }
  const parts = rawValues
    .flatMap((v) => v.split(","))
    .map((s) => s.trim())
    .filter(Boolean)
  if (parts.length === 0) {
    return { ok: false, error: `At least one event is required (${WEBHOOK_SUBSCRIPTION_EVENTS.join(", ")}).` }
  }
  const events: WebhookSubscriptionEvent[] = []
  for (const part of parts) {
    if (!isWebhookSubscriptionEvent(part)) {
      return {
        ok: false,
        error: `Invalid event "${part}". Valid events: ${WEBHOOK_SUBSCRIPTION_EVENTS.join(", ")}.`,
      }
    }
    if (!events.includes(part)) events.push(part)
  }
  return { ok: true, events }
}

export async function runWebhooks(argv: string[], options: WebhooksCliOptions = {}): Promise<number> {
  let values: {
    url?: string
    events?: string[]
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
        url: { type: "string" },
        events: { type: "string", multiple: true },
        server: { type: "string" },
        format: { type: "string", default: "text" },
        help: { type: "boolean", short: "h", default: false },
      },
    })
    values = parsed.values as typeof values
    positionals = parsed.positionals
  } catch (error) {
    console.error(`mi-share webhooks: ${error instanceof Error ? error.message : String(error)}`)
    console.error("Run `mi-share webhooks --help` for usage.")
    return 2
  }

  if (values.help || positionals.length === 0) {
    console.log(WEBHOOKS_HELP)
    return 0
  }

  if (values.format !== "text" && values.format !== "json") {
    console.error(`mi-share webhooks: unknown format "${values.format}" (use text or json).`)
    return 2
  }

  const sub = positionals[0]!
  const cfg = loadConfig(options.homeDir)
  const auth = loadAuth(options.homeDir)
  const token = auth.accessToken ?? process.env.MI_SKILLS_API_KEY ?? process.env.MI_HUB_API_KEY
  const server = resolveServerUrl(cfg, values.server)
  const fetchFn = options.fetchFn ?? fetch

  if (!token) {
    console.error("mi-share webhooks: authentication required. Run `mi-share login` first (or set MI_SKILLS_API_KEY).")
    return 1
  }

  const headers: Record<string, string> = {
    accept: "application/json",
    authorization: `Bearer ${token}`,
  }

  if (sub === "create") {
    const url = values.url?.trim()
    if (!url) {
      console.error("mi-share webhooks create: `--url <url>` is required.")
      return 2
    }
    const parsedEvents = parseEventList(values.events)
    if (!parsedEvents.ok) {
      console.error(`mi-share webhooks create: ${parsedEvents.error}`)
      return 2
    }

    try {
      const res = await fetchFn(`${server}/api/v1/webhooks`, {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({
          url,
          ...(parsedEvents.events ? { events: parsedEvents.events } : {}),
        }),
      })
      const data = (await res.json()) as CreateWebhookResponse | { error?: string }
      if (!res.ok || !("ok" in data)) {
        console.error(`mi-share webhooks create: ${"error" in data && data.error ? data.error : `HTTP ${res.status}`}`)
        return 1
      }
      if (values.format === "json") {
        process.stdout.write(`${JSON.stringify(data, null, 2)}\n`)
        return 0
      }
      console.log(`Created webhook ${data.webhook.id} -> ${data.webhook.url}`)
      console.log(`Events: ${data.webhook.events.join(", ")}`)
      console.log(`HMAC Secret (save now — shown once): ${data.secret}`)
      return 0
    } catch (error) {
      console.error(`mi-share webhooks create: could not reach ${server} (${error instanceof Error ? error.message : String(error)})`)
      return 1
    }
  }

  if (sub === "list") {
    try {
      const res = await fetchFn(`${server}/api/v1/webhooks`, { headers })
      const data = (await res.json()) as { webhooks?: WebhookSummary[]; error?: string }
      if (!res.ok || !Array.isArray(data.webhooks)) {
        console.error(`mi-share webhooks list: ${data.error || `HTTP ${res.status}`}`)
        return 1
      }
      if (values.format === "json") {
        process.stdout.write(`${JSON.stringify(data, null, 2)}\n`)
        return 0
      }
      if (data.webhooks.length === 0) {
        console.log("No webhooks registered. Create one with `mi-share webhooks create --url <https://...>`.")
        return 0
      }
      console.log(`Registered webhooks (${data.webhooks.length}):\n`)
      for (const w of data.webhooks) {
        const status = w.active ? "active" : "paused"
        const last = w.lastDeliveredAt ? `last HTTP ${w.lastStatusCode ?? "err"} at ${w.lastDeliveredAt}` : "no deliveries yet"
        console.log(`  ${w.id.padEnd(26)} ${status.padEnd(8)} ${w.url}  [${w.events.join(", ")}] (${last})`)
      }
      return 0
    } catch (error) {
      console.error(`mi-share webhooks list: could not reach ${server} (${error instanceof Error ? error.message : String(error)})`)
      return 1
    }
  }

  if (sub === "delete") {
    const id = positionals[1]?.trim()
    if (!id) {
      console.error("mi-share webhooks delete: provide a webhook ID (`mi-share webhooks delete <id>`).")
      return 2
    }
    try {
      const res = await fetchFn(`${server}/api/v1/webhooks/${encodeURIComponent(id)}`, {
        method: "DELETE",
        headers,
      })
      const data = (await res.json()) as { ok?: boolean; id?: string; error?: string }
      if (!res.ok) {
        console.error(`mi-share webhooks delete: ${data.error || `HTTP ${res.status}`}`)
        return 1
      }
      if (values.format === "json") {
        process.stdout.write(`${JSON.stringify(data, null, 2)}\n`)
        return 0
      }
      console.log(`Deleted webhook ${data.id ?? id}.`)
      return 0
    } catch (error) {
      console.error(`mi-share webhooks delete: could not reach ${server} (${error instanceof Error ? error.message : String(error)})`)
      return 1
    }
  }

  if (sub === "test") {
    const id = positionals[1]?.trim()
    if (!id) {
      console.error("mi-share webhooks test: provide a webhook ID (`mi-share webhooks test <id>`).")
      return 2
    }
    try {
      const res = await fetchFn(`${server}/api/v1/webhooks/${encodeURIComponent(id)}/test`, {
        method: "POST",
        headers,
      })
      const data = (await res.json()) as { ok?: boolean; delivery?: WebhookDeliveryRecord; error?: string }
      if (!res.ok || !data.delivery) {
        console.error(`mi-share webhooks test: ${data.error || `HTTP ${res.status}`}`)
        return 1
      }
      if (values.format === "json") {
        process.stdout.write(`${JSON.stringify(data, null, 2)}\n`)
        return data.delivery.ok ? 0 : 1
      }
      if (data.delivery.ok) {
        console.log(`Webhook test delivered (${data.delivery.id}) -> HTTP ${data.delivery.statusCode}`)
        return 0
      }
      console.error(
        `Webhook test failed (${data.delivery.id}): ${data.delivery.error ?? `HTTP ${data.delivery.statusCode ?? "error"}`}`,
      )
      return 1
    } catch (error) {
      console.error(`mi-share webhooks test: could not reach ${server} (${error instanceof Error ? error.message : String(error)})`)
      return 1
    }
  }

  console.error(`mi-share webhooks: unknown subcommand "${sub}". Run \`mi-share webhooks --help\`.`)
  return 2
}
