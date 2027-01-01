// Shared Worker-safe wire types for skills CLI, core, and community web platform.
// Keeps visibility & sourceType clean so private teams/orgs can layer onto the same model later.

export type CatalogItemKind = "skill" | "agent" | "plugin" | "tool" | "rule" | "permission" | "mcp"
export type CatalogVisibility = "public" | "org" | "team"
export type CatalogSourceType = "github" | "hosted"
export type GitProvider = "github"
export type ClaimStatus = "unclaimed" | "claimed" | "opted_out"
export type DiscoveredVia = "curated_seed" | "github_crawl" | "lockfile_mine" | "telemetry" | "user_submit"
export type SecurityStatus = "clean" | "warn" | "quarantine" | "block"
export type TelemetryConfidence = "none" | "warming_up" | "verified"

export const SUPPORTED_GIT_PROVIDERS: ReadonlyArray<GitProvider> = ["github"]

export function isSupportedGitProvider(value: string): value is GitProvider {
  return (SUPPORTED_GIT_PROVIDERS as ReadonlyArray<string>).includes(value)
}

export interface SkillSecurityFinding {
  readonly code: string
  readonly severity: "warn" | "quarantine" | "block"
  readonly layer: "secrets" | "shell_exfil" | "prompt_injection" | "sibling_files"
  readonly message: string
  readonly file?: string
}

export interface SkillSecurityScanResult {
  readonly status: SecurityStatus
  readonly ok: boolean
  readonly hasBundledScripts: boolean
  readonly findings: ReadonlyArray<SkillSecurityFinding>
}

export const CATALOG_ITEM_KINDS: ReadonlyArray<CatalogItemKind> = [
  "skill",
  "agent",
  "plugin",
  "tool",
  "rule",
  "permission",
  "mcp",
]

export function isCatalogItemKind(value: string): value is CatalogItemKind {
  return (CATALOG_ITEM_KINDS as ReadonlyArray<string>).includes(value)
}

export type HarnessId =
  | "claude"
  | "codex"
  | "opencode"
  | "antigravity"
  | "pi"
  | "cursor"
  | "copilot"
  | "mi"
  | (string & {})

// ── Privacy-Preserving Telemetry & Public Stats Wire Contract ────────────────

export interface UsageBucket {
  readonly harness: string
  readonly model: string
  readonly turns: number
  readonly inputTokens: number
  readonly outputTokens: number
  readonly cacheReadTokens?: number
  readonly cacheWriteTokens?: number
  /** Total prompt input tokens across cache-reporting turns only (prevents dilution from turns without cache breakdown). */
  readonly cacheInputTokens?: number
  readonly reasoningTokens?: number
  readonly costUsd?: number
  readonly undoneTurns?: number
  readonly changedFileTurns?: number
  readonly diffKeptTurns?: number
  readonly diffCheckedTurns?: number
}

export interface FrictionCount {
  readonly key: string
  readonly count: number
  readonly sessions: number
}

export interface ToolUsageBucket {
  readonly name: string
  readonly calls: number
  readonly errors: number
  readonly sessions: number
}

export interface McpUsageBucket {
  readonly server: string
  readonly calls: number
  readonly errors: number
  readonly tools: number
  readonly sessions: number
}

export interface SkillHarnessUsageSignal {
  readonly harness: string
  readonly invocations: number
  readonly steered?: number
  readonly undone?: number
  readonly diffKept?: number
  readonly diffChecked?: number
}

export interface SkillUsageSignal {
  /** Local or canonical slug (e.g. "python-pytest") */
  readonly slug: string
  /** Canonical GitHub repo if resolved from git remote or skills-lock.json (e.g. "vercel-labs/agent-skills") */
  readonly githubRepo?: string
  /** Path inside the GitHub repo (e.g. "skills/python-pytest/SKILL.md") */
  readonly githubPath?: string
  /** Optional 64-char SHA-256 hex of normalizeContentForHash(SKILL.md) for unambiguous local-skill matching. */
  readonly contentHash?: string
  readonly kind: CatalogItemKind
  readonly invocations: number
  readonly sessions: number
  readonly harnesses: ReadonlyArray<string>
  /** Optional exact per-harness breakdown when reported by newer CLI versions. */
  readonly byHarness?: ReadonlyArray<SkillHarnessUsageSignal>
  readonly steered?: number
  readonly undone?: number
  readonly diffKept?: number
  readonly diffChecked?: number
}

export interface SubagentUsageBucket {
  readonly role: string
  readonly harness: string
  readonly runs: number
  readonly succeeded: number
  readonly failed: number
}

export interface UploadPrivacyOptions {
  /** "attributed" attaches to your /u/<handle> profile; "anonymous" contributes only to global pulse. */
  readonly mode: "attributed" | "anonymous"
  /** When true, omits USD cost fields from the upload payload. */
  readonly hideCost?: boolean
  /** When true, opts into public community leaderboards & badges (only applies in attributed mode). */
  readonly leaderboardOptIn?: boolean
}

