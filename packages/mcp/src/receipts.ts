import { createHash, generateKeyPairSync, type KeyObject, sign, verify } from "node:crypto"

export type C413DomainStatus = "ATTESTED_PSEUDONYMISATION_DOMAIN"

export interface C413ReceiptBody {
  schema: "maskera.c413.egress-receipt.v1"
  seq: number
  timestamp: string
  sessionHash: string
  upstreamHost: string
  policyVersion: string
  modelSha256: string
  keyBoundary: {
    vaultStorage: "local-ram-ephemeral"
    keyTransmitted: false
  }
  directRedaction: {
    totalCount: number
    countsByLabel: Record<string, number>
  }
  c413DomainStatus: C413DomainStatus
  redactedPayloadSha256: string
  prevReceiptSha256: string
}

export interface C413ReceiptProof {
  alg: "Ed25519"
  keyId: string
  signature: string
}

export interface C413EgressReceipt {
  body: C413ReceiptBody
  proof: C413ReceiptProof
}

export interface C413LedgerOptions {
  privateKey?: KeyObject
  publicKey?: KeyObject
  keyId?: string
  modelSha256?: string
  policyVersion?: string
  maxReceipts?: number
  /** Optional starting sequence number when continuing an existing audit log chain. */
  initialSeq?: number
  /** Optional starting previous receipt SHA-256 hash when continuing an existing audit log chain. */
  initialPrevHash?: string
}

export interface IssueC413ReceiptInput {
  sessionId: string
  redactedText: string
  upstreamHost: string
  totalRedactions: number
  countsByLabel: Readonly<Record<string, number>>
}

const DEFAULT_MODEL_SHA256 = "d26cd5eb2bce5e0386c78f4c1dff222380778dab9fd1c4a084683ac9b1443634"
const DEFAULT_POLICY_VERSION = "maskera-c413-v1"
const GENESIS_HASH = "0".repeat(64)

/** Deterministic canonical JSON serialization with recursively sorted keys. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`
  const record = value as Record<string, unknown>
  const keys = Object.keys(record).sort()
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(record[k])}`).join(",")}}`
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex")
}

/**
 * Local zero-PII Ed25519-signed hash-chained egress receipt ledger aligned with
 * CJEU Case C-413/23 P (EDPS v. SRB) and EDPB Guidelines 01/2025.
 *
 * Never stores raw user text or restore map values: records only SHA-256
 * commitments of redacted payloads, model hash, key boundary, and label counts.
 */
const MAX_SESSION_HASH_CACHE = 500

export class C413ReceiptLedger {
  readonly publicKey: KeyObject
  readonly publicKeyPem: string
  readonly keyId: string
  private readonly privateKey: KeyObject
  private readonly modelSha256: string
  private readonly policyVersion: string
  private readonly maxReceipts: number
  private readonly ring: (C413EgressReceipt | undefined)[]
  private readonly jsonRowRing: (string | undefined)[]
  private readonly csvRowRing: (string | undefined)[]
  private ringHead = 0
  private ringCount = 0
  private cachedList: readonly C413EgressReceipt[] | null = null
  private cachedJsonBuffer: Buffer | null = null
  private cachedCsvBuffer: Buffer | null = null
  private readonly sessionHashCache = new Map<string, string>()
  private readonly keyIdJson: string
  private readonly jsonEnvelopePrefix: string
  private readonly modelSha256Json: string
  private readonly policyVersionJson: string
  private prevHash = GENESIS_HASH
  private seq = 0

