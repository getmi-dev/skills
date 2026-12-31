import pkg from "../package.json"
import { runAudit, runPrune, runRemove } from "./audit"
import { runLogin, runLogout, runWhoami } from "./auth"
import { runAuto } from "./auto"
import { runCard } from "./card"
import { runImprove } from "./improve"
import { runKeys } from "./keys"
import { printSkillsLogo, shouldShowLogo } from "./logo"
import { runClaim, runConfig, runOrgs } from "./manage"
import { runMcp } from "./mcp"
import { runNotify } from "./notify"
import { runRecommend } from "./recommend"
import { runShare, runStatus } from "./share"
import { runAgents, runRules, runSkills } from "./skills"
import { runStats } from "./stats"
import { runTry } from "./try"
import { runUpdate } from "./update"
import { runWebhooks } from "./webhooks"

export const ROOT_HELP = `skills — harness-agnostic analytics, workflow improvement, and skill/agent/rule discovery for Skills

Usage:
  skills <command> [options]

Discovery & Management:
  add <target>      Install a skill, agent, or rule from GitHub owner/repo, local path, or slug (alias: \`install\`)
  install <target>  Install a skill, agent, or rule by GitHub owner/repo, local path, or catalog slug
  search [query]    Search & filter community/org skills, agents & rules (alias: \`browse\`)
  browse [query]    Browse indexed community/org skills, agents & rules on Skills
  inspect <slug>    Inspect a local or remote skill, agent, or rule (with 4-layer security & telemetry)
  list              List discovered local skills, agents, rules, and MCP servers
  audit             Audit unused skills/agents, rule bloat, cross-harness parity, security & drift
  recommend         Get privacy-sanitized peer skill, agent & rule recommendations for your stack
  prune             Safely archive or delete unused local skills, agents & broken symlinks (dry-run default)
  remove <slug>     Safely archive or delete a local skill, agent, or rule (alias: \`uninstall\`)
  overlaps          Find overlapping or similar local skills, agents & rules
  diff <a> <b>      Compare two local or remote skills, agents, or rules line-by-line
  check <path>      Run the 4-layer security & secret scanner on a local file (+ sibling scripts)
  publish <path>    Security-scan and publish/index a local skill, agent, or rule
  submit <repo>     Submit a public GitHub repository (owner/repo) to be indexed
  agents            Scoped subcommands for custom agents (search, list, inspect, install, publish, ...)
  rules             Scoped subcommands for rule files (search, list, inspect, install, publish, ...)
  skills            Scoped subcommands for skills (search, list, inspect, install, publish, ...)
  claim             Discover, claim, or opt out indexed GitHub repos & items you own
  orgs              List and sync private GitHub Organization workspaces

Analytics & Sharing:
  try               One-shot scan & upload to open a live community comparison and insights page
  stats             Cross-harness local analytics (Claude, Codex, OpenCode, Antigravity, Pi, Cursor, Copilot)
  improve           Mine local sessions & PR reviews for AGENTS.md, permission, skill, agent & routing improvements
  share             Sign & upload sanitized weekly rollups (backfills up to 12w by default, max 16w)
  auto              Opt-in background auto-sync scheduler (systemd, launchd, or cron) and quiet run cycle
  card              Print ready-to-paste GitHub README Markdown snippets (stack, compact, strip, badge, recap)

Account & Utilities:
  login             Sign in with GitHub (device flow) to claim /u/<handle>, share stats & submit repos
  logout            Clear saved CLI credentials
  whoami            Verify active credentials against the Skills server
  status            Show detected harnesses, local 30d logs, inventory, device key & auth state
  config            View or update local CLI configuration (~/.config/mi-skills/config.json)
  keys              Manage scoped personal API keys (\`mish_...\`) for custom app integrations
  webhooks          Manage outbound HMAC-SHA256 webhooks on Skills
  notify            Opt-in terminal, OSC 9, and desktop notifications + non-blocking shell hook
  update            Opt-in CLI version check, auto-update toggle, and safe self-upgrade helper
  mcp               Start a local zero-dependency MCP server over stdio JSON-RPC 2.0

Run \`skills <command> --help\` for command-specific options.`

