// CLI command: `mi-share card [handle]` — prints ready-to-paste GitHub README Markdown snippets
// for the developer stack card, monthly recap card, and linked local skill outcome badges.
import { parseArgs } from "node:util"
import { discoverLocalSkills, type LocalSkillRecord } from "@mi-share/core"
import { loadAuth, loadConfig } from "./config"

export const CARD_HELP = `mi-share card [handle] [options]

Print ready-to-paste GitHub README Markdown snippets for your Mi Skills developer stack card,
monthly recap card, and linked local skill outcome badges.

Options:
      --server <url>        Override Mi Skills server URL (default: configured server)
      --theme <dark|light>  SVG card and badge theme (default: dark)
      --weeks <n>           Recap window in weeks (default: 4)
  -h, --help                Show this help`

export type CardTheme = "dark" | "light"

export interface CardSnippetInput {
  readonly handle: string
  readonly server: string
  readonly theme: CardTheme
  readonly weeks: number
  readonly linkedSkills: ReadonlyArray<Pick<LocalSkillRecord, "slug" | "name" | "githubRepo">>
}

export function formatCardSnippets(input: CardSnippetInput): string {
  const base = input.server.replace(/\/$/, "")
  const cleanHandle = input.handle.replace(/^@/, "").trim()
  const encodedHandle = encodeURIComponent(cleanHandle)
  const profileUrl = `${base}/u/${encodedHandle}`
  const cardSvgUrl = `${base}/api/v1/card/${encodedHandle}.svg?theme=${input.theme}`
  const recapSvgUrl = `${base}/api/v1/recap/${encodedHandle}.svg?weeks=${input.weeks}&theme=${input.theme}`

  const lines: string[] = [
    `## Mi Skills README Snippets (@${cleanHandle}, ${input.theme} theme)`,
    "",
    "### Developer Stack Card",
    `[![@${cleanHandle} Mi Skills stack card](${cardSvgUrl})](${profileUrl})`,
    "",
    `### Agentic Recap (${input.weeks}w)`,
    `[![@${cleanHandle} Mi Skills ${input.weeks}-week recap](${recapSvgUrl})](${profileUrl})`,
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
      const badgeUrl = `${base}/api/v1/badge/${sk.githubRepo}/${encodeURIComponent(sk.slug)}.svg?theme=${input.theme}`
      const catalogUrl = `${base}/catalog/${encodeURIComponent(sk.slug)}`
      lines.push(`[![Mi Skills: ${sk.name}](${badgeUrl})](${catalogUrl})`)
    }
  } else {
    lines.push(
      "",
      "### Linked Skill Outcome Badges",
      "No GitHub-linked local skills detected in this workspace. Run `mi-share skills list` to inspect local skills.",
    )
  }

  return `${lines.join("\n")}\n`
}

export function runCard(argv: string[], cwd = process.cwd()): number {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      server: { type: "string" },
      theme: { type: "string", default: "dark" },
      weeks: { type: "string", default: "4" },
      help: { type: "boolean", short: "h", default: false },
    },
  })

  if (values.help) {
    console.log(CARD_HELP)
    return 0
  }

  const rawTheme = (values.theme ?? "dark").trim().toLowerCase()
  if (rawTheme !== "dark" && rawTheme !== "light") {
    console.error(`mi-share card: invalid --theme "${values.theme}". Expected "dark" or "light".`)
    return 2
  }

  const weeksParsed = Number(values.weeks ?? "4")
  if (!Number.isFinite(weeksParsed) || weeksParsed < 1 || weeksParsed > 52) {
    console.error(`mi-share card: invalid --weeks "${values.weeks}". Expected a number between 1 and 52.`)
    return 2
  }
  const weeks = Math.floor(weeksParsed)

  const cfg = loadConfig()
  const auth = loadAuth()
  const server = (values.server ?? cfg.server).replace(/\/$/, "")
  const rawHandle = positionals[0] ?? auth.handle
  const handle = rawHandle?.replace(/^@/, "").trim()

  if (!handle) {
    console.error("mi-share card: provide a handle (`mi-share card <handle>`) or sign in via `mi-share login`.")
    return 2
  }

  const inventory = discoverLocalSkills({ directory: cwd })
  const linkedSkills = [...inventory.skills, ...inventory.agents, ...inventory.rules].filter((s) => Boolean(s.githubRepo))

  process.stdout.write(
    formatCardSnippets({
      handle,
      server,
      theme: rawTheme,
      weeks,
      linkedSkills,
    }),
  )
  return 0
}
