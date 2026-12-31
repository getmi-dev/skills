# skills

Harness-agnostic CLI for coding agent analytics, setup hygiene, workflow improvement, and [Skills](https://skills.getmi.dev).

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
skills audit                           # Audit unused items, rule bloat, harness parity, security & remote drift
skills prune                           # Preview unused skill/agent cleanup (add --apply to archive safely)
skills remove <slug>                   # Safely archive or delete a local skill, agent, or rule (alias: uninstall)
skills recommend                       # Privacy-sanitized k-anonymous peer workflow recommendations
skills improve                         # Mine local sessions for AGENTS.md, rule, permission & skill improvements
skills list                            # Discover local skills, agents, rules, and MCP servers
skills overlaps                        # Find overlapping local skills, agents, and rules
skills inspect <slug>                  # Inspect a local or remote skill/agent/rule (security + telemetry)
skills diff <a> <b>                    # Line-by-line Myers diff between two local or remote items
skills check <path>                    # Run the 4-layer security & secret scanner on a local file
skills browse                          # Browse indexed skills, agents, and rules on Skills
skills agents install owner/repo --agent <slug>
skills rules install owner/repo --rule <slug>
skills login                           # Sign in with GitHub (device flow)
skills share --dry-run                 # Inspect the exact sanitized JSON rollup locally
skills share                           # Upload Ed25519-signed weekly telemetry to Skills
skills auto run --hygiene              # Run a non-mutating background sync + setup hygiene check
skills mcp                             # Start local stdio MCP server
```

## Workflows

### Audit & Safe Cleanup

Inspect your installed skills, custom agents, and rules (`AGENTS.md` / `CLAUDE.md`) for dormant items, rule bloat (`>= 300` lines / `>= 2.5k` tokens), cross-harness parity gaps, overlaps, static security findings, broken symlinks, and upstream/fork drift:

```sh
skills audit                           # Full audit (pass --offline to skip remote drift radar)
skills audit --period 90d --grace 14d  # Adjust lookback window and grace period
skills prune                           # Dry-run preview of dormant skills & agents (default)
skills prune --apply --broken-links    # Archive unused items to ~/.agents/.archive/ and drop dangling symlinks
skills remove <slug>                   # Archive a specific skill/agent/rule (or pass --delete / --dry-run)
```

`skills prune` defaults to dry-run and archives under `~/.agents/.archive/` rather than deleting. Harness built-in skills are excluded automatically, git-tracked project files are skipped unless `--force` is passed, and `--project` scopes audit and prune strictly to project-local files.

### Peer Workflow Recommendations

Fetch k-anonymous recommendations matched to your harnesses, command prefixes, MCP servers, and friction signals (zero prompts, file paths, or secrets leave your machine):

```sh
skills recommend                       # Top 8 recommendations for your 30d stack
skills recommend --limit 12 --json     # Structured JSON output
```

### Continuous Improvement & Impact Tracking

Mine local sessions (and optionally merged PR review comments via `--pr`) into concrete proposals, augment them with community benchmarks, refine with an installed harness LLM, or launch an interactive agent session:

```sh
skills improve --compare               # Local mining + community benchmark upgrade & routing proposals
skills improve --ai                    # One-shot refinement via an auto-detected installed harness CLI
skills improve --agent                 # Interactive investigation dossier in an installed harness CLI
skills improve --apply <id|all>        # Apply proposal(s) and record baseline metrics
```

Applying changes with `skills improve --apply`, `skills prune --apply`, or `skills remove` records a lightweight baseline in `~/.config/mi-skills/improve-log.json` (capped at 100 entries). Once at least 7 days have elapsed, `skills improve` and `skills audit` report measured before/after deltas (steering rate, diff-kept rate, and cache hit rate).

### First-Party `improve-setup` Meta-Skill

Install the official meta-skill so any coding agent can audit, prune, upgrade, and verify your setup interactively:

```sh
skills add getmi-dev/skills --skill improve-setup
```

Once installed, ask your agent to run `improve-setup` to gather `audit`, `improve`, and `recommend` evidence, review grouped changes, confirm edits, and verify with `skills check` and `skills overlaps`.

### Opt-In Background Hygiene Nudges

Enable periodic, non-mutating setup hygiene checks during `skills auto run` (opt-in; rate-limited to at most once every 7 days):

```sh
skills auto on --hygiene               # Enable background auto-sync with weekly hygiene nudges
skills auto run --hygiene              # Run a one-shot non-mutating hygiene check + drift check
```

Hygiene nudges never modify files automatically. A single concise notice is emitted only when actionable thresholds are crossed (3+ unused items, upstream drift, bloated rules, or 2+ harness parity gaps).

### Local MCP Server (`skills mcp`)

Start a zero-dependency stdio JSON-RPC 2.0 MCP server exposing 7 read-only tools for editors and agents:

- `stats_summary` — local cross-harness usage, quality, cache hit, and friction stats
- `improve_mine` — deterministic workflow improvement proposals
- `skills_local_overlaps` — local skill, agent, rule, and MCP inventory with overlap clusters
- `skills_search` — search the community catalog (graceful offline fallback)
- `setup_audit` — unused items, rule bloat, parity gaps, overlaps, security, broken symlinks, and remote drift
- `skills_recommend` — privacy-sanitized peer workflow recommendations (offline-safe)
- `skills_diff` — line-by-line Myers diff and similarity between local or remote items

## Privacy & Security

- **Local-first**: `stats`, `audit --offline`, `prune`, `remove`, `improve`, `list`, `overlaps`, and `share --dry-run` run 100% locally.
- **No prompts, code, or secrets**: Uploads and recommendations send aggregate/sanitized signals only and are scanned both client-side and server-side before acceptance.
- **GitHub-verified & signed**: Live uploads require GitHub authentication and are signed with a local Ed25519 device key (`0600`) chained week-over-week.

## Development

```sh
bun install
bun run check
bun run build
```