export interface PayloadAttestation {
  readonly keyId: string
  readonly publicKey: string
  readonly prevRollupHash?: string
  readonly payloadHash: string
  readonly signature: string
  readonly signedAt: string
}

export interface DeviceKeySummary {
  readonly keyId: string
  readonly deviceId: string
  readonly publicKey: string
  readonly lastRollupHash: string | null
  readonly lastWeek: string | null
  readonly createdAt: string
  readonly revokedAt: string | null
}

export interface TrustEventRecord {
  readonly id: string
  readonly week: string
  readonly contributorHash: string
  readonly userId: string | null
  readonly eventType: string
  readonly severity: string
  readonly reasonCode: string
  readonly details: Readonly<Record<string, unknown>>
  readonly createdAt: string
}

export interface TrustStatusResponse {
  readonly tiers: {
    readonly tier0: number
    readonly tier1: number
    readonly tier2: number
  }
  readonly totalValidRollups: number
  readonly totalQuarantinedRollups: number
  readonly activeDeviceKeys: number
  readonly authenticated: boolean
  readonly user?: {
    readonly handle: string
    readonly maxTrustTier: 0 | 1 | 2
    readonly githubAccountAgeDays: number | null
    readonly devices: ReadonlyArray<DeviceKeySummary>
    readonly recentEvents: ReadonlyArray<TrustEventRecord>
  }
}

/**
 * Strictly sanitized weekly stats payload uploaded by `skills share`.
 * Contains ZERO prompts, source code, file paths, repo names, emails, or secrets.
 */
export interface PublicStatsUploadPayload {
  /** Schema version */
  readonly schemaVersion: 1
  /** ISO week e.g. "2026-W52" */
  readonly week: string
  /** Rotating anonymous contributor hash (HMAC or salted SHA-256 per week/month); never a permanent machine ID. */
  readonly contributorHash: string
  /** Optional opaque random per-device hex ID (never hostname/MAC) for multi-machine weekly merging. */
  readonly deviceId?: string
  /** Optional short user-chosen machine label (e.g. "work-laptop", max 32 chars). */
  readonly machineLabel?: string
  /** Visibility mode for this upload. */
  readonly mode: "attributed" | "anonymous"
  /** Optional opt-in to public leaderboards & badges (attributed mode only). */
  readonly leaderboardOptIn?: boolean
  /** Harnesses detected on this machine in this window. */
  readonly harnesses: ReadonlyArray<string>
  /** Whether `mi.db` enrichment data was included. */
  readonly hasMiEnrichment: boolean
  readonly sessions: number
  readonly turns: number
  readonly agentMs: number
  /** Optional wall-clock milliseconds for the reporting window. */
  readonly wallMs?: number
  readonly activeDays: number
  readonly currentStreakDays: number
  readonly longestStreakDays: number
  readonly usage: ReadonlyArray<UsageBucket>
  readonly quality: {
    readonly undone?: number
    readonly undoBase?: number
    readonly steered: number
    readonly changedFiles: number
    readonly diffKept?: number
    readonly diffChecked?: number
  }
  readonly time: {
    readonly prompts: number
    readonly promptWaitMs: number
    readonly questions: number
    readonly questionWaitMs: number
    readonly interruptedTurns: number
    readonly interruptedMs: number
    readonly failedTurns: number
    readonly failedMs: number
    readonly loopingTurns: number
  }
  readonly tools: {
    readonly totalCalls: number
    readonly totalErrors: number
    readonly topTools: ReadonlyArray<ToolUsageBucket>
    readonly mcpServers: ReadonlyArray<McpUsageBucket>
    readonly topBashPrefixes: ReadonlyArray<FrictionCount>
  }
  readonly friction: {
    readonly denied: ReadonlyArray<FrictionCount>
    readonly failedCommands: ReadonlyArray<FrictionCount>
  }
  readonly subagents: ReadonlyArray<SubagentUsageBucket>
  readonly skills: ReadonlyArray<SkillUsageSignal>
  /** Optional Ed25519 device signature & hash-chain attestation. */
  readonly attestation?: PayloadAttestation
  /** Optional provenance flag for historical backfill batches. */
  readonly ingestSource?: "live" | "backfill"
  /** Optional CLI version string. */
  readonly clientVersion?: string
}

export interface BackfillBatchUploadPayload {
  readonly schemaVersion: 1
  readonly source: "backfill"
  readonly weeks: ReadonlyArray<PublicStatsUploadPayload>
}

// ── GitHub-First Catalog & Collaboration Types ───────────────────────────────

export interface DiffLine {
  readonly type: "context" | "add" | "remove"
  readonly oldLine: number | null
  readonly newLine: number | null
  readonly text: string
}