const DIRECT_SKILLS_SUBCOMMANDS = new Set([
  "add",
  "search",
  "browse",
  "list",
  "overlaps",
  "inspect",
  "diff",
  "check",
  "submit",
  "install",
  "publish",
])

export async function runCli(
  argv: string[],
  cwd = process.cwd(),
  options: { readonly homeDir?: string } = {},
): Promise<number> {
  const [cmd, ...rest] = argv
  if (shouldShowLogo(argv)) {
    printSkillsLogo(pkg.version)
  }
  if (!cmd || cmd === "-h" || cmd === "--help" || cmd === "help") {
    console.log(ROOT_HELP)
    return 0
  }
  if (cmd === "-v" || cmd === "--version" || cmd === "version") {
    console.log(pkg.version)
    return 0
  }
  if (DIRECT_SKILLS_SUBCOMMANDS.has(cmd)) {
    return await runSkills([cmd, ...rest], cwd, options)
  }
  switch (cmd) {
    case "try":
      return await runTry(rest, cwd, options)
    case "stats":
      return await runStats(rest, cwd, options)
    case "audit":
      return await runAudit(rest, cwd, options)
    case "recommend":
      return await runRecommend(rest, cwd, options)
    case "prune":
      return await runPrune(rest, cwd, options)
    case "remove":
      return await runRemove(rest, cwd, { ...options, commandName: "remove" })
    case "uninstall":
      return await runRemove(rest, cwd, { ...options, commandName: "uninstall" })
    case "improve":
      return await runImprove(rest, cwd, options)
    case "skills":
      return await runSkills(rest, cwd, options)
    case "agents":
      return await runAgents(rest, cwd, options)
    case "rules":
      return await runRules(rest, cwd, options)
    case "share":
      return await runShare(rest, cwd)
    case "auto":
      return await runAuto(rest, { cwd, ...options })
    case "update":
      return await runUpdate(rest)
    case "notify":
      return await runNotify(rest, { cwd, ...options })
    case "card":
      return runCard(rest, cwd)
    case "claim":
      return await runClaim(rest)
    case "orgs":
      return await runOrgs(rest)
    case "config":
      return runConfig(rest)
    case "keys":
      return await runKeys(rest)
    case "webhooks":
      return await runWebhooks(rest)
    case "mcp":
      return await runMcp(rest, cwd, options)
    case "login":
      return await runLogin(rest)
    case "logout":
      return runLogout()
    case "whoami":
      return await runWhoami(rest)
    case "status":
      return await runStatus(rest, cwd)
    default:
      console.error(`skills: unknown command "${cmd}". Run \`skills --help\`.`)
      return 2
  }
}

export { runStats } from "./stats"
export { runAudit, runPrune, runRemove } from "./audit"
export { runRecommend } from "./recommend"
export { runTry } from "./try"
export { runImprove } from "./improve"
export { runSkills, runAgents, runRules } from "./skills"
export { runShare, runStatus } from "./share"
export { runAuto } from "./auto"
export { runUpdate } from "./update"
export { runNotify } from "./notify"
export { runCard } from "./card"
export { runClaim, runOrgs, runConfig } from "./manage"
export { runKeys } from "./keys"
export { runWebhooks } from "./webhooks"
export { runMcp, handleMcpMessage } from "./mcp"
export { runLogin, runLogout, runWhoami } from "./auth"
export {
  renderSkillsLogo,
  renderShadowedBlockLogo,
  resolveLogoProtocol,
  resolveLogoColorDepth,
  shouldShowLogo,
  rasterizeSkillsLogo,
  encodePng,
  encodeKittyPng,
  encodeITerm2Png,
} from "./logo"
export { parseInstallTarget, matchRequestedSkills, detectInstalledHarnesses, updateSkillLockfile } from "./install"
