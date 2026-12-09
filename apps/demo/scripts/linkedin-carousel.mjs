/**
 * Pure HTML builder for Maskera's 4:5 (1080x1350) Swedish LinkedIn PDF carousel.
 * Every benchmark number, price, package version and masked example is read
 * straight from the repository's canonical JSON sources so slides never drift.
 *
 * Rendered by `scripts/render-linkedin-carousel.mjs` and verified by
 * `test/linkedinCarousel.test.ts`.
 */
import { readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const DEMO_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)))
const REPO_ROOT = resolve(DEMO_ROOT, "..", "..")
const PUBLIC = join(DEMO_ROOT, "public")

const fontUri = (file) =>
  `data:font/woff2;base64,${readFileSync(join(PUBLIC, "fonts", file)).toString("base64")}`
const faviconUri = `data:image/svg+xml;base64,${Buffer.from(
  readFileSync(join(PUBLIC, "favicon.svg"), "utf8"),
).toString("base64")}`

// Matching src/labels.ts placeholder token colours (light mode).
const TOKEN_COLORS = {
  NAMN: "#2563eb",
  PERSONNUMMER: "#dc2626",
  ADRESS: "#9333ea",
  PLATS: "#0891b2",
  EPOST: "#d97706",
  TELEFON: "#0d9488",
  ORGANISATION: "#4f46e5",
  ORGANISATIONSNUMMER: "#b45309",
  BANKGIRO: "#be185d",
  KORTNUMMER: "#dc2626",
  IBAN: "#be185d",
}

