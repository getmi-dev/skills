// Ed25519 device signing & hash-chained weekly rollup attestation (Web Crypto API only).
// Re-exports the Worker-safe implementation from @mi-share/shared so CLI, core, and web server share one implementation.
export {
  base64UrlToBytes,
  buildAttestationSigningMessage,
  bytesToBase64Url,
  canonicalizePayloadJson,
  computeCanonicalPayloadHash,
  generateDeviceKeyPair,
  importEd25519PublicKey,
  signRollupPayload,
  verifyRollupAttestation,
  type DeviceKeyPair,
  type VerifyAttestationResult,
} from "@mi-share/shared"
