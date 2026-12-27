import { createHash } from "node:crypto"
import { createReadStream } from "node:fs"
import {
  access,
  type FileHandle,
  mkdir,
  open,
  readFile,
  rename,
  stat,
  unlink,
} from "node:fs/promises"
import { dirname } from "node:path"
import { createInterface } from "node:readline"
import { writeFileAtomically } from "./atomic-write"
import { type AuditLogHydration, createAuditLogHydrator } from "./inspector"
import { type C413EgressReceipt, canonicalJson } from "./receipts"

export const DEFAULT_AUDIT_MAX_BYTES = 10 * 1024 * 1024 // 10 MiB
export const DEFAULT_AUDIT_MAX_FILES = 5

export interface RotatingAuditLogOptions {
  filePath: string
  maxBytes?: number
  maxFiles?: number
  /** Optional hydrated chain tip carried forward across restarts before any new receipt is written. */
  initialTip?: { seq: number; hash: string } | null
  onError?: (err: unknown) => void
}

export interface HydratedAuditLogChain extends AuditLogHydration {
  filesRead: number
  lastReceiptSeq: number | null
  lastReceiptHash: string | null
}

export interface LatencySummary {
  count: number
  p50: number | null
  p90: number | null
}

export interface AuditLogSummary {
  filePath: string
  filesRead: number
  entries: number
  skippedLines: number
  redactions: number
  counts: Record<string, number>
  restored: number
  unmatched: number
  warnings: number
  fallbacks: number
  maskingMs: LatencySummary
  durationMs: LatencySummary
  earliestTimestamp: string | null
  latestTimestamp: string | null
  sinceMs: number | null
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath)
    return true
  } catch {
    return false
  }
}

/**
 * Lists existing rotated segments + active audit log in chronological order
 * (oldest rotated file first, active `basePath` last).
 */
export async function listAuditLogFilesChronological(
  basePath: string,
  maxScan = 32,
): Promise<string[]> {
  const rotated: string[] = []
  for (let i = maxScan; i >= 1; i -= 1) {
    const candidate = `${basePath}.${i}`
    if (await fileExists(candidate)) rotated.push(candidate)
  }
  if (await fileExists(basePath)) rotated.push(basePath)
  return rotated
}

function extractReceiptTip(rawLine: string): { seq: number; hash: string } | null {
  try {
    const parsed = JSON.parse(rawLine) as { c413Receipt?: C413EgressReceipt }
    const r = parsed?.c413Receipt
    if (
      r &&
      typeof r === "object" &&
      r.body &&
      typeof r.body.seq === "number" &&
      Number.isInteger(r.body.seq) &&
      r.body.seq > 0 &&
      r.proof &&
      typeof r.proof.signature === "string"
    ) {
      const hash = createHash("sha256").update(canonicalJson(r), "utf8").digest("hex")
      return { seq: r.body.seq, hash }
    }
  } catch {
    // Ignore malformed lines (already counted by hydrator)
  }
  return null
}

function receiptTipPath(basePath: string): string {
  return `${basePath}.tip.json`
}

async function readReceiptTipFile(basePath: string): Promise<{ seq: number; hash: string } | null> {
  try {
    const raw = await readFile(receiptTipPath(basePath), "utf8")
    const parsed = JSON.parse(raw) as { seq?: unknown; hash?: unknown }
    if (
      typeof parsed.seq === "number" &&
      Number.isInteger(parsed.seq) &&
      parsed.seq > 0 &&
      typeof parsed.hash === "string" &&
      /^[0-9a-f]{64}$/i.test(parsed.hash)
    ) {
      return { seq: parsed.seq, hash: parsed.hash.toLowerCase() }
    }
  } catch {
    // Missing or unreadable sidecar tip file.
  }
  return null
}

/**
 * Streams all rotated audit log segments + active log in chronological order
 * so inspector counters and the C-413/23 hash chain survive both rotations and
 * restarts in O(1) memory.
 */
export async function hydrateAuditLogChain(basePath: string): Promise<HydratedAuditLogChain> {
  const files = await listAuditLogFilesChronological(basePath)
  const hydrator = createAuditLogHydrator()
  let lastReceiptSeq: number | null = null
  let lastReceiptHash: string | null = null

  for (const filePath of files) {
    const rl = createInterface({
      input: createReadStream(filePath, { encoding: "utf8" }),
      crlfDelay: Number.POSITIVE_INFINITY,
    })
    for await (const line of rl) {
      hydrator.pushLine(line)
      if (line.includes('"c413Receipt"')) {
        const tip = extractReceiptTip(line)
        if (tip) {
          lastReceiptSeq = tip.seq
          lastReceiptHash = tip.hash
        }
      }
    }
  }

  // Fallback to persisted sidecar tip if older receipt-bearing segments were rotated out
  // while newer segments only contained blocked/non-receipt entries.
  const persistedTip = await readReceiptTipFile(basePath)
  if (persistedTip && (lastReceiptSeq === null || persistedTip.seq > lastReceiptSeq)) {
    lastReceiptSeq = persistedTip.seq
    lastReceiptHash = persistedTip.hash
  }

  const hydrated = hydrator.finish()
  return {
    ...hydrated,
    filesRead: files.length,
    lastReceiptSeq,
    lastReceiptHash,
  }
}

