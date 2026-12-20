// Keep the standalone inspector offline. The palette test checks parity with the demo.
const colors: Record<string, [string, string]> = {
  NAMN: ["#1d4ed8", "#5e82e8"],
  PLATS: ["#166534", "#29bc61"],
  ADRESS: ["#b8420a", "#db5c1f"],
  POSTNUMMER: ["#3f6212", "#7dc224"],
  LAGENHETSNUMMER: ["#065f46", "#1dc998"],
  FASTIGHETSBETECKNING: ["#9a3412", "#fb923c"],
  ORGANISATION: ["#713f12", "#c66e20"],
  ORGANISATIONSNUMMER: ["#854d0e", "#c9781d"],
  PERSONNUMMER: ["#b91c1c", "#e55252"],
  SAMORDNINGSNUMMER: ["#be123c", "#e64d72"],
  FODELSEDATUM: ["#9f1239", "#fb7185"],
  EPOST: ["#0369a1", "#1d8cc9"],
  TELEFON: ["#115e59", "#23c2b8"],
  IBAN: ["#6d28d9", "#9b6ce5"],
  BANKGIRO: ["#7e22ce", "#aa66e6"],
  PLUSGIRO: ["#a21caf", "#d23ee0"],
  KORTNUMMER: ["#be185d", "#e54889"],
  KONTONUMMER: ["#6b21a8", "#a965dc"],
  JOURNALNUMMER: ["#4c1d95", "#9c72df"],
  REGNUMMER: ["#4338ca", "#817adc"],
  IP_ADRESS: ["#334155", "#7087a9"],
  URL: ["#075985", "#1d8dc9"],
}

function palette(index: 0 | 1) {
  return Object.entries(colors)
    .map(([label, pair]) => `.tok[data-label="${label}"]{--tone:${pair[index]}}`)
    .join("\n")
}