export interface CatalogItem {
  readonly id: string
  readonly slug: string
  readonly name: string
  readonly kind: CatalogItemKind
  readonly visibility: CatalogVisibility
  readonly orgId?: string | null
  readonly licenseSpdx?: string | null
  readonly sourceType: CatalogSourceType
  readonly gitProvider: GitProvider
  readonly namespace: string
  readonly description: string
  readonly content: string
  readonly contentHash: string
  readonly tags: ReadonlyArray<string>
  readonly githubRepo: string | null
  readonly githubPath: string | null
  readonly githubRef: string | null
  readonly githubUrl: string | null
  readonly upstreamItemId: string | null
  readonly upstreamRepo: string | null
  readonly upstreamHash: string | null
  readonly baseDrifted: boolean
  readonly authorHandle: string | null
  readonly preferredHarness: string | null
  readonly preferredModel: string | null
  readonly claimStatus: ClaimStatus
  readonly claimedAt: string | null
  readonly discoveredVia: DiscoveredVia
  readonly qualityScore: number
  readonly securityStatus: SecurityStatus
  readonly securityFindings: ReadonlyArray<SkillSecurityFinding>
  readonly hasBundledScripts: boolean
  readonly verifiedOrg: boolean
  readonly lockfileRefs: number
  readonly mirrorCount: number
  readonly githubPushedAt: string | null
  readonly duplicateOfItemId: string | null
  readonly telemetryConfidence: TelemetryConfidence
  readonly invocations: number
  readonly uniqueUsers: number
  readonly steered: number
  readonly steeredRate: number
  readonly undone?: number
  readonly undoRate?: number | null
  readonly diffKeptRate: number | null
  readonly stars: number
  readonly forks: number
  readonly lastUsedWeek: string | null
  readonly updatedAt: string
  readonly createdAt: string
}

export interface ClaimableItemSummary {
  readonly id: string
  readonly slug: string
  readonly name: string
  readonly kind: CatalogItemKind
  readonly githubRepo: string
  readonly githubPath: string | null
  readonly stars: number
  readonly invocations: number
  readonly uniqueUsers: number
  readonly telemetryConfidence: TelemetryConfidence
}

export interface CrawlerBatchItemInput {
  readonly slug: string
  readonly name: string
  readonly kind: CatalogItemKind
  readonly description: string
  readonly content: string
  readonly tags?: ReadonlyArray<string>
  readonly githubRepo: string
  readonly githubPath: string
  readonly githubRef?: string
  readonly upstreamRepo?: string | null
  readonly authorHandle?: string | null
  readonly githubOwnerId?: string | null
  readonly githubCreatedAt?: string | null
  readonly githubPushedAt?: string | null
  readonly stars?: number
  readonly forks?: number
  readonly repoContributors?: number
  readonly lockfileRefs?: number
  readonly verifiedOrg?: boolean
  readonly discoveredVia?: DiscoveredVia
  readonly siblingFiles?: ReadonlyArray<{ readonly path: string; readonly content?: string }>
}

export interface CrawlerBatchRejectionInput {
  readonly repo: string
  readonly reasonCode: string
  readonly details?: string
  readonly permanent?: boolean
}

export interface CrawlerBatchRequest {
  readonly items?: ReadonlyArray<CrawlerBatchItemInput>
  readonly rejections?: ReadonlyArray<CrawlerBatchRejectionInput>
  readonly lockfileCounts?: Readonly<Record<string, number>>
  readonly queueUpdates?: ReadonlyArray<{
    readonly repo: string
    readonly status: "done" | "failed" | "skipped"
    readonly etag?: string | null
    readonly error?: string | null
    readonly nextCrawlAt?: string
  }>
}

export interface SimilarCatalogItem {
  readonly item: Pick<
    CatalogItem,
    | "id"
    | "slug"
    | "name"
    | "kind"
    | "githubRepo"
    | "githubUrl"
    | "authorHandle"
    | "invocations"
    | "steeredRate"
    | "undoRate"
    | "description"
  >
  readonly score: number
  readonly sharedTokens: ReadonlyArray<string>
}

export interface CommunityBadge {
  readonly id: string
  readonly label: string
  readonly description: string
  readonly earnedAt: string
}

export interface PublicProfile {
  readonly handle: string
  readonly displayName: string
  readonly avatarUrl: string | null
  readonly githubUrl: string
  readonly leaderboardOptIn: boolean
  readonly hideCost: boolean
  readonly badges: ReadonlyArray<CommunityBadge>
  readonly totals: {
    readonly weeksShared: number
    readonly sessions: number
    readonly turns: number
    readonly agentMs: number
    readonly totalCostUsd: number | null
    readonly cacheHitRate: number | null
    readonly diffKeptRate: number | null
    readonly currentStreakDays: number
    readonly longestStreakDays: number
  }
  readonly harnesses: ReadonlyArray<{ readonly harness: string; readonly turns: number; readonly sharePct: number }>
  readonly topSkills: ReadonlyArray<{ readonly slug: string; readonly githubRepo: string | null; readonly uses: number }>
  readonly mcpServers?: ReadonlyArray<{
    readonly server: string
    readonly calls: number
    readonly errors: number
    readonly tools: number
    readonly sessions: number
  }>
  readonly topTools?: ReadonlyArray<{
    readonly name: string
    readonly calls: number
    readonly errors: number
    readonly sessions: number
    readonly specialized: boolean
  }>
  readonly failedCommands?: ReadonlyArray<{
    readonly key: string
    readonly count: number
    readonly totalRuns: number | null
    readonly failureRate: number | null
    readonly sessions: number
  }>
  readonly deniedCommands?: ReadonlyArray<{
    readonly key: string
    readonly count: number
    readonly sessions: number
  }>
  readonly publishedItems: ReadonlyArray<CatalogItem>
}

