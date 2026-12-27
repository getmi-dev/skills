import { describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import type { CommunityBenchmarksResponse } from "@mi-share/shared"
import { runImprove } from "../src/improve"
import { fetchCommunityBenchmarks, runStats } from "../src/stats"

const SAMPLE_BENCHMARKS: CommunityBenchmarksResponse = {
  weeks: 4,
  generatedAt: "2026-12-27T12:00:00.000Z",
  sample: { contributors: 12, rollups: 48, weeksIncluded: ["2026-W49", "2026-W50", "2026-W51", "2026-W52"] },
  percentiles: {
    cacheHitRate: { sampleSize: 48, p25: 0.74, p50: 0.91, p75: 0.94, p90: 0.96 },
    diffKeptRate: { sampleSize: 44, p25: 0.82, p50: 0.9, p75: 0.94, p90: 0.97 },
    steeredRate: { sampleSize: 48, p25: 0.04, p50: 0.08, p75: 0.13, p90: 0.19 },
    undoRate: { sampleSize: 30, p25: 0.02, p50: 0.05, p75: 0.09, p90: 0.14 },
    turnsPerWeek: { sampleSize: 48, p25: 90, p50: 180, p75: 290, p90: 420 },
  },
  harnesses: [{ harness: "claude", contributors: 10, turns: 2000, medianCacheHitRate: 0.91, medianDiffKeptRate: 0.92 }],
  models: [
    {
      harness: "claude",
      model: "claude-sonnet-4-5",
      contributors: 10,
      turns: 2000,
      medianCacheHitRate: 0.91,
      medianDiffKeptRate: 0.92,
    },
  ],
  lowFrictionSkills: [],
}

describe("mi-share CLI --compare integration", () => {
  test("fetchCommunityBenchmarks handles reachable servers and offline errors gracefully", async () => {
    const ok = await fetchCommunityBenchmarks(
      "https://skills.getmi.dev/",
      4,
      async (url) => {
        expect(String(url)).toBe("https://skills.getmi.dev/api/v1/benchmarks?weeks=4")
        return new Response(JSON.stringify(SAMPLE_BENCHMARKS), { status: 200 })
      },
    )
    expect(ok.ok).toBe(true)

    const offline = await fetchCommunityBenchmarks("http://127.0.0.1:9999", 4, async () => {
      throw new Error("ECONNREFUSED")
    })
    expect(offline.ok).toBe(false)
    if (!offline.ok) {
      expect(offline.message).toContain("offline")
      expect(offline.message).toContain("--server")
    }
  })

  test("runStats and runImprove accept --compare and --server and degrade gracefully when server is unreachable", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "mi-share-cli-cmp-"))
    const origWrite = process.stdout.write.bind(process.stdout)
    let captured = ""
    process.stdout.write = ((chunk: string | Uint8Array) => {
      captured += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8")
      return true
    }) as typeof process.stdout.write
    try {
      const offlineFetch = async (): Promise<Response> => {
        throw new Error("network unreachable")
      }

      const statsCode = await runStats(
        ["--compare", "--server", "http://127.0.0.1:9999", "--no-mi", "--no-diff-kept", "--format", "json"],
        tmp,
        { fetchFn: offlineFetch, homeDir: tmp },
      )
      expect(statsCode).toBe(0)
      const statsJson = JSON.parse(captured) as { benchmarks: unknown; benchmarkError?: string }
      expect(statsJson.benchmarks).toBeNull()
      expect(statsJson.benchmarkError).toContain("offline")

      captured = ""
      const improveCode = await runImprove(
        ["--compare", "--server", "http://127.0.0.1:9999", "--no-mi", "--format", "json"],
        tmp,
        { fetchFn: offlineFetch, homeDir: tmp },
      )
      expect(improveCode).toBe(0)
      const improveJson = JSON.parse(captured) as { benchmarks: unknown; benchmarkError?: string }
      expect(improveJson.benchmarks).toBeNull()
      expect(improveJson.benchmarkError).toContain("offline")
    } finally {
      process.stdout.write = origWrite
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
