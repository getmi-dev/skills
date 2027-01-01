// Local-first community benchmark comparison (`skills stats --compare` & `skills improve --compare`).
// Compares local Stats + LocalSkillInventory against GET /api/v1/benchmarks entirely on-device
// without sending any prompts, paths, or secrets.
import os from "node:os"
import {
  findSimilarDocs,
  slugify,
  type BenchmarkCompareResponse,
  type BenchmarkMetricDelta,
  type BenchmarkMetricKey,
  type CatalogItemKind,
  type CommunityBenchmarksResponse,
  type CommunitySkillBenchmark,
  type ModelBenchmark,
  type ModelFitOpportunity,
  type PercentileDistribution,
  type SimilarityDoc,
  type SkillUpgradeSuggestion,
} from "@skills/shared"
import { portablePath, type ImproveProposal, type ImproveScope } from "./improve"
import { formatInstallCommand } from "./recommend"
import type { LocalSkillInventory, LocalSkillRecord } from "./skills"
import type { Stats } from "./stats"

export type BenchmarkFormat = "text" | "md"

export interface BenchmarkComparison extends BenchmarkCompareResponse {
  readonly generatedAt: string
  readonly cacheHit: BenchmarkMetricDelta | null
  readonly diffKept: BenchmarkMetricDelta | null
  readonly steered: BenchmarkMetricDelta | null
  readonly undo: BenchmarkMetricDelta | null
  readonly turnsPerWeek: BenchmarkMetricDelta | null
}

const DAY_MS = 86_400_000

function round1(n: number): number {
  return Math.round(n * 10) / 10
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000
}

function pctStr(rate: number): string {
  return `${Math.round(rate * 100)}%`
}

function finiteRate(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null
}

function formatSkillTelemetrySummary(skill: Pick<CommunitySkillBenchmark, "steeredRate" | "undoRate" | "diffKeptRate">): string {
  const parts = [`${pctStr(skill.steeredRate)} steered`]
  const undo = finiteRate(skill.undoRate)
  if (undo !== null) parts.push(`${pctStr(undo)} undo`)
  const kept = finiteRate(skill.diffKeptRate)
  if (kept !== null) parts.push(`${pctStr(kept)} diff-kept`)
  return parts.join(", ")
}

function signedPp(delta: number): string {
  const pp = Math.round(delta * 100)
  return `${pp >= 0 ? "+" : ""}${pp} pp`
}

function signedNum(delta: number): string {
  const rounded = round1(delta)
  return `${rounded >= 0 ? "+" : ""}${rounded}`
}

/**
 * Piecewise-linear percentile estimate (0-100) from a summary {p25, p50, p75, p90} distribution.
 */
export function estimatePercentileFromDistribution(
  value: number,
  dist: PercentileDistribution,
  options: { readonly isRate?: boolean } = {},
): number {
  const isRate = options.isRate ?? true
  const clamp = (p: number) => Math.max(0, Math.min(100, Math.round(p)))

  if (value <= 0 && dist.p25 > 0) return 0

  const interp = (vLo: number, vHi: number, pLo: number, pHi: number): number => {
    if (vHi <= vLo) return pHi
    return pLo + ((value - vLo) / (vHi - vLo)) * (pHi - pLo)
  }

  if (value < dist.p25) {
    if (dist.p25 <= 0) return 1
    return clamp(interp(0, dist.p25, 0, 25))
  }
  if (value === dist.p25) {
    return dist.p25 === dist.p50 ? 50 : 25
  }
  if (value <= dist.p50) {
    return clamp(interp(dist.p25, dist.p50, 25, 50))
  }
  if (value <= dist.p75) {
    return clamp(interp(dist.p50, dist.p75, 50, 75))
  }
  if (value <= dist.p90) {
    return clamp(interp(dist.p75, dist.p90, 75, 90))
  }

  const upper = isRate ? Math.max(1, dist.p90) : Math.max(dist.p90 * 1.5, dist.p90 + 1)
  if (upper <= dist.p90) return 95
  if (value >= upper) return 99
  return clamp(interp(dist.p90, upper, 90, 99))
}