// ── Tools, MCP Servers & Failing Commands Explorer Wire Contract ─────────────

export type ToolExplorerKind = "mcp" | "specialized" | "builtin"
export type ToolExplorerSort = "calls" | "developers" | "errorRate" | "sessions"

export interface ExplorerDeveloperFacet {
  readonly handle: string
  readonly displayName: string
}

export interface ToolExplorerDeveloper {
  readonly handle: string
  readonly displayName: string
  readonly calls: number
  readonly errors: number
  readonly errorRate: number
  readonly sessions: number
  readonly harnesses: ReadonlyArray<string>
}

export interface ToolExplorerItem {
  readonly id: string
  readonly kind: ToolExplorerKind
  readonly name: string
  readonly calls: number
  readonly errors: number
  readonly errorRate: number
  readonly sessions: number
  readonly toolsCount: number | null
  readonly contributors: number
  readonly anonymousContributors: number
  readonly harnesses: ReadonlyArray<string>
  readonly developers: ReadonlyArray<ToolExplorerDeveloper>
  readonly weeklyTrend: ReadonlyArray<{
    readonly week: string
    readonly calls: number
    readonly errors: number
    readonly sessions: number
    readonly contributors: number
  }>
  readonly byHarness: ReadonlyArray<{
    readonly harness: string
    readonly calls: number
    readonly sharePct: number
    readonly contributors: number
  }>
}

export interface ToolsExplorerResponse {
  readonly weeks: number
  readonly filters: {
    readonly kind: ToolExplorerKind | "all"
    readonly harness: string | null
    readonly handle: string | null
    readonly q: string | null
    readonly sort: ToolExplorerSort
  }
  readonly facets: {
    readonly harnesses: ReadonlyArray<string>
    readonly developers: ReadonlyArray<ExplorerDeveloperFacet>
  }
  readonly totals: {
    readonly totalCalls: number
    readonly totalErrors: number
    readonly errorRate: number
    readonly mcpServers: number
    readonly specializedTools: number
    readonly builtinTools: number
    readonly contributors: number
  }
  readonly items: ReadonlyArray<ToolExplorerItem>
}

export type CommandExplorerKind = "failed" | "denied"
export type CommandExplorerSort = "failures" | "failureRate" | "developers" | "sessions"

export interface CommandExplorerDeveloper {
  readonly handle: string
  readonly displayName: string
  readonly count: number
  readonly totalRuns: number | null
  readonly failureRate: number | null
  readonly sessions: number
  readonly harnesses: ReadonlyArray<string>
}

export interface CommandExplorerItem {
  readonly id: string
  readonly kind: CommandExplorerKind
  readonly command: string
  readonly count: number
  readonly totalRuns: number | null
  readonly failureRate: number | null
  readonly sessions: number
  readonly contributors: number
  readonly anonymousContributors: number
  readonly harnesses: ReadonlyArray<string>
  readonly developers: ReadonlyArray<CommandExplorerDeveloper>
  readonly weeklyTrend: ReadonlyArray<{
    readonly week: string
    readonly count: number
    readonly totalRuns: number | null
    readonly sessions: number
    readonly contributors: number
  }>
  readonly byHarness: ReadonlyArray<{
    readonly harness: string
    readonly count: number
    readonly sharePct: number
    readonly contributors: number
  }>
  readonly relatedCatalog: ReadonlyArray<{
    readonly id: string
    readonly name: string
    readonly kind: CatalogItemKind
    readonly githubRepo: string | null
  }>
}

export interface CommandsExplorerResponse {
  readonly weeks: number
  readonly filters: {
    readonly kind: CommandExplorerKind | "all"
    readonly harness: string | null
    readonly handle: string | null
    readonly q: string | null
    readonly sort: CommandExplorerSort
  }
  readonly facets: {
    readonly harnesses: ReadonlyArray<string>
    readonly developers: ReadonlyArray<ExplorerDeveloperFacet>
  }
  readonly totals: {
    readonly totalFailures: number
    readonly totalDenied: number
    readonly totalBashRuns: number
    readonly overallFailureRate: number | null
    readonly failedCommands: number
    readonly deniedCommands: number
    readonly contributors: number
  }
  readonly items: ReadonlyArray<CommandExplorerItem>
}

// ── Give-to-Get Community Benchmarks Wire Contract ───────────────────────────

export interface PercentileDistribution {
  readonly sampleSize: number
  readonly p25: number
  readonly p50: number
  readonly p75: number
  readonly p90: number
}

