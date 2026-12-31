# `@getmi/skills`

Harness-agnostic CLI for coding agent analytics, setup hygiene, workflow improvement, and [Skills](https://skills.getmi.dev).

Works across Claude Code, Codex, OpenCode, Antigravity, Pi, Cursor, and GitHub Copilot.

## Zero-install comparison

Run once to scan your local logs, strip prompts/code/secrets locally, and open your benchmark & insights page:

```sh
npx @getmi/skills try
# or
bunx @getmi/skills try
pnpm dlx @getmi/skills try
yarn dlx @getmi/skills try
```

## Common commands

```sh
npx @getmi/skills add owner/repo --skill <slug>
npx @getmi/skills stats --period 7d
npx @getmi/skills audit
npx @getmi/skills prune
npx @getmi/skills remove <slug>
npx @getmi/skills recommend
npx @getmi/skills improve
npx @getmi/skills list
npx @getmi/skills overlaps
npx @getmi/skills inspect <slug>
npx @getmi/skills diff <a> <b>
npx @getmi/skills check <path>
npx @getmi/skills browse
npx @getmi/skills login
npx @getmi/skills share
npx @getmi/skills auto run --hygiene
npx @getmi/skills mcp
```

Or install permanently with Homebrew:

```sh
brew install getmi-dev/tap/skills
```