function buildLocalDelta(
  metric: BenchmarkMetricKey,
  label: string,
  direction: BenchmarkMetricDelta["direction"],
  localValue: number | null,
  dist: PercentileDistribution | null,
  isRate: boolean,
): BenchmarkMetricDelta | null {
  if (localValue === null || !Number.isFinite(localValue) || !dist) return null
  const roundFn = isRate ? round3 : round1
  const percentile = estimatePercentileFromDistribution(localValue, dist, { isRate })
  return {
    metric,
    label,
    direction,
    localValue: roundFn(localValue),
    communityMedian: dist.p50,
    delta: roundFn(localValue - dist.p50),
    percentile,
    percentileLabel: `P${percentile}`,
    distribution: dist,
  }
}

function estimateLocalTurnsPerWeek(stats: Stats): number | null {
  if (stats.turns <= 0) return null
  if (stats.since !== undefined && stats.until > stats.since) {
    const weeks = Math.max(1, (stats.until - stats.since) / (7 * DAY_MS))
    return round1(stats.turns / weeks)
  }
  if (stats.activity.totalDays > 0) {
    const weeks = Math.max(1, stats.activity.totalDays / 7)
    return round1(stats.turns / weeks)
  }
  return stats.turns
}

function computeModelFitOpportunities(
  stats: Stats,
  communityModels: ReadonlyArray<ModelBenchmark>,
): ModelFitOpportunity[] {
  if (stats.usage.length === 0 || communityModels.length === 0) return []

  const communityByKey = new Map<string, ModelBenchmark>()
  const bestByHarness = new Map<string, ModelBenchmark>()

  for (const cm of communityModels) {
    communityByKey.set(`${cm.harness.toLowerCase()}\0${cm.model.toLowerCase()}`, cm)
    const hKey = cm.harness.toLowerCase()
    const prev = bestByHarness.get(hKey)
    if (
      cm.medianDiffKeptRate !== null &&
      cm.contributors >= 2 &&
      (!prev || (prev.medianDiffKeptRate ?? 0) < cm.medianDiffKeptRate)
    ) {
      bestByHarness.set(hKey, cm)
    }
  }

  const diffByModel = new Map<string, { kept: number; checked: number }>()
  for (const row of stats.quality.diffKept?.byModel ?? []) {
    diffByModel.set(`${row.harness.toLowerCase()}\0${row.model.toLowerCase()}`, {
      kept: row.kept,
      checked: row.checked,
    })
  }

  const cacheByModel = new Map<string, number>()
  for (const row of stats.efficiency.cacheByModel ?? []) {
    cacheByModel.set(`${row.harness.toLowerCase()}\0${row.model.toLowerCase()}`, row.hitRate)
  }

  const opportunities: ModelFitOpportunity[] = []
  for (const row of stats.usage) {
    if (row.turns < 3) continue
    const key = `${row.harness.toLowerCase()}\0${(row.model || "default").toLowerCase()}`
    const match = communityByKey.get(key)
    const localCache = row.cacheHitRate ?? cacheByModel.get(key)
    const diffEntry = diffByModel.get(key)
    const localDiff = diffEntry && diffEntry.checked >= 2 ? diffEntry.kept / diffEntry.checked : undefined

    if (match) {
      if (localCache !== undefined && match.medianCacheHitRate !== null) {
        const delta = round3(localCache - match.medianCacheHitRate)
        if (delta <= -0.05) {
          const gapPp = Math.round(Math.abs(delta) * 100)
          opportunities.push({
            harness: row.harness,
            model: row.model || "default",
            metric: "cacheHitRate",
            localRate: round3(localCache),
            communityMedian: match.medianCacheHitRate,
            delta,
            localTurns: row.turns,
            communityContributors: match.contributors,
            recommendation: `${row.harness}/${row.model || "default"} cache hit rate (${pctStr(localCache)}) is ${gapPp} pp below the community median (${pctStr(match.medianCacheHitRate)}) — keep conversations focused and avoid churning early prompt context.`,
          })
        }
      }
      if (localDiff !== undefined && match.medianDiffKeptRate !== null) {
        const delta = round3(localDiff - match.medianDiffKeptRate)
        if (delta <= -0.05) {
          const gapPp = Math.round(Math.abs(delta) * 100)
          opportunities.push({
            harness: row.harness,
            model: row.model || "default",
            metric: "diffKeptRate",
            localRate: round3(localDiff),
            communityMedian: match.medianDiffKeptRate,
            delta,
            localTurns: row.turns,
            communityContributors: match.contributors,
            recommendation: `${row.harness}/${row.model || "default"} diff-kept rate (${pctStr(localDiff)}) trails the community median (${pctStr(match.medianDiffKeptRate)}) by ${gapPp} pp — add test/build checks to AGENTS.md or tighten task scope.`,
          })
        }
      }
    }

    const harnessLeader = bestByHarness.get(row.harness.toLowerCase())
    if (
      harnessLeader &&
      harnessLeader.model.toLowerCase() !== (row.model || "default").toLowerCase() &&
      harnessLeader.medianDiffKeptRate !== null &&
      localDiff !== undefined
    ) {
      const delta = round3(localDiff - harnessLeader.medianDiffKeptRate)
      if (
        delta <= -0.08 &&
        !opportunities.some(
          (o) => o.harness === row.harness && o.model === (row.model || "default") && o.metric === "diffKeptRate",
        )
      ) {
        opportunities.push({
          harness: row.harness,
          model: row.model || "default",
          metric: "diffKeptRate",
          localRate: round3(localDiff),
          communityMedian: harnessLeader.medianDiffKeptRate,
          delta,
          localTurns: row.turns,
          communityContributors: harnessLeader.contributors,
          recommendation: `On ${row.harness}, community builders using ${harnessLeader.model} hit ${pctStr(harnessLeader.medianDiffKeptRate)} median diff-kept (n=${harnessLeader.contributors}) vs your ${row.model || "default"} (${pctStr(localDiff)}).`,
        })
      }
    }
  }

  return opportunities.sort((a, b) => a.delta - b.delta || b.localTurns - a.localTurns).slice(0, 6)
}