export interface HarnessBenchmark {
  readonly harness: string
  readonly contributors: number
  readonly turns: number
  readonly medianCacheHitRate: number | null
  readonly medianDiffKeptRate: number | null
}

export interface ModelBenchmark {
  readonly harness: string
  readonly model: string
  readonly contributors: number
  readonly turns: number
  readonly medianCacheHitRate: number | null
  readonly medianDiffKeptRate: number | null
}

export interface CommunitySkillBenchmark {
  readonly id: string
  readonly slug: string
  readonly name: string
  readonly kind: CatalogItemKind
  readonly description: string
  readonly tags: ReadonlyArray<string>
  readonly tokens: ReadonlyArray<string>
  readonly githubRepo: string | null
  readonly githubUrl: string | null
  readonly authorHandle: string | null
  readonly preferredHarness: string | null
  readonly preferredModel: string | null
  readonly invocations: number
  readonly uniqueUsers: number
  readonly steeredRate: number
  readonly undoRate?: number | null
  readonly diffKeptRate: number | null
}

export interface CommunityBenchmarksResponse {
  readonly weeks: number
  readonly generatedAt: string
  readonly sample: {
    readonly contributors: number
    readonly rollups: number
    readonly weeksIncluded: ReadonlyArray<string>
  }
  readonly percentiles: {
    readonly cacheHitRate: PercentileDistribution | null
    readonly diffKeptRate: PercentileDistribution | null
    readonly steeredRate: PercentileDistribution | null
    readonly undoRate?: PercentileDistribution | null
    readonly turnsPerWeek: PercentileDistribution | null
  }
  readonly harnesses: ReadonlyArray<HarnessBenchmark>
  readonly models: ReadonlyArray<ModelBenchmark>
  readonly lowFrictionSkills: ReadonlyArray<CommunitySkillBenchmark>
}

export type BenchmarkMetricKey = "cacheHitRate" | "diffKeptRate" | "steeredRate" | "undoRate" | "turnsPerWeek"

export interface SanitizedLocalSkillSummary {
  readonly slug: string
  readonly name?: string
  readonly kind?: CatalogItemKind
  readonly description?: string
  readonly tags?: ReadonlyArray<string>
  readonly githubRepo?: string | null
  readonly invocations?: number
  readonly steeredRate?: number | null
  readonly undoRate?: number | null
}

export interface SanitizedModelSummary {
  readonly harness: string
  readonly model: string
  readonly turns: number
  readonly cacheHitRate?: number | null
  readonly diffKeptRate?: number | null
}

export interface BenchmarkCompareRequest {
  readonly weeks?: number
  readonly cacheHitRate?: number | null
  readonly diffKeptRate?: number | null
  readonly steeredRate?: number | null
  readonly undoRate?: number | null
  readonly turnsPerWeek?: number | null
  readonly harnesses?: ReadonlyArray<string>
  readonly models?: ReadonlyArray<SanitizedModelSummary>
  readonly skills?: ReadonlyArray<SanitizedLocalSkillSummary>
  readonly topBashPrefixes?: ReadonlyArray<string>
  readonly mcpServers?: ReadonlyArray<string>
  readonly failedCommands?: ReadonlyArray<string>
}

export interface BenchmarkMetricDelta {
  readonly metric: BenchmarkMetricKey
  readonly label: string
  readonly direction: "higher_is_better" | "lower_is_better" | "neutral"
  readonly localValue: number
  readonly communityMedian: number
  readonly delta: number
  /** Exact empirical percentile rank (0-100) or interpolated percentile from distribution. */
  readonly percentile: number
  readonly percentileLabel: string
  readonly distribution: PercentileDistribution
}

export interface ModelFitOpportunity {
  readonly harness: string
  readonly model: string
  readonly metric: "cacheHitRate" | "diffKeptRate"
  readonly localRate: number
  readonly communityMedian: number
  readonly delta: number
  readonly localTurns: number
  readonly communityContributors: number
  readonly recommendation: string
}

export interface SkillUpgradeSuggestion {
  readonly localSlug: string
  readonly localName: string
  readonly localGithubRepo: string | null
  readonly localSteeredRate: number | null
  readonly localUndoRate: number | null
  readonly communitySkill: CommunitySkillBenchmark
  readonly similarityScore: number
  readonly sharedTokens: ReadonlyArray<string>
  readonly reason: string
}

export interface BenchmarkCompareResponse {
  readonly weeks: number
  readonly sample: CommunityBenchmarksResponse["sample"]
  readonly metrics: ReadonlyArray<BenchmarkMetricDelta>
  readonly modelFit: ReadonlyArray<ModelFitOpportunity>
  readonly skillUpgrades: ReadonlyArray<SkillUpgradeSuggestion>
  readonly recommendations?: ReadonlyArray<PeerRecommendation>
}

