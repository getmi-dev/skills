// CLI command: `skills card [handle]` — prints ready-to-paste GitHub README Markdown snippets
// for the developer stack card (stack/compact/strip/badge), monthly recap card, and linked skill outcome badges.
import { parseArgs } from "node:util"
import { discoverLocalSkills, type LocalSkillRecord } from "@mi-share/core"
import { loadAuth, loadConfig } from "./config"

export const CARD_HELP = `skills card [handle] [options]

Print ready-to-paste GitHub README Markdown snippets for your Mi Skills developer stack card,
monthly recap card, and linked local skill outcome badges.

Options:
      --server <url>              Override Mi Skills server URL (default: configured server)
      --theme <dark|light|auto>   SVG card and badge theme (default: dark; auto uses <picture>)
      --layout <kind>             stack | compact | strip | badge (default: stack)
      --style <style>             flat | for-the-badge (default: flat)
      --transparent               Transparent card background
      --no-border                 Omit outer card border
      --weeks <n>                 Recap window in weeks (default: 4)
  -h, --help                      Show this help`

export type CardTheme = "dark" | "light" | "auto"
export type CardLayout = "stack" | "compact" | "strip" | "badge"
export type BadgeStyle = "flat" | "for-the-badge"

export interface CardSnippetInput {
  readonly handle: string
  readonly server: string
  readonly theme: CardTheme
  readonly weeks: number
  readonly layout?: CardLayout
  readonly style?: BadgeStyle
  readonly transparent?: boolean
  readonly noBorder?: boolean
  readonly linkedSkills: ReadonlyArray<Pick<LocalSkillRecord, "slug" | "name" | "githubRepo">>
}

function buildQuery(params: ReadonlyArray<readonly [string, string | undefined]>): string {
  const parts: string[] = []
  for (const [k, v] of params) {
    if (v !== undefined && v !== "") parts.push(`${k}=${encodeURIComponent(v)}`)
  }
  return parts.length > 0 ? `?${parts.join("&")}` : ""
}

function renderEmbed(alt: string, lightUrl: string, darkUrl: string, linkUrl: string, theme: CardTheme): string {
  if (theme === "auto") {
    return [
      `<a href="${linkUrl}">`,
      `  <picture>`,
      `    <source media="(prefers-color-scheme: dark)" srcset="${darkUrl}" />`,
      `    <source media="(prefers-color-scheme: light)" srcset="${lightUrl}" />`,
      `    <img alt="${alt}" src="${darkUrl}" />`,
      `  </picture>`,
      `</a>`,
    ].join("\n")
  }
  const url = theme === "light" ? lightUrl : darkUrl
  return `[![${alt}](${url})](${linkUrl})`
}

export function formatCardSnippets(input: CardSnippetInput): string {
  const base = input.server.replace(/\/$/, "")
  const cleanHandle = input.handle.replace(/^@/, "").trim()
  const encodedHandle = encodeURIComponent(cleanHandle)
  const profileUrl = `${base}/u/${encodedHandle}`
  const layout: CardLayout = input.layout ?? "stack"
  const style: BadgeStyle = input.style ?? "flat"

  const cardUrlFor = (t: "dark" | "light") =>
    `${base}/api/v1/card/${encodedHandle}.svg${buildQuery([
      ["theme", t],
      ["layout", layout !== "stack" ? layout : undefined],
      ["style", layout === "badge" && style !== "flat" ? style : undefined],
      ["transparent", input.transparent ? "true" : undefined],
      ["border", input.noBorder ? "false" : undefined],
    ])}`

  const recapUrlFor = (t: "dark" | "light") =>
    `${base}/api/v1/recap/${encodedHandle}.svg${buildQuery([
      ["weeks", String(input.weeks)],
      ["theme", t],
      ["transparent", input.transparent ? "true" : undefined],
      ["border", input.noBorder ? "false" : undefined],
    ])}`

  const layoutNote = layout !== "stack" ? `, ${layout} layout` : ""
  const lines: string[] = [
    `## Mi Skills README Snippets (@${cleanHandle}, ${input.theme} theme${layoutNote})`,
    "",
    "### Developer Stack Card",
    renderEmbed(`@${cleanHandle} Mi Skills stack card`, cardUrlFor("light"), cardUrlFor("dark"), profileUrl, input.theme),
    "",
    `### Agentic Recap (${input.weeks}w)`,
    renderEmbed(
      `@${cleanHandle} Mi Skills ${input.weeks}-week recap`,
      recapUrlFor("light"),
      recapUrlFor("dark"),
      profileUrl,
      input.theme,
    ),
  ]

  const seen = new Set<string>()
  const uniqueBadges: Array<{ slug: string; name: string; githubRepo: string }> = []
  for (const sk of input.linkedSkills) {
    if (!sk.githubRepo) continue
    const key = `${sk.githubRepo.toLowerCase()}::${sk.slug.toLowerCase()}`
    if (seen.has(key)) continue
    seen.add(key)
    uniqueBadges.push({ slug: sk.slug, name: sk.name, githubRepo: sk.githubRepo })
  }

  if (uniqueBadges.length > 0) {
    lines.push("", "### Linked Skill Outcome Badges")
    for (const sk of uniqueBadges) {
      const badgeUrlFor = (t: "dark" | "light") =>
        `${base}/api/v1/badge/${sk.githubRepo}/${encodeURIComponent(sk.slug)}.svg${buildQuery([
          ["theme", t],
          ["style", style !== "flat" ? style : undefined],
        ])}`
      const catalogUrl = `${base}/catalog/${encodeURIComponent(sk.slug)}`
      lines.push(renderEmbed(`Mi Skills: ${sk.name}`, badgeUrlFor("light"), badgeUrlFor("dark"), catalogUrl, input.theme))
    }
  } else {
    lines.push(
      "",
      "### Linked Skill Outcome Badges",
      "No GitHub-linked local skills detected in this workspace. Run `skills list` to inspect local skills.",
    )
  }

  return `${lines.join("\n")}\n`
}

