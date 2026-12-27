// Deterministic index-time repo quality gates, static quality scoring (0-100),
// and telemetry confidence helpers for Mi Skills (GitHub-only, extensible for later Git providers).
import type {
  ClaimStatus,
  SecurityStatus,
  TelemetryConfidence,
} from "./types"

export const CRAWLER_MIN_STARS = 100
export const CRAWLER_MIN_REPO_AGE_DAYS = 30
export const CRAWLER_MIN_OWNER_AGE_DAYS = 90
export const OWNER_SUBMIT_MIN_REPO_AGE_DAYS = 30
export const CRAWLER_MAX_SKILLS_PER_REPO = 40
export const TELEMETRY_MIN_INVOCATIONS = 10
export const TELEMETRY_MIN_UNIQUE_USERS = 3

export const SPAM_SUFFIX_REGEX = /-(?:kit|pack|pro|helper|official)$/i

export const VERIFIED_SKILL_ORGS = new Set([
  "anthropics",
  "vercel-labs",
  "vercel",
  "openai",
  "cloudflare",
  "stripe",
  "supabase",
  "expo",
  "getmi-dev",
  "obra",
])

export function isVerifiedSkillOrg(ownerOrRepo: string): boolean {
  const owner = ownerOrRepo.trim().split("/")[0]?.toLowerCase() ?? ""
  return VERIFIED_SKILL_ORGS.has(owner)
}

/**
 * Classifies runtime telemetry confidence so untested or tiny-sample skills never
 * display misleading "0% steer" / "100% kept" outcome rates.
 */
export function computeTelemetryConfidence(invocations: number, uniqueUsers: number): TelemetryConfidence {
  if (invocations <= 0) return "none"
  if (invocations >= TELEMETRY_MIN_INVOCATIONS && uniqueUsers >= TELEMETRY_MIN_UNIQUE_USERS) {
    return "verified"
  }
  return "warming_up"
}

export interface StaticQualityScoreInput {
  readonly name: string
  readonly description: string
  readonly content: string
  readonly tags?: ReadonlyArray<string>
  readonly stars?: number
  readonly repoContributors?: number
  readonly verifiedOrg?: boolean
  readonly lockfileRefs?: number
  readonly githubPushedAt?: string | null
  readonly securityStatus?: SecurityStatus
  readonly hasBundledScripts?: boolean
  readonly claimStatus?: ClaimStatus
  readonly nowMs?: number
}

/**
 * Deterministic 0-100 static quality score computed purely from verifiable GitHub + content signals.
 * - Metadata & Structure: max 25
 * - Repo Reputation:      max 25
 * - Ecosystem Adoption:   max 20
 * - Freshness:            max 15
 * - Trust & Hygiene:      max 15
 */
export function computeStaticQualityScore(input: StaticQualityScoreInput): number {
  const nowMs = input.nowMs ?? Date.now()
  let score = 0

  // 1. Metadata & Structure (max 25)
  const hasFrontmatter = /^---\r?\n[\s\S]*?\r?\n---/.test(input.content.slice(0, 4096))
  const descLen = input.description.trim().length
  if (hasFrontmatter && input.name.trim().length >= 2 && descLen >= 20) {
    score += 12
  } else if (descLen >= 20) {
    score += 6
  }
  const contentLen = input.content.trim().length
  if (contentLen >= 300 && contentLen <= 12_000) {
    score += 8
  } else if (contentLen >= 120 && contentLen <= 40_000) {
    score += 4
  }
  if ((input.tags?.length ?? 0) > 0) {
    score += 5
  }

  // 2. Repo Reputation (max 25)
  const stars = Math.max(0, input.stars ?? 0)
  const contributors = Math.max(0, input.repoContributors ?? 0)
  score += Math.min(15, Math.round(Math.log10(stars + 1) * 6))
  score += Math.min(5, contributors)
  if (input.verifiedOrg) score += 5

  // 3. Ecosystem Adoption via public lockfile references (max 20)
  const lockfileRefs = Math.max(0, input.lockfileRefs ?? 0)
  score += Math.min(20, Math.round(Math.log10(lockfileRefs + 1) * 12))

  // 4. Freshness & Maintenance (max 15)
  if (input.githubPushedAt) {
    const pushedMs = Date.parse(input.githubPushedAt)
    if (Number.isFinite(pushedMs)) {
      const ageDays = Math.max(0, (nowMs - pushedMs) / 86_400_000)
      if (ageDays <= 30) score += 15
      else if (ageDays <= 90) score += 11
      else if (ageDays <= 180) score += 6
      else score += 2
    }
  } else {
    score += 4
  }

  // 5. Trust & Hygiene (max 15)
  const sec = input.securityStatus ?? "clean"
  if (sec === "clean") score += 10
  else if (sec === "warn") score += 4
  if (!input.hasBundledScripts) score += 3
  if (input.claimStatus === "claimed") score += 2

  return Math.max(0, Math.min(100, Math.round(score)))
}