export interface RecommendationsRequest {
  readonly weeks?: number
  readonly limit?: number
  readonly harnesses?: ReadonlyArray<string>
  readonly installedSlugs?: ReadonlyArray<string>
  readonly topBashPrefixes?: ReadonlyArray<string>
  readonly mcpServers?: ReadonlyArray<string>
  readonly failedCommands?: ReadonlyArray<string>
}

export type RecommendationReasonKind = "peer_pattern" | "friction_match" | "harness_fit"

export interface PeerRecommendation {
  readonly item: Pick<
    CatalogItem,
    | "id"
    | "slug"
    | "name"
    | "kind"
    | "description"
    | "githubRepo"
    | "githubUrl"
    | "authorHandle"
    | "invocations"
    | "uniqueUsers"
    | "steeredRate"
    | "diffKeptRate"
    | "stars"
    | "qualityScore"
    | "telemetryConfidence"
  >
  readonly score: number
  readonly reasonKind: RecommendationReasonKind
  readonly reason: string
  readonly matchingPeers: number
  readonly matchedSignals: ReadonlyArray<string>
}

export interface RecommendationsResponse {
  readonly weeks: number
  readonly peerPoolSize: number
  readonly items: ReadonlyArray<PeerRecommendation>
}

// ── Skill Author Analytics & Telemetry Wire Contract ─────────────────────────

export interface TelemetryTotals {
  readonly invocations: number
  readonly uniqueBuilders: number
  readonly steeredRate: number
  readonly undoRate?: number | null
  readonly diffKeptRate: number | null
}

export interface TelemetryWeekPoint {
  readonly week: string
  readonly invocations: number
  readonly uniqueBuilders: number
  readonly steeredRate: number
  readonly undoRate?: number | null
  readonly diffKeptRate: number | null
  readonly byHarness: Readonly<Record<string, number>>
}

export interface TelemetryHarnessBreakdown {
  readonly harness: string
  readonly invocations: number
  readonly sharePct: number
  readonly uniqueBuilders: number
  readonly steeredRate: number
  readonly undoRate?: number | null
  readonly diffKeptRate: number | null
}

export interface SkillForkComparison {
  readonly relation: "upstream" | "fork"
  readonly itemId: string
  readonly name: string
  readonly slug: string
  readonly githubRepo: string | null
  readonly authorHandle: string | null
  readonly baseDrifted: boolean
  readonly invocations: number
  readonly uniqueBuilders: number
  readonly steeredRate: number
  readonly undoRate?: number | null
  readonly diffKeptRate: number | null
  readonly deltas: {
    readonly steeredRateDelta: number
    readonly undoRateDelta?: number | null
    readonly diffKeptRateDelta: number | null
  }
  readonly summary: string
}

export interface SkillTelemetryResponse {
  readonly itemId: string
  readonly slug: string
  readonly githubRepo: string | null
  readonly weeks: number
  readonly totals: TelemetryTotals
  readonly weeklyTrend: ReadonlyArray<TelemetryWeekPoint>
  readonly byHarness: ReadonlyArray<TelemetryHarnessBreakdown>
  readonly forkComparisons: ReadonlyArray<SkillForkComparison>
}

export interface AuthorSkillTelemetrySummary {
  readonly itemId: string
  readonly name: string
  readonly slug: string
  readonly kind: CatalogItemKind
  readonly githubRepo: string | null
  readonly invocations: number
  readonly uniqueBuilders: number
  readonly steeredRate: number
  readonly undoRate?: number | null
  readonly diffKeptRate: number | null
  readonly topHarness: string | null
  readonly weeklyDeltaPct: number | null
  readonly forkCount: number
  readonly bestForkItemId?: string
  readonly bestForkSummary?: string
}

export interface AuthorTelemetryResponse {
  readonly handle: string
  readonly weeks: number
  readonly totalSkills: number
  readonly totalInvocations: number
  readonly uniqueBuilders: number
  readonly weeklyTrend: ReadonlyArray<TelemetryWeekPoint>
  readonly byHarness: ReadonlyArray<TelemetryHarnessBreakdown>
  readonly skills: ReadonlyArray<AuthorSkillTelemetrySummary>
}

// ── Cross-Machine Personal History Wire Contract ─────────────────────────────

export interface ProfileHistoryMachine {
  readonly deviceId: string
  readonly label: string | null
  readonly lastWeek: string
  readonly totalTurns: number
  readonly totalSessions: number
  readonly weeksActive: number
}

export interface ProfileHistoryWeekPoint {
  readonly week: string
  readonly sessions: number
  readonly turns: number
  readonly inputTokens: number
  readonly outputTokens: number
  readonly cacheReadTokens: number
  readonly cacheHitRate: number | null
  readonly costUsd?: number
  readonly activeDays: number
  readonly steered: number
  readonly undone: number | null
  readonly diffKept: number | null
  readonly diffChecked: number | null
  readonly harnesses: ReadonlyArray<string>
  readonly machineCount: number
  readonly machines: ReadonlyArray<string>
}

