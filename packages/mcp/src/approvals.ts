import { randomUUID } from "node:crypto"

export type ApprovalMode = "automatic" | "browser" | "native"
export type ApprovalStatus =
  | "pending"
  | "approved"
  | "executing"
  | "declined"
  | "expired"
  | "completed"
  | "failed"

export interface ApprovalSummary {
  id: string
  tool: string
  reason: string
  sessionId: string | null
  placeholderCount: number
  status: ApprovalStatus
  createdAt: string
  expiresAt: string
  decidedAt: string | null
  error?: string
}

type ApprovalRecordState =
  | {
      status: "pending"
      expiresAtMs: number
      execute: () => Promise<Record<string, unknown>>
    }
  | {
      status: "approved"
      expiresAtMs: number
      decidedAt: string
      execute: () => Promise<Record<string, unknown>>
    }
  | {
      status: "executing"
      decidedAt: string
      inFlight: Promise<ApprovalResumeResult>
    }
  | {
      status: "completed"
      decidedAt: string
    }
  | {
      status: "failed"
      decidedAt: string
      error: string
    }
  | {
      status: "declined"
      decidedAt: string
    }
  | {
      status: "expired"
      decidedAt: string | null
    }

interface ApprovalRecord {
  readonly id: string
  readonly owner: string
  readonly tool: string
  readonly reason: string
  readonly sessionId: string | null
  readonly placeholderCount: number
  readonly createdAt: string
  readonly expiresAt: string
  state: ApprovalRecordState
}

export type ApprovalResumeResult =
  | { status: "completed"; result: Record<string, unknown>; summary: ApprovalSummary }
  | { status: "failed"; error: string; summary: ApprovalSummary }
  | {
      status: "pending" | "executing" | "declined" | "expired" | "already_completed" | "not_found"
      summary?: ApprovalSummary
    }

const DEFAULT_TTL_MS = 5 * 60 * 1_000
const MAX_RECORDS = 50
const DEFAULT_OWNER = "default"

function normalizeOwner(owner?: string): string {
  const trimmed = owner?.trim()
  return trimmed || DEFAULT_OWNER
}

function toSummary(record: ApprovalRecord): ApprovalSummary {
  const { state } = record
  const decidedAt = state.status === "pending" ? null : state.decidedAt
  const base: ApprovalSummary = {
    id: record.id,
    tool: record.tool,
    reason: record.reason,
    sessionId: record.sessionId,
    placeholderCount: record.placeholderCount,
    status: state.status,
    createdAt: record.createdAt,
    expiresAt: record.expiresAt,
    decidedAt,
  }
  return state.status === "failed" ? { ...base, error: state.error } : base
}

/**
 * Process-local approval broker for sensitive MCP actions that would return
 * raw PII into model context (such as `maskera_restore` or `maskera_redact`
 * with `include_map: true`). Summaries never store or emit raw PII values.
 */
export class ApprovalBroker {
  private readonly records = new Map<string, ApprovalRecord>()
  private readonly listeners = new Set<(summaries: ApprovalSummary[]) => void>()
  private readonly ttlMs: number

  constructor(ttlMs = DEFAULT_TTL_MS) {
    this.ttlMs = Math.max(1_000, ttlMs)
  }

  private expireStale(now = Date.now()): void {
    let changed = false
    for (const record of this.records.values()) {
      if (
        (record.state.status === "pending" || record.state.status === "approved") &&
        now >= record.state.expiresAtMs
      ) {
        const decidedAt = record.state.status === "approved" ? record.state.decidedAt : null
        record.state = { status: "expired", decidedAt }
        changed = true
      }
    }
    if (changed) this.notify()
  }

  private notify(): void {
    if (this.listeners.size === 0) return
    const snapshot = this.list()
    for (const listener of this.listeners) {
      try {
        listener(snapshot)
      } catch {
        // Ignore listener errors.
      }
    }
  }

