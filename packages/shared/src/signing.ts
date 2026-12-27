// Ed25519 device signing & hash-chained weekly rollup attestation.
// Pure Web Crypto API only — works identically in Bun and Cloudflare Workers (zero Node built-ins).
import type { PayloadAttestation, PublicStatsUploadPayload } from "./types"

export interface DeviceKeyPair {
  readonly keyId: string
  /** Base64url-encoded SPKI Ed25519 public key. */
  readonly publicKey: string
  /** Base64url-encoded PKCS8 Ed25519 private key. */
  readonly privateKey: string
  readonly algorithm: "Ed25519"
  readonly createdAt: string
}

export type VerifyAttestationResult =
  | {
      readonly ok: true
      readonly keyId: string
      readonly publicKey: string
      readonly payloadHash: string
      readonly prevRollupHash?: string
      readonly signedAt: string
    }
  | {
      readonly ok: false
      readonly reason:
        | "MISSING_ATTESTATION"
        | "MALFORMED_ATTESTATION"
        | "PUBLIC_KEY_MISMATCH"
        | "PAYLOAD_HASH_MISMATCH"
        | "INVALID_PUBLIC_KEY"
        | "INVALID_SIGNATURE"
      readonly message: string
      readonly computedHash?: string
    }

const encoder = new TextEncoder()

export function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = ""
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!)
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "")
}

export function base64UrlToBytes(b64url: string): Uint8Array<ArrayBuffer> {
  const padded = b64url.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (b64url.length % 4)) % 4)
  const binary = atob(padded)
  const buf = new ArrayBuffer(binary.length)
  const bytes = new Uint8Array(buf)
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i)
  }
  return bytes
}

function bytesToHex(bytes: Uint8Array): string {
  let out = ""
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, "0")
  }
  return out
}

async function sha256HexBytes(data: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", data)
  return bytesToHex(new Uint8Array(digest))
}

function canonicalizeValue(value: unknown, excludeTopLevelAttestation: boolean): unknown {
  if (value === null || typeof value !== "object") {
    return value
  }
  if (Array.isArray(value)) {
    return value.map((item) => (item === undefined ? null : canonicalizeValue(item, false)))
  }
  const input = value as Record<string, unknown>
  const keys = Object.keys(input).sort()
  const out: Record<string, unknown> = {}
  for (const key of keys) {
    if (excludeTopLevelAttestation && key === "attestation") continue
    const val = input[key]
    if (val === undefined) continue
    out[key] = canonicalizeValue(val, false)
  }
  return out
}

/** Deterministic sorted-key JSON string excluding top-level `attestation`. */
export function canonicalizePayloadJson(payload: unknown): string {
  return JSON.stringify(canonicalizeValue(payload, true))
}

/**
 * Deterministic SHA-256 hex digest of a rollup payload's canonical sorted-key JSON,
 * excluding the top-level `attestation` field.
 */
export async function computeCanonicalPayloadHash(payload: unknown): Promise<string> {
  const canonical = canonicalizePayloadJson(payload)
  const encoded = encoder.encode(canonical)
  const buf = new ArrayBuffer(encoded.byteLength)
  new Uint8Array(buf).set(encoded)
  return sha256HexBytes(new Uint8Array(buf))
}

export function buildAttestationSigningMessage(
  payloadHash: string,
  prevRollupHash: string | undefined,
  signedAt: string,
): string {
  return `${payloadHash}:${prevRollupHash ?? ""}:${signedAt}`
}

/**
 * Imports a base64url-encoded Ed25519 public key (supports both 44-byte SPKI and 32-byte raw formats).
 */
export async function importEd25519PublicKey(publicKeyB64Url: string): Promise<CryptoKey> {
  const bytes = base64UrlToBytes(publicKeyB64Url)
  const format = bytes.byteLength === 32 ? "raw" : "spki"
  return crypto.subtle.importKey(format, bytes, { name: "Ed25519" }, true, ["verify"])
}

async function importEd25519PrivateKey(privateKeyB64Url: string): Promise<CryptoKey> {
  const bytes = base64UrlToBytes(privateKeyB64Url)
  return crypto.subtle.importKey("pkcs8", bytes, { name: "Ed25519" }, false, ["sign"])
}

/**
 * Generates an Ed25519 device keypair using Web Crypto API, exporting base64url SPKI public key,
 * PKCS8 private key, and deterministic `keyId`.
 */
export async function generateDeviceKeyPair(): Promise<DeviceKeyPair> {
  const generated = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
    "sign",
    "verify",
  ])) as unknown as CryptoKeyPair

  const spki = await crypto.subtle.exportKey("spki", generated.publicKey)
  const pkcs8 = await crypto.subtle.exportKey("pkcs8", generated.privateKey)
  const publicKey = bytesToBase64Url(new Uint8Array(spki))
  const privateKey = bytesToBase64Url(new Uint8Array(pkcs8))

  const pubEncoded = encoder.encode(publicKey)
  const pubBuf = new ArrayBuffer(pubEncoded.byteLength)
  new Uint8Array(pubBuf).set(pubEncoded)
  const keyId = `dk_${(await sha256HexBytes(new Uint8Array(pubBuf))).slice(0, 24)}`

  return {
    keyId,
    publicKey,
    privateKey,
    algorithm: "Ed25519",
    createdAt: new Date().toISOString(),
  }
}