export interface ProfileHistoryTotals {
  readonly weeksActive: number
  readonly totalMachines: number
  readonly totalSessions: number
  readonly totalTurns: number
  readonly totalTokens: number
  readonly avgCacheHitRate: number | null
  readonly bestStreakDays: number
}

export interface ProfileHistoryResponse {
  readonly handle: string
  readonly weeks: number
  readonly hideCost: boolean
  readonly machines: ReadonlyArray<ProfileHistoryMachine>
  readonly timeline: ReadonlyArray<ProfileHistoryWeekPoint>
  readonly totals: ProfileHistoryTotals
}

// ── CLI Version Metadata Wire Contract ───────────────────────────────────────

export interface CliVersionMetaResponse {
  readonly cliVersion: string
  readonly minSupportedVersion: string
  readonly releaseUrl: string
}

// ── Custom App Integrations: Scoped API Keys, Webhooks & External Ingest ─────

export const API_KEY_SCOPES = ["read:stats", "write:ingest", "manage:webhooks", "read:catalog"] as const
export type ApiKeyScope = (typeof API_KEY_SCOPES)[number]

export function isApiKeyScope(value: string): value is ApiKeyScope {
  return (API_KEY_SCOPES as ReadonlyArray<string>).includes(value)
}

export interface ApiKeySummary {
  readonly id: string
  readonly name: string
  readonly keyPrefix: string
  readonly scopes: ReadonlyArray<ApiKeyScope>
  readonly lastUsedAt: string | null
  readonly revokedAt: string | null
  readonly createdAt: string
}

export interface CreateApiKeyResponse {
  readonly ok: true
  readonly key: string
  readonly apiKey: ApiKeySummary
}

export const WEBHOOK_SUBSCRIPTION_EVENTS = ["rollup.ingested", "badge.earned"] as const
export type WebhookSubscriptionEvent = (typeof WEBHOOK_SUBSCRIPTION_EVENTS)[number]
export type WebhookEventType = WebhookSubscriptionEvent | "webhook.test"

export function isWebhookSubscriptionEvent(value: string): value is WebhookSubscriptionEvent {
  return (WEBHOOK_SUBSCRIPTION_EVENTS as ReadonlyArray<string>).includes(value)
}

export interface WebhookSummary {
  readonly id: string
  readonly url: string
  readonly events: ReadonlyArray<WebhookSubscriptionEvent>
  readonly active: boolean
  readonly lastDeliveredAt: string | null
  readonly lastStatusCode: number | null
  readonly createdAt: string
}

export interface CreateWebhookResponse {
  readonly ok: true
  readonly secret: string
  readonly webhook: WebhookSummary
}

export interface WebhookDeliveryRecord {
  readonly id: string
  readonly webhookId: string
  readonly eventType: WebhookEventType
  readonly statusCode: number | null
  readonly ok: boolean
  readonly error: string | null
  readonly deliveredAt: string
}

export interface ExternalIngestMetrics {
  readonly sessions: number
  readonly turns: number
  readonly inputTokens: number
  readonly outputTokens: number
  readonly cacheReadTokens?: number
  readonly costUsd?: number
  readonly activeDays?: number
  readonly steered?: number
  readonly undone?: number
  readonly diffKept?: number
  readonly diffChecked?: number
  readonly agentMs?: number
}

export interface ExternalIngestModelBucket {
  readonly model: string
  readonly turns: number
  readonly inputTokens?: number
  readonly outputTokens?: number
  readonly cacheReadTokens?: number
  readonly costUsd?: number
}

export interface ExternalIngestToolBucket {
  readonly name: string
  readonly calls: number
  readonly errors?: number
  readonly sessions?: number
}

export interface ExternalIngestSkillSignal {
  readonly slug: string
  readonly invocations: number
  readonly githubRepo?: string
  readonly kind?: CatalogItemKind
  readonly sessions?: number
}

export interface ExternalIngestRequest {
  readonly appName: string
  readonly week?: string
  readonly deviceId?: string
  readonly machineLabel?: string
  readonly hideCost?: boolean
  readonly leaderboardOptIn?: boolean
  readonly metrics: ExternalIngestMetrics
  readonly models?: ReadonlyArray<ExternalIngestModelBucket>
  readonly tools?: ReadonlyArray<ExternalIngestToolBucket>
  readonly skills?: ReadonlyArray<ExternalIngestSkillSignal>
}

// ── Private GitHub Organizations & Unified Sync Queue Types ──────────────────

export type OrgRole = "owner" | "member"
export type OrgSyncStatus = "idle" | "queued" | "syncing" | "ready" | "error"
export type OrgCatalogSourceFilter = "all" | "org_repo" | "shared"

export interface OrganizationSummary {
  readonly id: string
  readonly slug: string
  readonly githubOrgId: string
  readonly githubLogin: string
  readonly displayName: string
  readonly avatarUrl: string | null
  readonly installationId: number | null
  readonly installationStatus: "active" | "suspended" | "removed"
  readonly syncStatus: OrgSyncStatus
  readonly syncError: string | null
  readonly repoCount: number
  readonly itemCount: number
  readonly memberCount: number
  readonly role: OrgRole
  readonly lastSyncedAt: string | null
  readonly createdAt: string
}