interface LocalCandidateItem {
  readonly slug: string
  readonly name: string
  readonly kind: CatalogItemKind
  readonly description: string
  readonly content: string
  readonly tags: ReadonlyArray<string>
  readonly githubRepo: string | null
}

function collectLocalCandidates(stats: Stats, localInventory?: LocalSkillInventory): LocalCandidateItem[] {
  const bySlug = new Map<string, LocalCandidateItem>()

  const addRecord = (rec: LocalSkillRecord) => {
    const clean = slugify(rec.slug || rec.name)
    if (!clean || bySlug.has(clean)) return
    bySlug.set(clean, {
      slug: clean,
      name: rec.name || clean,
      kind: rec.kind,
      description: rec.description || "",
      content: rec.content || "",
      tags: rec.tags ?? [],
      githubRepo: rec.githubRepo ?? null,
    })
  }

  if (localInventory) {
    for (const s of localInventory.skills) addRecord(s)
    for (const a of localInventory.agents) addRecord(a)
    for (const r of localInventory.rules) addRecord(r)
  }

  for (const used of stats.skills.bySkill) {
    const clean = slugify(used.name)
    if (!clean || bySlug.has(clean)) continue
    bySlug.set(clean, {
      slug: clean,
      name: used.name,
      kind: "skill",
      description: "",
      content: "",
      tags: [],
      githubRepo: null,
    })
  }

  return [...bySlug.values()]
}