/**
 * Signs a weekly rollup payload with an Ed25519 device keypair and optional previous rollup hash
 * to form a tamper-evident hash chain.
 */
export async function signRollupPayload<T extends PublicStatsUploadPayload>(
  payload: T,
  keyPair: Pick<DeviceKeyPair, "keyId" | "publicKey" | "privateKey">,
  prevRollupHash?: string,
  signedAt: string = new Date().toISOString(),
): Promise<T & { readonly attestation: PayloadAttestation }> {
  const payloadHash = await computeCanonicalPayloadHash(payload)
  const message = buildAttestationSigningMessage(payloadHash, prevRollupHash, signedAt)
  const privateKey = await importEd25519PrivateKey(keyPair.privateKey)
  const msgBytes = encoder.encode(message)
  const msgBuf = new ArrayBuffer(msgBytes.byteLength)
  new Uint8Array(msgBuf).set(msgBytes)
  const sigBuf = await crypto.subtle.sign("Ed25519", privateKey, new Uint8Array(msgBuf))
  const signature = bytesToBase64Url(new Uint8Array(sigBuf))

  const attestation: PayloadAttestation = {
    keyId: keyPair.keyId,
    publicKey: keyPair.publicKey,
    ...(prevRollupHash ? { prevRollupHash } : {}),
    payloadHash,
    signature,
    signedAt,
  }

  return {
    ...payload,
    attestation,
  }
}

/**
 * Verifies a signed rollup payload's canonical SHA-256 hash and Ed25519 signature over
 * `payloadHash + ':' + (prevRollupHash ?? '') + ':' + signedAt`.
 */
export async function verifyRollupAttestation(
  payload: PublicStatsUploadPayload,
  expectedPublicKey?: string,
): Promise<VerifyAttestationResult> {
  const att = payload.attestation
  if (!att) {
    return {
      ok: false,
      reason: "MISSING_ATTESTATION",
      message: "Rollup payload does not contain an attestation block.",
    }
  }
  if (
    typeof att.keyId !== "string" ||
    typeof att.publicKey !== "string" ||
    typeof att.payloadHash !== "string" ||
    typeof att.signature !== "string" ||
    typeof att.signedAt !== "string"
  ) {
    return {
      ok: false,
      reason: "MALFORMED_ATTESTATION",
      message: "Rollup attestation is missing required string fields.",
    }
  }

  if (expectedPublicKey && expectedPublicKey !== att.publicKey) {
    return {
      ok: false,
      reason: "PUBLIC_KEY_MISMATCH",
      message: "Attestation publicKey does not match the registered device key.",
    }
  }

  const computedHash = await computeCanonicalPayloadHash(payload)
  if (computedHash !== att.payloadHash.toLowerCase()) {
    return {
      ok: false,
      reason: "PAYLOAD_HASH_MISMATCH",
      message: "Payload canonical SHA-256 hash does not match attestation.payloadHash.",
      computedHash,
    }
  }

  let cryptoKey: CryptoKey
  try {
    cryptoKey = await importEd25519PublicKey(att.publicKey)
  } catch {
    return {
      ok: false,
      reason: "INVALID_PUBLIC_KEY",
      message: "Attestation publicKey is not a valid Ed25519 key.",
      computedHash,
    }
  }

  let sigBytes: Uint8Array<ArrayBuffer>
  try {
    sigBytes = base64UrlToBytes(att.signature)
  } catch {
    return {
      ok: false,
      reason: "INVALID_SIGNATURE",
      message: "Attestation signature is not valid base64url.",
      computedHash,
    }
  }

  const message = buildAttestationSigningMessage(att.payloadHash, att.prevRollupHash, att.signedAt)
  const msgBytes = encoder.encode(message)
  const msgBuf = new ArrayBuffer(msgBytes.byteLength)
  new Uint8Array(msgBuf).set(msgBytes)

  let verified = false
  try {
    verified = await crypto.subtle.verify("Ed25519", cryptoKey, sigBytes, new Uint8Array(msgBuf))
  } catch {
    verified = false
  }

  if (!verified) {
    return {
      ok: false,
      reason: "INVALID_SIGNATURE",
      message: "Ed25519 signature verification failed.",
      computedHash,
    }
  }

  return {
    ok: true,
    keyId: att.keyId,
    publicKey: att.publicKey,
    payloadHash: computedHash,
    ...(att.prevRollupHash ? { prevRollupHash: att.prevRollupHash } : {}),
    signedAt: att.signedAt,
  }
}
