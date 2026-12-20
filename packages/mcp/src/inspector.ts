import type { ServerResponse } from "node:http"
import type { ApprovalSummary } from "./approvals"

export interface RestoreOutcome {
  restored: number
  unmatched: number
}

export type ProtectionMode = "hybrid" | "rules" | "rules-fallback"

export interface InspectedRequest {
  id: string
  timestamp: string
  method: string
  path: string
  upstream: string
  sessionId: string
  status: number
  streamed: boolean
  durationMs: number
  maskingMs?: number
  modeUsed?: ProtectionMode
  redactions: number
  counts: Record<string, number>
  restore?: RestoreOutcome
  /** Redacted snippets sent upstream (never raw PII). */
  redactedPreview: string[]
  /** Optional non-PII upstream error summary when status >= 400. */
  errorDetail?: string
  /** Optional non-PII security warnings (e.g. uninspectable binary attachments). */
  warnings?: string[]
  /** True when hydrated from a local zero-PII audit log on startup. */
  fromAuditLog?: boolean
}

export interface AuditLogTotals {
  requests: number
  redactions: number
  counts: Record<string, number>
  restored: number
  unmatched: number
  warnings: number
  fallbacks: number
}

export interface AuditLogHydration {
  entries: Omit<InspectedRequest, "id">[]
  totals: AuditLogTotals
  skippedLines: number
}

const MAX_EVENTS = 100
const MAX_WARNINGS_PER_ENTRY = 16
const MAX_WARNING_LENGTH = 300
const VALID_MODES = new Set<ProtectionMode>(["hybrid", "rules", "rules-fallback"])

function isNonNegFiniteInt(value: unknown): value is number {
  return (
    typeof value === "number" && Number.isFinite(value) && value >= 0 && Number.isInteger(value)
  )
}

function isNonNegFiniteNum(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
}

/**
 * Parses a local zero-PII JSONL audit log to hydrate inspector history and
 * aggregate counters across proxy restarts. Strictly whitelists metadata
 * fields only and never imports raw text or preview payloads.
 */
/**
 * Incremental streaming hydrator for JSONL audit logs so startup hydration runs
 * in O(1) memory even for multi-hundred-megabyte log files. Imports metadata
 * fields only and never imports raw text or preview payloads.
 */
export function createAuditLogHydrator(): {
  pushLine: (rawLine: string) => void
  finish: () => AuditLogHydration
} {
  const totals: AuditLogTotals = {
    requests: 0,
    redactions: 0,
    counts: {},
    restored: 0,
    unmatched: 0,
    warnings: 0,
    fallbacks: 0,
  }
  const ring: (Omit<InspectedRequest, "id"> | undefined)[] = new Array(MAX_EVENTS)
  let ringHead = 0
  let ringCount = 0
  let skippedLines = 0

  const pushLine = (rawLine: string): void => {
    const line = rawLine.trim()
    if (!line) return
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      skippedLines += 1
      return
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      skippedLines += 1
      return
    }
    const obj = parsed as Record<string, unknown>
    if (
      typeof obj.timestamp !== "string" ||
      !obj.timestamp ||
      obj.timestamp.length > 64 ||
      typeof obj.method !== "string" ||
      !obj.method ||
      obj.method.length > 16 ||
      typeof obj.path !== "string" ||
      !obj.path ||
      obj.path.length > 512 ||
      typeof obj.upstream !== "string" ||
      obj.upstream.length > 256 ||
      !isNonNegFiniteInt(obj.status) ||
      obj.status > 999 ||
      typeof obj.streamed !== "boolean" ||
      !isNonNegFiniteNum(obj.durationMs) ||
      !isNonNegFiniteInt(obj.redactions)
    ) {
      skippedLines += 1
      return
    }

    const cleanCounts: Record<string, number> = {}
    if (obj.counts && typeof obj.counts === "object" && !Array.isArray(obj.counts)) {
      for (const [k, v] of Object.entries(obj.counts as Record<string, unknown>)) {
        if (k.length > 0 && k.length <= 64 && isNonNegFiniteInt(v) && v > 0) {
          cleanCounts[k] = v
          totals.counts[k] = (totals.counts[k] ?? 0) + v
        }
      }
    }

    const maskingMs = isNonNegFiniteNum(obj.maskingMs) ? Math.round(obj.maskingMs) : undefined
    const modeUsed =
      typeof obj.modeUsed === "string" && VALID_MODES.has(obj.modeUsed as ProtectionMode)
        ? (obj.modeUsed as ProtectionMode)
        : undefined

    let restore: RestoreOutcome | undefined
    if (obj.restore && typeof obj.restore === "object" && !Array.isArray(obj.restore)) {
      const r = obj.restore as Record<string, unknown>
      if (isNonNegFiniteInt(r.restored) && isNonNegFiniteInt(r.unmatched)) {
        restore = { restored: r.restored, unmatched: r.unmatched }
        totals.restored += r.restored
        totals.unmatched += r.unmatched
      }
    }

    let warnings: string[] | undefined
    if (Array.isArray(obj.warnings)) {
      const cleanWarnings: string[] = []
      for (const w of obj.warnings) {
        if (typeof w === "string" && w.trim()) {
          cleanWarnings.push(w.trim().slice(0, MAX_WARNING_LENGTH))
          if (cleanWarnings.length >= MAX_WARNINGS_PER_ENTRY) break
        }
      }
      if (cleanWarnings.length > 0) {
        warnings = cleanWarnings
        totals.warnings += cleanWarnings.length
      }
    }

    if (modeUsed === "rules-fallback") {
      totals.fallbacks += 1
    }

    totals.requests += 1
    totals.redactions += obj.redactions

    const entry: Omit<InspectedRequest, "id"> = {
      timestamp: obj.timestamp,
      method: obj.method,
      path: obj.path,
      upstream: obj.upstream,
      sessionId: "audit-log",
      status: obj.status,
      streamed: obj.streamed,
      durationMs: Math.round(obj.durationMs),
      ...(maskingMs !== undefined ? { maskingMs } : {}),
      ...(modeUsed ? { modeUsed } : {}),
      redactions: obj.redactions,
      counts: cleanCounts,
      ...(restore ? { restore } : {}),
      redactedPreview: [],
      ...(warnings ? { warnings } : {}),
      fromAuditLog: true,
    }
    if (ringCount < MAX_EVENTS) {
      ring[(ringHead + ringCount) % MAX_EVENTS] = entry
      ringCount += 1
    } else {
      ring[ringHead] = entry
      ringHead = (ringHead + 1) % MAX_EVENTS
    }
  }

  return {
    pushLine,
    finish(): AuditLogHydration {
      const entries: Omit<InspectedRequest, "id">[] = new Array(ringCount)
      for (let i = 0; i < ringCount; i++) {
        entries[i] = ring[(ringHead + i) % MAX_EVENTS] as Omit<InspectedRequest, "id">
      }
      return { entries, totals, skippedLines }
    },
  }
}