function computeSkillUpgrades(
  stats: Stats,
  communitySkills: ReadonlyArray<CommunitySkillBenchmark>,
  localInventory?: LocalSkillInventory,
): SkillUpgradeSuggestion[] {
  const locals = collectLocalCandidates(stats, localInventory)
  if (locals.length === 0 || communitySkills.length === 0) return []

  const localSteeredRate = stats.turns > 0 ? round3(Math.min(1, stats.quality.steered / stats.turns)) : null
  const localUndoRate =
    stats.quality.undoBase && stats.quality.undoBase > 0 && stats.quality.undone !== undefined
      ? round3(Math.min(1, stats.quality.undone / stats.quality.undoBase))
      : null

  const communityById = new Map(communitySkills.map((s) => [s.id, s]))
  const candidateDocs: SimilarityDoc[] = communitySkills.map((s) => ({
    id: s.id,
    slug: s.slug,
    name: s.name,
    description: s.description,
    content: s.tokens.join(" "),
    tags: s.tags,
  }))

  const suggestions: SkillUpgradeSuggestion[] = []
  const seen = new Set<string>()

  for (const local of locals) {
    const targetDoc: SimilarityDoc = {
      id: `local:${local.slug}`,
      slug: local.slug,
      name: local.name,
      description: local.description,
      content: local.content,
      tags: local.tags,
    }

    const matches = findSimilarDocs(targetDoc, candidateDocs, { minScore: 0.16, limit: 3 })
    for (const match of matches) {
      const community = communityById.get(match.id)
      if (!community) continue
      if (community.kind !== local.kind) continue

      const sameRepoAndSlug =
        Boolean(local.githubRepo && community.githubRepo) &&
        local.githubRepo!.toLowerCase() === community.githubRepo!.toLowerCase() &&
        slugify(community.slug) === local.slug
      if (sameRepoAndSlug) continue

      const communityUndo = finiteRate(community.undoRate)
      const steeredBetter = localSteeredRate !== null && community.steeredRate < localSteeredRate - 0.01
      const undoBetter = localUndoRate !== null && communityUndo !== null && communityUndo < localUndoRate - 0.01
      const hasLocalQuality = localSteeredRate !== null || localUndoRate !== null

      if (hasLocalQuality && !steeredBetter && !undoBetter) continue
      if (!hasLocalQuality && (community.invocations < 10 || community.steeredRate > 0.12)) continue

      const key = `${local.slug}->${community.id}`
      if (seen.has(key)) continue
      seen.add(key)

      const reasons: string[] = []
      if (steeredBetter && localSteeredRate !== null) {
        reasons.push(`${pctStr(community.steeredRate)} steered vs your ${pctStr(localSteeredRate)}`)
      }
      if (undoBetter && localUndoRate !== null && communityUndo !== null) {
        reasons.push(`${pctStr(communityUndo)} undo vs your ${pctStr(localUndoRate)}`)
      }
      if (reasons.length === 0) {
        reasons.push(`${formatSkillTelemetrySummary(community)} across ${community.invocations} uses`)
      }

      suggestions.push({
        localSlug: local.slug,
        localName: local.name,
        localGithubRepo: local.githubRepo,
        localSteeredRate,
        localUndoRate,
        communitySkill: community,
        similarityScore: match.score,
        sharedTokens: match.sharedTokens,
        reason: `Community ${community.kind} \`${community.slug}\`${community.githubRepo ? ` (${community.githubRepo})` : ""} overlaps with local \`${local.slug}\` and shows lower friction (${reasons.join("; ")}; ${community.invocations} community uses).`,
      })
      break
    }
  }

  const frictionScore = (s: CommunitySkillBenchmark) => s.steeredRate + (finiteRate(s.undoRate) ?? 0)
  return suggestions
    .sort(
      (a, b) =>
        frictionScore(a.communitySkill) - frictionScore(b.communitySkill) ||
        b.similarityScore - a.similarityScore,
    )
    .slice(0, 6)
}

/**
 * Compares local `Stats` + optional `LocalSkillInventory` against community benchmarks locally.
 * Produces structured deltas, percentiles, model-fit opportunities, and skill upgrade suggestions.
 */
