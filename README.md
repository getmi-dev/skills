# skills

Harness-agnostic CLI for coding agent analytics, skill/agent/rule management, and [Skills](https://skills.getmi.dev).

Works across Claude Code, Codex, OpenCode, Antigravity, Pi, Cursor, and GitHub Copilot.

## Quick Start (zero install)

Scan your local harness logs, strip all prompts/code/secrets, and open a live comparison & insights page:

```sh
npx @getmi/skills try
# or: bunx @getmi/skills try
# or: pnpm dlx @getmi/skills try
# or: curl -fsSL https://skills.getmi.dev/try | sh
```

## Install

### Homebrew (macOS & Linux)

```sh
brew install getmi-dev/tap/skills
```

### GitHub Releases

Download a prebuilt archive for macOS (`darwin-arm64`, `darwin-x64`) or Linux (`linux-arm64`, `linux-x64`) from [Releases](https://github.com/getmi-dev/skills/releases).

### From source (requires Bun)

```sh
git clone https://github.com/getmi-dev/skills.git
cd skills
bun install
bun run build
```

## Commands

```sh
skills add owner/repo --skill <slug>   # Install a skill natively from GitHub (with 4-layer security scan)
skills stats --period 7d               # Cross-harness usage, cache hit, tools, MCP, and friction stats
skills improve                         # Mine local sessions for AGENTS.md, rule, and skill improvements
skills list                            # Discover local skills, agents, rules, and MCP servers
skills overlaps                        # Find overlapping local skills, agents, and rules
skills browse                          # Browse indexed skills, agents, and rules on Skills
skills agents install owner/repo --agent <slug>
skills rules install owner/repo --rule <slug>
skills login                           # Sign in with GitHub (device flow)
skills share --dry-run                 # Inspect the exact sanitized JSON rollup locally
skills share                           # Upload Ed25519-signed weekly telemetry to Skills
skills mcp                             # Start local stdio MCP server
```

## Privacy & Security

- **Local-first**: `stats`, `improve`, `list`, `overlaps`, and `share --dry-run` run 100% locally.
- **No prompts, code, or secrets**: Uploads contain aggregate counts only and are scanned both client-side and server-side before acceptance.
- **GitHub-verified & signed**: Live uploads require GitHub authentication and are signed with a local Ed25519 device key (`0600`) chained week-over-week.

## Development

```sh
bun install
bun run check
bun run build
```