export interface OrganizationRepoSummary {
  readonly id: string
  readonly fullName: string
  readonly defaultBranch: string
  readonly isPrivate: boolean
  readonly itemCount: number
  readonly syncStatus: "pending" | "queued" | "syncing" | "ready" | "error"
  readonly syncError: string | null
  readonly lastPushedAt: string | null
  readonly lastSyncedAt: string | null
}

export interface OrganizationMemberSummary {
  readonly userId: string
  readonly handle: string
  readonly displayName: string
  readonly avatarUrl: string | null
  readonly role: OrgRole
  readonly verifiedAt: string
}

export interface OrganizationDetail extends OrganizationSummary {
  readonly repos: ReadonlyArray<OrganizationRepoSummary>
  readonly members: ReadonlyArray<OrganizationMemberSummary>
}

// ── Instant Compare Snapshots (`curl skills.getmi.dev/try | sh`) ─────────────

export interface CompareSnapshotSummary {
  readonly weeks: number
  readonly sessions: number
  readonly turns: number
  readonly agentHours: number
  readonly activeDays: number
  readonly currentStreakDays: number
  readonly cacheHitRate: number | null
  readonly diffKeptRate: number | null
  readonly steeredRate: number | null
  readonly undoRate: number | null
  readonly harnesses: ReadonlyArray<{
    readonly harness: string
    readonly turns: number
    readonly sharePct: number
    readonly diffKeptRate: number | null
  }>
  readonly models: ReadonlyArray<{
    readonly harness: string
    readonly model: string
    readonly turns: number
    readonly cacheHitRate: number | null
    readonly diffKeptRate: number | null
  }>
  readonly topTools: ReadonlyArray<{
    readonly name: string
    readonly calls: number
    readonly errors: number
  }>
  readonly topFailedCommands: ReadonlyArray<{
    readonly key: string
    readonly count: number
    readonly sessions: number
  }>
  readonly skillsUsed: ReadonlyArray<{
    readonly slug: string
    readonly name: string
    readonly kind: CatalogItemKind
    readonly invocations: number
    readonly steeredRate: number | null
  }>
  readonly localInventory: {
    readonly skills: number
    readonly agents: number
    readonly rules: number
    readonly mcpServers: number
    readonly unusedSkills?: number
    readonly unusedAgents?: number
    readonly overlaps?: number
    readonly parityGaps?: number
    readonly ruleTokens?: number
    readonly driftedCount?: number
  }
}

export interface CompareSnapshotInsight {
  readonly id: string
  readonly category: "strength" | "opportunity" | "friction" | "skill"
  readonly tone: "success" | "warning" | "destructive" | "neutral"
  readonly title: string
  readonly detail: string
  readonly action?: string
}

export interface CompareSnapshotRequest {
  readonly weeks?: number
  readonly summary: CompareSnapshotSummary
  readonly compareInput: BenchmarkCompareRequest
  readonly clientVersion?: string
}

export interface CompareSnapshotResponse {
  readonly id: string
  readonly url: string
  readonly handle: string | null
  readonly weeks: number
  readonly createdAt: string
  readonly expiresAt: string
  readonly summary: CompareSnapshotSummary
  readonly comparison: BenchmarkCompareResponse
  readonly insights: ReadonlyArray<CompareSnapshotInsight>
}

export interface DriftCheckInput {
  readonly slug: string
  readonly kind: CatalogItemKind
  readonly githubRepo?: string | null
  readonly normalizedContentHash?: string | null
}

export interface DriftRadarEntry {
  readonly slug: string
  readonly kind: CatalogItemKind
  readonly githubRepo: string | null
  readonly catalogItemId: string
  readonly status: "up_to_date" | "upstream_updated" | "better_fork_available"
  readonly upstreamHash: string | null
  readonly upstreamSteeredRate: number
  readonly upstreamInvocations: number
  readonly betterFork?: {
    readonly id: string
    readonly slug: string
    readonly githubRepo: string | null
    readonly steeredRate: number
    readonly diffKeptRate: number | null
    readonly invocations: number
    readonly uniqueUsers: number
  }
}

export interface DriftRadarResponse {
  readonly checked: number
  readonly items: ReadonlyArray<DriftRadarEntry>
}

export type SyncQueueMessage =
  | {
      readonly type: "org_sync_installation"
      readonly orgId: string
      readonly installationId: number
    }
  | {
      readonly type: "org_sync_repo"
      readonly orgId: string
      readonly installationId: number
      readonly repoFullName: string
      readonly defaultBranch?: string
    }
  | {
      readonly type: "public_crawl_discovery"
      readonly maxRepos?: number
      readonly minStars?: number
    }
  | {
      readonly type: "public_crawl_repo"
      readonly repo: string
      readonly discoveredVia: DiscoveredVia
      readonly minStars?: number
    }
