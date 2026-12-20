import { inspectorStyle } from "./inspector-style"

const paths = {
  logo: "M9 4H6v16h3M15 4h3v16h-3M9.5 10h5m-5 4h3",
  pulse: "M2 12h5l3-9 4 18 3-9h5",
  play: "M6 4l13 8-13 8z",
  sliders:
    "M3 7h3m5 0h10M3 17h10m5 0h3M11 7a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0m7 10a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0",
  arrows: "M3 7h17m-4-4 4 4-4 4M21 17H4m4-4-4 4 4 4",
  mask: "M7 4H3v16h4M17 4h4v16h-4M7 10h10M7 14h6",
  restore: "M3 4v6h6M3 10a9 9 0 1 1 2 8",
  warning: "M10.3 4a2 2 0 0 1 3.4 0L22 18a2 2 0 0 1-1.7 3H3.7A2 2 0 0 1 2 18zM12 9v4m0 4h.01",
  list: "M8 6h13M8 12h13M8 18h13M3 6h.25M3 12h.25M3 18h.25",
  chart: "M4 20V4m0 16h16M8 7h12M8 12h8M8 17h4",
  lock: "M5 10h14a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1v-9a1 1 0 0 1 1-1M7 10V7a5 5 0 0 1 10 0v3M12 14v3",
  receipt: "M5 3l3 2 4-2 4 2 3-2v18l-3-2-4 2-4-2-3 2zM9 10h6m-6 4h4",
  chip: "M5 5h14v14H5zM9 9h6v6H9zM9 2v3m6-3v3M9 19v3m6-3v3M2 9h3m-3 6h3m14-6h3m-3 6h3",
  search: "M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0m-2 5 6 6",
  down: "m6 9 6 6 6-6",
  ok: "M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M8 12l3 3 5-6",
  close: "M6 6l12 12M6 18 18 6",
  copy: "M9 9h11v12H9zM5 15H3V3h11v2",
  eye: "M2 12Q12 -4 22 12 12 28 2 12M15 12a3 3 0 1 1-6 0 3 3 0 1 1 6 0",
  arrow: "M12 4v16m-6-6 6 6 6-6",
}

export function icon(name: keyof typeof paths): string {
  return `<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${name === "logo" ? 2.3 : 1.75}" stroke-linecap="round" stroke-linejoin="round"><path d="${paths[name]}"/></svg>`
}

export interface InspectorInfo {
  url: string
  mcpUrl?: string
  defaultMode: string
  restoreResponses: boolean
  auditLogEnabled?: boolean
}

