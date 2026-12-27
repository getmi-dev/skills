import { describe, expect, test } from "bun:test"
import { scanIngestPayload, type PublicStatsUploadPayload } from "@mi-share/shared"
import {
  computeCanonicalPayloadHash,
  generateDeviceKeyPair,
  signRollupPayload,
  verifyRollupAttestation,
} from "../src/index"

function makePayload(overrides: Partial<PublicStatsUploadPayload> = {}): PublicStatsUploadPayload {
  return {
    schemaVersion: 1,
    week: "2026-W52",
    contributorHash: "contrib_hash_signing_test_01",
    deviceId: "a1b2c3d4e5f60708",
    machineLabel: "workstation",
    mode: "attributed",
    leaderboardOptIn: true,
    harnesses: ["claude", "codex"],
    hasMiEnrichment: true,
    sessions: 6,
    turns: 48,
    agentMs: 1_200_000,
    activeDays: 5,
    currentStreakDays: 7,
    longestStreakDays: 14,
    usage: [
      {
        harness: "claude",
        model: "claude-sonnet-4-5",
        turns: 32,
        inputTokens: 900_000,
        outputTokens: 25_000,
        cacheReadTokens: 780_000,
        costUsd: 3.1,
        diffKeptTurns: 18,
        diffCheckedTurns: 20,
      },
      {
        harness: "codex",
        model: "gpt-5-codex",
        turns: 16,
        inputTokens: 400_000,
        outputTokens: 12_000,
        cacheReadTokens: 310_000,
      },
    ],
    quality: { undone: 2, undoBase: 48, steered: 3, changedFiles: 20, diffKept: 18, diffChecked: 20 },
    time: {
      prompts: 4,
      promptWaitMs: 2500,
      questions: 1,
      questionWaitMs: 1200,
      interruptedTurns: 0,
      interruptedMs: 0,
      failedTurns: 1,
      failedMs: 1500,
      loopingTurns: 0,
    },
    tools: {
      totalCalls: 210,
      totalErrors: 5,
      topTools: [{ name: "bash", calls: 90, errors: 3, sessions: 6 }],
      mcpServers: [{ server: "github", calls: 10, errors: 0, tools: 3, sessions: 3 }],
      topBashPrefixes: [{ key: "bun test", count: 30, sessions: 6 }],
    },
    friction: { denied: [], failedCommands: [{ key: "bun test", count: 2, sessions: 2 }] },
    subagents: [{ role: "reviewer", harness: "claude", runs: 2, succeeded: 2, failed: 0 }],
    skills: [
      {
        slug: "python-pytest",
        githubRepo: "mi-community/agent-skills",
        kind: "skill",
        invocations: 9,
        sessions: 4,
        harnesses: ["claude"],
        steered: 1,
        undone: 0,
      },
    ],
    ...overrides,
  }
}