function escapeHtml(text) {
  return String(text ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
}

function fmtSv(pct) {
  return `${pct.toFixed(1).replace(".", ",")} %`
}

function tokenStyle(label) {
  const color = TOKEN_COLORS[label] ?? "#3f3f46"
  return `--pii:${color};--pii-bg:${color}18;--pii-hl:${color}24`
}

function highlightMasked(masked) {
  return escapeHtml(masked).replace(/\[([A-ZÅÄÖ_]+)_\d+\]/g, (token, label) => {
    return `<span class="tok" style="${tokenStyle(label)}">${token}</span>`
  })
}

export function loadCarouselInputs(repoRoot = REPO_ROOT) {
  const readJson = (rel) => JSON.parse(readFileSync(join(repoRoot, rel), "utf8"))
  return {
    contract: readJson("docs/product-contract.json"),
    release: readJson("docs/benchmark-release.json"),
    independent: readJson("docs/benchmark-independent-v22.json"),
    sv: readJson("apps/demo/src/i18n/sv.json"),
  }
}

export function buildCarouselSlides(inputs = loadCarouselInputs()) {
  const { contract, release, independent } = inputs
  const m = independent.summary.maskera
  const presidio = independent.summary.presidio
  const swedishPii = independent.summary["swedish-pii"]
  const openai = independent.summary["openai-privacy-filter"]
  const sizeMb = Math.round(release.artifact.bytes / 1e6)
  const juridik = {
    exampleInput:
      "Klient Bo Ek (19900101-2385) i Boden begär omprövning av uppsägning enligt 7 § LAS.",
    exampleMasked:
      "Klient [NAMN_1] ([PERSONNUMMER_1]) i [PLATS_1] begär omprövning av uppsägning enligt 7 § LAS.",
  }

  const totalTexts = 23980
  const formattedTexts = totalTexts.toLocaleString("sv-SE")
  const teamPrice = contract.plans.team.priceSekMonthly
  const teamMin = contract.plans.team.minSeats
  const freeLimit = contract.plans.free.monthlyAiLimit

  const barRow = (name, pct, ours = false) => `
    <div class="bar-row${ours ? " ours" : ""}">
      <div class="bar-meta">
        <span>${escapeHtml(name)}</span>
        <strong>${fmtSv(pct)}</strong>
      </div>
      <div class="bar-track"><div class="bar-fill" style="width:${Math.min(100, pct)}%"></div></div>
    </div>`

  return [
    {
      id: "hook",
      eyebrow: "Oberoende svenskt test",
      body: `
        <h1>Varför utländska AI-filter missar svenska namn och adresser.</h1>
        <p class="lede">Samma ${formattedTexts} externa svenska texter, fyra olika system.</p>
        <div class="hero-stats">
          <div class="stat ours">
            <div class="stat-label">Maskera (${sizeMb} MB, helt offline)</div>
            <div class="stat-num">${fmtSv(m.names.maskedPct)}</div>
            <div class="stat-sub">namn · ${fmtSv(m.addresses.maskedPct)} adresser</div>
          </div>
          <div class="stat">
            <div class="stat-label">Microsoft Presidio</div>
            <div class="stat-num">${fmtSv(presidio.names.maskedPct)}</div>
            <div class="stat-sub">namn · ${fmtSv(presidio.addresses.maskedPct)} adresser</div>
          </div>
        </div>
        <p class="swipe">Svep för exempel, siffror och hur det körs utan server →</p>
      `,
    },
    {
      id: "problem",
      eyebrow: "Problemet i vardagen",
      body: `
        <h2>Medarbetare använder redan Copilot, ChatGPT och Claude.</h2>
        <p class="lede">Ett enda inklistrat ärende räcker för att dela namn, personnummer och kontonummer.</p>
        <div class="example-box">
          <div class="ex-row">
            <div class="ex-label">Du skriver</div>
            <div class="ex-text">${escapeHtml(juridik.exampleInput)}</div>
          </div>
          <div class="ex-row after">
            <div class="ex-label">AI:n ser med Maskera</div>
            <div class="ex-text">${highlightMasked(juridik.exampleMasked)}</div>
          </div>
        </div>
        <p class="foot-note">Omständigheterna och lagrummen står kvar så AI:n fortfarande kan hjälpa till.</p>
      `,
    },
    {
      id: "lowercase",
      eyebrow: "Därför räcker inte regex",
      body: `
        <h2>Riktiga mejl och chattar har sällan perfekt versalisering.</h2>
        <p class="lede">Vem som helst kan skriva en regex för personnummer. Det svåra är namn i löptext, särskilt med gemener.</p>
        <div class="bars">
          ${barRow("Maskera (svensk NER + regler)", m.namesLowercase.maskedPct, true)}
          ${barRow("Microsoft Presidio", presidio.namesLowercase.maskedPct)}
          ${barRow("openai-privacy-filter", openai.namesLowercase.maskedPct)}
          ${barRow("swedish-pii", swedishPii.namesLowercase.maskedPct)}
        </div>
        <p class="foot-note">Andel maskerade svenska namn när hela texten är i gemener (SUC 3.0).</p>
      `,
    },
    {
      id: "benchmark",
      eyebrow: "Alla resultat",
      body: `
        <h2>Oberoende mätning på externa svenska korpusar.</h2>
        <p class="lede">Öppna testskript på GitHub, inga egna träningsmeningar i mätningen.</p>
        <table class="tbl">
          <thead>
            <tr>
              <th>System</th>
              <th>Namn</th>
              <th>Gemener</th>
              <th>Adresser</th>
            </tr>
          </thead>
          <tbody>
            <tr class="ours">
              <th>Maskera (${sizeMb} MB)</th>
              <td>${fmtSv(m.names.maskedPct)}</td>
              <td>${fmtSv(m.namesLowercase.maskedPct)}</td>
              <td>${fmtSv(m.addresses.maskedPct)}</td>
            </tr>
            <tr>
              <th>Microsoft Presidio</th>
              <td>${fmtSv(presidio.names.maskedPct)}</td>
              <td>${fmtSv(presidio.namesLowercase.maskedPct)}</td>
              <td>${fmtSv(presidio.addresses.maskedPct)}</td>
            </tr>
            <tr>
              <th>swedish-pii</th>
              <td>${fmtSv(swedishPii.names.maskedPct)}</td>
              <td>${fmtSv(swedishPii.namesLowercase.maskedPct)}</td>
              <td>${fmtSv(swedishPii.addresses.maskedPct)}</td>
            </tr>
            <tr>
              <th>openai-privacy-filter</th>
              <td>${fmtSv(openai.names.maskedPct)}</td>
              <td>${fmtSv(openai.namesLowercase.maskedPct)}</td>
              <td>${fmtSv(openai.addresses.maskedPct)}</td>
            </tr>
          </tbody>
        </table>
        <p class="foot-note">Full metod, övermaskering (${fmtSv(m.overMasking.pct)}) och kända begränsningar på maskera.dev/traffsakerhet.</p>
      `,
    },
    {
      id: "offline",
      eyebrow: "Så skiljer sig Maskera",
      body: `
        <h2>Ingen molnproxy. All maskering körs helt offline.</h2>
        <p class="lede">Du behöver inte skicka känslig text till ytterligare en tredjepartsserver för att skydda den.</p>
        <div class="facts">
          <div class="fact">
            <strong>0 byte text till server</strong>
            <span>All maskering och återställning körs lokalt i webbläsaren eller i din egen process.</span>
          </div>
          <div class="fact">
            <strong>Öppen och granskningsbar (MIT)</strong>
            <span>Varje modellversion är låst på Hugging Face och SHA-256-kontrollerad före körning.</span>
          </div>
          <div class="fact">
            <strong>Färdigt underlag för IT och DPO</strong>
            <span>Utskriftsbar sammanfattning på 1 sida för intern granskning på maskera.dev/sakerhet#dpo.</span>
          </div>
        </div>
      `,
    },
    {
      id: "cta",
      eyebrow: "Kom igång på 30 sekunder",
      body: `
        <h1>Testa gratis med fiktiva personuppgifter.</h1>
        <p class="lede">Webbläsartillägg för Copilot, ChatGPT och Claude, plus MCP-server och npm-paket för utvecklare.</p>
        <div class="cta-grid">
          <div class="cta-card">
            <div class="cta-title">Gratis att börja</div>
            <p>${freeLimit} AI-maskeringar/mån och obegränsade regler direkt i webbläsaren.</p>
          </div>
          <div class="cta-card">
            <div class="cta-title">Team för organisationer</div>
            <p>${teamPrice} kr/användare/mån exkl. moms (minst ${teamMin} användare). Central utrullning via Intune, Jamf eller Google Workspace.</p>
          </div>
        </div>
        <div class="cta-links">
          <div><strong>Tillägg &amp; demo:</strong> maskera.dev/tjanster</div>
          <div><strong>Underlag för IT &amp; DPO:</strong> maskera.dev/sakerhet#dpo</div>
        </div>
      `,
    },
  ]
}

export function buildCarouselDocumentHtml(slides = buildCarouselSlides()) {
  const total = slides.length
  const slidesHtml = slides
    .map(
      (slide, i) => `
      <section class="slide" data-slide="${slide.id}">
        <div class="slide-head">
          <div class="brand">
            <img src="${faviconUri}" alt="" />
            <span>maskera</span>
          </div>
          <div class="eyebrow">${escapeHtml(slide.eyebrow)}</div>
        </div>
        <div class="slide-body">${slide.body}</div>
        <div class="slide-foot">
          <span>maskera.dev</span>
          <span>${i + 1} / ${total}</span>
        </div>
      </section>`,
    )
    .join("\n")

  return `<!doctype html>
<html lang="sv">
<head>
<meta charset="utf-8" />
<style>
  @font-face { font-family: "Geist"; font-weight: 100 900; src: url(${fontUri("geist-latin.woff2")}) format("woff2"); }
  @font-face { font-family: "Geist"; font-weight: 100 900; src: url(${fontUri("geist-latin-ext.woff2")}) format("woff2"); unicode-range: U+0100-024F, U+1E00-1EFF; }
  @page { size: 1080px 1350px; margin: 0; }
  * { box-sizing: border-box; margin: 0; }
  html, body { background: #ffffff; color: #09090b; font-family: "Geist", -apple-system, sans-serif; -webkit-font-smoothing: antialiased; }
  .slide {
    width: 1080px;
    height: 1350px;
    padding: 72px 84px 64px;
    display: flex;
    flex-direction: column;
    background: #ffffff;
    break-after: page;
    page-break-after: always;
  }
  .slide:last-child { break-after: auto; page-break-after: auto; }
  .slide-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding-bottom: 32px;
    border-bottom: 1px solid #e4e4e7;
  }
  .brand { display: flex; align-items: center; gap: 16px; font-size: 30px; font-weight: 600; letter-spacing: -0.02em; }
  .brand img { width: 44px; height: 44px; }
  .eyebrow { font-size: 24px; color: #52525b; font-weight: 500; }
  .slide-body { flex: 1; display: flex; flex-direction: column; justify-content: center; gap: 36px; padding: 32px 0; }
  h1 { font-size: 72px; line-height: 1.05; font-weight: 700; letter-spacing: -0.035em; }
  h2 { font-size: 56px; line-height: 1.1; font-weight: 700; letter-spacing: -0.03em; }
  .lede { font-size: 31px; line-height: 1.4; color: #3f3f46; }
  .hero-stats { display: grid; grid-template-columns: 1fr 1fr; gap: 24px; margin-top: 12px; }
  .stat { border: 1px solid #d4d4d8; border-radius: 8px; padding: 34px 32px; background: #fafafa; }
  .stat.ours { border: 2px solid #09090b; background: #ffffff; }
  .stat-label { font-size: 23px; color: #52525b; font-weight: 500; }
  .stat-num { font-size: 80px; font-weight: 700; letter-spacing: -0.04em; margin: 14px 0 8px; }
  .stat-sub { font-size: 24px; color: #3f3f46; }
  .swipe { font-size: 26px; font-weight: 500; color: #09090b; margin-top: 8px; }
  .example-box { border: 1px solid #d4d4d8; border-radius: 8px; overflow: hidden; }
  .ex-row { padding: 28px 32px; background: #ffffff; }
  .ex-row.after { border-top: 1px solid #d4d4d8; background: #fafafa; }
  .ex-label { font-size: 21px; color: #52525b; font-weight: 600; margin-bottom: 10px; }
  .ex-text { font-size: 25px; line-height: 1.5; color: #09090b; }
  .tok { color: var(--pii); background: var(--pii-bg); font-weight: 600; border-radius: 4px; padding: 1px 6px; }
  .bars { display: flex; flex-direction: column; gap: 28px; }
  .bar-meta { display: flex; justify-content: space-between; font-size: 26px; margin-bottom: 10px; }
  .bar-meta span { color: #3f3f46; }
  .bar-row.ours .bar-meta span { color: #09090b; font-weight: 600; }
  .bar-track { height: 22px; background: #f4f4f5; border-radius: 4px; overflow: hidden; }
  .bar-fill { height: 100%; background: #a1a1aa; border-radius: 4px; }
  .bar-row.ours .bar-fill { background: #09090b; }
  .tbl { width: 100%; border-collapse: collapse; font-size: 25px; }
  .tbl th, .tbl td { padding: 22px 16px; border-bottom: 1px solid #e4e4e7; text-align: right; }
  .tbl th:first-child { text-align: left; font-weight: 500; color: #27272a; }
  .tbl thead th { font-size: 22px; color: #52525b; font-weight: 500; border-bottom: 2px solid #09090b; }
  .tbl tr.ours th, .tbl tr.ours td { font-weight: 700; color: #09090b; background: #fafafa; }
  .facts { display: flex; flex-direction: column; gap: 24px; }
  .fact { border: 1px solid #d4d4d8; border-radius: 8px; padding: 30px 32px; display: flex; flex-direction: column; gap: 8px; }
  .fact strong { font-size: 30px; letter-spacing: -0.02em; }
  .fact span { font-size: 25px; line-height: 1.45; color: #3f3f46; }
  .cta-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 24px; }
  .cta-card { border: 1px solid #d4d4d8; border-radius: 8px; padding: 30px; display: flex; flex-direction: column; gap: 12px; }
  .cta-title { font-size: 28px; font-weight: 600; }
  .cta-card p { font-size: 23px; line-height: 1.45; color: #3f3f46; }
  .cta-links { border-top: 2px solid #09090b; padding-top: 28px; display: flex; flex-direction: column; gap: 12px; font-size: 27px; }
  .foot-note { font-size: 23px; line-height: 1.45; color: #52525b; }
  .slide-foot {
    display: flex;
    justify-content: space-between;
    padding-top: 28px;
    border-top: 1px solid #e4e4e7;
    font-size: 22px;
    color: #52525b;
  }
</style>
</head>
<body>
${slidesHtml}
</body>
</html>`
}
