---
name: improve-setup
description: Audit and improve a local coding-agent setup across Claude Code, Codex, OpenCode, Antigravity, Cursor, Pi, and Copilot using telemetry, hygiene checks, and peer recommendations.
tags: [setup, audit, improve, hygiene, skills, agents, rules, mcp]
---

# Improve Coding-Agent Setup

Use this workflow when the user asks to audit, clean up, or improve their local skills, custom agents, rules (`AGENTS.md` / `CLAUDE.md`), permissions, or harness configuration.

## 1. Gather Evidence

Collect measured local signals before proposing edits. Prefer structured JSON via the `skills` CLI, or call the equivalent read-only `skills mcp` tools (`setup_audit`, `improve_mine`, `skills_recommend`, `skills_diff`) when connected over MCP:

1. `skills audit --json` — active vs unused skills/agents, rule line/token bloat, cross-harness parity gaps, overlaps, security findings, broken symlinks, and upstream drift.
2. `skills improve --compare --pr --format json` — deterministic friction proposals (repeated permissions, failing commands, hot re-read files, tool loops, user steering corrections, PR review themes, and community benchmark upgrades).
3. `skills recommend --json` — privacy-sanitized peer recommendations matched to the user's harnesses, bash prefixes, MCP servers, and command failures.

If offline or remote endpoints are unavailable, continue with local audit and deterministic mining findings.

## 2. Group Recommendations

Organize concrete actions into three clear buckets backed by measured counts:

### Remove or Archive
- Unused/dormant skills and custom agents outside the grace period (`skills prune` to preview; `skills prune --apply` archives safely under `~/.agents/.archive/`).
- Broken symlinks in skill or agent directories (`skills prune --broken-links --apply`).
- Individual unwanted artifacts (`skills remove <slug>`).

### Improve Existing Setup
- **Upgrade high-friction local items**: For any local skill, agent, or rule with a lower-friction community counterpart or drifted upstream/fork, run `skills diff <local-slug> <community-slug>` (or MCP `skills_diff`) to inspect exact line differences and draft targeted, surgical edits instead of replacing the user's customizations wholesale.
- **Trim bloated rules**: Flag rule files at or above 300 lines (~2.5k tokens). Cut stale notes and move task-specific procedures into on-demand skills so prompt cache hit rates stay high.
- **Fix cross-harness parity**: Move harness-only skills, agents, or rules into canonical shared locations under `~/.agents/` so every active harness loads the same setup.
- **Codify recurring friction**: Turn repeated user steering corrections, failing command recoveries, and PR review feedback into crisp, short rules in `AGENTS.md` or dedicated skills.

### Adopt Missing Peer Workflows
- Suggest high-signal peer recommendations (`peer_pattern`, `friction_match`, `harness_fit`) that fill measured gaps in the user's stack, showing the exact `skills add <repo-or-slug>` install command.

## 3. Confirm Before Changing Files

Present the grouped plan concisely with exact file paths, estimated token or friction impact, and commands. Wait for explicit user approval before modifying, archiving, deleting, or installing any files. Never delete git-tracked project files unless the user explicitly approves.

## 4. Verify Changes

After applying approved changes, validate every edited or added skill, agent, or rule:

1. `skills check <path>` — run the 4-layer static security and secret scanner; confirm status is `CLEAN`.
2. `skills overlaps` — confirm edits did not introduce duplicate or conflicting local artifacts.
3. Re-run `skills audit --offline` if multiple files were pruned or consolidated, and summarize the before/after counts for the user.