/**
 * Crash-safe rotating JSONL writer for zero-PII proxy audit logs.
 * Keeps `basePath` plus up to `maxFiles` rotated archives (`basePath.1`..`.N`)
 * with `0o600` permissions while preserving serialized write ordering.
 */
export class RotatingAuditLogWriter {
  private readonly filePath: string
  private readonly maxBytes: number
  private readonly maxFiles: number
  private readonly onError: (err: unknown) => void
  private handle: FileHandle | null = null
  private currentBytes = 0
  private lastTip: { seq: number; hash: string } | null = null
  private chain: Promise<void> = Promise.resolve()
  private acceptingWrites = true

  constructor(options: RotatingAuditLogOptions) {
    this.filePath = options.filePath
    this.maxBytes = Math.max(256, options.maxBytes ?? DEFAULT_AUDIT_MAX_BYTES)
    this.maxFiles = Math.max(1, options.maxFiles ?? DEFAULT_AUDIT_MAX_FILES)
    this.lastTip = options.initialTip ?? null
    this.onError = options.onError ?? (() => {})
  }

  async open(): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true })
    this.handle = await open(this.filePath, "a", 0o600)
    const info = await stat(this.filePath).catch(() => null)
    this.currentBytes = info?.size ?? 0
  }

  private async rotateLocked(): Promise<void> {
    if (this.lastTip) {
      // Skip rotation (and keep appending to current segment) if persisting the chain tip fails,
      // so neither the audit line nor the last receipt-bearing archive is lost.
      try {
        await writeFileAtomically(
          receiptTipPath(this.filePath),
          `${JSON.stringify(this.lastTip)}\n`,
          { defaultMode: 0o600 },
        )
      } catch (err) {
        this.onError(err)
        return
      }
    }
    if (this.handle) {
      await this.handle.close().catch(() => {})
      this.handle = null
    }

    // Remove the oldest file if at cap, then shift .N-1 -> .N ... base -> .1
    const oldest = `${this.filePath}.${this.maxFiles}`
    await unlink(oldest).catch(() => {})
    for (let i = this.maxFiles - 1; i >= 1; i -= 1) {
      const src = `${this.filePath}.${i}`
      const dst = `${this.filePath}.${i + 1}`
      if (await fileExists(src)) {
        await rename(src, dst)
      }
    }
    if (await fileExists(this.filePath)) {
      await rename(this.filePath, `${this.filePath}.1`)
    }

    this.handle = await open(this.filePath, "a", 0o600)
    this.currentBytes = 0
  }

  writeLine(line: string): void {
    if (!this.acceptingWrites) return
    const payload = line.endsWith("\n") ? line : `${line}\n`
    const byteLength = Buffer.byteLength(payload, "utf8")

    this.chain = this.chain.then(async () => {
      try {
        if (!this.handle) {
          await this.open()
        }
        if (this.currentBytes > 0 && this.currentBytes + byteLength > this.maxBytes) {
          await this.rotateLocked()
        }
        if (!this.handle) return
        await this.handle.write(payload, null, "utf8")
        this.currentBytes += byteLength
        if (payload.includes('"c413Receipt"')) {
          const tip = extractReceiptTip(payload)
          if (tip) this.lastTip = tip
        }
      } catch (err) {
        this.onError(err)
      }
    })
  }

  async flush(): Promise<void> {
    await this.chain
  }

  async close(): Promise<void> {
    this.acceptingWrites = false
    await this.chain
    if (this.handle) {
      const h = this.handle
      this.handle = null
      await h.close().catch(() => {})
    }
  }
}

const DURATION_RE = /^(\d+)(ms|s|m|h|d)$/i

export function parseDurationMs(raw: string): number {
  const match = DURATION_RE.exec(raw.trim())
  if (!match) {
    throw new Error(
      `Invalid duration "${raw}": expected positive integer with unit ms, s, m, h, or d (e.g. 24h, 7d).`,
    )
  }
  const amount = Number(match[1])
  const unit = (match[2] ?? "s").toLowerCase()
  const multiplier =
    unit === "ms"
      ? 1
      : unit === "s"
        ? 1_000
        : unit === "m"
          ? 60_000
          : unit === "h"
            ? 3_600_000
            : 86_400_000
  const total = amount * multiplier
  if (!Number.isFinite(total) || total <= 0) {
    throw new Error(`Invalid duration "${raw}": must be > 0.`)
  }
  return total
}

function summarizeLatencies(values: number[]): LatencySummary {
  if (values.length === 0) return { count: 0, p50: null, p90: null }
  const sorted = [...values].sort((a, b) => a - b)
  const pick = (p: number): number => {
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
    return Math.round((sorted[idx] ?? 0) * 100) / 100
  }
  return { count: sorted.length, p50: pick(50), p90: pick(90) }
}

/**
 * Streams active + rotated zero-PII audit logs and aggregates request volume,
 * redaction counts, fallbacks, restore outcomes, and p50/p90 latencies.
 */
