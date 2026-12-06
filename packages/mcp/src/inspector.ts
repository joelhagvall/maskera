import type { ServerResponse } from "node:http"
import type { ApprovalSummary } from "./approvals"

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
  redactions: number
  counts: Record<string, number>
  /** Redacted snippets sent upstream (never raw PII). */
  redactedPreview: string[]
  /** Optional non-PII upstream error summary when status >= 400. */
  errorDetail?: string
  /** Optional non-PII security warnings (e.g. uninspectable binary attachments). */
  warnings?: string[]
}

const MAX_EVENTS = 100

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

    this.broadcast(`event: request\ndata: ${JSON.stringify(item)}\n\n`)
    return item
  }

  publishApprovals(approvals: ApprovalSummary[]): void {
    this.approvalsSnapshot = approvals
    this.broadcast(`event: approvals\ndata: ${JSON.stringify({ approvals })}\n\n`)
  }

  list(): readonly InspectedRequest[] {
    return this.items
  }

  clear(): void {
    this.items.length = 0
    this.approvalsSnapshot = []
    this.broadcast(`event: cleared\ndata: {}\n\n`)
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
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: 10px;
    margin: 18px 0 22px;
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
      <p class="sub">Proxy: ${safeUrl} · MCP: ${safeMcpUrl} · läge: ${safeMode} · återställning: ${info.restoreResponses ? "på" : "av"} · enbart i lokalt RAM</p>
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
    <div class="stat"><div class="stat-k">Unika i sessionsvalvet</div><div class="stat-v" id="st-uniq">0</div></div>
    <div class="stat"><div class="stat-k">AI-modell</div><div class="stat-v" id="st-model">Redo</div></div>
  </section>

  <div id="receipt-root"></div>
  <div id="approvals-root"></div>
  <div id="feed"></div>
  <div id="vault-root"></div>
</div>
<script>
(() => {
  const feedEl = document.getElementById("feed");
  const receiptRoot = document.getElementById("receipt-root");
  const approvalsRoot = document.getElementById("approvals-root");
  const vaultRoot = document.getElementById("vault-root");
  const connStatusEl = document.getElementById("conn-status");
  const connLabelEl = document.getElementById("conn-label");
  const actionErrorEl = document.getElementById("action-error");
  const selftestBtn = document.getElementById("selftest-btn");
  const revealBtn = document.getElementById("reveal-btn");
  const clearBtn = document.getElementById("clear-btn");
  const stReq = document.getElementById("st-req");
  const stRed = document.getElementById("st-red");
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
    items: [],
    approvals: [],
    pendingApprovals: {},
    approvalErrors: {},
    clear: { phase: "idle" },
    selfTest: { phase: "idle" },
    vaultView: "hidden",
    vaultError: null,
    expansion: { mode: "auto" },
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
        render();
        void refreshStatus();
        if (state.vaultView === "revealed") void refreshVault();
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
        renderClear();
        renderApprovals();
        render();
        void refreshStatus();
        void refreshVault();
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

  async function refreshStatus() {
    try {
      const r = await fetch("/_maskera/status");
      if (!r.ok) throw new Error("HTTP " + r.status);
      const d = await r.json();
      stReq.textContent = String(d.requests_proxied ?? 0);
      stRed.textContent = String(d.total_redactions ?? 0);
      const uniq = (d.sessions || []).reduce((sum, s) => sum + (s.entityCount || 0), 0);
      stUniq.textContent = String(uniq);
      stModel.textContent = d.engine?.defaultMode === "rules"
        ? "Regler"
        : (d.engine?.nerError ? "Fel" : (d.engine?.nerLoaded ? "ONNX aktiv" : "Väntar"));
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
    feedEl.innerHTML = '<div class="list">' + state.items.map((it, idx) => {
      const time = formatLocalTime(it.timestamp);
      const tags = Object.entries(it.counts || {}).map(([k, v]) => '<span class="count-tag">' + esc(k) + " ×" + esc(v) + "</span>").join("");
      const previews = (it.redactedPreview || []).map((p) => '<pre class="preview">' + highlightTokens(p) + "</pre>").join("");
      const errBlock = it.errorDetail ? '<p class="body-label">Svar från API (fel):</p><pre class="preview err-preview">' + esc(it.errorDetail) + "</pre>" : "";
      const statusCls = it.status >= 200 && it.status < 400 ? "" : " err";
      const isOpen = isExpanded(it.id, idx);
      return '<details class="item" data-id="' + esc(it.id) + '"' + (isOpen ? " open" : "") + '>' +
        '<summary><span class="left"><span class="badge' + statusCls + '">' + esc(it.status) + '</span><span class="path">' + esc(it.method + " " + it.path) + '</span>' + tags + (it.redactions === 0 ? '<span style="color:var(--muted);font-size:12px">0 PII</span>' : "") + '</span>' +
        '<span class="right"><span>' + (it.streamed ? "SSE" : "JSON") + '</span><span>' + esc(it.durationMs) + ' ms</span><span>' + esc(time) + '</span></span></summary>' +
        '<div class="body">' + errBlock + '<p class="body-label">Skickat vidare:</p>' + (previews || '<pre class="preview">(ingen text i anropet)</pre>') + '</div></details>';
    }).join("") + "</div>";
    for (const det of feedEl.querySelectorAll("details.item")) {
      det.addEventListener("toggle", () => {
        const id = det.getAttribute("data-id");
        if (!id) return;
        transition({ type: "toggle_item", id, open: det.open });
      });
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

  renderConnection();
  renderClear();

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