export const inspectorStyle = `
:root {
  color-scheme: light;
  --bg: #fff;
  --surface: #fafafa;
  --hover: #f5f5f6;
  --selected: #f0f0f2;
  --fg: #09090b;
  --text: #27272a;
  --muted: #606068;
  --rule: #e4e4e7;
  --edge: #d4d4d8;
  --error: #b91c1c;
  --token: #334155;
  --gap: clamp(16px, 2vw, 30px);
  --radius: 6px;
}
${palette(0)}
@media (prefers-color-scheme: dark) {
  :root {
    color-scheme: dark;
    --bg: #09090b;
    --surface: #111;
    --hover: #18181b;
    --selected: #222226;
    --fg: #fafafa;
    --text: #e4e4e7;
    --muted: #a1a1aa;
    --rule: #2b2b30;
    --edge: #3f3f46;
    --error: #fca5a5;
    --token: #7087a9;
  }
  ${palette(1)}
}
* { box-sizing: border-box }
[hidden] { display: none !important }
body {
  margin: 0;
  background: var(--bg);
  color: var(--text);
  font: 14px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", Arial, sans-serif;
  font-variant-numeric: tabular-nums;
  -webkit-font-smoothing: antialiased;
  overflow-wrap: anywhere;
}
.wrap { width: min(1240px, 92%); margin: auto }
main { padding-bottom: max(28px, env(safe-area-inset-bottom)) }
.skip { position: absolute; top: -100px; left: 10px; padding: 8px; z-index: 2; background: var(--bg); color: var(--fg) }
.skip:focus { top: 8px }
h1, h2, h3, p, dl, dd, pre, ul { margin: 0 }
h1, h2, h3, strong, b { color: var(--fg); font-weight: 600 }
h1, h2, h3 { line-height: 1.3; letter-spacing: -.025em; text-wrap: balance }
h2 { font-size: 19px }
h3 { font-size: 15px; letter-spacing: -.012em }
small, .muted, .meta, dt, .conn-status, .approval-meta { color: var(--muted); font-size: 13px }
button, select, input { font: inherit; color: inherit; background: var(--bg); min-width: 0; border-radius: var(--radius); border: 1px solid var(--edge) }
button, select, summary { cursor: pointer; touch-action: manipulation; -webkit-tap-highlight-color: transparent }
button, select {
  display: inline-flex; align-items: center; justify-content: center; gap: 7px;
  min-height: 36px; padding: 7px 12px; font-size: 13px; font-weight: 500;
  letter-spacing: -.008em; color: var(--fg);
}
button:disabled, select:disabled { opacity: .58; cursor: not-allowed }
button:hover:not(:disabled), select:hover, summary:hover { background-color: var(--hover); border-color: var(--muted) }
button:active:not(:disabled) { background-color: var(--selected) }
button.primary { background: var(--fg); color: var(--bg); border-color: var(--fg) }
button.primary:hover:not(:disabled) { background: var(--text) }
button.ghost { border-color: transparent; background: transparent; color: var(--muted); padding: 6px 8px }
button.ghost:hover:not(:disabled) { border-color: transparent; color: var(--fg) }
button.square { padding: 0; width: 36px; flex-shrink: 0 }
:focus-visible { outline: 2px solid var(--fg); outline-offset: 2px }
svg { flex-shrink: 0; vertical-align: middle; width: 16px; height: 16px }
.row, .actions, .title-row, .meta, .conn-status, .tabs, .views, dt { display: flex; align-items: center; gap: 8px }
.row { justify-content: space-between; gap: 12px }
.row > *, .actions > *, .title-row > * { min-width: 0 }
.flex, .actions, .meta { flex-wrap: wrap }
header { border-bottom: 1px solid var(--rule) }
header .wrap { min-height: 72px }
h1 { font-size: 19px; gap: 9px; font-weight: 670; letter-spacing: -.04em }
.logo { display: grid; place-items: center; background: var(--fg); color: var(--bg); width: 30px; height: 30px; border-radius: var(--radius) }
.logo svg { width: 23px; height: 23px }
.page-name { display: flex; align-items: center; font-size: 16px; font-weight: 500; letter-spacing: -.02em; color: var(--muted) }
.page-name:before { content: "/"; margin: 0 15px 0 6px; font-weight: 400; color: var(--edge); font-size: 22px }
.conn-status { margin-right: 10px; color: var(--text) }
.conn-status svg { width: 18px; height: 18px }
#synced { color: var(--muted) }
.stats { display: grid; grid-template-columns: 1fr 1.12fr 1.32fr 1fr 1.45fr; padding: 34px 0 29px }
.stats > div { min-width: 0; padding: 0 clamp(16px, 2.8vw, 42px); border-left: 1px solid var(--rule) }
.stats > div:first-child { border: 0; padding-left: 0 }
.stats > div:last-child { padding-right: 0 }
dt { font-weight: 500; gap: 7px }
.stats dd { display: flex; align-items: baseline; gap: 8px; margin-top: 9px; font-size: 32px; line-height: 1.12; letter-spacing: -.045em; font-weight: 570; color: var(--fg); flex-wrap: wrap }
.stats small { font-weight: 450; letter-spacing: 0 }
#bars { width: 100%; height: 36px; display: flex; gap: 3px; align-items: flex-end; flex-wrap: nowrap }
#bars span { background: var(--edge); min-width: 1px; min-height: 2px; flex: 1; border-radius: 1px }
#bars span[data-count] { background: var(--muted) }
#bars span[data-count="0"] { background: var(--edge) }
#bars span[data-count]:last-child, #bars span[data-count]:hover { background: var(--fg) }
.views { justify-content: space-between; border-bottom: 1px solid var(--rule); margin-bottom: 22px; gap: 12px }
.tabs { gap: clamp(16px, 2.3vw, 32px) }
.tab { background: transparent; border: 0; border-bottom: 2px solid transparent; border-radius: 0; padding: 14px 0; margin-bottom: -1px; font-size: 14px; color: var(--muted) }
.tab:hover:not(:disabled) { background: transparent; color: var(--fg); border-color: transparent }
.tab.active, .tab.active:hover:not(:disabled) { color: var(--fg); border-color: var(--fg) }
.tab small { font-size: 12px; font-weight: 450 }
#model { font-size: 13px; color: var(--muted); gap: 6px }
#model svg { width: 15px }
#feed { display: grid; grid-template-columns: minmax(335px, 34%) minmax(0, 1fr); height: max(510px, calc(100dvh - 322px)); border: 1px solid var(--edge); border-radius: var(--radius) }

.sidebar { display: flex; flex-direction: column; border-right: 1px solid var(--rule); min-height: 0; border-top-left-radius: var(--radius); border-bottom-left-radius: var(--radius); overflow: clip }
.tools { display: flex; align-items: center; padding: 14px 16px; gap: 10px; border-bottom: 1px solid var(--rule) }
.search { position: relative; flex: 1; display: flex; align-items: center; min-width: 0 }
.search svg { position: absolute; left: 11px; color: var(--muted); pointer-events: none }
input { font-size: 13px; width: 100%; padding: 7px 9px 7px 34px; min-height: 36px }
input::placeholder { color: var(--muted); opacity: 1 }
select { padding: 7px 24px 7px 10px; appearance: none; width: 100% }
.filter { position: relative; width: 107px }
.filter svg { position: absolute; right: 8px; top: 50%; transform: translateY(-50%); pointer-events: none }
.list, .detail, .table-wrap { overflow: auto; min-height: 0; scrollbar-width: thin; scrollbar-color: var(--edge) transparent }
.list { flex: 1; overscroll-behavior: contain }
.item {
  display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 5px 8px;
  width: 100%; border: 0; border-bottom: 1px solid var(--rule); border-radius: 0;
  text-align: left; padding: 14px 18px; line-height: 1.5; font-size: 14px;
  content-visibility: auto; contain-intrinsic-size: auto 75px;
}
.item:hover:not(:disabled) { border-color: var(--rule) }
.item:focus-visible, .detail:focus-visible, .list:focus-visible, .table-wrap:focus-visible { outline-offset: -3px }
.item[aria-current="true"], .item[aria-current="true"]:hover:not(:disabled) { background: var(--hover); box-shadow: inset 3px 0 var(--fg) }
.item[aria-current="true"] .path { font-weight: 600 }
.item > :nth-child(even) { text-align: right }
.item small, .item time, .summary { font-size: 12.5px; font-weight: 400; color: var(--muted) }
.item time { align-self: center }
.path { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; font-weight: 500; letter-spacing: -.015em }
.summary, .status { display: inline-flex; align-items: center; gap: 6px; flex-wrap: wrap }
.summary svg { width: 14px; height: 14px }
.summary > span + span:before, .meta > span + span:before { content: "·"; padding-right: 7px; color: var(--muted) }
.status { color: var(--text); font-weight: 500 }
.detail { padding: 24px var(--gap); scroll-margin-top: 12px }
.detail h2 { font-size: 21px; letter-spacing: -.03em }
.detail .meta { margin-top: 6px; row-gap: 2px }
.detail .section { margin-top: 24px }
.detail .preview { margin-top: 10px }
.preview {
  background: var(--surface); border: 1px solid var(--rule); border-radius: var(--radius);
  padding: 18px 20px; font: inherit; font-size: 15px; line-height: 1.9; white-space: pre-wrap;
  overflow-wrap: anywhere; color: var(--text); letter-spacing: -.006em;
}
.tok {
  color: var(--tone, var(--token)); font-size: .92em; font-weight: 560; letter-spacing: 0;
  padding: 2px 4px; background: color-mix(in srgb, currentColor 9%, transparent);
  border-radius: 3px; -webkit-box-decoration-break: clone; box-decoration-break: clone;
}
.breakdown { display: grid; grid-template-columns: repeat(2, minmax(0,1fr)); gap: 11px 32px; margin-top: 16px }
.breakdown > div { display: grid; grid-template-columns: minmax(76px,1fr) 1.15fr minmax(22px,auto); align-items: center; gap: 10px }
.breakdown dt { color: var(--text); font-weight: 450 }
.breakdown dd { font-size: 13px; font-weight: 550; text-align: right }
.track { height: 4px; background: var(--selected); border-radius: 1px }
.track i { display: block; height: 100%; background: var(--muted); border-radius: inherit }
.restore { display: flex; gap: 8px; align-items: center; border-top: 1px solid var(--rule); padding-top: 16px; margin-top: 22px; font-size: 13px }
.restore svg { align-self: flex-start; margin-top: 2px }
.notice, .warn-box, .approvals, .receipt-box { padding: 18px 22px; margin-bottom: 18px; border: 1px solid var(--edge); border-radius: var(--radius) }
.notice, .warn-box { background: var(--surface); margin: 14px 0; font-size: 14px }
.warn-box ul { padding-left: 20px }
.is-err, .approval-err, .err, .err strong, .stats .is-err, button.danger-confirm { color: var(--error) }
.approval-row, .receipt-checks li { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; padding: 12px 0; border-bottom: 1px solid var(--rule) }
.approval-row:last-child { border: 0; padding-bottom: 0 }
.receipt-checks { list-style: none; padding: 0; margin: 12px 0; font-size: 13px }
.receipt-checks li { justify-content: flex-start; align-items: baseline }
.receipt-checks small { min-width: 60px }
#receipt-root .preview { margin-top: 12px }
.empty { padding: clamp(30px, 6vh, 68px) 18px; text-align: center; border: 1px solid var(--rule); border-radius: var(--radius) }
.empty > svg { width: 36px; height: 36px; color: var(--muted); margin-bottom: 14px; stroke-width: 1.4 }
.empty h2 { font-size: 22px }
.empty p:not(.preview), .panel p:not(.err), dialog p { color: var(--muted); margin-top: 5px }
.empty button { margin-top: 18px }
.empty .preview { max-width: 530px; margin: 22px auto 0; text-align: left; line-height: 1.65 }
.panel { padding: 8px 0 }
#vault-locked { margin-top: 20px }
#receipt-root summary { cursor: pointer; margin-top: 16px; font-size: 13px }
#vault-root { margin-top: 12px }
.panel .breakdown { max-width: 760px; grid-template-columns: 1fr; gap: 20px; margin-top: 25px }
.panel .breakdown > div { grid-template-columns: 150px 1fr 50px }
.table-wrap { margin-top: 24px }
#vault-root td, #c413-root td { overflow-wrap: anywhere }
table { width: 100%; border-collapse: collapse; font-size: 14px; text-align: left }
th, td { padding: 13px 10px; border-bottom: 1px solid var(--rule); vertical-align: top }
th { font-weight: 500; font-size: 13px; color: var(--muted); background: var(--surface) }
td { max-width: 300px }
tr { content-visibility: auto; contain-intrinsic-size: auto 48px }
#c413-root td:nth-child(2) { white-space: nowrap }
dialog { background: var(--bg); color: var(--fg); border: 1px solid var(--edge); border-radius: var(--radius); padding: 24px; width: min(92vw, 585px); overscroll-behavior: contain }
dialog::backdrop { background: rgb(0 0 0 / .34) }
dialog dl { margin: 20px 0 }
dialog dl > div { display: grid; grid-template-columns: 32% minmax(0,1fr); padding: 9px 0; border-bottom: 1px solid var(--rule) }
dialog pre { font: 12px/1.7 ui-monospace, monospace; background: var(--surface); padding: 12px; border-radius: var(--radius); white-space: pre-wrap }
dialog .actions { margin-top: 24px; justify-content: end }
dialog summary { margin: 10px 0; font-weight: 500 }
@media (min-width: 801px) { .mobile { display: none } }
@media (max-width: 1000px) {
  .wrap { width: 94% }
  .stats > div { padding: 0 18px }
  .breakdown { grid-template-columns: 1fr }
  .detail { padding: 20px }
  .tabs { gap: 20px }
}
@media (max-width: 800px) {
  .wrap { width: calc(100% - 32px) }
  .stats { padding: 24px 0 20px; grid-template-columns: 1fr 1fr 1.23fr 1fr }
  .stats > .activity { display: none }
  .stats > div:nth-child(4) { padding-right: 0 }
  .stats dd { font-size: 26px }
  #model, #synced { display: none }
  .detail .meta { gap: 5px 12px }
  .detail .meta > span + span:before { content: none }
  header .wrap { min-height: 64px }
  #feed { display: flex; flex-direction: column; height: auto }
  .sidebar { border: 0 }
  .list { max-height: 58vh }
  .detail { order: -1; overflow: visible; border-bottom: 1px solid var(--edge); padding: 18px }
  .detail .section { margin-top: 18px }
  .detail h2 { font-size: 18px }
  .preview { padding: 14px; font-size: 15px; line-height: 1.8 }
  .mobile { margin-bottom: 10px }
  .item { padding: 14px 16px }
  input, select { font-size: 16px; min-height: 44px }
  .filter { width: 125px }
  .views { margin-bottom: 16px }
  .tabs { width: 100%; justify-content: space-between }
}
@media (max-width: 590px) {
  h1 { font-size: 17px }
  .page-name, .tab svg, .conn-status:not(.is-err) svg, #restore-ratio { display: none }
  header .actions { gap: 4px }
  .conn-status { margin-right: 5px; font-size: 12px; max-width: 112px; flex-wrap: wrap }
  header .actions { justify-content: flex-end }
  #selftest-btn { padding: 8px 10px }
  .stats { padding: 20px 0 12px; grid-template-columns: auto auto auto auto; justify-content: space-between }
  .stats > div { padding: 0; border: 0 }
  .stats dd { font-size: clamp(18px, 5.9vw, 23px); margin-top: 5px }
  .stats dt { font-size: 12px }
  .stats dt svg { display: none }
  .tab { gap: 4px; font-size: 13px }
  .tabs { gap: 8px }
  .panel .breakdown > div { grid-template-columns: 110px 1fr 28px }
  .detail { padding: 15px }
  .table-wrap { margin-top: 12px }
  table, tbody, tr, td { display: block }
  thead { position: absolute; clip-path: inset(50%); width: 1px; height: 1px; overflow: hidden }
  tr { padding: 14px 0; border-top: 1px solid var(--rule) }
  td { display: grid; grid-template-columns: 37% minmax(0,1fr); padding: 4px 0; max-width: none; border: 0 }
  td::before { content: attr(data-title); color: var(--muted); font-size: 13px }
  #c413-root td:nth-child(2) { white-space: normal }
  .notice,.warn-box,.approvals,.receipt-box { padding: 14px }
}
@media (max-width: 365px) {
  .logo, .tab small, #selftest-btn svg { display: none }
  .stats dt { font-size: 11px }
  .tools { padding: 12px 8px }
}
@media (pointer: coarse) {
  button, button.square, select, input { min-height: 44px }
  button.square { width: 44px }
}
@media (prefers-reduced-motion: no-preference) {
  button:not(.tab) { transition: background-color .12s, color .12s, border-color .12s }
  dialog[open] { animation: enter .13s ease-out }
  @keyframes enter { from { opacity: 0; transform: translateY(3px) } }
}
`
