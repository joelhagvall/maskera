// Build-time HTML -> Markdown for the page's text/markdown representation
// (see scripts/prerender.mjs and middleware.ts). The prerendered React
// markup is pruned of everything that only makes sense with a pointer or a
// script (toolbars, toggles, the live demo's editor and result cards) and the
// rest is converted with turndown + GFM tables, so headings, paragraphs,
// lists, links, code blocks and tables survive and copy stays identical to
// the HTML page because it IS the HTML page.

import { createHash } from "node:crypto"
import { JSDOM } from "jsdom"
import TurndownService from "turndown"
import { gfm } from "turndown-plugin-gfm"

/** Elements that are chrome or interactive on every page. */
const DROP_EVERYWHERE = [
  "script",
  "style",
  "noscript",
  "template",
  "svg",
  "button",
  "textarea",
  "input",
  "select",
  "form",
  "[hidden]",
  '[aria-hidden="true" i]',
  ".skip-link",
  ".head-row",
  // Breadcrumb (home / page): the document title already names the page.
  ".crumbs",
  ".backdrop",
  // In-page table of contents: the headings carry the structure in Markdown.
  ".toc-rail",
  // Mock product windows on the products page (thread list, composer, fictional
  // test data): the prose around each one already says what the product does.
  ".product-scene",
]

/**
 * Copies that CSS swaps, so only one is ever displayed. Dropped before the
 * separators between adjacent links are added, so no "· ·" is left behind.
 */
const CSS_SWAPPED_COPIES = [
  // One install button per browser; Markdown keeps the default (Chrome) one.
  '.hero-cta-primary[data-for]:not([data-for="chrome"])',
  // The light and dark architecture diagram and its link; keep the light one.
  ".layers-fig .layers-dark",
]

/** Page-specific interactive regions (selectors per pathname prefix). */
const DROP_BY_PAGE = {
  // The live demo: scenario tabs, model status, the editor/output cards and
  // the simulated reply. The hero copy, the test-data note, the restore
  // explanation and the footer remain.
  demo: [".controls", ".try-steps", ".flow", "#restore-map", ".card-links", ".hero-browsers"],
}

function service() {
  const turndown = new TurndownService({
    headingStyle: "atx",
    codeBlockStyle: "fenced",
    bulletListMarker: "-",
    emDelimiter: "_",
    hr: "---",
  })
  turndown.use(gfm)
  // <mark> is a highlight in the demo; in Markdown the text stands on its own.
  turndown.addRule("mark", {
    filter: "mark",
    replacement: (content) => content,
  })
  // Redacted placeholder spans (<span class="token">[NAMN_1]</span>) should
  // render as inline code rather than Turndown-escaped `\[NAMN\_1\]`.
  turndown.addRule("piiToken", {
    filter: (node) =>
      node.nodeName === "SPAN" &&
      typeof node.getAttribute === "function" &&
      (node.getAttribute("class") ?? "").split(/\s+/).includes("token"),
    replacement: (_content, node) => {
      const raw = (node.textContent ?? "").trim()
      return raw ? `\`${raw}\`` : ""
    },
  })
  // turndown's default list item is "-   text" (three spaces); "- text" is
  // what people and agents expect.
  turndown.addRule("listItem", {
    filter: "li",
    replacement: (content, node, options) => {
      const body = content.replace(/^\n+/, "").replace(/\n+$/, "\n").replace(/\n/gm, "\n  ")
      let prefix = `${options.bulletListMarker} `
      const parent = node.parentNode
      if (parent && parent.nodeName === "OL") {
        const start = parent.getAttribute("start")
        const index = Array.prototype.indexOf.call(parent.children, node)
        prefix = `${start ? Number(start) + index : index + 1}. `
      }
      return prefix + body + (node.nextSibling && !/\n$/.test(body) ? "\n" : "")
    },
  })
  // Keep anchors with only a fragment href relative to the page: turndown
  // would otherwise emit "[text](#id)", which is what we want, so nothing to
  // do, but protocol-less in-site links are made absolute below.
  return turndown
}

function normalizeForMarkdown(document) {
  // Code blocks render each line as a block-styled <span class="code-line">
  // with no literal newline between siblings. Join them explicitly so agents
  // fetching .md get runnable multi-line commands instead of one smashed line.
  for (const code of document.querySelectorAll("pre code")) {
    const lines = code.querySelectorAll(":scope > .code-line")
    if (lines.length > 0) {
      code.textContent = [...lines].map((line) => line.textContent ?? "").join("\n")
    }
  }

  // Keep visible inline separators (" · ") that are aria-hidden for screen
  // readers, otherwise adjacent links glue together into "[A](...)[B](...)".
  for (const sep of document.querySelectorAll('span[aria-hidden="true"]')) {
    if ((sep.textContent ?? "").includes("·")) {
      sep.replaceWith(document.createTextNode(" · "))
    }
  }

  // CSS displays these spans as stacked lines or flex children without DOM
  // whitespace; insert explicit separators so Markdown never glues words
  // together ("FreeSEK 0", "Maskera v24Svensk modell", "AI:n serPatienten").
  for (const price of document.querySelectorAll(".plan-price")) {
    const text = (price.textContent ?? "").trim()
    if (text) price.replaceWith(document.createTextNode(` (${text})`))
  }
  for (const desc of document.querySelectorAll(".model-description")) {
    const text = (desc.textContent ?? "").trim()
    if (text) desc.replaceWith(document.createTextNode(` - ${text}`))
  }
  for (const label of document.querySelectorAll(".context-masked-label")) {
    const text = (label.textContent ?? "").trim()
    if (text) {
      const strong = document.createElement("strong")
      strong.textContent = `${text}:`
      label.replaceWith(strong, document.createTextNode(" "))
    }
  }

  // Ensure a space between adjacent sibling links or label+code pairs that
  // rely on flex gap in CSS.
  for (const pair of document.querySelectorAll(".agent-skill-label + .agent-skill-cmd")) {
    pair.before(document.createTextNode(" "))
  }
  for (const link of document.querySelectorAll("a + a")) {
    const prev = link.previousSibling
    const directlyAfterLink =
      prev?.nodeName === "A" ||
      (prev?.nodeType === 3 &&
        (prev.textContent ?? "").trim() === "" &&
        prev.previousSibling?.nodeName === "A")
    if (directlyAfterLink) {
      link.before(document.createTextNode(" · "))
    }
  }
}

