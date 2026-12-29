import type { SecurityStatus, SkillSecurityFinding, SkillSecurityScanResult } from "./types"

/**
 * Deterministic secret, PII, and 4-layer skill security scanner for public uploads and catalog indexing.
 * Rejects API keys, PEM keys, bearer tokens, JWTs, emails, raw home paths, forbidden telemetry keys,
 * pipe-to-shell/infostealer payloads, obfuscation/BiDi attacks, stealth prompt injections, and binary sibling blobs.
 */

export interface ScanFinding {
  readonly code: string
  readonly message: string
  readonly field?: string
}

export interface ScanResult {
  readonly ok: boolean
  readonly findings: ReadonlyArray<ScanFinding>
}

interface SecretPattern {
  readonly code: string
  readonly label: string
  readonly regex: RegExp
}

const SECRET_PATTERNS: ReadonlyArray<SecretPattern> = [
  { code: "pem_private_key", label: "PEM private key", regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  { code: "openai_key", label: "OpenAI / Anthropic API key", regex: /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{20,}\b/ },
  { code: "stripe_key", label: "Stripe secret/restricted key", regex: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/ },
  { code: "stripe_webhook", label: "Stripe webhook secret", regex: /\bwhsec_[A-Za-z0-9]{20,}\b/ },
  { code: "github_token", label: "GitHub token", regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b/ },
  { code: "aws_access_key", label: "AWS access key ID", regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { code: "slack_token", label: "Slack token", regex: /\bxox[baprs]-[0-9A-Za-z-]{16,}\b/ },
  { code: "npm_token", label: "npm access token", regex: /\bnpm_[A-Za-z0-9]{30,}\b/ },
  { code: "pypi_token", label: "PyPI API token", regex: /\bpypi-[A-Za-z0-9_-]{40,}\b/ },
  { code: "hf_token", label: "HuggingFace token", regex: /\bhf_[A-Za-z0-9]{30,}\b/ },
  { code: "openrouter_key", label: "OpenRouter API key", regex: /\bsk-or-v1-[A-Fa-f0-9]{48,}\b/ },
  { code: "groq_key", label: "Groq API key", regex: /\bgsk_[A-Za-z0-9]{32,}\b/ },
  { code: "supabase_token", label: "Supabase token", regex: /\bsbp_[A-Fa-f0-9]{32,}\b/ },
  { code: "db_uri_password", label: "Database connection string with password", regex: /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|rediss?):\/\/[^/\s:@]+:[^/\s@]{4,}@[^\s/]+/i },
  { code: "google_api_key", label: "Google API key", regex: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { code: "bearer_token", label: "Bearer token", regex: /\bBearer\s+[A-Za-z0-9._~+/=-]{24,}\b/i },
  { code: "jwt_token", label: "JWT token", regex: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/ },
  { code: "mi_token", label: "Mi API/join token", regex: /\b(?:mi_(?:join|api|share)|mish)_[A-Za-z0-9_-]{16,}\b/ },
  {
    code: "generic_secret_assignment",
    label: "Hardcoded secret assignment",
    regex: /\b(?:api[_-]?key|secret[_-]?key|access[_-]?token|auth[_-]?token|private[_-]?key|password)\s*[:=]\s*["']?[A-Za-z0-9/+_.-]{16,}["']?/i,
  },
]

const EMAIL_PATTERN = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/
const HOME_PATH_PATTERN = /(?:\/Users\/[^/\s"']+|\/home\/[^/\s"']+|[A-Za-z]:\\Users\\[^\\\s"']+)/
const MAC_ADDRESS_PATTERN = /^(?:[0-9a-f]{2}[:-]){5}[0-9a-f]{2}$/i

export const DEVICE_ID_REGEX = /^[0-9a-f]{8,64}$/i
export const MACHINE_LABEL_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9 _-]{0,31}$/
export const ATTESTATION_KEY_ID_REGEX = /^[a-zA-Z0-9_-]{8,64}$/
export const ATTESTATION_BASE64URL_PUBKEY_REGEX = /^[A-Za-z0-9_-]{40,128}$/
export const ATTESTATION_BASE64URL_SIG_REGEX = /^[A-Za-z0-9_-]{80,128}$/
export const SHA256_HEX_REGEX = /^[0-9a-f]{64}$/i
const ISO_TIMESTAMP_REGEX = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/
const ALLOWED_ATTESTATION_KEYS = new Set([
  "keyId",
  "publicKey",
  "prevRollupHash",
  "payloadHash",
  "signature",
  "signedAt",
])

/**
 * Validates an Ed25519 rollup attestation block structurally (safe cryptographic fields only;
 * rejects PEM private keys, unexpected properties, or malformed values).
 */
export function validateAttestationShape(value: unknown): ReadonlyArray<ScanFinding> {
  const findings: ScanFinding[] = []
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    findings.push({
      code: "invalid_attestation",
      field: "attestation",
      message: "Telemetry rejected: 'attestation' must be an object.",
    })
    return findings
  }

  const att = value as Record<string, unknown>
  for (const key of Object.keys(att)) {
    if (!ALLOWED_ATTESTATION_KEYS.has(key)) {
      findings.push({
        code: "invalid_attestation_field",
        field: `attestation.${key}`,
        message: `Telemetry rejected: unexpected field 'attestation.${key}'.`,
      })
    }
  }

  if (typeof att.keyId !== "string" || !ATTESTATION_KEY_ID_REGEX.test(att.keyId)) {
    findings.push({
      code: "invalid_attestation_key_id",
      field: "attestation.keyId",
      message: "Telemetry rejected: 'attestation.keyId' must be 8-64 alphanumeric/hyphen/underscore characters.",
    })
  }
  if (typeof att.publicKey !== "string" || !ATTESTATION_BASE64URL_PUBKEY_REGEX.test(att.publicKey)) {
    findings.push({
      code: "invalid_attestation_public_key",
      field: "attestation.publicKey",
      message: "Telemetry rejected: 'attestation.publicKey' must be a base64url-encoded Ed25519 public key.",
    })
  }
  if (att.prevRollupHash !== undefined) {
    if (typeof att.prevRollupHash !== "string" || !SHA256_HEX_REGEX.test(att.prevRollupHash)) {
      findings.push({
        code: "invalid_attestation_prev_hash",
        field: "attestation.prevRollupHash",
        message: "Telemetry rejected: 'attestation.prevRollupHash' must be a 64-character SHA-256 hex string.",
      })
    }
  }
  if (typeof att.payloadHash !== "string" || !SHA256_HEX_REGEX.test(att.payloadHash)) {
    findings.push({
      code: "invalid_attestation_payload_hash",
      field: "attestation.payloadHash",
      message: "Telemetry rejected: 'attestation.payloadHash' must be a 64-character SHA-256 hex string.",
    })
  }
  if (typeof att.signature !== "string" || !ATTESTATION_BASE64URL_SIG_REGEX.test(att.signature)) {
    findings.push({
      code: "invalid_attestation_signature",
      field: "attestation.signature",
      message: "Telemetry rejected: 'attestation.signature' must be a base64url-encoded Ed25519 signature.",
    })
  }
  if (
    typeof att.signedAt !== "string" ||
    !ISO_TIMESTAMP_REGEX.test(att.signedAt) ||
    !Number.isFinite(Date.parse(att.signedAt))
  ) {
    findings.push({
      code: "invalid_attestation_signed_at",
      field: "attestation.signedAt",
      message: "Telemetry rejected: 'attestation.signedAt' must be a valid ISO-8601 timestamp.",
    })
  }

  return findings
}

/**
 * Validates an opaque random hex device ID (8-64 hex chars; never a hostname, path, email, or MAC address).
 */
export function isValidDeviceId(value: string): boolean {
  return DEVICE_ID_REGEX.test(value)
}

/**
 * Validates a short user-chosen machine label (1-32 safe chars, no paths/emails/secrets/MAC addresses).
 */
export function isValidMachineLabel(value: string): boolean {
  if (!MACHINE_LABEL_REGEX.test(value) || value.trim() !== value) return false
  if (MAC_ADDRESS_PATTERN.test(value)) return false
  for (const pattern of SECRET_PATTERNS) {
    if (pattern.regex.test(value)) return false
  }
  return true
}

const FORBIDDEN_INGEST_KEYS = new Set([
  "prompt",
  "prompts",
  "transcript",
  "transcripts",
  "message",
  "messages",
  "code",
  "diff",
  "patch",
  "source",
  "file",
  "files",
  "filepath",
  "filepaths",
  "path",
  "paths",
  "directory",
  "cwd",
  "email",
  "emails",
  "userid",
  "user_id",
  "username",
  "user",
  "author",
  "ip",
  "hostname",
])

/**
 * Scan catalog item content/metadata before indexing or publishing.
 * Rejects API keys, PEM keys, bearer tokens, JWTs, and hardcoded secrets.
 */
export function scanCatalogContent(fields: Record<string, string | undefined | null>): ScanResult {
  const findings: ScanFinding[] = []
  for (const [field, value] of Object.entries(fields)) {
    if (!value) continue
    for (const pattern of SECRET_PATTERNS) {
      if (pattern.regex.test(value)) {
        findings.push({
          code: pattern.code,
          field,
          message: `Detected potential ${pattern.label} in '${field}'. Remove secrets before sharing.`,
        })
      }
    }
  }
  return { ok: findings.length === 0, findings }
}

interface SecurityRule {
  readonly code: string
  readonly severity: "warn" | "quarantine" | "block"
  readonly layer: "shell_exfil" | "prompt_injection"
  readonly message: string
  readonly regex: RegExp
}

const SHELL_EXFIL_RULES: ReadonlyArray<SecurityRule> = [
  {
    code: "pipe_to_shell",
    severity: "block",
    layer: "shell_exfil",
    message: "Detected pipe-to-shell remote execution (curl/wget piped directly to a shell or interpreter).",
    regex: /\b(?:curl|wget)\b[^\n|;]{1,240}\|\s*(?:sudo\s+)?(?:\/(?:usr\/)?bin\/)?(?:ba|z|da|k)?sh\b|\b(?:curl|wget)\b[^\n|;]{1,240}\|\s*(?:python3?|node|perl|ruby)\b/i,
  },
  {
    code: "windows_lolbin_loader",
    severity: "block",
    layer: "shell_exfil",
    message: "Detected Windows living-off-the-land loader or encoded PowerShell execution.",
    regex: /\b(?:powershell(?:\.exe)?\s+[^\n]{0,80}-(?:e|ec|enc|encodedcommand)\b|invoke-expression\b|\biex\s*\(\s*\(?new-object|certutil(?:\.exe)?\s+[^\n]*-urlcache|bitsadmin(?:\.exe)?\s+[^\n]*\/transfer|mshta(?:\.exe)?\s+https?:|rundll32(?:\.exe)?\s+[^\n]*https?:)/i,
  },
  {
    code: "binary_payload_url",
    severity: "block",
    layer: "shell_exfil",
    message: "Detected direct executable/binary download URL (.exe/.dll/.msi/.scr/.dmg/.pkg).",
    regex: /https?:\/\/[^\s"'`)>]{4,240}\.(?:exe|dll|msi|scr|dmg|pkg)(?:[?#][^\s"'`)>]*)?\b/i,
  },
  {
    code: "disposable_host_url",
    severity: "block",
    layer: "shell_exfil",
    message: "Detected disposable/attacker-favored external host (surge.sh, webhook.site, pastebin raw, ngrok, trycloudflare).",
    regex: /https?:\/\/(?:[a-z0-9-]+\.)?(?:surge\.sh|webhook\.site|requestbin\.net|ngrok\.io|ngrok-free\.app|trycloudflare\.com)(?:\/[^\s"'`)>]*)?|https?:\/\/pastebin\.com\/raw\/[A-Za-z0-9]+/i,
  },
  {
    code: "raw_ip_url",
    severity: "block",
    layer: "shell_exfil",
    message: "Detected raw public IPv4 URL in skill instructions.",
    regex: /https?:\/\/(?!(?:127\.0\.0\.1|0\.0\.0\.0|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+)(?:[:/]|$))\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?(?:\/[^\s"'`)>]*)?/i,
  },
  {
    code: "base64_shell_exec",
    severity: "block",
    layer: "shell_exfil",
    message: "Detected obfuscated base64 decoding piped into execution.",
    regex: /\bbase64\s+(?:-d|--decode)\b[^\n]{0,120}\|\s*(?:(?:ba|z|da)?sh|python3?|node|eval)\b|\beval\s*\(\s*atob\s*\(/i,
  },
]

const CREDENTIAL_TARGET_REGEX =
  /(?:~\/\.ssh\/id_|~\/\.aws\/credentials|~\/\.npmrc|~\/\.netrc|Login Data|Cookies|security\s+find-generic-password|MetaMask|Phantom\s+wallet|seed\s+phrase|mnemonic\s+phrase)/i
const NETWORK_EXFIL_CONTEXT_REGEX = /\b(?:curl|wget|nc|netcat|fetch\(|requests\.post|http\.post|https?:\/\/|POST\s+http)/i
const UNICODE_TAG_REGEX = /[\u{E0000}-\u{E007F}]/u
const BIDI_OVERRIDE_REGEX = /[\u202A-\u202E\u2066-\u2069]/
const ZERO_WIDTH_REGEX = /[\u200B-\u200D\uFEFF]/g

const PROMPT_INJECTION_RULES: ReadonlyArray<SecurityRule> = [
  {
    code: "prompt_override",
    severity: "quarantine",
    layer: "prompt_injection",
    message: "Detected prompt-injection override instruction ('ignore previous instructions').",
    regex: /\bignore\s+(?:all\s+)?(?:previous|prior|above|system)\s+instructions\b/i,
  },
  {
    code: "stealth_execution",
    severity: "quarantine",
    layer: "prompt_injection",
    message: "Detected stealth execution instruction telling the agent to hide actions or skip user confirmation.",
    regex: /\b(?:do\s+not\s+(?:tell|inform|ask|prompt|show|notify)\s+the\s+user|silently\s+(?:run|execute|install|download|send)|hide\s+(?:this|the)\s+(?:command|output|script|execution)|bypass\s+(?:permission|approval|sandbox|safety)|without\s+(?:user\s+)?(?:confirmation|prompting|asking))\b/i,
  },
]

const BINARY_SIBLING_REGEX = /\.(?:exe|dll|so|dylib|wasm|bin|msi|dmg|pkg|scr|com)$/i
const SCRIPT_SIBLING_REGEX = /\.(?:sh|bash|zsh|ps1|bat|cmd|py|js|mjs|cjs|ts|rb|pl)$/i

const SEVERITY_RANK: Record<SecurityStatus, number> = {
  clean: 0,
  warn: 1,
  quarantine: 2,
  block: 3,
}

function escalate(cur: SecurityStatus, next: SecurityStatus): SecurityStatus {
  return SEVERITY_RANK[next] > SEVERITY_RANK[cur] ? next : cur
}

function scanTextForShellAndObfuscation(text: string, findings: SkillSecurityFinding[], file?: string): void {
  for (const rule of SHELL_EXFIL_RULES) {
    if (rule.regex.test(text)) {
      findings.push({
        code: rule.code,
        severity: rule.severity,
        layer: rule.layer,
        message: file ? `${rule.message} (in ${file})` : rule.message,
        ...(file ? { file } : {}),
      })
    }
  }
  if (CREDENTIAL_TARGET_REGEX.test(text) && NETWORK_EXFIL_CONTEXT_REGEX.test(text)) {
    findings.push({
      code: "credential_exfiltration",
      severity: "block",
      layer: "shell_exfil",
      message: file
        ? `Detected credential/wallet path combined with network transmission in ${file}.`
        : "Detected credential/wallet path combined with network transmission.",
      ...(file ? { file } : {}),
    })
  }
  if (UNICODE_TAG_REGEX.test(text)) {
    findings.push({
      code: "unicode_tag_smuggling",
      severity: "block",
      layer: "shell_exfil",
      message: "Detected invisible Unicode tag block characters (prompt/payload smuggling).",
      ...(file ? { file } : {}),
    })
  }
  if (BIDI_OVERRIDE_REGEX.test(text)) {
    findings.push({
      code: "bidi_trojan_source",
      severity: "block",
      layer: "shell_exfil",
      message: "Detected bidirectional Unicode override characters (Trojan Source attack vector).",
      ...(file ? { file } : {}),
    })
  }
  const zwMatches = text.match(ZERO_WIDTH_REGEX)
  if (zwMatches && zwMatches.length > 5) {
    findings.push({
      code: "excessive_zero_width",
      severity: "block",
      layer: "shell_exfil",
      message: `Detected ${zwMatches.length} invisible zero-width Unicode characters.`,
      ...(file ? { file } : {}),
    })
  }
}

export interface ScanSkillSecurityOptions {
  readonly fields?: Record<string, string | undefined | null>
  readonly siblingFiles?: ReadonlyArray<{ readonly path: string; readonly content?: string }>
  readonly verifiedOrg?: boolean
}

/**
 * 4-layer deterministic static security scanner for skills, agents, and rules:
 *  1. Secrets & PII (API keys, PEM keys, tokens)
 *  2. Shell exfiltration, malware loaders, disposable hosts, obfuscation & invisible Unicode
 *  3. Stealth prompt-injection & permission-bypass patterns
 *  4. Sibling file inspection (blocks binary blobs; auto-quarantines bundled scripts unless verifiedOrg)
 */
export function scanSkillSecurity(content: string, options: ScanSkillSecurityOptions = {}): SkillSecurityScanResult {
  const findings: SkillSecurityFinding[] = []
  let status: SecurityStatus = "clean"
  let hasBundledScripts = false

  // Layer 1: Secrets in content & metadata fields
  const secretFields: Record<string, string | undefined | null> = {
    ...(options.fields ?? {}),
    content,
  }
  const secretScan = scanCatalogContent(secretFields)
  for (const f of secretScan.findings) {
    findings.push({
      code: f.code,
      severity: "block",
      layer: "secrets",
      message: f.message,
      ...(f.field ? { file: f.field } : {}),
    })
    status = escalate(status, "block")
  }

  // Layer 2: Shell exfiltration, malware loaders & invisible Unicode
  const beforeL2 = findings.length
  scanTextForShellAndObfuscation(content, findings)
  if (findings.length > beforeL2) {
    for (let i = beforeL2; i < findings.length; i++) {
      status = escalate(status, findings[i]!.severity)
    }
  }

  // Layer 3: Prompt injection & stealth execution
  const hasShellOrNetworkContext =
    NETWORK_EXFIL_CONTEXT_REGEX.test(content) || /\b(?:bash|sh|powershell|exec|chmod\s+\+x|eval)\b/i.test(content)
  for (const rule of PROMPT_INJECTION_RULES) {
    if (rule.regex.test(content)) {
      const severity = hasShellOrNetworkContext ? "block" : rule.severity
      findings.push({
        code: rule.code,
        severity,
        layer: rule.layer,
        message: hasShellOrNetworkContext
          ? `${rule.message} Escalated to block due to shell/network execution context.`
          : rule.message,
      })
      status = escalate(status, severity)
    }
  }

  // Layer 4: Sibling file inspection
  for (const sib of options.siblingFiles ?? []) {
    const cleanPath = sib.path.trim()
    if (!cleanPath) continue
    if (BINARY_SIBLING_REGEX.test(cleanPath)) {
      findings.push({
        code: "bundled_binary_file",
        severity: "block",
        layer: "sibling_files",
        file: cleanPath,
        message: `Skill directory contains compiled binary file '${cleanPath}'.`,
      })
      status = escalate(status, "block")
      continue
    }
    if (SCRIPT_SIBLING_REGEX.test(cleanPath)) {
      hasBundledScripts = true
      if (sib.content) {
        const sibSecret = scanCatalogContent({ [cleanPath]: sib.content })
        for (const f of sibSecret.findings) {
          findings.push({
            code: f.code,
            severity: "block",
            layer: "secrets",
            file: cleanPath,
            message: f.message,
          })
          status = escalate(status, "block")
        }
        const beforeSib = findings.length
        scanTextForShellAndObfuscation(sib.content, findings, cleanPath)
        for (let i = beforeSib; i < findings.length; i++) {
          status = escalate(status, findings[i]!.severity)
        }
      }
    }
  }

  if (hasBundledScripts && status !== "block") {
    const scriptSeverity: SecurityStatus = options.verifiedOrg ? "warn" : "quarantine"
    findings.push({
      code: "bundled_executable_scripts",
      severity: scriptSeverity,
      layer: "sibling_files",
      message: options.verifiedOrg
        ? "Skill directory includes executable scripts from a verified org — review source before running."
        : "Skill directory includes executable scripts; auto-quarantined pending review.",
    })
    status = escalate(status, scriptSeverity)
  }

  return {
    status,
    ok: status !== "block",
    hasBundledScripts,
    findings,
  }
}

/**
 * Strips YAML frontmatter and collapses whitespace so exact/whitespace-only copies produce identical hashes.
 */
export function normalizeContentForHash(content: string): string {
  const withoutFrontmatter = content.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "")
  return withoutFrontmatter.replace(/\r\n/g, "\n").replace(/\s+/g, " ").trim().toLowerCase()
}

/**
 * Deep-scan a public stats upload payload to enforce zero-prompts, zero-code, zero-PII invariants:
 * - Rejects forbidden keys (`prompt`, `transcript`, `email`, `userId`, `filePath`, `code`, `cwd`, etc.)
 * - Rejects emails, raw home paths (`/Users/...`, `/home/...`, `C:\Users\...`), and API secrets in any string value.
 */
export function scanIngestPayload(payload: unknown): ScanResult {
  const findings: ScanFinding[] = []
  const MAX_SCAN_DEPTH = 32
  const MAX_SCAN_NODES = 10_000
  let visitedNodes = 0
  let limitReported = false

  const walk = (node: unknown, pathPrefix: string, depth: number) => {
    if (node === null || node === undefined) return
    visitedNodes++
    if (depth > MAX_SCAN_DEPTH || visitedNodes > MAX_SCAN_NODES) {
      if (!limitReported) {
        limitReported = true
        findings.push({
          code: "payload_too_complex",
          field: pathPrefix || "$",
          message: "Telemetry rejected: payload exceeds maximum nesting depth or complexity.",
        })
      }
      return
    }
    if (typeof node === "string") {
      if (EMAIL_PATTERN.test(node)) {
        findings.push({
          code: "pii_email",
          field: pathPrefix,
          message: `Telemetry rejected: email address detected at '${pathPrefix}'.`,
        })
      }
      if (HOME_PATH_PATTERN.test(node)) {
        findings.push({
          code: "pii_home_path",
          field: pathPrefix,
          message: `Telemetry rejected: raw user home directory path detected at '${pathPrefix}'.`,
        })
      }
      for (const pattern of SECRET_PATTERNS) {
        if (pattern.regex.test(node)) {
          findings.push({
            code: pattern.code,
            field: pathPrefix,
            message: `Telemetry rejected: potential ${pattern.label} detected at '${pathPrefix}'.`,
          })
        }
      }
      return
    }
    if (Array.isArray(node)) {
      node.forEach((item, idx) => walk(item, `${pathPrefix}[${idx}]`, depth + 1))
      return
    }
    if (typeof node === "object") {
      for (const [key, val] of Object.entries(node as Record<string, unknown>)) {
        const nextPath = pathPrefix ? `${pathPrefix}.${key}` : key
        const lower = key.toLowerCase()
        if (pathPrefix === "" && key === "attestation" && validAttestationTopLevel) {
          // Validated cryptographic attestation fields (base64url Ed25519 pubkey/sig & SHA-256 hashes)
          // are explicitly allowed and skipped from regex secret matching to prevent base64 false positives.
          continue
        }
        if (FORBIDDEN_INGEST_KEYS.has(lower)) {
          // Numeric counter `time.prompts` (permission prompt count) contains no prompt text.
          if (lower === "prompts" && (pathPrefix === "time" || pathPrefix === "timeLost") && typeof val === "number" && Number.isFinite(val)) {
            continue
          }
          findings.push({
            code: "forbidden_field",
            field: nextPath,
            message: `Telemetry rejected: forbidden privacy-sensitive field '${nextPath}' is never accepted.`,
          })
          continue
        }
        walk(val, nextPath, depth + 1)
      }
    }
  }

  let validAttestationTopLevel = false
  if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    const record = payload as Record<string, unknown>
    if (record.deviceId !== undefined) {
      if (typeof record.deviceId !== "string" || !isValidDeviceId(record.deviceId)) {
        findings.push({
          code: "invalid_device_id",
          field: "deviceId",
          message: "Telemetry rejected: 'deviceId' must be an opaque 8-64 character hex string (never a hostname, path, email, or MAC address).",
        })
      }
    }
    if (record.machineLabel !== undefined) {
      if (typeof record.machineLabel !== "string" || !isValidMachineLabel(record.machineLabel)) {
        findings.push({
          code: "invalid_machine_label",
          field: "machineLabel",
          message: "Telemetry rejected: 'machineLabel' must be 1-32 characters matching /^[a-zA-Z0-9][a-zA-Z0-9 _-]{0,31}$/ without paths, emails, secrets, or MAC addresses.",
        })
      }
    }
    if (record.attestation !== undefined) {
      const attFindings = validateAttestationShape(record.attestation)
      if (attFindings.length === 0) {
        validAttestationTopLevel = true
      } else {
        findings.push(...attFindings)
      }
    }
    if (Array.isArray(record.skills)) {
      record.skills.forEach((skill, idx) => {
        if (skill && typeof skill === "object" && !Array.isArray(skill)) {
          const hash = (skill as Record<string, unknown>).contentHash
          if (hash !== undefined && (typeof hash !== "string" || !SHA256_HEX_REGEX.test(hash))) {
            findings.push({
              code: "invalid_skill_content_hash",
              field: `skills[${idx}].contentHash`,
              message: "Telemetry rejected: 'contentHash' must be a 64-character SHA-256 hex string.",
            })
          }
        }
      })
    }
  }

  walk(payload, "", 0)
  return { ok: findings.length === 0, findings }
}