export interface RepoGateMeta {
  readonly fullName: string
  readonly archived?: boolean
  readonly disabled?: boolean
  readonly sizeKb?: number
  readonly stars: number
  readonly createdAt?: string | null
  readonly ownerCreatedAt?: string | null
  readonly skillFileCount?: number
  readonly verifiedOrg?: boolean
}

export interface RepoGateOptions {
  readonly mode: "crawler" | "owner_submit" | "third_party_submit"
  readonly minStars?: number
  readonly nowMs?: number
  readonly allowlisted?: boolean
}

export type RepoGateDecision =
  | { readonly allowed: true; readonly quarantine: boolean; readonly reason?: string }
  | { readonly allowed: false; readonly reasonCode: string; readonly message: string; readonly permanent: boolean }

function daysSince(iso: string | null | undefined, nowMs: number): number | null {
  if (!iso) return null
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return null
  return Math.max(0, (nowMs - ms) / 86_400_000)
}

/**
 * Evaluates index-time repo quality gates before fetching skill contents.
 * - Crawler & third-party submissions: stars >= 100, repo age >= 30d, owner age >= 90d (unless allowlisted/verified org).
 * - Authenticated repo owners submitting their own repo: no star floor, requires repo age >= 30d.
 */
export function evaluateRepoQualityGate(meta: RepoGateMeta, options: RepoGateOptions): RepoGateDecision {
  const nowMs = options.nowMs ?? Date.now()
  const allowlisted = Boolean(options.allowlisted || meta.verifiedOrg || isVerifiedSkillOrg(meta.fullName))

  if (meta.archived) {
    return { allowed: false, reasonCode: "repo_archived", message: "Archived repositories are not indexed.", permanent: true }
  }
  if (meta.disabled) {
    return { allowed: false, reasonCode: "repo_disabled", message: "Disabled repositories are not indexed.", permanent: true }
  }
  if (meta.sizeKb !== undefined && meta.sizeKb <= 0) {
    return { allowed: false, reasonCode: "repo_empty", message: "Empty repositories are not indexed.", permanent: false }
  }

  const repoAgeDays = daysSince(meta.createdAt, nowMs)
  const ownerAgeDays = daysSince(meta.ownerCreatedAt, nowMs)
  const minStars = options.minStars ?? CRAWLER_MIN_STARS

  if (!allowlisted) {
    if (options.mode === "owner_submit") {
      if (repoAgeDays !== null && repoAgeDays < OWNER_SUBMIT_MIN_REPO_AGE_DAYS) {
        return {
          allowed: false,
          reasonCode: "repo_too_new",
          message: `Repository must be at least ${OWNER_SUBMIT_MIN_REPO_AGE_DAYS} days old before publishing (current age: ${Math.floor(repoAgeDays)}d).`,
          permanent: false,
        }
      }
    } else {
      if (meta.stars < minStars) {
        return {
          allowed: false,
          reasonCode: "stars_below_floor",
          message: `Repository has ${meta.stars} stars; automated indexing requires at least ${minStars} stars (or have the repo owner submit it directly after 30 days).`,
          permanent: false,
        }
      }
      if (repoAgeDays !== null && repoAgeDays < CRAWLER_MIN_REPO_AGE_DAYS) {
        return {
          allowed: false,
          reasonCode: "repo_too_new",
          message: `Repository must be at least ${CRAWLER_MIN_REPO_AGE_DAYS} days old for automated indexing (current age: ${Math.floor(repoAgeDays)}d).`,
          permanent: false,
        }
      }
      if (ownerAgeDays !== null && ownerAgeDays < CRAWLER_MIN_OWNER_AGE_DAYS) {
        return {
          allowed: false,
          reasonCode: "owner_too_new",
          message: `GitHub owner account must be at least ${CRAWLER_MIN_OWNER_AGE_DAYS} days old for automated indexing.`,
          permanent: false,
        }
      }
    }

    if (meta.skillFileCount !== undefined && meta.skillFileCount > CRAWLER_MAX_SKILLS_PER_REPO) {
      return {
        allowed: false,
        reasonCode: "bulk_skill_farm",
        message: `Repository contains ${meta.skillFileCount} skill files (max ${CRAWLER_MAX_SKILLS_PER_REPO} for non-allowlisted repos).`,
        permanent: false,
      }
    }

    const repoName = meta.fullName.split("/")[1] ?? meta.fullName
    if (SPAM_SUFFIX_REGEX.test(repoName) && meta.stars < minStars * 2 && (repoAgeDays === null || repoAgeDays < 60)) {
      return {
        allowed: true,
        quarantine: true,
        reason: "Flagged by spam-suffix heuristic; placed in quarantine for review.",
      }
    }
  }

  return { allowed: true, quarantine: false }
}