export async function summarizeAuditLog(options: {
  filePath: string
  sinceMs?: number
  nowMs?: number
}): Promise<AuditLogSummary> {
  const files = await listAuditLogFilesChronological(options.filePath)
  const nowMs = options.nowMs ?? Date.now()
  const cutoffMs = options.sinceMs !== undefined ? nowMs - options.sinceMs : null

  let entries = 0
  let skippedLines = 0
  let redactions = 0
  let restored = 0
  let unmatched = 0
  let warnings = 0
  let fallbacks = 0
  const counts: Record<string, number> = {}
  const maskingLatencies: number[] = []
  const durationLatencies: number[] = []
  let earliestTimestamp: string | null = null
  let latestTimestamp: string | null = null

  for (const filePath of files) {
    const rl = createInterface({
      input: createReadStream(filePath, { encoding: "utf8" }),
      crlfDelay: Number.POSITIVE_INFINITY,
    })
    for await (const rawLine of rl) {
      const line = rawLine.trim()
      if (!line) continue
      let parsed: unknown
      try {
        parsed = JSON.parse(line)
      } catch {
        skippedLines += 1
        continue
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        skippedLines += 1
        continue
      }
      const obj = parsed as Record<string, unknown>
      if (
        typeof obj.timestamp !== "string" ||
        typeof obj.redactions !== "number" ||
        !Number.isFinite(obj.redactions)
      ) {
        skippedLines += 1
        continue
      }
      const tsMs = Date.parse(obj.timestamp)
      if (cutoffMs !== null && (!Number.isFinite(tsMs) || tsMs < cutoffMs)) {
        continue
      }

      entries += 1
      redactions += obj.redactions
      if (earliestTimestamp === null || obj.timestamp < earliestTimestamp) {
        earliestTimestamp = obj.timestamp
      }
      if (latestTimestamp === null || obj.timestamp > latestTimestamp) {
        latestTimestamp = obj.timestamp
      }

      if (obj.counts && typeof obj.counts === "object" && !Array.isArray(obj.counts)) {
        for (const [k, v] of Object.entries(obj.counts as Record<string, unknown>)) {
          if (typeof v === "number" && Number.isFinite(v) && v > 0) {
            counts[k] = (counts[k] ?? 0) + v
          }
        }
      }
      if (obj.restore && typeof obj.restore === "object" && !Array.isArray(obj.restore)) {
        const r = obj.restore as Record<string, unknown>
        if (typeof r.restored === "number" && Number.isFinite(r.restored)) {
          restored += r.restored
        }
        if (typeof r.unmatched === "number" && Number.isFinite(r.unmatched)) {
          unmatched += r.unmatched
        }
      }
      if (Array.isArray(obj.warnings)) {
        warnings += obj.warnings.length
      }
      if (obj.modeUsed === "rules-fallback") {
        fallbacks += 1
      }
      if (
        typeof obj.maskingMs === "number" &&
        Number.isFinite(obj.maskingMs) &&
        obj.maskingMs >= 0
      ) {
        maskingLatencies.push(obj.maskingMs)
      }
      if (
        typeof obj.durationMs === "number" &&
        Number.isFinite(obj.durationMs) &&
        obj.durationMs >= 0
      ) {
        durationLatencies.push(obj.durationMs)
      }
    }
  }

  return {
    filePath: options.filePath,
    filesRead: files.length,
    entries,
    skippedLines,
    redactions,
    counts,
    restored,
    unmatched,
    warnings,
    fallbacks,
    maskingMs: summarizeLatencies(maskingLatencies),
    durationMs: summarizeLatencies(durationLatencies),
    earliestTimestamp,
    latestTimestamp,
    sinceMs: options.sinceMs ?? null,
  }
}

export function formatAuditSummary(summary: AuditLogSummary): string {
  const countsText =
    Object.entries(summary.counts)
      .sort((a, b) => b[1] - a[1])
      .map(([k, v]) => `${k}=${v}`)
      .join(", ") || "none"
  const maskText =
    summary.maskingMs.count > 0
      ? `p50=${summary.maskingMs.p50}ms, p90=${summary.maskingMs.p90}ms (n=${summary.maskingMs.count})`
      : "n/a"
  const durText =
    summary.durationMs.count > 0
      ? `p50=${summary.durationMs.p50}ms, p90=${summary.durationMs.p90}ms (n=${summary.durationMs.count})`
      : "n/a"

  return `${[
    `Maskera audit summary (${summary.filePath}, ${summary.filesRead} file(s)):`,
    `  Entries:      ${summary.entries} (skipped=${summary.skippedLines})`,
    `  Redactions:   ${summary.redactions} (${countsText})`,
    `  Restore:      restored=${summary.restored}, unmatched=${summary.unmatched}`,
    `  Reliability:  fallbacks=${summary.fallbacks}, warnings=${summary.warnings}`,
    `  Masking ms:   ${maskText}`,
    `  Duration ms:  ${durText}`,
    ...(summary.earliestTimestamp && summary.latestTimestamp
      ? [`  Window:       ${summary.earliestTimestamp} .. ${summary.latestTimestamp}`]
      : []),
  ].join("\n")}\n`
}