export function inspectorPage(info: InspectorInfo) {
  const clean = (s: string) => s.replace(/[<>&"'`\\\r\n]/g, "")
  const url = clean(info.url)
  const mcp = clean(info.mcpUrl ?? `${info.url}/mcp`)
  return `<!doctype html>
<html lang="sv">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<meta name="theme-color" media="(prefers-color-scheme: light)" content="#ffffff">
<meta name="theme-color" media="(prefers-color-scheme: dark)" content="#09090b">
<title>Maskera lokal proxy-inspektör</title>
<style>${inspectorStyle}</style>
</head>
<body>
<a class="skip" href="#main">Till innehållet</a>
<header><div class="wrap row">
  <h1 class="title-row"><span class="logo">${icon("logo")}</span><span translate="no">Maskera</span><span class="page-name">Inspektör</span></h1>
  <div class="actions">
    <span id="conn-status" class="conn-status">${icon("pulse")}<span role="status" id="conn-label">Ansluter…</span><span id="synced"></span><button id="retry-status" hidden>Försök igen</button></span>
    <button id="options-btn" class="square" title="Proxy och MCP" aria-label="Proxy och MCP" aria-haspopup="dialog">${icon("sliders")}</button>
    <button id="selftest-btn" class="primary">${icon("play")}<span id="test-label">Kör självtest</span></button>
  </div>
</div></header>
<main id="main" class="wrap">
  <dl class="stats" aria-label="Översikt">
    <div><dt>${icon("arrows")}Anrop</dt><dd id="st-req">0</dd></div>
    <div><dt>${icon("mask")}Maskeringar</dt><dd id="st-red">0</dd></div>
    <div><dt>${icon("restore")}Återställt</dt><dd><span id="st-restore">–</span><small id="restore-ratio"></small></dd></div>
    <div><dt>${icon("warning")}Varningar</dt><dd id="st-warn">0</dd></div>
    <div class="activity"><dt>Maskeringar per anrop</dt><dd><span id="bars" role="img" aria-label="Inga anrop"></span></dd></div>
  </dl>
  <div id="approvals-root"></div>
  <div id="receipt-root" aria-live="polite"></div>
  <div class="views">
    <div class="tabs" role="tablist" aria-label="Inspektörsvyer">
      <button id="tab-feed-btn" class="tab active" role="tab" aria-selected="true" aria-controls="feed-panel">${icon("list")}Flöde</button>
      <button id="tab-category-btn" class="tab" role="tab" aria-selected="false" tabindex="-1" aria-controls="category-root">${icon("chart")}Kategorier</button>
      <button id="tab-receipts-btn" class="tab" role="tab" aria-selected="false" tabindex="-1" aria-controls="c413-root">${icon("receipt")}Kvitton <small id="receipt-count"></small></button>
      <button id="tab-vault-btn" class="tab" role="tab" aria-selected="false" tabindex="-1" aria-controls="vault-panel">${icon("lock")}Valv <small id="st-uniq" title="Unika värden i sessionsvalven"></small></button>
    </div>
    <span id="model" class="row">${icon("chip")}<span id="st-model">Väntar</span></span>
  </div>
  <section id="feed-panel" role="tabpanel" aria-labelledby="tab-feed-btn">
    <div id="feed" hidden>
      <div class="sidebar">
        <div class="tools">
          <label class="search">${icon("search")}<input type="search" id="query" name="query" aria-label="Sök på sökväg, kategori eller status" placeholder="Sök i anrop…" spellcheck="false" autocomplete="off"></label>
          <label class="filter"><select id="filter" name="filter" aria-label="Filtrera anrop">
            <option value="all">Alla</option><option value="masked">Maskerat</option><option value="warn">Varningar</option><option value="error">Fel</option>
          </select>${icon("down")}</label>
        </div>
        <div id="list" class="list" role="group" aria-label="Senaste anrop"></div>
      </div>
      <article id="detail" class="detail" aria-label="Valt anrop" tabindex="0"></article>
    </div>
    <div id="empty" class="empty" hidden>
      ${icon("mask")}
      <h2>Väntar på första anropet</h2>
      <p>Skicka testmeningen i din anslutna chatt för att se vad Maskera döljer.</p>
      <p class="preview" id="sample">Skriv ett kort mejl till Anna Lindqvist på provnamn.maskera@example.com och bekräfta mötet.</p>
      <button id="copy-sample-btn">${icon("copy")}<span role="status">Kopiera testmening</span></button>
      <button id="setup-btn" class="ghost" aria-haspopup="dialog">Anslut en klient</button>
    </div>
  </section>
  <section id="category-root" role="tabpanel" aria-labelledby="tab-category-btn" tabindex="0" hidden></section>
  <section id="c413-root" role="tabpanel" aria-labelledby="tab-receipts-btn" tabindex="0" hidden></section>
  <section id="vault-panel" role="tabpanel" aria-labelledby="tab-vault-btn" hidden>
    <div class="panel">
      <div class="row flex"><h2>Sessionsvalv</h2><button id="reveal-btn" aria-expanded="false" aria-controls="vault-root">${icon("eye")}<span id="reveal-label">Visa originalvärden</span></button></div>
      <div id="vault-locked" class="empty">${icon("lock")}<h2>Originalvärdena är dolda</h2><p>När du lämnar vyn döljs värdena igen.</p></div>
      <div id="vault-root"></div>
    </div>
  </section>
</main>
<dialog id="options" aria-labelledby="options-title">
  <div class="row"><h2 id="options-title">Proxy och MCP</h2><form method="dialog"><button class="ghost square" aria-label="Stäng">${icon("close")}</button></form></div>
  <dl>
    <div><dt>Proxy</dt><dd translate="no">${url}</dd></div>
    <div><dt>MCP</dt><dd translate="no">${mcp}</dd></div>
    <div><dt>Modell</dt><dd id="engine">Väntar</dd></div>
    <div><dt>Läge</dt><dd>${clean(info.defaultMode)}</dd></div>
    <div><dt>Återställning</dt><dd>${info.restoreResponses ? "På" : "Av"}</dd></div>
    <div><dt>Lokal logg</dt><dd>${info.auditLogEnabled ? "På" : "Av"}</dd></div>
  </dl>
  <details id="setup"><summary>Anslut en klient</summary><pre translate="no">npx -y @maskera/mcp wrap -- claude
ANTHROPIC_BASE_URL=${url} claude
OPENAI_BASE_URL=${url}/v1 codex
claude mcp add --transport http maskera ${mcp}</pre></details>
  <div class="actions"><button id="clear-open">Rensa minne</button></div>
</dialog>
<dialog id="clear-dialog" aria-labelledby="clear-title">
  <h2 id="clear-title">Rensa minnet?</h2>
  <p>Flödet, valvet och godkännanden försvinner. Tidigare platshållare kan inte längre återställas. Kvitton och loggfiler finns kvar.</p>
  <div id="action-error" class="notice err" role="alert" hidden></div>
  <div class="actions"><button id="cancel-clear">Avbryt</button><button id="clear-btn" class="primary">Rensa minne</button></div>
</dialog>`
}