export function compareStatsToBenchmarks(
  stats: Stats,
  benchmarks: CommunityBenchmarksResponse,
  localInventory?: LocalSkillInventory,
): BenchmarkComparison {
  const localCacheHit = stats.efficiency.cacheHitRate !== undefined ? stats.efficiency.cacheHitRate : null
  const localDiffKept =
    stats.quality.diffKept && stats.quality.diffKept.checked > 0
      ? stats.quality.diffKept.kept / stats.quality.diffKept.checked
      : null
  const localSteered = stats.turns > 0 ? Math.min(1, stats.quality.steered / stats.turns) : null
  const localUndo =
    stats.quality.undoBase && stats.quality.undoBase > 0 && stats.quality.undone !== undefined
      ? Math.min(1, stats.quality.undone / stats.quality.undoBase)
      : null
  const localTurnsPerWeek = estimateLocalTurnsPerWeek(stats)

  const cacheHit = buildLocalDelta(
    "cacheHitRate",
    "Cache hit rate",
    "higher_is_better",
    localCacheHit,
    benchmarks.percentiles.cacheHitRate,
    true,
  )
  const diffKept = buildLocalDelta(
    "diffKeptRate",
    "Diff-kept rate",
    "higher_is_better",
    localDiffKept,
    benchmarks.percentiles.diffKeptRate,
    true,
  )
  const steered = buildLocalDelta(
    "steeredRate",
    "Steered rate",
    "lower_is_better",
    localSteered,
    benchmarks.percentiles.steeredRate,
    true,
  )
  const undo = buildLocalDelta(
    "undoRate",
    "Undo rate",
    "lower_is_better",
    localUndo,
    benchmarks.percentiles.undoRate ?? null,
    true,
  )
  const turnsPerWeek = buildLocalDelta(
    "turnsPerWeek",
    "Turns / week",
    "neutral",
    localTurnsPerWeek,
    benchmarks.percentiles.turnsPerWeek,
    false,
  )

  const metrics = [cacheHit, diffKept, steered, undo, turnsPerWeek].filter(
    (m): m is BenchmarkMetricDelta => m !== null,
  )
  const modelFit = computeModelFitOpportunities(stats, benchmarks.models)
  const skillUpgrades = computeSkillUpgrades(stats, benchmarks.lowFrictionSkills, localInventory)

  return {
    weeks: benchmarks.weeks,
    generatedAt: benchmarks.generatedAt,
    sample: benchmarks.sample,
    cacheHit,
    diffKept,
    steered,
    undo,
    turnsPerWeek,
    metrics,
    modelFit,
    skillUpgrades,
  }
}

export interface BuildBenchmarkImproveOptions {
  readonly inventory?: LocalSkillInventory
  readonly baseDir?: string
  readonly homeDir?: string
}

/**
 * Converts community benchmark comparison findings into concrete `ImproveProposal` items
 * to augment `skills improve --compare`.
 */