export function runCard(argv: string[], cwd = process.cwd()): number {
  let values: {
    server?: string
    theme: string
    layout: string
    style: string
    transparent: boolean
    "no-border": boolean
    weeks: string
    help: boolean
  }
  let positionals: string[]
  try {
    const parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        server: { type: "string" },
        theme: { type: "string", default: "dark" },
        layout: { type: "string", default: "stack" },
        style: { type: "string", default: "flat" },
        transparent: { type: "boolean", default: false },
        "no-border": { type: "boolean", default: false },
        weeks: { type: "string", default: "4" },
        help: { type: "boolean", short: "h", default: false },
      },
    })
    values = parsed.values as typeof values
    positionals = parsed.positionals
  } catch (error) {
    console.error(`skills card: ${error instanceof Error ? error.message : String(error)}`)
    console.error("Run `skills card --help` for usage.")
    return 2
  }

  if (values.help) {
    console.log(CARD_HELP)
    return 0
  }

  const rawTheme = (values.theme ?? "dark").trim().toLowerCase()
  if (rawTheme !== "dark" && rawTheme !== "light" && rawTheme !== "auto") {
    console.error(`skills card: invalid --theme "${values.theme}". Expected "dark", "light", or "auto".`)
    return 2
  }

  const rawLayout = (values.layout ?? "stack").trim().toLowerCase()
  if (rawLayout !== "stack" && rawLayout !== "compact" && rawLayout !== "strip" && rawLayout !== "badge") {
    console.error(`skills card: invalid --layout "${values.layout}". Expected "stack", "compact", "strip", or "badge".`)
    return 2
  }

  const rawStyle = (values.style ?? "flat").trim().toLowerCase()
  if (rawStyle !== "flat" && rawStyle !== "for-the-badge") {
    console.error(`skills card: invalid --style "${values.style}". Expected "flat" or "for-the-badge".`)
    return 2
  }

  const weeksParsed = Number(values.weeks ?? "4")
  if (!Number.isFinite(weeksParsed) || weeksParsed < 1 || weeksParsed > 52) {
    console.error(`skills card: invalid --weeks "${values.weeks}". Expected a number between 1 and 52.`)
    return 2
  }
  const weeks = Math.floor(weeksParsed)

  const cfg = loadConfig()
  const auth = loadAuth()
  const server = (values.server ?? cfg.server).replace(/\/$/, "")
  const rawHandle = positionals[0] ?? auth.handle
  const handle = rawHandle?.replace(/^@/, "").trim()

  if (!handle) {
    console.error("skills card: provide a handle (`skills card <handle>`) or sign in via `skills login`.")
    return 2
  }

  const inventory = discoverLocalSkills({ directory: cwd })
  const linkedSkills = [...inventory.skills, ...inventory.agents, ...inventory.rules].filter((s) => Boolean(s.githubRepo))

  process.stdout.write(
    formatCardSnippets({
      handle,
      server,
      theme: rawTheme,
      layout: rawLayout,
      style: rawStyle,
      transparent: values.transparent,
      noBorder: values["no-border"],
      weeks,
      linkedSkills,
    }),
  )
  return 0
}
