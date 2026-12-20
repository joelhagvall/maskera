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

export function renderInspectorHtml(info: {
  url: string
  mcpUrl?: string
  defaultMode: string
  restoreResponses: boolean
  auditLogEnabled?: boolean
}): string {
  const sanitizeInline = (value: string) => value.replace(/[<>&"'`\\\r\n]/g, "")
  const safeUrl = sanitizeInline(info.url)
  const safeMcpUrl = sanitizeInline(info.mcpUrl ?? `${info.url}/mcp`)
  const safeMode = sanitizeInline(info.defaultMode)
  return `<!doctype html>
<html lang="sv">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Maskera Proxy & MCP Inspector</title>
<style>
  :root {
    --bg: #ffffff;
    --bg-subtle: #f7f7f8;
    --fg: #111113;
    --muted: #666670;
    --border: #e4e4e7;
    --err: #b91c1c;
    --err-bg: #fef2f2;
    --tok-bg: #eff6ff;
    --tok-fg: #1d4ed8;
    --tok-border: #bfdbfe;
    --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    --sans: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #0c0c0e;
      --bg-subtle: #16161a;
      --fg: #f4f4f5;
      --muted: #a1a1aa;
      --border: #27272a;
      --err: #f87171;
      --err-bg: #450a0a;
      --tok-bg: #172554;
      --tok-fg: #93c5fd;
      --tok-border: #1e3a8a;
    }
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    font-family: var(--sans);
    background: var(--bg);
    color: var(--fg);
    line-height: 1.5;
  }
  .wrap { max-width: 960px; margin: 0 auto; padding: 24px 20px 64px; }
  header {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 16px;
    flex-wrap: wrap;
    padding-bottom: 18px;
    border-bottom: 1px solid var(--border);
  }
  h1 { margin: 0; font-size: 18px; font-weight: 650; letter-spacing: -0.02em; }
  .title-row { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
  .conn-status {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: 11.5px;
    font-weight: 500;
    color: var(--muted);
    padding: 2px 8px;
    border: 1px solid var(--border);
    border-radius: 4px;
    background: var(--bg-subtle);
  }
  .conn-status.is-live { color: var(--fg); }
  .conn-status.is-err { color: var(--err); border-color: var(--err); background: var(--err-bg); }
  .conn-dot { width: 6px; height: 6px; border-radius: 50%; background: currentColor; }
  .sub { margin: 4px 0 0; font-size: 13px; color: var(--muted); }
  .actions { display: flex; gap: 8px; flex-wrap: wrap; }
  button {
    font-family: var(--sans);
    font-weight: 500;
    font-size: 12.5px;
    padding: 7px 12px;
    border-radius: 6px;
    border: 1px solid var(--border);
    background: var(--bg);
    color: var(--fg);
    cursor: pointer;
  }
  button:hover:not(:disabled) { background: var(--bg-subtle); }
  button:disabled { opacity: 0.55; cursor: not-allowed; }
  button.active, button.primary { background: var(--fg); color: var(--bg); border-color: var(--fg); }
  button.danger-confirm { border-color: var(--err); color: var(--err); background: var(--err-bg); }
  .action-error {
    margin: 14px 0 0;
    padding: 10px 12px;
    border: 1px solid var(--err);
    border-radius: 6px;
    background: var(--err-bg);
    color: var(--err);
    font-size: 12.5px;
  }
  .approval-err { color: var(--err); font-size: 12px; margin-top: 4px; }
  .stats {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 10px;
    margin: 18px 0 14px;
  }
  @media (max-width: 640px) { .stats { grid-template-columns: repeat(2, 1fr); } }
  .stat {
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 12px 14px;
    background: var(--bg-subtle);
  }
  .stat-k { font-size: 11.5px; color: var(--muted); }
  .stat-v { font-size: 20px; font-weight: 650; margin-top: 2px; font-variant-numeric: tabular-nums; }
  .stat-v.is-err { color: var(--err); }
  .cat-bar {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
    margin: 0 0 18px;
    padding: 10px 12px;
    border: 1px solid var(--border);
    border-radius: 6px;
    background: var(--bg-subtle);
    font-size: 12px;
  }
  .cat-label { color: var(--muted); font-size: 11.5px; margin-right: 4px; }
  .tabs {
    display: flex;
    gap: 18px;
    border-bottom: 1px solid var(--border);
    margin: 0 0 18px;
  }
  .tab {
    background: none;
    border: 0;
    border-bottom: 2px solid transparent;
    border-radius: 0;
    padding: 8px 2px;
    margin-bottom: -1px;
    font-size: 13px;
    font-weight: 500;
    color: var(--muted);
  }
  .tab:hover:not(:disabled) { background: none; color: var(--fg); }
  .tab.active {
    background: none;
    color: var(--fg);
    border-color: transparent;
    border-bottom-color: var(--fg);
    font-weight: 600;
  }
  .warn-box {
    margin: 0 0 10px;
    padding: 8px 10px;
    border: 1px solid var(--err);
    border-radius: 6px;
    background: var(--err-bg);
    color: var(--err);
    font-size: 12px;
  }
  .warn-box ul { margin: 4px 0 0; padding-left: 18px; }
  .restore-line {
    margin: 0 0 10px;
    font-size: 12px;
    color: var(--muted);
    font-variant-numeric: tabular-nums;
  }
  .restore-line.is-err { color: var(--err); font-weight: 500; }
  .c413-panel {
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 14px 16px;
    background: var(--bg-subtle);
  }
  .c413-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
    margin-bottom: 12px;
  }
  .c413-head h2 { margin: 0; font-size: 14px; }
  .c413-meta { font-size: 12px; color: var(--muted); margin: 2px 0 0; }
  .mono { font-family: var(--mono); font-size: 11.5px; }
  .data-table { width: 100%; border-collapse: collapse; font-size: 12.5px; }
  .data-table th, .data-table td { text-align: left; padding: 7px 8px; border-bottom: 1px solid var(--border); vertical-align: top; }
  .data-table th { font-size: 11.5px; color: var(--muted); font-weight: 500; }
  .table-wrap { overflow-x: auto; }
  .approvals {
    margin: 0 0 22px;
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 14px 16px;
    background: var(--bg-subtle);
  }
  .approvals h2 { margin: 0 0 8px; font-size: 14px; }
  .approval-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
    padding: 10px 0;
    border-top: 1px solid var(--border);
    font-size: 13px;
  }
  .approval-row:first-of-type { border-top: 0; padding-top: 2px; }
  .approval-meta { color: var(--muted); font-size: 12px; }
  .empty {
    border: 1px dashed var(--border);
    border-radius: 6px;
    padding: 28px 20px;
    text-align: center;
    color: var(--muted);
    font-size: 13.5px;
  }
  .empty code {
    display: block; margin: 10px auto 0; max-width: 640px; padding: 10px 12px;
    background: var(--bg-subtle); border: 1px solid var(--border); border-radius: 6px;
    font: 12px/1.6 var(--mono); color: var(--fg); text-align: left; white-space: pre-wrap;
  }
  .empty-title { margin: 0 0 6px; font-size: 14px; font-weight: 600; color: var(--fg); }
  .sample-row {
    margin: 12px auto 0;
    max-width: 640px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    flex-wrap: wrap;
    padding: 10px 12px;
    border: 1px solid var(--border);
    border-radius: 6px;
    background: var(--bg-subtle);
    text-align: left;
  }
  .sample-text { font-size: 12.5px; color: var(--fg); flex: 1 1 320px; }
  .receipt-box {
    margin: 0 0 22px;
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 14px 16px;
    background: var(--bg-subtle);
  }
  .receipt-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    flex-wrap: wrap;
    margin-bottom: 10px;
  }
  .receipt-head h2 { margin: 0; font-size: 14px; }
  .receipt-checks {
    list-style: none;
    margin: 0 0 10px;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 4px;
    font-size: 12.5px;
  }
  .receipt-checks li { display: flex; gap: 8px; align-items: baseline; flex-wrap: wrap; }
  .receipt-tag { font-family: var(--mono); font-size: 11px; color: var(--muted); min-width: 48px; }
  .receipt-tag.fail { color: var(--err); font-weight: 600; }
  .list { display: flex; flex-direction: column; gap: 8px; }
  details.item {
    border: 1px solid var(--border);
    border-radius: 6px;
    background: var(--bg);
    overflow: hidden;
  }
  summary {
    list-style: none;
    cursor: pointer;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    flex-wrap: wrap;
    padding: 11px 14px;
    font-size: 13px;
  }
  summary::-webkit-details-marker { display: none; }
  summary:hover { background: var(--bg-subtle); }
  .left { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .right { display: flex; align-items: center; gap: 8px; color: var(--muted); font-size: 12px; font-variant-numeric: tabular-nums; }
  .badge {
    font-weight: 600;
    font-size: 11px;
    padding: 2px 6px;
    border-radius: 4px;
    border: 1px solid var(--border);
    background: var(--bg-subtle);
  }
  .badge.err { background: var(--err-bg); color: var(--err); border-color: var(--err); }
  .path { font-weight: 500; font-size: 12.5px; }
  .count-tag {
    font-weight: 500;
    font-size: 11px;
    padding: 2px 6px;
    border-radius: 3px;
    background: var(--tok-bg);
    color: var(--tok-fg);
    border: 1px solid var(--tok-border);
  }
  .body {
    border-top: 1px solid var(--border);
    padding: 12px 14px;
    background: var(--bg-subtle);
  }
  .body-label { font-size: 11.5px; color: var(--muted); margin: 0 0 8px; }
  .preview {
    margin: 0 0 8px;
    padding: 10px 12px;
    border: 1px solid var(--border);
    border-radius: 6px;
    background: var(--bg);
    font: 12.5px/1.6 var(--mono);
    white-space: pre-wrap;
    word-break: break-word;
  }
  .preview.err-preview {
    border-color: var(--err);
    background: var(--err-bg);
    color: var(--err);
  }
  .tok {
    display: inline-block;
    padding: 0 4px;
    border-radius: 3px;
    background: var(--tok-bg);
    color: var(--tok-fg);
    border: 1px solid var(--tok-border);
    font-weight: 600;
  }
  .vault-box {
    margin-top: 24px;
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 14px 16px;
    background: var(--bg-subtle);
  }
  .vault-box h2 { margin: 0 0 6px; font-size: 14px; }
  .vault-box p { margin: 0 0 10px; font-size: 12.5px; color: var(--muted); }
  table { width: 100%; border-collapse: collapse; font-size: 12.5px; }
  th, td { text-align: left; padding: 6px 8px; border-bottom: 1px solid var(--border); }
  th { font-size: 11.5px; color: var(--muted); }
</style>
</head>
<body>
<div class="wrap">
  <header>
    <div>
      <div class="title-row">
        <h1>Maskera lokal proxy-inspektör</h1>
        <span id="conn-status" class="conn-status" role="status" aria-live="polite"><span class="conn-dot" aria-hidden="true"></span><span id="conn-label">Ansluter...</span></span>
      </div>
      <p class="sub">Proxy: ${safeUrl} · MCP: ${safeMcpUrl} · läge: ${safeMode} · återställning: ${info.restoreResponses ? "på" : "av"}${info.auditLogEnabled ? " · lokal logg: på" : ""}</p>
    </div>
    <div class="actions">
      <button id="selftest-btn" type="button" class="primary">Kör självtest</button>
      <button id="reveal-btn" type="button">Visa originalvärden</button>
      <button id="clear-btn" type="button">Rensa minne</button>
    </div>
  </header>
  <div id="action-error" class="action-error" role="alert" hidden></div>

  <section class="stats">
    <div class="stat"><div class="stat-k">Anrop</div><div class="stat-v" id="st-req">0</div></div>
    <div class="stat"><div class="stat-k">Maskerade uppgifter</div><div class="stat-v" id="st-red">0</div></div>
    <div class="stat"><div class="stat-k">Återställning</div><div class="stat-v" id="st-restore">-</div></div>
    <div class="stat"><div class="stat-k">Varningar</div><div class="stat-v" id="st-warn">0</div></div>
    <div class="stat"><div class="stat-k">Unika i sessionsvalvet</div><div class="stat-v" id="st-uniq">0</div></div>
    <div class="stat"><div class="stat-k">AI-modell</div><div class="stat-v" id="st-model">Redo</div></div>
  </section>

  <div id="category-root"></div>
  <div id="receipt-root"></div>

  <nav class="tabs" aria-label="Inspektörsvyer">
    <button id="tab-feed-btn" type="button" class="tab active" aria-selected="true">Flöde</button>
    <button id="tab-receipts-btn" type="button" class="tab" aria-selected="false">Kvitton (0)</button>
  </nav>

  <div id="feed-panel">
    <div id="approvals-root"></div>
    <div id="feed"></div>
    <div id="vault-root"></div>
  </div>
  <div id="c413-root" hidden></div>
</div>
<script>
(() => {
  const feedEl = document.getElementById("feed");
  const feedPanel = document.getElementById("feed-panel");
  const c413Root = document.getElementById("c413-root");
  const categoryRoot = document.getElementById("category-root");
  const receiptRoot = document.getElementById("receipt-root");
  const approvalsRoot = document.getElementById("approvals-root");
  const vaultRoot = document.getElementById("vault-root");
  const connStatusEl = document.getElementById("conn-status");
  const connLabelEl = document.getElementById("conn-label");
  const actionErrorEl = document.getElementById("action-error");
  const selftestBtn = document.getElementById("selftest-btn");
  const revealBtn = document.getElementById("reveal-btn");
  const clearBtn = document.getElementById("clear-btn");
  const tabFeedBtn = document.getElementById("tab-feed-btn");
  const tabReceiptsBtn = document.getElementById("tab-receipts-btn");
  const stReq = document.getElementById("st-req");
  const stRed = document.getElementById("st-red");
  const stRestore = document.getElementById("st-restore");
  const stWarn = document.getElementById("st-warn");
  const stUniq = document.getElementById("st-uniq");
  const stModel = document.getElementById("st-model");
  const SAMPLE_PROMPT = "Skriv ett kort mejl till Anna Lindqvist (provnamn.maskera@example.com, 19900101-2385) och bekräfta mötet.";
  const VISIBLE_APPROVAL_STATUSES = new Set(["pending", "approved", "executing", "declined", "failed"]);
  const CLEAR_CONFIRM_MS = 4000;
  let clearConfirmTimer = null;
  const state = {
    connection: "connecting",
    lastSyncAt: null,
    statusError: null,
    activeTab: "feed",
    items: [],
    approvals: [],
    pendingApprovals: {},
    approvalErrors: {},
    clear: { phase: "idle" },
    selfTest: { phase: "idle" },
    vaultView: "hidden",
    vaultError: null,
    expansion: { mode: "auto" },
    counts: {},
    receiptsState: { phase: "idle", data: null, error: null, count: 0 },
  };

  function isExpanded(itemId, index) {
    if (state.expansion.mode === "auto") return index === 0;
    return state.expansion.openIds.has(itemId);
  }

  function renderConnection() {
    if (!connStatusEl || !connLabelEl) return;
    const syncSuffix = state.lastSyncAt ? " · synkad " + formatLocalTime(state.lastSyncAt) : "";
    if (state.connection === "reconnecting" || state.statusError) {
      connStatusEl.className = "conn-status is-err";
      connLabelEl.textContent =
        state.connection === "reconnecting"
          ? "Återansluter..." + syncSuffix
          : "Ingen kontakt med proxyn" + syncSuffix;
      return;
    }
    if (state.connection === "live") {
      connStatusEl.className = "conn-status is-live";
      connLabelEl.textContent = "Ansluten" + syncSuffix;
      return;
    }
    connStatusEl.className = "conn-status";
    connLabelEl.textContent = "Ansluter...";
  }

  function renderClear() {
    if (state.clear.phase === "running") {
      clearBtn.disabled = true;
      clearBtn.className = "";
      clearBtn.textContent = "Rensar...";
    } else if (state.clear.phase === "confirm") {
      clearBtn.disabled = false;
      clearBtn.className = "danger-confirm";
      clearBtn.textContent = "Bekräfta rensning?";
    } else {
      clearBtn.disabled = false;
      clearBtn.className = "";
      clearBtn.textContent = "Rensa minne";
    }
    if (actionErrorEl) {
      if (state.clear.phase === "error" && state.clear.message) {
        actionErrorEl.hidden = false;
        actionErrorEl.textContent = "Kunde inte rensa minnet: " + state.clear.message;
      } else {
        actionErrorEl.hidden = true;
        actionErrorEl.textContent = "";
      }
    }
  }

  function cancelClearConfirm() {
    if (clearConfirmTimer !== null) {
      clearTimeout(clearConfirmTimer);
      clearConfirmTimer = null;
    }
  }

  function pruneApprovalMaps(approvals) {
    const stillPending = new Set(
      (approvals || []).filter((a) => a.status === "pending").map((a) => a.id),
    );
    for (const id of Object.keys(state.pendingApprovals)) {
      if (!stillPending.has(id)) delete state.pendingApprovals[id];
    }
    for (const id of Object.keys(state.approvalErrors)) {
      if (!stillPending.has(id)) delete state.approvalErrors[id];
    }
  }

  function transition(event) {
    switch (event.type) {
      case "sse_open":
        state.connection = "live";
        state.statusError = null;
        renderConnection();
        return;
      case "sse_error":
        state.connection = "reconnecting";
        renderConnection();
        return;
      case "sse_init":
        state.connection = "live";
        state.statusError = null;
        state.lastSyncAt = new Date().toISOString();
        state.items = event.items || [];
        state.approvals = event.approvals || [];
        pruneApprovalMaps(state.approvals);
        renderConnection();
        renderApprovals();
        render();
        void refreshStatus();
        return;
      case "sse_approvals":
        state.lastSyncAt = new Date().toISOString();
        state.approvals = event.approvals || [];
        pruneApprovalMaps(state.approvals);
        renderConnection();
        renderApprovals();
        void refreshStatus();
        return;
      case "sse_request":
        state.lastSyncAt = new Date().toISOString();
        state.items.unshift(event.item);
        if (state.items.length > 100) state.items.length = 100;
        renderConnection();
        prependFeedItem(event.item);
        scheduleRefresh("status");
        if (state.vaultView === "revealed") scheduleRefresh("vault");
        if (state.activeTab === "receipts") scheduleRefresh("receipts");
        return;
      case "switch_tab":
        state.activeTab = event.tab === "receipts" ? "receipts" : "feed";
        renderTabs();
        if (state.activeTab === "receipts") void refreshReceipts();
        return;
      case "receipts_loading":
        state.receiptsState = { ...state.receiptsState, phase: "loading", error: null };
        renderC413Receipts();
        return;
      case "receipts_ok":
        state.receiptsState = {
          phase: "ready",
          data: event.data,
          error: null,
          count: Array.isArray(event.data?.receipts) ? event.data.receipts.length : 0,
        };
        renderTabs();
        renderC413Receipts();
        return;
      case "receipts_error":
        state.receiptsState = { ...state.receiptsState, phase: "error", error: event.message || "Okänt fel" };
        renderC413Receipts();
        return;
      case "status_ok":
        state.lastSyncAt = event.time || new Date().toISOString();
        state.statusError = null;
        renderConnection();
        return;
      case "status_error":
        state.statusError = event.message || "Okänt fel";
        renderConnection();
        return;
      case "approval_submit":
        state.pendingApprovals[event.id] = event.action;
        delete state.approvalErrors[event.id];
        renderApprovals();
        return;
      case "approval_settled": {
        const apr = event.approval;
        if (apr && apr.id) {
          delete state.pendingApprovals[apr.id];
          delete state.approvalErrors[apr.id];
          const idx = state.approvals.findIndex((a) => a.id === apr.id);
          if (idx >= 0) state.approvals[idx] = apr;
        }
        renderApprovals();
        return;
      }
      case "approval_error":
        delete state.pendingApprovals[event.id];
        state.approvalErrors[event.id] = event.message || "Kunde inte skicka svar";
        renderApprovals();
        return;
      case "clear_arm":
        state.clear = { phase: "confirm" };
        renderClear();
        return;
      case "clear_cancel":
        if (state.clear.phase === "confirm") {
          state.clear = { phase: "idle" };
          renderClear();
        }
        return;
      case "clear_start":
        state.clear = { phase: "running" };
        renderClear();
        return;
      case "clear_error":
        state.clear = { phase: "error", message: event.message || "Okänt fel" };
        renderClear();
        return;
      case "cleared":
        cancelClearConfirm();
        state.items = [];
        state.approvals = [];
        state.pendingApprovals = {};
        state.approvalErrors = {};
        state.clear = { phase: "idle" };
        state.expansion = { mode: "auto" };
        state.counts = {};
        renderCategories();
        renderClear();
        renderApprovals();
        render();
        void refreshStatus();
        void refreshVault();
        if (state.activeTab === "receipts") void refreshReceipts();
        return;
      case "toggle_item": {
        const openIds =
          state.expansion.mode === "manual"
            ? new Set(state.expansion.openIds)
            : new Set(state.items[0]?.id ? [state.items[0].id] : []);
        if (event.open) openIds.add(event.id);
        else openIds.delete(event.id);
        state.expansion = { mode: "manual", openIds };
        return;
      }
      case "toggle_vault":
        state.vaultView = state.vaultView === "revealed" ? "hidden" : "revealed";
        state.vaultError = null;
        revealBtn.classList.toggle("active", state.vaultView === "revealed");
        revealBtn.textContent = state.vaultView === "revealed" ? "Dölj originalvärden" : "Visa originalvärden";
        void refreshVault();
        return;
      case "selftest_start":
        state.selfTest = { phase: "running" };
        renderReceipt();
        return;
      case "selftest_done":
        state.selfTest = { phase: "done", receipt: event.receipt };
        renderReceipt();
        void refreshStatus();
        return;
      case "selftest_error":
        state.selfTest = { phase: "error", message: event.message };
        renderReceipt();
        return;
      case "selftest_close":
        state.selfTest = { phase: "idle" };
        renderReceipt();
        return;
    }
  }

  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;" }[c]));
  const highlightTokens = (s) => esc(s).replace(/\\[[A-ZÅÄÖ][A-ZÅÄÖ0-9_]*_\\d+\\]/g, (m) => '<span class="tok">' + m + "</span>");
  const formatLocalTime = (iso) => {
    if (!iso) return "";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso).slice(11, 19);
    try {
      return d.toLocaleTimeString("sv-SE", { hour12: false });
    } catch {
      return String(iso).slice(11, 19);
    }
  };

  function renderReceipt() {
    selftestBtn.disabled = state.selfTest.phase === "running";
    selftestBtn.textContent = state.selfTest.phase === "running" ? "Kör självtest..." : "Kör självtest";
    if (state.selfTest.phase === "idle" || state.selfTest.phase === "running") {
      if (state.selfTest.phase === "idle") receiptRoot.innerHTML = "";
      return;
    }
    if (state.selfTest.phase === "error") {
      receiptRoot.innerHTML = '<section class="receipt-box"><h2>Självtest misslyckades</h2><p>' + esc(state.selfTest.message) + '</p></section>';
      return;
    }
    const r = state.selfTest.receipt;
    const checksHtml = (r.checks || []).map((c) => {
      const cls = c.status === "fail" ? " fail" : "";
      return '<li><span class="receipt-tag' + cls + '">[' + esc(c.status) + ']</span><span><strong>' + esc(c.name) + ':</strong> ' + esc(c.detail) + '</span></li>';
    }).join("");
    const proofHtml = r.sampleProof && !r.sampleProof.rawPiiLeaked
      ? '<p class="body-label">Maskerat utdata:</p><pre class="preview">' + highlightTokens(r.sampleProof.redactedPreview) + '</pre>'
      : "";
    receiptRoot.innerHTML =
      '<section class="receipt-box"><div class="receipt-head"><h2>Setup-kvitto (' + (r.ok ? "OK" : "FEL") + ' · v' + esc(r.version) + ' · ' + esc(r.sampleProof?.modeUsed || r.mode) + ')</h2>' +
      '<div class="actions"><button id="download-receipt-btn" type="button">Ladda ner kvitto (.json)</button><button id="close-receipt-btn" type="button">Stäng</button></div></div>' +
      '<ul class="receipt-checks">' + checksHtml + '</ul>' + proofHtml + '</section>';
    const dlBtn = document.getElementById("download-receipt-btn");
    if (dlBtn) {
      dlBtn.addEventListener("click", () => {
        const blob = new Blob([JSON.stringify(r, null, 2) + "\\n"], { type: "application/json" });
        const a = document.createElement("a");
        a.href = URL.createObjectURL(blob);
        a.download = "maskera-setup-receipt.json";
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 1000);
      });
    }
    const closeBtn = document.getElementById("close-receipt-btn");
    if (closeBtn) {
      closeBtn.addEventListener("click", () => {
        transition({ type: "selftest_close" });
      });
    }
  }

  selftestBtn.addEventListener("click", async () => {
    if (state.selfTest.phase === "running") return;
    transition({ type: "selftest_start" });
    try {
      const r = await fetch("/_maskera/self-test", {
        method: "POST",
        headers: { "x-maskera-action": "self-test" },
      });
      transition({ type: "selftest_done", receipt: await r.json() });
    } catch (err) {
      transition({ type: "selftest_error", message: String(err) });
    }
  });

  function renderCategories() {
    if (!categoryRoot) return;
    const entries = Object.entries(state.counts || {})
      .filter(([, v]) => typeof v === "number" && v > 0)
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    if (!entries.length) {
      categoryRoot.innerHTML = "";
      return;
    }
    const tags = entries
      .map(([k, v]) => '<span class="count-tag">' + esc(k) + " ×" + esc(v) + "</span>")
      .join("");
    categoryRoot.innerHTML = '<section class="cat-bar" aria-label="Fördelning per kategori"><span class="cat-label">Kategorier</span>' + tags + "</section>";
  }

  function renderTabs() {
    const isReceipts = state.activeTab === "receipts";
    if (tabFeedBtn) {
      tabFeedBtn.classList.toggle("active", !isReceipts);
      tabFeedBtn.setAttribute("aria-selected", String(!isReceipts));
    }
    if (tabReceiptsBtn) {
      tabReceiptsBtn.classList.toggle("active", isReceipts);
      tabReceiptsBtn.setAttribute("aria-selected", String(isReceipts));
      tabReceiptsBtn.textContent = "Kvitton (" + String(state.receiptsState.count || 0) + ")";
    }
    if (feedPanel) feedPanel.hidden = isReceipts;
    if (c413Root) c413Root.hidden = !isReceipts;
  }

  function downloadBlob(content, mime, filename) {
    const blob = new Blob([content], { type: mime });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  function renderC413Receipts() {
    if (!c413Root) return;
    const rs = state.receiptsState;
    if (rs.phase === "loading" && !rs.data) {
      c413Root.innerHTML = '<section class="c413-panel"><p class="c413-meta">Hämtar kvitton...</p></section>';
      return;
    }
    if (rs.phase === "error") {
      c413Root.innerHTML = '<section class="c413-panel"><p role="alert" class="approval-err">Kunde inte hämta kvitton: ' + esc(rs.error) + '</p><button id="retry-c413-btn" type="button">Försök igen</button></section>';
      const retryBtn = document.getElementById("retry-c413-btn");
      if (retryBtn) retryBtn.addEventListener("click", () => { void refreshReceipts(); });
      return;
    }
    const data = rs.data || { keyId: "-", receipts: [] };
    const receipts = Array.isArray(data.receipts) ? data.receipts : [];
    const rows = [...receipts].reverse().map((r) => {
      const b = r.body || {};
      const counts = Object.entries(b.directRedaction?.countsByLabel || {})
        .map(([k, v]) => '<span class="count-tag">' + esc(k) + " ×" + esc(v) + "</span>")
        .join(" ");
      const hashShort = typeof b.redactedPayloadSha256 === "string" ? b.redactedPayloadSha256.slice(0, 12) : "-";
      const sigShort = typeof r.proof?.signature === "string" ? r.proof.signature.slice(0, 12) : "-";
      return "<tr><td>#" + esc(b.seq ?? "-") + "</td><td>" + esc(formatLocalTime(b.timestamp)) + "</td><td>" + esc(b.upstreamHost || "-") + "</td><td>" + esc(b.directRedaction?.totalCount ?? 0) + "</td><td>" + (counts || "-") + '</td><td class="mono">' + esc(hashShort) + '</td><td class="mono">' + esc(sigShort) + "</td></tr>";
    }).join("");
    const tableHtml = rows
      ? '<div class="table-wrap"><table class="data-table"><thead><tr><th>#</th><th>Tid</th><th>Mottagare</th><th>Maskerat</th><th>Kategorier</th><th>Payload SHA-256</th><th>Signatur</th></tr></thead><tbody>' + rows + "</tbody></table></div>"
      : '<p class="c413-meta">Inga signerade kvitton ännu.</p>';
    c413Root.innerHTML =
      '<section class="c413-panel"><div class="c413-head"><div><h2>Signerade C-413-kvitton (Ed25519)</h2><p class="c413-meta">Nyckel: <span class="mono">' + esc(data.keyId || "-") + "</span> · " + esc(receipts.length) + ' kvitton i kedjan (zero-PII)</p></div>' +
      '<div class="actions"><button id="export-c413-json-btn" type="button"' + (receipts.length ? "" : " disabled") + '>Exportera JSON</button><button id="export-c413-csv-btn" type="button"' + (receipts.length ? "" : " disabled") + ">Exportera CSV</button></div></div>" +
      tableHtml + "</section>";
    const jsonBtn = document.getElementById("export-c413-json-btn");
    if (jsonBtn) {
      jsonBtn.addEventListener("click", () => {
        downloadBlob(JSON.stringify(data, null, 2) + "\\n", "application/json", "maskera-c413-receipts.json");
      });
    }
    const csvBtn = document.getElementById("export-c413-csv-btn");
    if (csvBtn) {
      csvBtn.addEventListener("click", async () => {
        try {
          const res = await fetch("/_maskera/receipts?format=csv");
          if (!res.ok) throw new Error("HTTP " + res.status);
          const csvText = await res.text();
          downloadBlob(csvText, "text/csv; charset=utf-8", "maskera-c413-receipts.csv");
        } catch (err) {
          transition({ type: "receipts_error", message: err instanceof Error ? err.message : String(err) });
        }
      });
    }
  }

  const refreshJobs = {
    status: { running: false, dirty: false, fn: () => refreshStatus() },
    vault: { running: false, dirty: false, fn: () => refreshVault() },
    receipts: { running: false, dirty: false, fn: () => refreshReceipts() },
  };
  function scheduleRefresh(key) {
    const job = refreshJobs[key];
    if (!job) return;
    if (job.running) {
      job.dirty = true;
      return;
    }
    job.running = true;
    void (async () => {
      try {
        do {
          job.dirty = false;
          await job.fn();
        } while (job.dirty);
      } finally {
        job.running = false;
      }
    })();
  }

  async function refreshReceipts() {
    transition({ type: "receipts_loading" });
    try {
      const r = await fetch("/_maskera/receipts");
      if (!r.ok) throw new Error("HTTP " + r.status);
      const data = await r.json();
      transition({ type: "receipts_ok", data });
    } catch (err) {
      transition({ type: "receipts_error", message: err instanceof Error ? err.message : String(err) });
    }
  }

  async function refreshStatus() {
    try {
      const r = await fetch("/_maskera/status");
      if (!r.ok) throw new Error("HTTP " + r.status);
      const d = await r.json();
      stReq.textContent = String(d.requests_proxied ?? 0);
      stRed.textContent = String(d.total_redactions ?? 0);
      if (stRestore) {
        const restored = d.restore?.restored ?? 0;
        const unmatched = d.restore?.unmatched ?? 0;
        const total = restored + unmatched;
        if (total > 0) {
          const pct = Math.round((restored / total) * 100);
          stRestore.textContent = pct + " % (" + restored + "/" + total + ")";
          stRestore.classList.toggle("is-err", unmatched > 0);
        } else {
          stRestore.textContent = "-";
          stRestore.classList.remove("is-err");
        }
      }
      if (stWarn) {
        const warns = d.warnings_count ?? 0;
        stWarn.textContent = String(warns);
        stWarn.classList.toggle("is-err", warns > 0);
      }
      const uniq = (d.sessions || []).reduce((sum, s) => sum + (s.entityCount || 0), 0);
      stUniq.textContent = String(uniq);
      stModel.textContent = d.engine?.defaultMode === "rules"
        ? "Regler"
        : (d.engine?.nerError ? "Fel" : (d.engine?.nerLoaded ? "ONNX aktiv" : "Väntar"));
      state.counts = d.counts && typeof d.counts === "object" ? d.counts : {};
      renderCategories();
      if (typeof d.receipts_count === "number") {
        state.receiptsState.count = d.receipts_count;
        renderTabs();
      }
      transition({ type: "status_ok", time: new Date().toISOString() });
    } catch (err) {
      transition({ type: "status_error", message: String(err) });
    }
  }

  async function decideApproval(id, action) {
    if (state.pendingApprovals[id]) return;
    transition({ type: "approval_submit", id, action });
    try {
      const r = await fetch("/_maskera/approvals/" + encodeURIComponent(id) + "/" + action, {
        method: "POST",
        headers: { "x-maskera-action": "decide" },
      });
      const body = await r.json().catch(() => ({}));
      if (!r.ok) {
        throw new Error(body.error || "HTTP " + r.status);
      }
      transition({ type: "approval_settled", approval: body.approval || { id, status: action === "approve" ? "approved" : "declined" } });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      transition({ type: "approval_error", id, message: msg });
    }
  }

  function renderApprovals() {
    const visible = (state.approvals || []).filter((a) => VISIBLE_APPROVAL_STATUSES.has(a.status));
    if (!visible.length) {
      approvalsRoot.innerHTML = "";
      return;
    }
    const rows = visible.map((a) => {
      const pendingAct = state.pendingApprovals[a.id];
      const errMsg = state.approvalErrors[a.id];
      const errHtml = errMsg ? '<div class="approval-err" role="alert">Fel: ' + esc(errMsg) + "</div>" : "";
      const btns = a.status === "pending"
        ? '<div class="actions"><button type="button" class="primary" data-apr="' + esc(a.id) + '" data-act="approve"' + (pendingAct ? " disabled" : "") + '>' + (pendingAct === "approve" ? "Godkänner..." : "Godkänn") + '</button><button type="button" data-apr="' + esc(a.id) + '" data-act="decline"' + (pendingAct ? " disabled" : "") + '>' + (pendingAct === "decline" ? "Nekar..." : "Neka") + "</button></div>"
        : '<span class="badge' + (a.status === "failed" ? " err" : "") + '">' + esc(a.status) + "</span>";
      return '<div class="approval-row" id="approval-' + esc(a.id) + '"><div><strong>' + esc(a.tool) + '</strong> · ' + esc(a.reason) + '<div class="approval-meta">Förfrågan ' + esc(a.id) + (a.sessionId ? ' · session ' + esc(a.sessionId) : '') + ' · ' + esc(a.placeholderCount) + ' värden</div>' + errHtml + '</div>' + btns + '</div>';
    }).join("");
    approvalsRoot.innerHTML = '<section class="approvals"><h2>Väntande godkännanden (rå PII)</h2>' + rows + "</section>";
    for (const btn of approvalsRoot.querySelectorAll("button[data-apr]")) {
      btn.addEventListener("click", () => {
        const id = btn.getAttribute("data-apr");
        const act = btn.getAttribute("data-act");
        if (id && act) void decideApproval(id, act);
      });
    }
  }

  async function refreshVault() {
    if (state.vaultView !== "revealed") { vaultRoot.innerHTML = ""; return; }
    try {
      const r = await fetch("/_maskera/vault", { headers: { "x-maskera-reveal": "1" } });
      if (!r.ok) throw new Error("HTTP " + r.status);
      const d = await r.json();
      state.vaultError = null;
      const rows = (d.entries || []).map((e) => "<tr><td>" + esc(e.sessionId) + "</td><td><span class=\\"tok\\">" + esc(e.token) + "</span></td><td>" + esc(e.value) + "</td></tr>").join("");
      vaultRoot.innerHTML = '<section class="vault-box"><h2>Återställningsnyckel</h2>' +
        (rows ? "<table><thead><tr><th>Session</th><th>Platshållare</th><th>Originalvärde</th></tr></thead><tbody>" + rows + "</tbody></table>" : "<p>Inga lagrade värden än.</p>") +
        "</section>";
    } catch (err) {
      state.vaultError = err instanceof Error ? err.message : String(err);
      vaultRoot.innerHTML = '<section class="vault-box"><h2>Återställningsnyckel</h2><p role="alert" class="approval-err">Kunde inte hämta valvet: ' + esc(state.vaultError) + '</p><button id="retry-vault-btn" type="button">Försök igen</button></section>';
      const retryBtn = document.getElementById("retry-vault-btn");
      if (retryBtn) retryBtn.addEventListener("click", () => { void refreshVault(); });
    }
  }

  function renderItemHtml(it, idx) {
    const time = formatLocalTime(it.timestamp);
    const tags = Object.entries(it.counts || {}).map(([k, v]) => '<span class="count-tag">' + esc(k) + " ×" + esc(v) + "</span>").join("");
    const previews = (it.redactedPreview || []).map((p) => '<pre class="preview">' + highlightTokens(p) + "</pre>").join("");
    const errBlock = it.errorDetail ? '<p class="body-label">Svar från API (fel):</p><pre class="preview err-preview">' + esc(it.errorDetail) + "</pre>" : "";
    const warnList = Array.isArray(it.warnings) ? it.warnings.filter(Boolean) : [];
    const warnBadge = warnList.length > 0
      ? '<span class="badge err">' + esc(warnList.length === 1 ? "1 varning" : warnList.length + " varningar") + "</span>"
      : "";
    const warnBlock = warnList.length > 0
      ? '<div class="warn-box" role="alert"><strong>Varningar</strong><ul>' + warnList.map((w) => "<li>" + esc(w) + "</li>").join("") + "</ul></div>"
      : "";
    const modeBadge = it.modeUsed === "rules-fallback"
      ? '<span class="badge err">Regler (fallback)</span>'
      : it.modeUsed === "hybrid"
        ? '<span class="badge">AI + regler</span>'
        : it.modeUsed === "rules"
          ? '<span class="badge">Regler</span>'
          : "";
    const restored = it.restore?.restored ?? 0;
    const unmatched = it.restore?.unmatched ?? 0;
    const restoreTotal = restored + unmatched;
    const restoreBadge = restoreTotal > 0
      ? '<span class="badge' + (unmatched > 0 ? " err" : "") + '">Återställt ' + esc(restored) + "/" + esc(restoreTotal) + "</span>"
      : "";
    const restoreLine = restoreTotal > 0
      ? '<p class="restore-line' + (unmatched > 0 ? " is-err" : "") + '">Återställning: ' + esc(restored) + " av " + esc(restoreTotal) + (unmatched > 0 ? " (" + esc(unmatched) + " okända platshållare kvar i svaret)" : "") + "</p>"
      : "";
    const logBadge = it.fromAuditLog ? '<span class="badge">Från logg</span>' : "";
    const maskTiming = typeof it.maskingMs === "number" ? "<span>" + esc(it.maskingMs) + " ms maskering</span>" : "";
    const statusCls = it.status >= 200 && it.status < 400 ? "" : " err";
    const isOpen = isExpanded(it.id, idx);
    const emptyPreview = it.fromAuditLog
      ? '<pre class="preview">(endast metadata från loggfil)</pre>'
      : '<pre class="preview">(ingen text i anropet)</pre>';
    return '<details class="item" data-id="' + esc(it.id) + '"' + (isOpen ? " open" : "") + '>' +
      '<summary><span class="left"><span class="badge' + statusCls + '">' + esc(it.status) + '</span><span class="path">' + esc(it.method + " " + it.path) + '</span>' + modeBadge + restoreBadge + warnBadge + logBadge + tags + (it.redactions === 0 ? '<span style="color:var(--muted);font-size:12px">0 PII</span>' : "") + '</span>' +
      '<span class="right"><span>' + (it.streamed ? "SSE" : "JSON") + '</span>' + maskTiming + '<span>' + esc(it.durationMs) + ' ms</span><span>' + esc(time) + '</span></span></summary>' +
      '<div class="body">' + warnBlock + restoreLine + errBlock + '<p class="body-label">Skickat vidare:</p>' + (previews || emptyPreview) + '</div></details>';
  }

  function bindItemToggle(det) {
    det.addEventListener("toggle", () => {
      const id = det.getAttribute("data-id");
      if (!id) return;
      transition({ type: "toggle_item", id, open: det.open });
    });
  }

  function prependFeedItem(it) {
    const listEl = feedEl.querySelector(".list");
    if (!listEl) {
      render();
      return;
    }
    const tpl = document.createElement("template");
    tpl.innerHTML = renderItemHtml(it, 0);
    const node = tpl.content.firstElementChild;
    if (!node) {
      render();
      return;
    }
    bindItemToggle(node);
    listEl.insertBefore(node, listEl.firstChild);
    while (listEl.children.length > 100) {
      listEl.removeChild(listEl.lastElementChild);
    }
  }

  function render() {
    if (!state.items.length) {
      feedEl.innerHTML =
        '<div class="empty"><p class="empty-title">Inga anrop ännu.</p>' +
        'Skicka ett prov från din klient så visas maskeringen här:' +
        '<div class="sample-row"><span class="sample-text">' + esc(SAMPLE_PROMPT) + '</span><button id="copy-sample-btn" type="button">Kopiera testmening</button></div>' +
        '<code>npx -y @maskera/mcp wrap -- claude\\nANTHROPIC_BASE_URL=${safeUrl} claude\\nOPENAI_BASE_URL=${safeUrl}/v1 codex\\nclaude mcp add --transport http maskera ${safeMcpUrl}</code></div>';
      const copyBtn = document.getElementById("copy-sample-btn");
      if (copyBtn) {
        copyBtn.addEventListener("click", async () => {
          try {
            await navigator.clipboard.writeText(SAMPLE_PROMPT);
            copyBtn.textContent = "Kopierad";
            setTimeout(() => { copyBtn.textContent = "Kopiera testmening"; }, 1800);
          } catch {}
        });
      }
      return;
    }
    feedEl.innerHTML = '<div class="list">' + state.items.map((it, idx) => renderItemHtml(it, idx)).join("") + "</div>";
    for (const det of feedEl.querySelectorAll("details.item")) {
      bindItemToggle(det);
    }
  }

  revealBtn.addEventListener("click", () => {
    transition({ type: "toggle_vault" });
  });

  clearBtn.addEventListener("click", async () => {
    if (state.clear.phase === "running") return;
    if (state.clear.phase !== "confirm") {
      cancelClearConfirm();
      transition({ type: "clear_arm" });
      clearConfirmTimer = setTimeout(() => {
        clearConfirmTimer = null;
        transition({ type: "clear_cancel" });
      }, CLEAR_CONFIRM_MS);
      return;
    }
    cancelClearConfirm();
    transition({ type: "clear_start" });
    try {
      const r = await fetch("/_maskera/clear", { method: "POST", headers: { "x-maskera-action": "clear" } });
      if (!r.ok) throw new Error("HTTP " + r.status);
      transition({ type: "cleared" });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      transition({ type: "clear_error", message: msg });
    }
  });

  document.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape" && state.clear.phase === "confirm") {
      cancelClearConfirm();
      transition({ type: "clear_cancel" });
    }
  });

  if (tabFeedBtn) {
    tabFeedBtn.addEventListener("click", () => {
      transition({ type: "switch_tab", tab: "feed" });
    });
  }
  if (tabReceiptsBtn) {
    tabReceiptsBtn.addEventListener("click", () => {
      transition({ type: "switch_tab", tab: "receipts" });
    });
  }

  renderConnection();
  renderClear();
  renderTabs();

  const es = new EventSource("/_maskera/events");
  es.addEventListener("open", () => transition({ type: "sse_open" }));
  es.addEventListener("error", () => transition({ type: "sse_error" }));
  es.addEventListener("init", (ev) => {
    const data = JSON.parse(ev.data);
    transition({ type: "sse_init", items: data.items, approvals: data.approvals });
  });
  es.addEventListener("approvals", (ev) => {
    const data = JSON.parse(ev.data);
    transition({ type: "sse_approvals", approvals: data.approvals });
  });
  es.addEventListener("request", (ev) => {
    transition({ type: "sse_request", item: JSON.parse(ev.data) });
  });
  es.addEventListener("cleared", () => {
    transition({ type: "cleared" });
  });
  void refreshStatus();
})();
</script>
</body>
</html>`
}