describe("Ed25519 device signing & hash-chained rollups", () => {
  test("generateDeviceKeyPair produces valid unique Ed25519 keypairs", async () => {
    const kp1 = await generateDeviceKeyPair()
    const kp2 = await generateDeviceKeyPair()

    expect(kp1.algorithm).toBe("Ed25519")
    expect(kp1.keyId).toMatch(/^dk_[0-9a-f]{24}$/)
    expect(kp1.publicKey).toMatch(/^[A-Za-z0-9_-]{40,128}$/)
    expect(kp1.privateKey).toMatch(/^[A-Za-z0-9_-]{40,128}$/)
    expect(kp1.keyId).not.toBe(kp2.keyId)
    expect(kp1.publicKey).not.toBe(kp2.publicKey)
    expect(kp1.privateKey).not.toBe(kp2.privateKey)
  })

  test("computeCanonicalPayloadHash is deterministic across key order and excludes attestation", async () => {
    const a = makePayload()
    // Reconstruct the exact same payload with reversed top-level & nested key order
    const reordered: PublicStatsUploadPayload = {
      skills: a.skills,
      subagents: a.subagents,
      friction: { failedCommands: a.friction.failedCommands, denied: a.friction.denied },
      tools: {
        topBashPrefixes: a.tools.topBashPrefixes,
        mcpServers: a.tools.mcpServers,
        topTools: a.tools.topTools,
        totalErrors: a.tools.totalErrors,
        totalCalls: a.tools.totalCalls,
      },
      time: {
        loopingTurns: a.time.loopingTurns,
        failedMs: a.time.failedMs,
        failedTurns: a.time.failedTurns,
        interruptedMs: a.time.interruptedMs,
        interruptedTurns: a.time.interruptedTurns,
        questionWaitMs: a.time.questionWaitMs,
        questions: a.time.questions,
        promptWaitMs: a.time.promptWaitMs,
        prompts: a.time.prompts,
      },
      quality: {
        diffChecked: a.quality.diffChecked,
        diffKept: a.quality.diffKept,
        changedFiles: a.quality.changedFiles,
        steered: a.quality.steered,
        undoBase: a.quality.undoBase,
        undone: a.quality.undone,
      },
      usage: a.usage,
      longestStreakDays: a.longestStreakDays,
      currentStreakDays: a.currentStreakDays,
      activeDays: a.activeDays,
      agentMs: a.agentMs,
      turns: a.turns,
      sessions: a.sessions,
      hasMiEnrichment: a.hasMiEnrichment,
      harnesses: a.harnesses,
      leaderboardOptIn: a.leaderboardOptIn,
      mode: a.mode,
      machineLabel: a.machineLabel,
      deviceId: a.deviceId,
      contributorHash: a.contributorHash,
      week: a.week,
      schemaVersion: a.schemaVersion,
    }

    const hashA = await computeCanonicalPayloadHash(a)
    const hashB = await computeCanonicalPayloadHash(reordered)
    expect(hashA).toMatch(/^[0-9a-f]{64}$/)
    expect(hashA).toBe(hashB)

    // Adding an attestation field does not change the canonical payload hash
    const kp = await generateDeviceKeyPair()
    const signed = await signRollupPayload(a, kp)
    expect(signed.attestation.payloadHash).toBe(hashA)
    expect(await computeCanonicalPayloadHash(signed)).toBe(hashA)

    // Mutating a single numeric field produces a different hash
    const mutated = { ...a, turns: a.turns + 1 }
    expect(await computeCanonicalPayloadHash(mutated)).not.toBe(hashA)
  })

  test("signRollupPayload and verifyRollupAttestation pass privacy scan and detect any single-field tampering", async () => {
    const kp = await generateDeviceKeyPair()
    const otherKp = await generateDeviceKeyPair()
    const payload = makePayload()

    const signed = await signRollupPayload(payload, kp)
    expect(scanIngestPayload(signed).ok).toBe(true)

    const verified = await verifyRollupAttestation(signed)
    expect(verified.ok).toBe(true)
    if (verified.ok) {
      expect(verified.keyId).toBe(kp.keyId)
      expect(verified.publicKey).toBe(kp.publicKey)
      expect(verified.payloadHash).toBe(signed.attestation.payloadHash)
    }

    // 1. Tampering with turns fails with PAYLOAD_HASH_MISMATCH
    const tamperedTurns = await verifyRollupAttestation({ ...signed, turns: signed.turns + 1 })
    expect(tamperedTurns.ok).toBe(false)
    if (!tamperedTurns.ok) expect(tamperedTurns.reason).toBe("PAYLOAD_HASH_MISMATCH")

    // 2. Tampering with a nested skill invocation fails with PAYLOAD_HASH_MISMATCH
    const tamperedSkills = await verifyRollupAttestation({
      ...signed,
      skills: [{ ...signed.skills[0]!, invocations: 999 }],
    })
    expect(tamperedSkills.ok).toBe(false)
    if (!tamperedSkills.ok) expect(tamperedSkills.reason).toBe("PAYLOAD_HASH_MISMATCH")

    // 3. Recomputing payloadHash without re-signing fails with INVALID_SIGNATURE
    const forgedPayload = { ...signed, turns: 999 }
    const forgedHash = await computeCanonicalPayloadHash(forgedPayload)
    const forgedAtt = await verifyRollupAttestation({
      ...forgedPayload,
      attestation: { ...signed.attestation, payloadHash: forgedHash },
    })
    expect(forgedAtt.ok).toBe(false)
    if (!forgedAtt.ok) expect(forgedAtt.reason).toBe("INVALID_SIGNATURE")

    // 4. Altering signedAt without re-signing fails with INVALID_SIGNATURE
    const alteredSignedAt = await verifyRollupAttestation({
      ...signed,
      attestation: { ...signed.attestation, signedAt: "2026-12-27T00:00:00.000Z" },
    })
    expect(alteredSignedAt.ok).toBe(false)
    if (!alteredSignedAt.ok) expect(alteredSignedAt.reason).toBe("INVALID_SIGNATURE")

    // 5. Verifying against a different expectedPublicKey fails with PUBLIC_KEY_MISMATCH
    const wrongPub = await verifyRollupAttestation(signed, otherKp.publicKey)
    expect(wrongPub.ok).toBe(false)
    if (!wrongPub.ok) expect(wrongPub.reason).toBe("PUBLIC_KEY_MISMATCH")
  })

  test("hash chain links consecutive weekly rollups and rejects tampered prevRollupHash", async () => {
    const kp = await generateDeviceKeyPair()

    const w50 = await signRollupPayload(makePayload({ week: "2026-W50", turns: 30 }), kp)
    const w51 = await signRollupPayload(makePayload({ week: "2026-W51", turns: 40 }), kp, w50.attestation.payloadHash)
    const w52 = await signRollupPayload(makePayload({ week: "2026-W52", turns: 50 }), kp, w51.attestation.payloadHash)

    expect(w50.attestation.prevRollupHash).toBeUndefined()
    expect(w51.attestation.prevRollupHash).toBe(w50.attestation.payloadHash)
    expect(w52.attestation.prevRollupHash).toBe(w51.attestation.payloadHash)

    expect((await verifyRollupAttestation(w50)).ok).toBe(true)
    expect((await verifyRollupAttestation(w51)).ok).toBe(true)
    expect((await verifyRollupAttestation(w52)).ok).toBe(true)

    // Swapping prevRollupHash on w52 breaks the Ed25519 signature
    const brokenPrev = await verifyRollupAttestation({
      ...w52,
      attestation: { ...w52.attestation, prevRollupHash: w50.attestation.payloadHash },
    })
    expect(brokenPrev.ok).toBe(false)
    if (!brokenPrev.ok) expect(brokenPrev.reason).toBe("INVALID_SIGNATURE")
  })
})