function absolutize(document, origin) {
  for (const a of document.querySelectorAll("a[href]")) {
    const href = a.getAttribute("href") ?? ""
    if (href.startsWith("/") && !href.startsWith("//")) {
      a.setAttribute("href", new URL(href, origin).href)
    }
  }
  for (const img of document.querySelectorAll("img[src]")) {
    const src = img.getAttribute("src") ?? ""
    if (src.startsWith("/") && !src.startsWith("//")) {
      img.setAttribute("src", new URL(src, origin).href)
    }
  }
}

const DOM = new JSDOM("<!doctype html><html><body></body></html>")
const TURNDOWN = service()

/**
 * @param {string} html        rendered App markup for one route
 * @param {object} info
 * @param {string} info.view   route view name (drops per DROP_BY_PAGE)
 * @param {string} info.url    canonical URL of the HTML page
 * @param {string} info.lang   "sv" | "en"
 * @param {string} info.alternateUrl   the other locale's URL
 * @param {string} info.alternateLang  the other locale
 * @param {string} info.markdownUrl    absolute URL of this Markdown file
 * @param {string} info.description    meta description
 * @param {object} [options]
 * @param {boolean} [options.stripFooter]  omit <footer> when stitching llms-full.txt
 * @returns {string} Markdown document
 */
export function htmlToMarkdown(html, info, options = {}) {
  const document = DOM.window.document.implementation.createHTMLDocument("")
  document.body.innerHTML = html
  for (const node of document.querySelectorAll(CSS_SWAPPED_COPIES.join(","))) node.remove()
  normalizeForMarkdown(document)
  const selectors = [
    ...DROP_EVERYWHERE,
    ...(DROP_BY_PAGE[info.view] ?? []),
    ...(options.stripFooter ? ["footer"] : []),
  ]
  for (const node of document.querySelectorAll(selectors.join(","))) node.remove()
  absolutize(document, new URL(info.url).origin)

  const body = TURNDOWN.turndown(document.body)
    .replace(/\\\[([A-ZÅÄÖ]+(?:\\_[A-ZÅÄÖ]+)*\\_\d+)\\\]/g, (_m, inner) => {
      return `\`[${inner.replaceAll("\\_", "_")}]\``
    })
    .replace(/\n{3,}/g, "\n\n")
    .trim()

  const preamble = [
    `> ${info.description}`,
    `>`,
    `> Canonical: ${info.url} (${info.lang}) · ${info.alternateLang}: ${info.alternateUrl} · Markdown: ${info.markdownUrl} · Overview for agents: ${new URL("/llms.txt", info.url).href}`,
  ].join("\n")

  // The H1 comes first in the body; slot the preamble right after it so a
  // reader (or an agent truncating early) sees title, summary, then content.
  const firstBreak = body.indexOf("\n\n")
  if (body.startsWith("# ") && firstBreak > 0) {
    return `${body.slice(0, firstBreak)}\n\n${preamble}\n\n${body.slice(firstBreak + 2)}\n`
  }
  return `${preamble}\n\n${body}\n`
}

/**
 * Stitches the curated overview (llms.txt) and every canonical page's
 * footer-free Markdown into a single fetchable corpus (llms-full.txt).
 *
 * @param {string} intro
 * @param {{ url: string, markdown: string }[]} pages
 * @returns {string}
 */
export function buildLlmsFullDocument(intro, pages) {
  const sections = pages.map((page) => `---\n\n${page.markdown.trim()}`)
  return `${intro.trim()}\n\n${sections.join("\n\n")}\n`
}

/**
 * Builds the Agent Skills Discovery RFC v0.2.0 index from skills/maskera/SKILL.md
 * with an exact SHA-256 digest so the published index cannot drift from the skill.
 *
 * @param {string} skillSource
 * @param {string} origin
 */
export function buildAgentSkillsIndex(skillSource, origin = "https://maskera.dev") {
  const frontmatter = skillSource.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1] ?? ""
  const name = frontmatter.match(/^name:\s*(.+)$/m)?.[1]?.trim()
  const description = frontmatter.match(/^description:\s*(.+)$/m)?.[1]?.trim()
  if (!name || !description) {
    throw new Error("skills/maskera/SKILL.md is missing frontmatter name or description")
  }
  const digest = createHash("sha256").update(skillSource, "utf8").digest("hex")
  return {
    $schema: "https://schemas.agentskills.io/discovery/0.2.0/schema.json",
    skills: [
      {
        name,
        type: "skill-md",
        description,
        url: `${origin}/.well-known/agent-skills/${name}/SKILL.md`,
        digest: `sha256:${digest}`,
      },
    ],
  }
}
