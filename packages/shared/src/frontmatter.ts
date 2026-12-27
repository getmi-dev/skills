import YAML from "yaml"

export interface ParsedFrontmatter {
  readonly name?: string
  readonly description?: string
  readonly tags: ReadonlyArray<string>
  readonly data: Readonly<Record<string, unknown>>
  readonly body: string
}

/**
 * Safely parses a YAML document into an object/value, returning null on invalid input.
 */
export function parseYaml(raw: string): unknown {
  const cleaned = raw.replace(/^\uFEFF/, "")
  try {
    return YAML.parse(cleaned)
  } catch {
    return null
  }
}

/**
 * Parses YAML frontmatter (`--- ... ---`) using the `yaml` parser.
 * Supports block arrays, multiline scalars (`>` / `|`), quoted apostrophes, and UTF-8 BOM.
 */
export function parseFrontmatter(content: string): ParsedFrontmatter {
  const cleaned = content.replace(/^\uFEFF/, "")
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(cleaned)
  if (!match) {
    return { tags: [], data: {}, body: cleaned }
  }

  const rawYaml = match[1] ?? ""
  const body = cleaned.slice(match[0].length)
  const parsed = parseYaml(rawYaml)
  const data =
    parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {}

  const name = typeof data.name === "string" && data.name.trim() ? data.name.trim() : undefined
  const description =
    typeof data.description === "string" && data.description.trim()
      ? data.description.replace(/\s+/g, " ").trim()
      : undefined

  let tags: string[] = []
  if (Array.isArray(data.tags)) {
    tags = data.tags
      .map((t) => String(t ?? "").trim().toLowerCase())
      .filter(Boolean)
  } else if (typeof data.tags === "string") {
    tags = data.tags
      .split(",")
      .map((t) => t.trim().toLowerCase())
      .filter(Boolean)
  }

  return {
    ...(name ? { name } : {}),
    ...(description ? { description } : {}),
    tags,
    data,
    body,
  }
}

/**
 * Strips illegal XML 1.0 control characters and escapes XML special entities.
 */
export function escapeXml(value: string): string {
  const cleaned = value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
  return cleaned
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;")
}