export function parseAuditLogContent(content: string): AuditLogHydration {
  const hydrator = createAuditLogHydrator()
  let pos = 0
  const len = content.length
  while (pos <= len) {
    const nl = content.indexOf("\n", pos)
    const rawLine = nl < 0 ? content.slice(pos) : content.slice(pos, nl)
    pos = nl < 0 ? len + 1 : nl + 1
    hydrator.pushLine(rawLine)
  }
  return hydrator.finish()
}

/**
 * In-memory ring buffer and SSE fan-out for the local proxy and MCP inspector.
 * Keeps only metadata and already-redacted previews (never raw PII).
 */
export class ProxyInspector {
  private readonly items: InspectedRequest[] = []
  private readonly subscribers = new Set<ServerResponse>()
  private approvalsSnapshot: ApprovalSummary[] = []
  private seq = 0

  private broadcast(payload: string): void {
    for (const res of [...this.subscribers]) {
      if (res.writableEnded || res.destroyed) {
        this.subscribers.delete(res)
        continue
      }
      try {
        res.write(payload)
      } catch {
        this.subscribers.delete(res)
      }
    }
  }

  record(entry: Omit<InspectedRequest, "id">): InspectedRequest {
    this.seq += 1
    const item: InspectedRequest = { id: `req_${this.seq}`, ...entry }
    this.items.unshift(item)
    if (this.items.length > MAX_EVENTS) this.items.length = MAX_EVENTS

    if (this.subscribers.size > 0) {
      this.broadcast(`event: request\ndata: ${JSON.stringify(item)}\n\n`)
    }
    return item
  }

  /** Hydrates chronological persisted metadata entries on startup without broadcasting. */
  hydrate(entries: readonly Omit<InspectedRequest, "id">[]): void {
    const slice = entries.slice(-MAX_EVENTS)
    for (const entry of slice) {
      this.seq += 1
      this.items.unshift({ id: `req_${this.seq}`, ...entry })
    }
    if (this.items.length > MAX_EVENTS) this.items.length = MAX_EVENTS
  }

  publishApprovals(approvals: ApprovalSummary[]): void {
    this.approvalsSnapshot = approvals
    if (this.subscribers.size > 0) {
      this.broadcast(`event: approvals\ndata: ${JSON.stringify({ approvals })}\n\n`)
    }
  }

  list(): readonly InspectedRequest[] {
    return this.items
  }

  clear(): void {
    this.items.length = 0
    this.approvalsSnapshot = []
    if (this.subscribers.size > 0) {
      this.broadcast(`event: cleared\ndata: {}\n\n`)
    }
  }

  subscribe(res: ServerResponse, extraHeaders: Record<string, string> = {}): void {
    res.writeHead(200, {
      ...extraHeaders,
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
    })
    res.write(
      `event: init\ndata: ${JSON.stringify({ items: this.items, approvals: this.approvalsSnapshot })}\n\n`,
    )
    this.subscribers.add(res)
    res.on("close", () => {
      this.subscribers.delete(res)
    })
  }

  closeAll(): void {
    for (const res of [...this.subscribers]) {
      try {
        res.end()
      } catch {
        // ignore already-closed streams
      }
    }
    this.subscribers.clear()
  }
}

export { renderInspectorHtml } from "./inspector-ui"