export function buildBenchmarkImproveProposals(
  comparison: BenchmarkComparison,
  scope: ImproveScope = "project",
  options: BuildBenchmarkImproveOptions = {},
): ImproveProposal[] {
  const proposals: ImproveProposal[] = []
  const agentsMdTarget = scope === "developer" ? "~/.agents/AGENTS.md" : "AGENTS.md"
  const homeDir = options.homeDir ?? os.homedir()
  const inventory = options.inventory

  for (const upgrade of comparison.skillUpgrades.slice(0, 3)) {
    const cs = upgrade.communitySkill
    const slug = slugify(cs.slug)
    const id = `benchmark-skill-upgrade-${slug}`
    const localRecord =
      inventory?.bySlug.get(upgrade.localSlug) ??
      inventory?.agentsBySlug.get(upgrade.localSlug) ??
      inventory?.rulesBySlug.get(upgrade.localSlug)
    const targetPath = localRecord
      ? portablePath(localRecord.filePath, options.baseDir, homeDir, agentsMdTarget)
      : agentsMdTarget
    const diffCmd = `skills diff ${upgrade.localSlug} ${cs.slug}`
    const installHint = formatInstallCommand(cs)
    const sharedTopics = upgrade.sharedTokens.slice(0, 6).join(", ")
    const content = [
      `<!-- mi-improve:${id} -->`,
      `## Surgical upgrade hint: compare \`${upgrade.localSlug}\` with community \`${cs.slug}\``,
      "",
      `- ${upgrade.reason}`,
      `- Inspect exact differences: \`${diffCmd}\``,
      ...(sharedTopics ? [`- Focus adoption around shared workflow areas: ${sharedTopics}.`] : []),
      `- Or install the community version directly: \`${installHint}\``,
      ...(cs.githubUrl ? [`- Upstream reference: ${cs.githubUrl}`] : []),
    ].join("\n")

    proposals.push({
      id,
      kind: "skill",
      scope,
      confidence: "measured",
      title: `Improve local \`${upgrade.localSlug}\` using lower-friction community ${cs.kind} \`${cs.slug}\``,
      summary: `${upgrade.reason} Run \`${diffCmd}\` to inspect surgical improvements to adopt.`,
      evidence: [
        `Similarity ${Math.round(upgrade.similarityScore * 100)}% (shared: ${sharedTopics || cs.slug})`,
        `Community telemetry: ${cs.invocations} uses by ${cs.uniqueUsers} builders · ${formatSkillTelemetrySummary(cs).replaceAll(", ", " · ")}`,
        `Diff command: ${diffCmd}`,
        `Install via: ${installHint}`,
      ],
      targetPath,
      content,
      impactEstimate:
        upgrade.localSteeredRate !== null && cs.steeredRate < upgrade.localSteeredRate
          ? `Could cut steering from ${pctStr(upgrade.localSteeredRate)} toward ${pctStr(cs.steeredRate)}`
          : `Community-proven ${cs.kind} (${pctStr(cs.steeredRate)} steered)`,
      source: "heuristic",
      autoApply: false,
      actionHint: diffCmd,
    })
  }

  for (const fit of comparison.modelFit.slice(0, 3)) {
    const metricTag = fit.metric === "cacheHitRate" ? "cache" : "diff-kept"
    const id = `benchmark-model-fit-${slugify(fit.harness)}-${slugify(fit.model)}-${metricTag}`
    const gapPp = Math.round(Math.abs(fit.delta) * 100)
    const content = [
      `<!-- mi-improve:${id} -->`,
      `## Community model benchmark: ${fit.harness}/${fit.model} (${metricTag})`,
      "",
      `- ${fit.recommendation}`,
      fit.metric === "cacheHitRate"
        ? "- Keep system prompts and top-of-file context stable across multi-turn sessions to maximize prompt cache reuse."
        : "- Include explicit verification commands and narrow task acceptance criteria to raise diff-kept rate.",
    ].join("\n")

    proposals.push({
      id,
      kind: "routing",
      scope,
      confidence: "measured",
      title: `Close ${gapPp} pp ${metricTag} gap on \`${fit.harness}/${fit.model}\``,
      summary: fit.recommendation,
      evidence: [
        `Local ${fit.harness}/${fit.model}: ${pctStr(fit.localRate)} across ${fit.localTurns} turns`,
        `Community median: ${pctStr(fit.communityMedian)} (${fit.communityContributors} builders, delta ${signedPp(fit.delta)})`,
      ],
      targetPath: agentsMdTarget,
      content,
      impactEstimate: `+${gapPp} pp ${metricTag} headroom vs community median`,
      source: "heuristic",
    })
  }

  // Overall cache hit benchmark suggestion if no model-specific cache proposal was emitted
  if (
    comparison.cacheHit &&
    comparison.cacheHit.delta <= -0.08 &&
    !proposals.some((p) => p.id.endsWith("-cache"))
  ) {
    const gapPp = Math.round(Math.abs(comparison.cacheHit.delta) * 100)
    const id = "benchmark-cache-hit-efficiency"
    const content = [
      `<!-- mi-improve:${id} -->`,
      "## Community benchmark: improve prompt cache hit rate",
      "",
      `- Local cache hit rate is ${pctStr(comparison.cacheHit.localValue)} vs community median ${pctStr(comparison.cacheHit.communityMedian)} (${comparison.cacheHit.percentileLabel}).`,
      "- Keep AGENTS.md concise and stable, batch related edits in the same session, and avoid injecting volatile timestamps into instructions.",
    ].join("\n")

    proposals.push({
      id,
      kind: "routing",
      scope,
      confidence: "measured",
      title: `Improve prompt cache hit rate (${pctStr(comparison.cacheHit.localValue)} vs ${pctStr(comparison.cacheHit.communityMedian)} median)`,
      summary: `Your prompt cache hit rate (${pctStr(comparison.cacheHit.localValue)}, ${comparison.cacheHit.percentileLabel}) is ${gapPp} pp below the community median (${pctStr(comparison.cacheHit.communityMedian)}).`,
      evidence: [
        `Local cache hit rate: ${pctStr(comparison.cacheHit.localValue)} (${comparison.cacheHit.percentileLabel})`,
        `Community distribution (n=${comparison.cacheHit.distribution.sampleSize}): P25 ${pctStr(comparison.cacheHit.distribution.p25)} · P50 ${pctStr(comparison.cacheHit.distribution.p50)} · P75 ${pctStr(comparison.cacheHit.distribution.p75)} · P90 ${pctStr(comparison.cacheHit.distribution.p90)}`,
      ],
      targetPath: agentsMdTarget,
      content,
      impactEstimate: `Up to ${gapPp} pp higher prompt cache reuse`,
      source: "heuristic",
    })
  }

  return proposals
}