  pendingCount(): number {
    this.expireStale()
    let count = 0
    for (const record of this.records.values()) {
      if (record.state.status === "pending") count += 1
    }
    return count
  }

  onChange(listener: (summaries: ApprovalSummary[]) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  create(input: {
    tool: string
    reason: string
    sessionId?: string | null
    owner?: string
    placeholderCount: number
    execute: () => Promise<Record<string, unknown>>
  }): ApprovalSummary {
    this.expireStale()
    if (this.records.size >= MAX_RECORDS) {
      let evictKey: string | undefined
      for (const [id, rec] of this.records.entries()) {
        const s = rec.state.status
        if (s === "completed" || s === "failed" || s === "declined" || s === "expired") {
          evictKey = id
          break
        }
      }
      if (evictKey === undefined) {
        evictKey = this.records.keys().next().value
      }
      if (evictKey !== undefined) this.records.delete(evictKey)
    }
    const now = Date.now()
    const id = `apr_${randomUUID().slice(0, 12)}`
    const expiresAtMs = now + this.ttlMs
    const record: ApprovalRecord = {
      id,
      owner: normalizeOwner(input.owner),
      tool: input.tool,
      reason: input.reason,
      sessionId: input.sessionId ?? null,
      placeholderCount: input.placeholderCount,
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(expiresAtMs).toISOString(),
      state: {
        status: "pending",
        expiresAtMs,
        execute: input.execute,
      },
    }
    this.records.set(id, record)
    this.notify()
    return toSummary(record)
  }

  list(): ApprovalSummary[] {
    this.expireStale()
    return [...this.records.values()].map(toSummary).reverse()
  }

  decide(id: string, decision: "approve" | "decline"): ApprovalSummary | null {
    this.expireStale()
    const record = this.records.get(id.trim())
    if (!record) return null
    if (record.state.status !== "pending") return toSummary(record)
    const decidedAt = new Date().toISOString()
    if (decision === "approve") {
      record.state = {
        status: "approved",
        expiresAtMs: record.state.expiresAtMs,
        decidedAt,
        execute: record.state.execute,
      }
    } else {
      record.state = { status: "declined", decidedAt }
    }
    this.notify()
    return toSummary(record)
  }

  async resume(id: string, owner?: string): Promise<ApprovalResumeResult> {
    this.expireStale()
    const key = id.trim()
    const record = this.records.get(key)
    if (!record) return { status: "not_found" }
    if (record.owner !== normalizeOwner(owner)) {
      return { status: "not_found" }
    }

    switch (record.state.status) {
      case "pending":
      case "executing":
      case "declined":
      case "expired":
        return { status: record.state.status, summary: toSummary(record) }
      case "completed":
        return { status: "already_completed", summary: toSummary(record) }
      case "failed":
        return { status: "failed", error: record.state.error, summary: toSummary(record) }
      case "approved": {
        const { decidedAt, execute } = record.state
        const inFlight: Promise<ApprovalResumeResult> = (async () => {
          try {
            const result = await execute()
            record.state = { status: "completed", decidedAt }
            if (this.records.get(key) === record) this.notify()
            return { status: "completed", result, summary: toSummary(record) }
          } catch (err) {
            const error = err instanceof Error ? err.message : String(err)
            record.state = { status: "failed", decidedAt, error }
            if (this.records.get(key) === record) this.notify()
            return { status: "failed", error, summary: toSummary(record) }
          }
        })()
        record.state = { status: "executing", decidedAt, inFlight }
        this.notify()
        return await inFlight
      }
    }
  }

  clearOwner(owner: string): void {
    const resolvedOwner = normalizeOwner(owner)
    let changed = false
    for (const [id, record] of this.records.entries()) {
      if (record.owner === resolvedOwner) {
        this.records.delete(id)
        changed = true
      }
    }
    if (changed) this.notify()
  }

  clearAll(): void {
    this.records.clear()
    this.notify()
  }
}