  constructor(options: C413LedgerOptions = {}) {
    if (options.privateKey && options.publicKey) {
      this.privateKey = options.privateKey
      this.publicKey = options.publicKey
    } else {
      const pair = generateKeyPairSync("ed25519")
      this.privateKey = pair.privateKey
      this.publicKey = pair.publicKey
    }
    this.publicKeyPem = this.publicKey.export({ type: "spki", format: "pem" }).toString()
    this.keyId = options.keyId ?? `maskera-ed25519-${sha256Hex(this.publicKeyPem).slice(0, 12)}`
    this.keyIdJson = JSON.stringify(this.keyId)
    this.jsonEnvelopePrefix = `{"keyId":${this.keyIdJson},"publicKeyPem":${JSON.stringify(this.publicKeyPem)},"receipts":[`
    this.modelSha256 = options.modelSha256 ?? DEFAULT_MODEL_SHA256
    this.policyVersion = options.policyVersion ?? DEFAULT_POLICY_VERSION
    this.modelSha256Json = JSON.stringify(this.modelSha256)
    this.policyVersionJson = JSON.stringify(this.policyVersion)
    this.maxReceipts = Math.max(1, options.maxReceipts ?? 500)
    if (
      typeof options.initialSeq === "number" &&
      Number.isInteger(options.initialSeq) &&
      options.initialSeq >= 0
    ) {
      this.seq = options.initialSeq
    }
    if (
      typeof options.initialPrevHash === "string" &&
      /^[0-9a-f]{64}$/i.test(options.initialPrevHash)
    ) {
      this.prevHash = options.initialPrevHash.toLowerCase()
    }
    this.ring = new Array<C413EgressReceipt | undefined>(this.maxReceipts)
    this.jsonRowRing = new Array<string | undefined>(this.maxReceipts)
    this.csvRowRing = new Array<string | undefined>(this.maxReceipts)
  }

  private getSessionHash(sessionId: string): string {
    const cached = this.sessionHashCache.get(sessionId)
    if (cached !== undefined) return cached
    const hashed = sha256Hex(sessionId)
    if (this.sessionHashCache.size >= MAX_SESSION_HASH_CACHE) {
      const oldest = this.sessionHashCache.keys().next().value
      if (oldest !== undefined) this.sessionHashCache.delete(oldest)
    }
    this.sessionHashCache.set(sessionId, hashed)
    return hashed
  }

  issue(input: IssueC413ReceiptInput): C413EgressReceipt {
    const cleanCounts: Record<string, number> = {}
    for (const key of Object.keys(input.countsByLabel).sort()) {
      const val = input.countsByLabel[key]
      if (typeof val === "number" && val > 0) cleanCounts[key] = val
    }

    const body: C413ReceiptBody = {
      schema: "maskera.c413.egress-receipt.v1",
      seq: ++this.seq,
      timestamp: new Date().toISOString(),
      sessionHash: this.getSessionHash(input.sessionId),
      upstreamHost: input.upstreamHost,
      policyVersion: this.policyVersion,
      modelSha256: this.modelSha256,
      keyBoundary: {
        vaultStorage: "local-ram-ephemeral",
        keyTransmitted: false,
      },
      directRedaction: {
        totalCount: input.totalRedactions,
        countsByLabel: cleanCounts,
      },
      c413DomainStatus: "ATTESTED_PSEUDONYMISATION_DOMAIN",
      redactedPayloadSha256: sha256Hex(input.redactedText),
      prevReceiptSha256: this.prevHash,
    }

    // Schema-ordered canonical JSON matching `canonicalJson(body)` byte-for-byte
    // without recursive Object.keys().sort() overhead (`cleanCounts` is pre-sorted).
    const bodyJson =
      `{"c413DomainStatus":"ATTESTED_PSEUDONYMISATION_DOMAIN",` +
      `"directRedaction":{"countsByLabel":${JSON.stringify(cleanCounts)},"totalCount":${body.directRedaction.totalCount}},` +
      `"keyBoundary":{"keyTransmitted":false,"vaultStorage":"local-ram-ephemeral"},` +
      `"modelSha256":${this.modelSha256Json},` +
      `"policyVersion":${this.policyVersionJson},` +
      `"prevReceiptSha256":${JSON.stringify(body.prevReceiptSha256)},` +
      `"redactedPayloadSha256":${JSON.stringify(body.redactedPayloadSha256)},` +
      `"schema":"maskera.c413.egress-receipt.v1",` +
      `"seq":${body.seq},` +
      `"sessionHash":${JSON.stringify(body.sessionHash)},` +
      `"timestamp":${JSON.stringify(body.timestamp)},` +
      `"upstreamHost":${JSON.stringify(body.upstreamHost)}}`
    const signature = sign(null, Buffer.from(bodyJson, "utf8"), this.privateKey).toString("base64")
    const receipt: C413EgressReceipt = {
      body,
      proof: {
        alg: "Ed25519",
        keyId: this.keyId,
        signature,
      },
    }

    const proofJson = `{"alg":"Ed25519","keyId":${this.keyIdJson},"signature":${JSON.stringify(signature)}}`
    this.prevHash = sha256Hex(`{"body":${bodyJson},"proof":${proofJson}}`)

    if (this.ringCount < this.maxReceipts) {
      const slot = (this.ringHead + this.ringCount) % this.maxReceipts
      this.ring[slot] = receipt
      this.jsonRowRing[slot] = undefined
      this.csvRowRing[slot] = undefined
      this.ringCount += 1
    } else {
      const slot = this.ringHead
      this.ring[slot] = receipt
      this.jsonRowRing[slot] = undefined
      this.csvRowRing[slot] = undefined
      this.ringHead = (this.ringHead + 1) % this.maxReceipts
    }
    this.cachedList = null
    this.cachedJsonBuffer = null
    this.cachedCsvBuffer = null
    return receipt
  }