function formatMetricValue(delta: BenchmarkMetricDelta, value: number): string {
  return delta.metric === "turnsPerWeek" ? String(round1(value)) : pctStr(value)
}

function formatMetricDelta(delta: BenchmarkMetricDelta): string {
  return delta.metric === "turnsPerWeek" ? signedNum(delta.delta) : signedPp(delta.delta)
}

function renderTable(headers: ReadonlyArray<string>, rows: ReadonlyArray<ReadonlyArray<string>>, md: boolean): string[] {
  if (md) {
    return [
      `| ${headers.join(" | ")} |`,
      `| ${headers.map((_, i) => (i === 0 ? "---" : "---:")).join(" | ")} |`,
      ...rows.map((r) => `| ${r.join(" | ")} |`),
    ]
  }
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? "").length)))
  const pad = (row: ReadonlyArray<string>) =>
    `  ${row.map((cell, i) => (i === 0 ? cell.padEnd(widths[i]!) : cell.padStart(widths[i]!))).join("  ")}`
  return [pad(headers), `  ${widths.map((w) => "─".repeat(w)).join("  ")}`, ...rows.map(pad)]
}

/**
 * Renders a `BenchmarkComparison` cleanly for terminal (`text`) or Markdown (`md`) output.
 */
export function formatBenchmarkComparison(comparison: BenchmarkComparison, format: BenchmarkFormat = "text"): string {
  const md = format === "md"
  const out: string[] = []
  const sampleNote = `${comparison.sample.contributors} builders · ${comparison.sample.rollups} rollups · last ${comparison.weeks}w`

  out.push(md ? `## Community benchmarks (${sampleNote})` : `COMMUNITY BENCHMARKS (${sampleNote})`)

  if (comparison.sample.rollups === 0) {
    out.push("No community rollups available in this window yet. Share yours with `skills share --anonymous`.")
    return `${out.join("\n")}\n`
  }

  if (comparison.metrics.length > 0) {
    out.push(
      ...renderTable(
        ["Metric", "You", "Median", "Delta", "Rank", "P25–P90"],
        comparison.metrics.map((m) => [
          m.label,
          formatMetricValue(m, m.localValue),
          formatMetricValue(m, m.communityMedian),
          formatMetricDelta(m),
          m.percentileLabel,
          `${formatMetricValue(m, m.distribution.p25)}–${formatMetricValue(m, m.distribution.p90)}`,
        ]),
        md,
      ),
    )
  } else {
    out.push("Not enough local activity in this window to compute metric percentiles.")
  }

  if (comparison.modelFit.length > 0) {
    out.push("", md ? "### Model-fit benchmark opportunities" : "MODEL-FIT BENCHMARK OPPORTUNITIES")
    for (const fit of comparison.modelFit) {
      const bullet = md ? "-" : "  •"
      out.push(`${bullet} ${fit.recommendation}`)
    }
  }

  if (comparison.skillUpgrades.length > 0) {
    out.push("", md ? "### Skill upgrade hints" : "SKILL UPGRADE HINTS")
    for (const u of comparison.skillUpgrades) {
      const bullet = md ? "-" : "  •"
      const install = u.communitySkill.githubRepo ? ` — install: \`skills skills install ${u.communitySkill.githubRepo}\`` : ""
      const line = `${u.localSlug} -> ${u.communitySkill.slug}${u.communitySkill.githubRepo ? ` (${u.communitySkill.githubRepo})` : ""}: ${formatSkillTelemetrySummary(u.communitySkill)} (${u.communitySkill.invocations} uses, ${Math.round(u.similarityScore * 100)}% overlap)${install}`
      out.push(`${bullet} ${md ? line : line.replaceAll("`", "")}`)
    }
  }

  return `${out.join("\n")}\n`
}
