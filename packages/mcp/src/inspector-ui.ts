import { type InspectorInfo, icon, inspectorPage } from "./inspector-page"

export function renderInspectorHtml(info: InspectorInfo): string {
  return String.raw`${inspectorPage(info)}
<script>
(() => {
  const el = (id) => document.getElementById(id);
  const esc = (s) =>
    String(s).replace(
      /[&<>"']/g,
      (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])
    );
  const highlightTokens = (s) =>
    esc(s).replace(
      /\[([A-ZÅÄÖ][A-ZÅÄÖ0-9_]*)_\d+\]/g,
      (m, label) => '<span translate="no" class="tok" data-label="' + label + '">' + m + "</span>"
    );
  const number = new Intl.NumberFormat("sv-SE").format;
  const time = (iso) => {
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? "–" : d.toLocaleTimeString("sv-SE", { hour12: false });
  };
  const labels = {
    NAMN: "Namn",
    PLATS: "Plats",
    ADRESS: "Adress",
    POSTNUMMER: "Postnummer",
    LAGENHETSNUMMER: "Lägenhetsnummer",
    FASTIGHETSBETECKNING: "Fastighetsbeteckning",
    ORGANISATION: "Organisation",
    ORGANISATIONSNUMMER: "Organisationsnummer",
    PERSONNUMMER: "Personnummer",
    SAMORDNINGSNUMMER: "Samordningsnummer",
    FODELSEDATUM: "Födelsedatum",
    EPOST: "E-post",
    TELEFON: "Telefon",
    IBAN: "IBAN",
    BANKGIRO: "Bankgiro",
    PLUSGIRO: "Plusgiro",
    KORTNUMMER: "Kortnummer",
    KONTONUMMER: "Kontonummer",
    JOURNALNUMMER: "Journalnummer",
    REGNUMMER: "Registreringsnummer",
    IP_ADRESS: "IP-adress",
    URL: "URL",
  };
  const label = (name) => (Object.hasOwn(labels, name) ? labels[name] : name);
  const panels = {
    feed: "feed-panel",
    category: "category-root",
    receipts: "c413-root",
    vault: "vault-panel",
  };
  const tabs = Object.keys(panels);
  const approvalsRoot = el("approvals-root");
  const receiptRoot = el("receipt-root");
  const vaultRoot = el("vault-root");
  const c413Root = el("c413-root");
  const clearBtn = el("clear-btn");
  const selftestBtn = el("selftest-btn");
  const list = el("list");
  const detail = el("detail");
  const query = el("query");
  const filter = el("filter");
  const VISIBLE_APPROVAL_STATUSES = new Set(["pending", "approved", "executing", "declined", "failed"]);
  const state = {
    connection: "connecting",
    lastSyncAt: null,
    statusError: false,
    activeTab: "feed",
    items: [],
    selected: null,
    approvals: [],
    pendingApprovals: {},
    approvalErrors: {},
    clear: { phase: "idle" },
    selfTest: { phase: "idle" },
    vaultView: "hidden",
    vaultEpoch: 0,
    counts: {},
    receiptsState: { phase: "idle", data: null, error: null },
  };

  function renderConnection() {
    const offline = state.connection === "reconnecting";
    const failed = offline || state.statusError;
    el("conn-status").className =
      "conn-status " + (failed ? "is-err" : state.connection === "live" ? "is-live" : "");
    el("conn-label").textContent = offline
      ? "Återansluter…"
      : state.statusError
      ? "Status saknas"
      : state.connection === "live"
      ? "Ansluten"
      : "Ansluter…";
    el("synced").textContent = state.lastSyncAt ? time(state.lastSyncAt) : "";
    el("retry-status").hidden = !state.statusError || offline;
    el("synced").title = "Senast uppdaterad";
  }

  function renderClear() {
    const running = state.clear.phase === "running";
    clearBtn.disabled = el("cancel-clear").disabled = running;
    clearBtn.textContent = running ? "Rensar…" : "Rensa minne";
    el("action-error").hidden = state.clear.phase !== "error";
    el("action-error").textContent = state.clear.message || "";
  }

  function pruneApprovalMaps() {
    const pending = new Set(state.approvals.filter((a) => a.status === "pending").map((a) => a.id));
    for (const map of [state.pendingApprovals, state.approvalErrors]) {
      for (const id of Object.keys(map)) if (!pending.has(id)) delete map[id];
    }
  }

  function transition(event) {
    switch (event.type) {
      case "sse_open":
      case "sse_error":
        state.connection = event.type === "sse_open" ? "live" : "reconnecting";
        if (state.connection === "reconnecting") setVault(false);
        renderConnection();
        return;
      case "sse_init":
        state.selected = null;
        state.connection = "live";
        state.items = event.items || [];
        state.approvals = event.approvals || [];
        pruneApprovalMaps();
        renderApprovals();
        renderConnection();
        renderFeed();
        scheduleRefresh("status");
        if (state.activeTab === "receipts") scheduleRefresh("receipts");
        return;
      case "sse_approvals":
        state.approvals = event.approvals || [];
        pruneApprovalMaps();
        renderApprovals();
        return;
      case "sse_request":
        state.items.unshift(event.item);
        if (state.items.length > 100) state.items.length = 100;
        renderFeed(true);
        scheduleRefresh("status");
        if (state.vaultView === "revealed") scheduleRefresh("vault");
        if (state.activeTab === "receipts") scheduleRefresh("receipts");
        return;
      case "switch_tab":
        if (event.tab === state.activeTab) return;
        setVault(false);
        state.activeTab = event.tab;
        renderTabs();
        if (state.activeTab === "receipts") scheduleRefresh("receipts");
        return;
      case "receipts_loading":
        state.receiptsState = { ...state.receiptsState, phase: "loading", error: null };
        if (!state.receiptsState.data || el("retry-c413-btn")) renderC413Receipts();
        return;
      case "receipts_ok":
        state.receiptsState = { phase: "ready", data: event.data, error: null };
        el("receipt-count").textContent = number(event.data.receipts.length);
        renderC413Receipts();
        return;
      case "receipts_error":
        state.receiptsState = { phase: "error", data: null, error: event.message };
        renderC413Receipts();
        return;
      case "approval_submit":
        state.pendingApprovals[event.id] = event.action;
        delete state.approvalErrors[event.id];
        renderApprovals();
        return;
      case "approval_settled":
      case "approval_error": {
        if (!state.pendingApprovals[event.id]) return;
        delete state.pendingApprovals[event.id];
        if (event.type === "approval_error") state.approvalErrors[event.id] = event.message;
        else state.approvals = state.approvals.map((a) => (a.id === event.id ? event.approval : a));
        renderApprovals();
        return;
      }
      case "clear_arm":
        state.clear = { phase: "confirm" };
        renderClear();
        el("clear-dialog").showModal();
        return;
      case "clear_start":
        state.clear = { phase: "running" };
        renderClear();
        return;
      case "clear_error":
        state.clear = { phase: "error", message: event.message };
        renderClear();
        return;
      case "cleared":
        state.items = [];
        state.approvals = [];
        pruneApprovalMaps();
        state.selected = null;
        state.clear = { phase: "idle" };
        state.counts = {};
        query.value = "";
        filter.value = "all";
        setVault(false);
        el("clear-dialog").close();
        el("options").close();
        renderClear();
        renderCategories();
        renderApprovals();
        renderFeed();
        scheduleRefresh("status");
        return;
      case "selftest_start":
        state.selfTest = { phase: "running" };
        renderReceipt();
        return;
      case "selftest_done":
        state.selfTest = { phase: "done", receipt: event.receipt };
        renderReceipt();
        scheduleRefresh("status");
        return;
      case "selftest_error":
        state.selfTest = { phase: "error", message: event.message };
        renderReceipt();
        return;
      case "selftest_close":
        state.selfTest = { phase: "idle" };
        renderReceipt();
        selftestBtn.focus();
        return;
    }
  }

  function renderTabs() {
    for (const tab of tabs) {
      const current = tab === state.activeTab;
      const button = el("tab-" + tab + "-btn");
      button.classList.toggle("active", current);
      button.tabIndex = current ? 0 : -1;
      button.setAttribute("aria-selected", String(current));
      el(panels[tab]).hidden = !current;
    }
  }

  function renderReceipt() {
    const test = state.selfTest;
    selftestBtn.disabled = test.phase === "running";
    el("test-label").textContent = selftestBtn.disabled ? "Testar…" : "Kör självtest";
    receiptRoot.replaceChildren();
    if (test.phase === "idle" || test.phase === "running") return;
    const r = test.receipt;
    const checks = (r?.checks || [])
      .map((c) => {
        const status = c.status === "ok" ? "Godkänd" : c.status === "warn" ? "Varning" : "Fel";
        return (
          '<li><small class="' +
          (c.status === "ok" ? "" : "err") +
          '">' +
          status +
          "</small><strong>" +
          esc(c.name) +
          "</strong> " +
          esc(c.detail) +
          "</li>"
        );
      })
      .join("");
    const proof = r?.sampleProof;
    const preview =
      proof && !proof.rawPiiLeaked
        ? '<pre class="preview">' + highlightTokens(proof.redactedPreview) + "</pre>"
        : "";
    const report = r
      ? preview +
        "<details" +
        (r.ok ? "" : " open") +
        "><summary>Kontroller · v" +
        esc(r.version) +
        " · " +
        esc(proof?.modeUsed || r.mode) +
        '</summary><ul class="receipt-checks">' +
        checks +
        "</ul></details>"
      : '<p class="err" role="alert">' + esc(test.message) + "</p>";
    receiptRoot.innerHTML =
      '<section class="receipt-box"><div class="row flex"><h2>' +
      (r?.ok ? "Självtestet lyckades" : "Självtestet misslyckades") +
      '</h2><div class="actions">' +
      (r ? '<button id="download-receipt-btn">Ladda ner JSON</button>' : "") +
      '<button class="ghost square" id="close-receipt-btn" aria-label="Stäng självtest">${icon("close")}</button></div></div>' +
      report +
      "</section>";
    el("download-receipt-btn")?.addEventListener("click", () =>
      downloadJson(r, "maskera-setup-receipt.json")
    );
    el("close-receipt-btn").addEventListener("click", () => transition({ type: "selftest_close" }));
  }

  selftestBtn.addEventListener("click", async () => {
    if (state.selfTest.phase === "running") return;
    transition({ type: "selftest_start" });
    try {
      const r = await fetch("/_maskera/self-test", {
        method: "POST",
        headers: { "x-maskera-action": "self-test" },
      });
      const receipt = await r.json();
      if (!Array.isArray(receipt.checks)) throw new Error(receipt.error || "HTTP " + r.status);
      transition({ type: "selftest_done", receipt });
    } catch (err) {
      transition({ type: "selftest_error", message: String(err) });
    }
  });

  function breakdown(counts) {
    const entries = Object.entries(counts)
      .filter(([, n]) => Number.isFinite(n) && n > 0)
      .sort(([a, x], [b, y]) => y - x || a.localeCompare(b, "sv"));
    if (!entries.length) return "";
    const peak = entries[0][1];
    return (
      '<dl class="breakdown">' +
      entries
        .map(
          ([k, v]) =>
            '<div><dt title="' +
            esc(k) +
            '">' +
            esc(label(k)) +
            '</dt><dd class="track" aria-hidden="true"><i style="width:' +
            (v / peak) * 100 +
            '%"></i></dd><dd>' +
            esc(v) +
            "</dd></div>"
        )
        .join("") +
      "</dl>"
    );
  }

  function renderCategories() {
    el("category-root").innerHTML =
      '<div class="panel"><h2>Maskeringar per kategori</h2>' +
      (breakdown(state.counts) || "<p>Inga maskeringar ännu.</p>") +
      "</div>";
  }

  function renderActivity() {
    const samples = state.items.slice(0, 32).reverse();
    const peak = Math.max(1, ...samples.map((it) => Number(it.redactions) || 0));
    el("bars").setAttribute(
      "aria-label",
      "Antal maskeringar för de senaste " + samples.length + " anropen, äldst först"
    );
    el("bars").innerHTML =
      "<span></span>".repeat(32 - samples.length) +
      samples
        .map(
          (it) =>
            '<span data-count="' +
            esc(it.redactions) +
            '" title="' +
            esc(time(it.timestamp)) +
            " · " +
            esc(it.redactions) +
            ' maskeringar" style="height:' +
            (it.redactions / peak) * 100 +
            '%"></span>'
        )
        .join("");
  }

  function downloadBlob(content, mime, filename) {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([content], { type: mime }));
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  function downloadJson(data, name) {
    downloadBlob(JSON.stringify(data, null, 2) + "\n", "application/json", name);
  }

  function table(titles, rows) {
    return (
      '<div class="table-wrap" tabindex="0"><table><thead><tr>' +
      titles.map((t) => '<th scope="col">' + t + "</th>").join("") +
      "</tr></thead><tbody>" +
      rows
        .map(
          (row) =>
            "<tr>" +
            row.map((cell, i) => '<td data-title="' + titles[i] + '">' + cell + "</td>").join("") +
            "</tr>"
        )
        .join("") +
      "</tbody></table></div>"
    );
  }

  function renderC413Receipts() {
    const rs = state.receiptsState;
    if (rs.phase === "loading" && !rs.data) {
      c413Root.innerHTML = '<p role="status">Hämtar kvitton…</p>';
      return;
    }
    if (rs.phase === "error") {
      c413Root.innerHTML =
        '<div class="row flex"><p role="alert" class="err">Kunde inte hämta kvitton. ' +
        esc(rs.error) +
        '</p><button id="retry-c413-btn">Försök igen</button></div>';
      el("retry-c413-btn").addEventListener("click", () => scheduleRefresh("receipts"));
      return;
    }
    const { receipts, keyId } = rs.data;
    const rows = [...receipts].reverse().map((r) => {
      const b = r.body;
      const counts = Object.entries(b.directRedaction?.countsByLabel || {})
        .map(([k, v]) => esc(label(k)) + " ×" + esc(v))
        .join(", ");
      return [
        "#" + esc(b.seq),
        esc(time(b.timestamp)),
        esc(b.upstreamHost),
        esc(b.directRedaction?.totalCount ?? 0),
        counts || "–",
        esc(b.redactedPayloadSha256?.slice(0, 12) || "–"),
        esc(r.proof?.signature?.slice(0, 12) || "–"),
      ];
    });
    const focused = document.activeElement?.id;
    c413Root.innerHTML =
      '<div class="panel"><div class="row flex"><div><h2>Signerade kvitton</h2>' +
      '<p class="muted">C-413 · Ed25519 · Nyckel ' +
      esc(keyId) +
      "</p></div>" +
      (rows.length
        ? '<div class="actions"><button id="export-c413-json-btn">Exportera JSON</button><button id="export-c413-csv-btn">Exportera CSV</button></div>'
        : "") +
      "</div>" +
      (rows.length
        ? table(["Nr", "Tid", "Mottagare", "Maskeringar", "Kategorier", "SHA-256", "Signatur"], rows)
        : "<p>Inga signerade kvitton ännu.</p>") +
      "</div>";
    el("export-c413-json-btn")?.addEventListener("click", () =>
      downloadJson(rs.data, "maskera-c413-receipts.json")
    );
    el("export-c413-csv-btn")?.addEventListener("click", async (event) => {
      const button = event.currentTarget;
      button.disabled = true;
      button.textContent = "Exporterar…";
      try {
        const res = await fetch("/_maskera/receipts?format=csv");
        if (!res.ok) throw new Error("HTTP " + res.status);
        downloadBlob(await res.text(), "text/csv; charset=utf-8", "maskera-c413-receipts.csv");
        button.disabled = false;
        button.textContent = "Exportera CSV";
      } catch (err) {
        transition({ type: "receipts_error", message: String(err) });
      }
    });
    if (focused === "export-c413-json-btn" || focused === "export-c413-csv-btn") el(focused)?.focus();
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
    if (state.activeTab !== "receipts") return;
    transition({ type: "receipts_loading" });
    try {
      const r = await fetch("/_maskera/receipts");
      if (!r.ok) throw new Error("HTTP " + r.status);
      const data = await r.json();
      if (!Array.isArray(data.receipts)) throw new Error("Ogiltigt svar");
      transition({ type: "receipts_ok", data });
    } catch (err) {
      transition({ type: "receipts_error", message: err instanceof Error ? err.message : String(err) });
    }
  }

  async function refreshStatus() {
    el("retry-status").disabled = true;
    try {
      const r = await fetch("/_maskera/status");
      if (!r.ok) throw new Error("HTTP " + r.status);
      const d = await r.json();
      el("st-req").textContent = number(d.requests_proxied ?? 0);
      el("st-red").textContent = number(d.total_redactions ?? 0);
      const restored = d.restore?.restored ?? 0;
      const unmatched = d.restore?.unmatched ?? 0;
      const total = restored + unmatched;
      const pct = total ? Math.round((restored / total) * 100) : 0;
      el("st-restore").textContent = total ? (unmatched && pct === 100 ? "<100" : number(pct)) + " %" : "–";
      el("restore-ratio").textContent = total ? number(restored) + "/" + number(total) : "";
      el("st-restore").classList.toggle("is-err", unmatched > 0);
      el("st-warn").textContent = number(d.warnings_count ?? 0);
      el("st-warn").classList.toggle("is-err", d.warnings_count > 0);
      el("st-uniq").textContent = number((d.sessions || []).reduce((n, s) => n + (s.entityCount || 0), 0));
      const model =
        d.engine?.defaultMode === "rules"
          ? "Regler"
          : d.engine?.nerError
          ? "Modellfel"
          : d.engine?.nerLoaded
          ? "ONNX aktiv"
          : "Väntar på modell";
      el("engine").textContent = model;
      el("st-model").textContent = model;
      el("st-model").classList.toggle("is-err", Boolean(d.engine?.nerError));
      state.counts = d.counts || {};
      renderCategories();
      if (typeof d.receipts_count === "number") el("receipt-count").textContent = number(d.receipts_count);
      state.lastSyncAt = new Date();
      state.statusError = false;
    } catch {
      state.statusError = true;
    }
    el("retry-status").disabled = false;
    renderConnection();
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
      transition({
        type: "approval_settled",
        id,
        approval: body.approval || { id, status: action === "approve" ? "approved" : "declined" },
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      transition({ type: "approval_error", id, message: msg });
    }
  }

  function renderApprovals() {
    const visible = state.approvals.filter((a) => VISIBLE_APPROVAL_STATUSES.has(a.status));
    if (!visible.length) {
      approvalsRoot.innerHTML = "";
      return;
    }
    const rows = visible
      .map((a) => {
        const pendingAct = state.pendingApprovals[a.id];
        const errMsg = state.approvalErrors[a.id];
        const errHtml = errMsg ? '<div class="approval-err" role="alert">Fel: ' + esc(errMsg) + "</div>" : "";
        const btns =
          a.status === "pending"
            ? '<div class="actions"><button type="button" class="primary" data-apr="' +
              esc(a.id) +
              '" data-act="approve"' +
              (pendingAct ? " disabled" : "") +
              ">" +
              (pendingAct === "approve" ? "Godkänner…" : "Godkänn") +
              '</button><button type="button" data-apr="' +
              esc(a.id) +
              '" data-act="decline"' +
              (pendingAct ? " disabled" : "") +
              ">" +
              (pendingAct === "decline" ? "Nekar…" : "Neka") +
              "</button></div>"
            : '<span class="badge' +
              (a.status === "failed" ? " err" : "") +
              '">' +
              esc(
                { approved: "Godkänt", executing: "Körs", declined: "Nekat", failed: "Misslyckades" }[
                  a.status
                ]
              ) +
              "</span>";
        return (
          '<div class="approval-row" id="approval-' +
          esc(a.id) +
          '"><div><strong>' +
          esc(a.tool) +
          "</strong> · " +
          esc(a.reason) +
          '<div class="approval-meta">Förfrågan ' +
          esc(a.id) +
          (a.sessionId ? " · session " + esc(a.sessionId) : "") +
          " · " +
          esc(a.placeholderCount) +
          " värden</div>" +
          errHtml +
          "</div>" +
          btns +
          "</div>"
        );
      })
      .join("");
    approvalsRoot.innerHTML =
      '<section class="approvals"><h2>Åtkomst till originalvärden</h2>' + rows + "</section>";
    for (const btn of approvalsRoot.querySelectorAll("button[data-apr]")) {
      btn.addEventListener("click", () => {
        const id = btn.getAttribute("data-apr");
        const act = btn.getAttribute("data-act");
        if (id && act) void decideApproval(id, act);
      });
    }
  }

  function setVault(visible) {
    state.vaultEpoch++;
    state.vaultView = visible ? "revealed" : "hidden";
    el("vault-locked").hidden = visible;
    el("reveal-btn").setAttribute("aria-expanded", String(visible));
    el("reveal-label").textContent = visible ? "Dölj originalvärden" : "Visa originalvärden";
    vaultRoot.replaceChildren();
    if (visible) {
      vaultRoot.textContent = "Hämtar originalvärden…";
      scheduleRefresh("vault");
    }
  }

  async function refreshVault() {
    if (state.vaultView !== "revealed" || state.activeTab !== "vault") return;
    const epoch = state.vaultEpoch;
    try {
      const r = await fetch("/_maskera/vault", { headers: { "x-maskera-reveal": "1" } });
      if (!r.ok) throw new Error("HTTP " + r.status);
      const d = await r.json();
      if (epoch !== state.vaultEpoch) return;
      const rows = d.entries.map((e) => [highlightTokens(e.token), esc(e.value), esc(e.sessionId)]);
      vaultRoot.innerHTML = rows.length
        ? table(["Platshållare", "Originalvärde", "Session"], rows)
        : "<p>Valvet är tomt.</p>";
    } catch (err) {
      if (epoch !== state.vaultEpoch) return;
      vaultRoot.innerHTML =
        '<div class="row flex"><p role="alert" class="err">Kunde inte hämta valvet. ' +
        esc(err) +
        '</p><button id="retry-vault-btn">Försök igen</button></div>';
      el("retry-vault-btn").addEventListener("click", () => setVault(true));
    }
  }

  const failed = (it) => it.status < 200 || it.status >= 400;
  const warned = (it) => it.warnings?.length || it.restore?.unmatched || it.modeUsed === "rules-fallback";
  function matches(it) {
    if (
      (filter.value === "warn" && !warned(it)) ||
      (filter.value === "error" && !failed(it)) ||
      (filter.value === "masked" && !it.redactions)
    )
      return false;
    const q = query.value.trim().toLowerCase();
    return (
      !q ||
      [
        it.method + " " + it.path,
        it.upstream,
        it.status,
        ...Object.keys(it.counts || {}).flatMap((k) => [k, label(k)]),
      ]
        .join(" ")
        .toLowerCase()
        .includes(q)
    );
  }

  function renderRow(it) {
    const row = document.createElement("button");
    row.className = "item";
    row.dataset.id = it.id;
    row.title = it.method + " " + it.path;
    row.tabIndex = -1;
    row.innerHTML =
      '<span class="path" translate="no">' +
      esc(row.title) +
      "</span><time>" +
      esc(time(it.timestamp)) +
      '</time><span class="summary"><span class="status' +
      (failed(it) || warned(it) ? " err" : "") +
      '">' +
      (failed(it) || warned(it) ? '${icon("warning")}' : '${icon("ok")}') +
      esc(it.status) +
      "</span><span>" +
      (it.streamed ? "SSE" : "JSON") +
      "</span><span>" +
      esc(it.durationMs) +
      " ms</span></span><small>" +
      (it.fromAuditLog ? "Logg · " : "") +
      number(it.redactions) +
      (it.redactions === 1 ? " maskering" : " maskeringar") +
      "</small>";
    row.addEventListener("click", () => {
      state.selected = it.id;
      selectRow(row, it);
      if (matchMedia("(max-width: 800px)").matches) {
        detail.focus({ preventScroll: true });
        detail.scrollIntoView({ block: "start" });
      }
    });
    return row;
  }

  function renderDetail(it) {
    const warnings = it.warnings || [];
    const warn = warnings.length
      ? '<div class="warn-box err"><strong>' +
        warnings.length +
        (warnings.length === 1 ? " varning" : " varningar") +
        "</strong><ul>" +
        warnings.map((w) => "<li>" + esc(w) + "</li>").join("") +
        "</ul></div>"
      : "";
    const error = it.errorDetail ? '<p class="notice err">' + esc(it.errorDetail) + "</p>" : "";
    const mode =
      it.modeUsed === "rules-fallback"
        ? '<span class="err">Regler (fallback)</span>'
        : it.modeUsed === "hybrid"
        ? "<span>AI + regler</span>"
        : it.modeUsed === "rules"
        ? "<span>Regler</span>"
        : "";
    const previews = it.redactedPreview || [];
    const preview = previews.length
      ? previews.map((p) => '<pre class="preview">' + highlightTokens(p) + "</pre>").join("")
      : '<p class="muted">' +
        (it.fromAuditLog
          ? "Loggfilen innehåller bara metadata."
          : "Ingen förhandsvisning för det här anropet.") +
        "</p>";
    const restored = it.restore?.restored ?? 0;
    const unmatched = it.restore?.unmatched ?? 0;
    const restoredLine =
      restored + unmatched
        ? '<div class="restore' +
          (unmatched ? " err" : "") +
          '">${icon("restore")}Återställt ' +
          number(restored) +
          "/" +
          number(restored + unmatched) +
          " i svaret" +
          (unmatched ? " · " + number(unmatched) + " utan matchning" : "") +
          "</div>"
        : "";
    const timing =
      typeof it.maskingMs === "number" ? "<span>" + esc(it.maskingMs) + " ms maskering</span>" : "";
    const counts = breakdown(it.counts || {});
    const action = state.selected ? '<button id="follow">Följ senaste</button>' : "";
    detail.innerHTML =
      '<button class="mobile ghost" id="jump">${icon("arrow")}Till anropslistan</button>' +
      '<div class="row flex"><h2 translate="no">' +
      esc(it.method + " " + it.path) +
      '</h2><div class="actions">' +
      action +
      '<span class="status' +
      (failed(it) ? " err" : "") +
      '">' +
      (failed(it) ? '${icon("warning")}' : '${icon("ok")}') +
      esc(it.status) +
      (it.status === 200 ? " OK" : "") +
      "</span></div></div>" +
      '<div class="meta"><span translate="no">' +
      esc(it.upstream) +
      "</span><span>" +
      esc(time(it.timestamp)) +
      "</span><span>" +
      (it.streamed ? "SSE" : "JSON") +
      "</span><span>" +
      esc(it.durationMs) +
      " ms totalt</span>" +
      mode +
      timing +
      "</div>" +
      warn +
      error +
      '<section class="section"><div class="row"><h3>Maskerad text</h3>' +
      (previews.length
        ? '<button class="ghost" id="copy-preview">${icon("copy")}<span role="status">Kopiera</span></button>'
        : "") +
      "</div>" +
      preview +
      "</section>" +
      (counts
        ? '<section class="section"><div class="row"><h3>Maskeringar</h3><small>' +
          number(it.redactions) +
          " totalt</small></div>" +
          counts +
          "</section>"
        : "") +
      restoredLine;
    detail.scrollTop = 0;
    el("copy-preview")?.addEventListener("click", (event) =>
      copy(event.currentTarget, previews.join("\n\n"))
    );
    el("follow")?.addEventListener("click", () => {
      state.selected = null;
      list.scrollTop = 0;
      renderFeed();
      detail.focus({ preventScroll: true });
    });
    el("jump").addEventListener("click", () => {
      query.focus({ preventScroll: true });
      query.scrollIntoView({ block: "start" });
    });
  }

  function selectRow(row, it) {
    const previous = list.querySelector('[aria-current="true"]');
    if (previous) {
      previous.removeAttribute("aria-current");
      previous.tabIndex = -1;
    }
    row.tabIndex = 0;
    row.setAttribute("aria-current", "true");
    renderDetail(it);
  }

  function renderFeed(incoming = false) {
    renderActivity();
    const empty = !state.items.length;
    el("feed").hidden = empty;
    el("empty").hidden = !empty;
    if (empty) {
      list.replaceChildren();
      detail.replaceChildren();
      return;
    }
    const items = !query.value && filter.value === "all" ? state.items : state.items.filter(matches);
    if (!items.length) {
      list.replaceChildren();
      detail.innerHTML = '<h2>Inga träffar</h2><p class="muted">Ändra sökningen eller filtret.</p>';
      return;
    }
    if (incoming && list.firstElementChild) {
      if (items[0] === state.items[0]) {
        list.prepend(renderRow(items[0]));
      }
      while (list.childElementCount > items.length) list.lastElementChild.remove();
      if (list.querySelector('[aria-current="true"]') && (state.selected || items[0] !== state.items[0]))
        return;
    } else {
      list.replaceChildren(...items.map(renderRow));
    }
    const idx = items.findIndex((it) => it.id === state.selected);
    if (idx < 0) state.selected = null;
    selectRow(list.children[Math.max(0, idx)], items[Math.max(0, idx)]);
  }

  async function copy(button, text) {
    const target = button.querySelector("span");
    const initial = target.textContent;
    button.disabled = true;
    try {
      await navigator.clipboard.writeText(text);
      target.textContent = "Kopierad";
    } catch {
      target.textContent = "Kopiera manuellt";
    }
    setTimeout(() => {
      button.disabled = false;
      target.textContent = initial;
    }, 1800);
  }

  el("copy-sample-btn").addEventListener("click", (event) =>
    copy(event.currentTarget, el("sample").textContent)
  );
  el("retry-status").addEventListener("click", () => scheduleRefresh("status"));
  el("options-btn").addEventListener("click", () => el("options").showModal());
  el("setup-btn").addEventListener("click", () => {
    el("setup").open = true;
    el("options").showModal();
  });
  el("reveal-btn").addEventListener("click", () => setVault(state.vaultView !== "revealed"));
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) setVault(false);
  });
  el("clear-open").addEventListener("click", () => transition({ type: "clear_arm" }));
  el("cancel-clear").addEventListener("click", () => el("clear-dialog").close());
  el("clear-dialog").addEventListener("cancel", (event) => {
    if (state.clear.phase === "running") event.preventDefault();
  });
  clearBtn.addEventListener("click", async () => {
    if (!el("clear-dialog").open || state.clear.phase === "running") return;
    transition({ type: "clear_start" });
    try {
      const r = await fetch("/_maskera/clear", { method: "POST", headers: { "x-maskera-action": "clear" } });
      if (!r.ok) throw new Error("HTTP " + r.status);
      if (state.clear.phase === "running") transition({ type: "cleared" });
    } catch (err) {
      if (state.clear.phase === "running")
        transition({ type: "clear_error", message: "Kunde inte rensa minnet. " + String(err) });
    }
  });

  for (const [i, tab] of tabs.entries()) {
    const button = el("tab-" + tab + "-btn");
    button.addEventListener("click", () => transition({ type: "switch_tab", tab }));
    button.addEventListener("keydown", (event) => {
      const next = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: tabs.length - 1 }[event.key];
      if (typeof next !== "number") return;
      event.preventDefault();
      const target = tabs[(next + tabs.length) % tabs.length];
      el("tab-" + target + "-btn").focus();
      transition({ type: "switch_tab", tab: target });
    });
  }
  list.addEventListener("keydown", (event) => {
    const row = event.target.closest(".item");
    if (!row) return;
    const adjacent = {
      ArrowDown: row.nextElementSibling,
      ArrowUp: row.previousElementSibling,
      Home: list.firstElementChild,
      End: list.lastElementChild,
    }[event.key];
    if (!adjacent?.dataset) return;
    event.preventDefault();
    adjacent.focus();
    adjacent.click();
  });

  for (const control of [query, filter])
    control.addEventListener("input", () => {
      state.selected = null;
      renderFeed();
      list.scrollTop = 0;
    });

  const es = new EventSource("/_maskera/events");
  es.addEventListener("open", () => transition({ type: "sse_open" }));
  es.addEventListener("error", () => transition({ type: "sse_error" }));
  es.addEventListener("init", (event) => {
    const data = JSON.parse(event.data);
    transition({ type: "sse_init", items: data.items, approvals: data.approvals });
  });
  es.addEventListener("approvals", (event) =>
    transition({ type: "sse_approvals", approvals: JSON.parse(event.data).approvals })
  );
  es.addEventListener("request", (event) =>
    transition({ type: "sse_request", item: JSON.parse(event.data) })
  );
  es.addEventListener("cleared", () => transition({ type: "cleared" }));
})();
</script>
</body>
</html>`
}