  get size(): number {
    return this.ringCount
  }

  list(): readonly C413EgressReceipt[] {
    if (this.cachedList !== null) return this.cachedList
    const out: C413EgressReceipt[] = new Array(this.ringCount)
    for (let i = 0; i < this.ringCount; i++) {
      out[i] = this.ring[(this.ringHead + i) % this.maxReceipts] as C413EgressReceipt
    }
    this.cachedList = out
    return out
  }

  /** Pre-encoded UTF-8 JSON payload for `GET /_maskera/receipts`, reusing per-slot JSON strings. */
  toJsonBuffer(): Buffer {
    if (this.cachedJsonBuffer !== null) return this.cachedJsonBuffer
    const count = this.ringCount
    const parts: string[] = new Array(count)
    for (let i = 0; i < count; i++) {
      const slot = (this.ringHead + i) % this.maxReceipts
      let row = this.jsonRowRing[slot]
      if (row === undefined) {
        row = JSON.stringify(this.ring[slot] as C413EgressReceipt)
        this.jsonRowRing[slot] = row
      }
      parts[i] = row
    }
    const first = count > 0 ? (this.ring[this.ringHead] as C413EgressReceipt) : undefined
    const anchorSeq = first ? first.body.seq - 1 : this.seq
    const anchorPrevHash = first ? first.body.prevReceiptSha256 : this.prevHash
    const anchorFields =
      anchorSeq > 0 || anchorPrevHash !== GENESIS_HASH
        ? `,"initialSeq":${anchorSeq},"initialPrevHash":${JSON.stringify(anchorPrevHash)}`
        : ""
    const buf = Buffer.from(`${this.jsonEnvelopePrefix}${parts.join(",")}]${anchorFields}}`, "utf8")
    this.cachedJsonBuffer = buf
    return buf
  }

  /** Pre-encoded UTF-8 CSV payload for `GET /_maskera/receipts?format=csv`, reusing per-slot CSV rows. */
  toCsvBuffer(): Buffer {
    if (this.cachedCsvBuffer !== null) return this.cachedCsvBuffer
    const count = this.ringCount
    const rows: string[] = new Array(count + 1)
    rows[0] = RECEIPTS_CSV_HEADER
    for (let i = 0; i < count; i++) {
      const slot = (this.ringHead + i) % this.maxReceipts
      let row = this.csvRowRing[slot]
      if (row === undefined) {
        row = formatReceiptCsvRow(this.ring[slot] as C413EgressReceipt)
        this.csvRowRing[slot] = row
      }
      rows[i + 1] = row
    }
    const buf = Buffer.from(`${rows.join("\n")}\n`, "utf8")
    this.cachedCsvBuffer = buf
    return buf
  }
}

