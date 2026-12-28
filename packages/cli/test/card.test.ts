import { describe, expect, test } from "bun:test"
import { formatCardSnippets, runCard } from "../src/card"

describe("mi-share card CLI command", () => {
  test("formatCardSnippets outputs ready-to-paste profile, recap, and deduplicated skill badge Markdown", () => {
    const out = formatCardSnippets({
      handle: "@sem-dev",
      server: "https://skills.getmi.dev/",
      theme: "light",
      weeks: 4,
      linkedSkills: [
        { slug: "python-pytest", name: "python-pytest", githubRepo: "mi-community/agent-skills" },
        { slug: "python-pytest", name: "python-pytest", githubRepo: "mi-community/agent-skills" },
        { slug: "simplify-pr", name: "simplify-pr", githubRepo: "sem-dev/agent-skills" },
        { slug: "local-only", name: "local-only" },
      ],
    })

    expect(out).toContain(
      "[![@sem-dev Mi Skills stack card](https://skills.getmi.dev/api/v1/card/sem-dev.svg?theme=light)](https://skills.getmi.dev/u/sem-dev)",
    )
    expect(out).toContain(
      "[![@sem-dev Mi Skills 4-week recap](https://skills.getmi.dev/api/v1/recap/sem-dev.svg?weeks=4&theme=light)](https://skills.getmi.dev/u/sem-dev)",
    )
    expect(out).toContain(
      "[![Mi Skills: python-pytest](https://skills.getmi.dev/api/v1/badge/mi-community/agent-skills/python-pytest.svg?theme=light)](https://skills.getmi.dev/catalog/python-pytest)",
    )
    expect(out).toContain(
      "[![Mi Skills: simplify-pr](https://skills.getmi.dev/api/v1/badge/sem-dev/agent-skills/simplify-pr.svg?theme=light)](https://skills.getmi.dev/catalog/simplify-pr)",
    )
    expect(out).not.toContain("local-only")
    // Deduplicated
    expect(out.match(/python-pytest\.svg/g)?.length).toBe(1)
  })

  test("runCard validates --theme and returns 0 for --help", () => {
    expect(runCard(["--help"])).toBe(0)
    expect(runCard(["sem-dev", "--theme", "neon"])).toBe(2)
    expect(runCard(["sem-dev", "--layout", "bogus"])).toBe(2)
  })

  test("formatCardSnippets supports compact/strip/badge layouts, style, surface options, and auto theme <picture>", () => {
    const out = formatCardSnippets({
      handle: "sem-dev",
      server: "https://skills.getmi.dev",
      theme: "auto",
      layout: "badge",
      style: "for-the-badge",
      transparent: true,
      noBorder: true,
      weeks: 8,
      linkedSkills: [{ slug: "python-pytest", name: "python-pytest", githubRepo: "acme/skills" }],
    })
    expect(out).toContain("<picture>")
    expect(out).toContain('prefers-color-scheme: dark')
    expect(out).toContain("layout=badge&style=for-the-badge&transparent=true&border=false")
    expect(out).toContain("python-pytest.svg?theme=dark&style=for-the-badge")
  })
})
