/**
 * Lightweight, Worker-safe lexical similarity & overlap detector for skills, agents, and rules.
 * Combines normalized domain tokens, slug/tag overlap, and description/body shingles.
 */

const STOPWORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "into", "when", "your", "you", "are", "not",
  "use", "using", "used", "can", "will", "should", "must", "always", "never", "only", "make", "sure",
  "have", "has", "had", "was", "were", "been", "being", "about", "after", "before", "over", "under",
  "also", "more", "most", "some", "any", "all", "each", "other", "than", "then", "them", "they", "their",
  "skill", "agent", "rule", "tool", "file", "files", "code", "run", "running", "check", "checks",
  "user", "users", "task", "tasks", "work", "workflow", "project", "repo", "repository",
])

export interface SimilarityDoc {
  readonly id: string
  readonly slug: string
  readonly name: string
  readonly description: string
  readonly content: string
  readonly tags?: ReadonlyArray<string>
}

export interface SimilarityMatch {
  readonly id: string
  readonly score: number
  readonly sharedTokens: ReadonlyArray<string>
}

export function extractDomainTokens(doc: Pick<SimilarityDoc, "slug" | "name" | "description" | "content" | "tags">): Set<string> {
  const combined = [
    doc.slug,
    doc.name,
    doc.description,
    ...(doc.tags ?? []),
    doc.content.slice(0, 4_000),
  ]
    .join(" ")
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/[^a-z0-9#+.-]+/g, " ")

  const tokens = new Set<string>()
  for (const raw of combined.split(/\s+/)) {
    const clean = raw.replace(/^[.-]+|[.-]+$/g, "")
    if (clean.length < 3 || STOPWORDS.has(clean)) continue
    if (/^\d+$/.test(clean)) continue
    tokens.add(clean)
  }
  return tokens
}

export function computeDocSimilarity(
  a: Pick<SimilarityDoc, "slug" | "name" | "description" | "content" | "tags">,
  b: Pick<SimilarityDoc, "slug" | "name" | "description" | "content" | "tags">,
): { readonly score: number; readonly sharedTokens: ReadonlyArray<string> } {
  const setA = extractDomainTokens(a)
  const setB = extractDomainTokens(b)
  if (setA.size === 0 || setB.size === 0) return { score: 0, sharedTokens: [] }

  const shared: string[] = []
  for (const token of setA) {
    if (setB.has(token)) shared.push(token)
  }
  const union = setA.size + setB.size - shared.length
  const jaccard = union > 0 ? shared.length / union : 0

  // Small boost when slugs or tags directly overlap
  const slugA = new Set(a.slug.toLowerCase().split(/[-_/]+/).filter((t) => t.length >= 3))
  const slugB = new Set(b.slug.toLowerCase().split(/[-_/]+/).filter((t) => t.length >= 3))
  let slugShared = 0
  for (const part of slugA) {
    if (slugB.has(part)) slugShared++
  }
  const slugBoost = slugA.size > 0 && slugB.size > 0 ? (slugShared / Math.max(slugA.size, slugB.size)) * 0.25 : 0

  const score = Math.min(1, Math.round((jaccard + slugBoost) * 1000) / 1000)
  return { score, sharedTokens: shared.sort().slice(0, 12) }
}

export function findSimilarDocs(
  target: SimilarityDoc,
  candidates: ReadonlyArray<SimilarityDoc>,
  options: { readonly minScore?: number; readonly limit?: number } = {},
): SimilarityMatch[] {
  const minScore = options.minScore ?? 0.18
  const limit = options.limit ?? 5
  const matches: SimilarityMatch[] = []

  for (const candidate of candidates) {
    if (candidate.id === target.id) continue
    const { score, sharedTokens } = computeDocSimilarity(target, candidate)
    if (score >= minScore) {
      matches.push({ id: candidate.id, score, sharedTokens })
    }
  }

  return matches
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
    .slice(0, limit)
}