/** Verify a single C-413/23 egress receipt's Ed25519 signature (fail-closed). */
export function verifyC413Receipt(receipt: C413EgressReceipt, publicKey: KeyObject): boolean {
  try {
    if (receipt.proof.alg !== "Ed25519") return false
    const payload = Buffer.from(canonicalJson(receipt.body), "utf8")
    const sig = Buffer.from(receipt.proof.signature, "base64")
    return verify(null, payload, publicKey, sig)
  } catch {
    return false
  }
}

/** Verify an ordered chain of C-413/23 receipts for signature validity and hash-chain continuity. */
export function verifyC413Ledger(
  receipts: readonly C413EgressReceipt[],
  publicKey: KeyObject,
  options: { initialSeq?: number; initialPrevHash?: string } = {},
): { ok: true; count: number; tipHash: string } | { ok: false; reason: string } {
  let expectedPrev = options.initialPrevHash ?? GENESIS_HASH
  const startSeq = options.initialSeq ?? 0
  for (let i = 0; i < receipts.length; i++) {
    const receipt = receipts[i] as C413EgressReceipt
    if (receipt.body.seq !== startSeq + i + 1) {
      return { ok: false, reason: `sequence mismatch at index ${i}: got ${receipt.body.seq}` }
    }
    if (receipt.body.prevReceiptSha256 !== expectedPrev) {
      return { ok: false, reason: `hash chain break at seq ${receipt.body.seq}` }
    }
    if (!verifyC413Receipt(receipt, publicKey)) {
      return { ok: false, reason: `invalid Ed25519 signature at seq ${receipt.body.seq}` }
    }
    expectedPrev = sha256Hex(canonicalJson(receipt))
  }
  return { ok: true, count: receipts.length, tipHash: expectedPrev }
}

const CSV_FORMULA_PREFIX = /^[=+\-@\t\r]/

function escapeCsvCell(value: string | number): string {
  if (typeof value === "number") return String(value)
  const neutralized = CSV_FORMULA_PREFIX.test(value) ? `'${value}` : value
  if (/[",\r\n]/.test(neutralized)) {
    return `"${neutralized.replace(/"/g, '""')}"`
  }
  return neutralized
}

const RECEIPTS_CSV_HEADER = [
  "seq",
  "timestamp",
  "upstream_host",
  "total_redactions",
  "counts_by_label",
  "policy_version",
  "model_sha256",
  "redacted_payload_sha256",
  "key_id",
  "signature",
].join(",")

function formatReceiptCsvRow(r: C413EgressReceipt): string {
  const countsSummary = Object.entries(r.body.directRedaction.countsByLabel)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}:${v}`)
    .join(";")
  return [
    escapeCsvCell(r.body.seq),
    escapeCsvCell(r.body.timestamp),
    escapeCsvCell(r.body.upstreamHost),
    escapeCsvCell(r.body.directRedaction.totalCount),
    escapeCsvCell(countsSummary),
    escapeCsvCell(r.body.policyVersion),
    escapeCsvCell(r.body.modelSha256),
    escapeCsvCell(r.body.redactedPayloadSha256),
    escapeCsvCell(r.proof.keyId),
    escapeCsvCell(r.proof.signature),
  ].join(",")
}

/**
 * Formats zero-PII C-413/23 egress receipts as RFC 4180 CSV with spreadsheet
 * formula-injection neutralization.
 */
export function formatReceiptsCsv(receipts: readonly C413EgressReceipt[]): string {
  const rows: string[] = new Array(receipts.length + 1)
  rows[0] = RECEIPTS_CSV_HEADER
  for (let i = 0; i < receipts.length; i++) {
    rows[i + 1] = formatReceiptCsvRow(receipts[i] as C413EgressReceipt)
  }
  return `${rows.join("\n")}\n`
}
