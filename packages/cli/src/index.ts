import pkg from "../package.json"
import { runLogin, runLogout } from "./auth"
import { runAuto } from "./auto"
import { runCard } from "./card"
import { runImprove } from "./improve"
import { runKeys } from "./keys"
import { runMcp } from "./mcp"
import { runNotify } from "./notify"
import { runShare, runStatus } from "./share"
import { runAgents, runRules, runSkills } from "./skills"
import { runStats } from "./stats"
import { runUpdate } from "./update"
import { runWebhooks } from "./webhooks"

export const ROOT_HELP = `skills — harness-agnostic analytics, workflow improvement, and skill/agent sharing for Mi Skills

Usage:
  skills <command> [options]

Commands:
  stats       Cross-harness local analytics (Claude, Codex, OpenCode, Antigravity, Pi, Cursor, Copilot + mi.db)
  improve     Mine local sessions & PR reviews for AGENTS.md, permission, skill, agent & routing improvements
  list        List discovered local skills, agents, rules, and MCP servers (shortcut for \`skills skills list\`)
  overlaps    Find overlapping or similar local skills & agents
  browse      Browse & filter indexed community skills, agents & rules on Mi Skills
  agents      Manage local & community custom agents (list, overlaps, inspect, diff, check, browse, submit, publish)
  rules       Manage local & community rules (AGENTS.md, CLAUDE.md, .cursor/rules, copilot-instructions)
  skills      Manage local & community skills (list, overlaps, inspect, diff, check, browse, submit, install, publish)
  share       Preview or upload a strictly sanitized weekly rollup to the public community dashboard
  auto        Opt-in background auto-sync scheduler (systemd, launchd, or cron) and quiet run cycle
  update      Opt-in CLI version check, auto-update toggle, and safe self-upgrade helper
  notify      Opt-in terminal, OSC 9, and desktop notifications + non-blocking shell hook
  card        Print ready-to-paste GitHub README Markdown snippets for profile card, recap, and skill/agent badges
  keys        Manage scoped personal API keys (\`mish_...\`) for custom app integrations
  webhooks    Manage outbound HMAC-SHA256 webhooks on Mi Skills
  mcp         Start a local zero-dependency MCP server over stdio JSON-RPC 2.0
  login       Sign in with GitHub (device flow) to claim /u/<handle> & submit GitHub skill/agent repos
  logout      Clear saved CLI credentials
  status      Show detected harness CLIs, local log sources, mi.db enrichment, and skill/agent inventory

Run \`skills <command> --help\` for command-specific options.`

const DIRECT_SKILLS_SUBCOMMANDS = new Set([
  "list",
  "overlaps",
  "inspect",
  "diff",
  "check",
  "browse",
  "submit",
  "install",
  "publish",
])

export async function runCli(argv: string[], cwd = process.cwd()): Promise<number> {
  const [cmd, ...rest] = argv
  if (!cmd || cmd === "-h" || cmd === "--help" || cmd === "help") {
    console.log(ROOT_HELP)
    return 0
  }
  if (cmd === "-v" || cmd === "--version" || cmd === "version") {
    console.log(pkg.version)
    return 0
  }
  if (DIRECT_SKILLS_SUBCOMMANDS.has(cmd)) {
    return await runSkills([cmd, ...rest], cwd)
  }
  switch (cmd) {
    case "stats":
      return await runStats(rest, cwd)
    case "improve":
      return await runImprove(rest, cwd)
    case "skills":
      return await runSkills(rest, cwd)
    case "agents":
      return await runAgents(rest, cwd)
    case "rules":
      return await runRules(rest, cwd)
    case "share":
      return await runShare(rest, cwd)
    case "auto":
      return await runAuto(rest, { cwd })
    case "update":
      return await runUpdate(rest)
    case "notify":
      return await runNotify(rest, { cwd })
    case "card":
      return runCard(rest, cwd)
    case "keys":
      return await runKeys(rest)
    case "webhooks":
      return await runWebhooks(rest)
    case "mcp":
      return await runMcp(rest, cwd)
    case "login":
      return await runLogin(rest)
    case "logout":
      return runLogout()
    case "status":
      return runStatus(cwd)
    default:
      console.error(`skills: unknown command "${cmd}". Run \`skills --help\`.`)
      return 2
  }
}

export { runStats } from "./stats"
export { runImprove } from "./improve"
export { runSkills, runAgents, runRules } from "./skills"
export { runShare, runStatus } from "./share"
export { runAuto } from "./auto"
export { runUpdate } from "./update"
export { runNotify } from "./notify"
export { runCard } from "./card"
export { runKeys } from "./keys"
export { runWebhooks } from "./webhooks"
export { runMcp, handleMcpMessage } from "./mcp"
export { runLogin, runLogout } from "./auth"
