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
  for (const store of document.querySelectorAll(".ext-browser-store")) {
    const text = (store.textContent ?? "").trim()
    if (text) store.replaceWith(document.createTextNode(`(${text})`))
  }
  for (const soon of document.querySelectorAll(".ext-soon")) {
    const text = (soon.textContent ?? "").trim()
    if (text) soon.replaceWith(document.createTextNode(`· ${text}`))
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
function formatMarkdownFromBody(bodyEl, info) {
  const body = TURNDOWN.turndown(bodyEl)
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

function prepareMarkdownDocument(html, info) {
  const document = DOM.window.document.implementation.createHTMLDocument("")
  document.body.innerHTML = html
  for (const node of document.querySelectorAll(CSS_SWAPPED_COPIES.join(","))) node.remove()
  normalizeForMarkdown(document)
  const selectors = [...DROP_EVERYWHERE, ...(DROP_BY_PAGE[info.view] ?? [])]
  for (const node of document.querySelectorAll(selectors.join(","))) node.remove()
  absolutize(document, new URL(info.url).origin)
  return document
}

export function htmlToMarkdown(html, info, options = {}) {
  const document = prepareMarkdownDocument(html, info)
  if (options.stripFooter) {
    for (const node of document.querySelectorAll("footer")) node.remove()
  }
  return formatMarkdownFromBody(document.body, info)
}

/**
 * Parses and normalizes the HTML once and produces both the full page Markdown
 * and the footer-stripped variant for llms-full.txt in a single JSDOM pass.
 */
export function htmlToMarkdownPair(html, info) {
  const document = prepareMarkdownDocument(html, info)
  const full = formatMarkdownFromBody(document.body, info)
  const footers = document.querySelectorAll("footer")
  if (footers.length === 0) return { full, withoutFooter: full }
  for (const node of footers) node.remove()
  const withoutFooter = formatMarkdownFromBody(document.body, info)
  return { full, withoutFooter }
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
 * Builds the Swedish executive header for llms-full-sv.txt directly from the
 * canonical JSON contracts so no version, benchmark metric or price can drift
 * or render as undefined/NaN.
 */
export function buildLlmsFullSvHeader(productContract, benchmarkRelease, independentBench) {
  const svPct = (n) => `${n.toFixed(1).replace(".", ",")} %`
  const ownBench = independentBench.summary.maskera
  const presidioBench = independentBench.summary["presidio-c-kb-bert-hbg"]
  const swedishPiiBench = independentBench.summary["swedish-pii"]
  const openaiBench = independentBench.summary["openai-privacy-filter"]
  const modelSizeMb = Math.round(benchmarkRelease.artifact.bytes / 1e6)
  const header = [
    "# Maskera (maskera.dev) - komplett svensk dokumentation",
    "",
    "> Svenskt, lokalt skyddslager för personuppgifter framför alla AI-modeller. Namn, personnummer, adresser, telefonnummer, e-post och kontonummer maskeras på din egen enhet (webbläsartillägg för Firefox samt Chrome och Edge via ZIP, lokal LLM-proxy/MCP via `@maskera/mcp` eller npm-SDK i webbläsare/Node.js) innan text lämnar enheten. Ingen text skickas till Maskera, inget PUB-avtal krävs med Hägvall Labs AB för maskerad text.",
    "",
    "Snabbfakta:",
    `- Paket (MIT): \`@maskera/mcp\` v${productContract.packages.mcp}, \`maskera\` v${productContract.packages.maskera}, \`@maskera/core\` v${productContract.packages.core}.`,
    `- Modell: \`joelhagvall/maskera-sv-ner\` ${benchmarkRelease.release} (${modelSizeMb} MB q4 ONNX, MIT). Oberoende svensk benchmark utan SUC 3.0 (11 057 texter, ${benchmarkRelease.publishedAt}): ${svPct(ownBench.names.maskedPct)} namn (vs Presidio KB-BERT ${svPct(presidioBench.names.maskedPct)}, swedish-pii ${svPct(swedishPiiBench.names.maskedPct)}, OpenAI Privacy Filter ${svPct(openaiBench.names.maskedPct)}), ${svPct(ownBench.namesLowercase.maskedPct)} namn i gemener, ${svPct(ownBench.places.maskedPct)} platser, ${svPct(ownBench.addresses.maskedPct)} gatuadresser och postnummer, ${svPct(ownBench.overMasking.pct)} träff i entitetsfri SIC2-mening.`,
    `- Pris (webbläsartillägg): Gratis ${productContract.plans.free.priceSek} kr (obegränsade regler + ${productContract.plans.free.monthlyAiLimit} AI-maskeringar/mån), Pro ${productContract.plans.pro.priceSekMonthly} kr/mån inkl. moms (${productContract.plans.pro.trialDays} dagar gratis), Team ${productContract.plans.team.priceSekMonthly} kr/användare/mån exkl. moms (${productContract.plans.team.trialDays} dagar gratis, minst ${productContract.plans.team.minSeats} användare, delad E2EE-ordlista, MDM via Intune/Jamf/Google Workspace, årsfaktura). \`@maskera/mcp\` och SDK är gratis (MIT).`,
    "- Snabbstart för AI-agenter: `npx -y @maskera/mcp wrap -- claude` eller `npx -y @maskera/mcp install all --root . --no-raw-restore`.",
    "- Kort översikt på engelska: https://maskera.dev/llms.txt · Full engelsk dokumentation: https://maskera.dev/llms-full.txt · MCP Server Card: https://maskera.dev/.well-known/mcp/server-card.json",
  ].join("\n")
  if (/\b(?:undefined|NaN)\b/.test(header)) {
    throw new Error("llms-full-sv.txt header rendered an undefined or NaN contract value")
  }
  return header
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

/**
 * Builds the /.well-known/mcp/server-card.json discovery manifest directly from
 * packages/mcp/src/server.ts and docs/product-contract.json so the advertised
 * version, tools, annotations, prompts and resources can never drift.
 *
 * @param {string} mcpServerSource
 * @param {{ packages: { mcp: string } }} productContract
 * @param {string} [origin]
 */
export function buildMcpServerCard(
  mcpServerSource,
  productContract,
  origin = "https://maskera.dev",
) {
  const start = mcpServerSource.indexOf("const TOOLS: readonly ToolDefinition[] = [")
  const end = mcpServerSource.indexOf("\n]\n", start)
  if (start < 0 || end < 0) {
    throw new Error("packages/mcp/src/server.ts TOOLS block not found")
  }
  const toolsBlock = mcpServerSource.slice(start, end)
  const tools = [
    ...toolsBlock.matchAll(
      /\{\s*\n\s*name:\s*"(maskera_[^"]+)",\s*\n\s*description:\s*\n?\s*"([^"]+)",\s*\n\s*annotations:\s*\{([\s\S]*?)\}/g,
    ),
  ].map((match) => {
    const [, name, description, ann] = match
    return {
      name,
      title: ann.match(/title:\s*"([^"]+)"/)?.[1] ?? name,
      description,
      annotations: {
        readOnlyHint: ann.match(/readOnlyHint:\s*(true|false)/)?.[1] === "true",
        destructiveHint: ann.match(/destructiveHint:\s*(true|false)/)?.[1] === "true",
        idempotentHint: ann.match(/idempotentHint:\s*(true|false)/)?.[1] === "true",
        openWorldHint: ann.match(/openWorldHint:\s*(true|false)/)?.[1] === "true",
      },
    }
  })
  if (tools.length === 0) {
    throw new Error("No MCP tools parsed from packages/mcp/src/server.ts")
  }

  return {
    serverInfo: {
      name: "maskera-mcp",
      title: "Maskera Local Swedish PII Redaction MCP Server",
      version: productContract.packages.mcp,
      description:
        "Local-first Swedish PII redaction MCP server, fail-closed LLM proxy and guard CLI. Masks names, personnummer, addresses, emails, phones, IBAN and PDF/DOCX/XLSX files on-device before text reaches an AI model, and restores answers locally.",
      homepage: origin,
      repository: "https://github.com/joelhagvall/maskera",
      license: "MIT",
      npmPackage: "@maskera/mcp",
    },
    protocolVersions: ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"],
    deployment: {
      runsLocally: true,
      hostedEndpoint: false,
      sendsPiiToMaskera: false,
      telemetry: false,
      failClosedProxy: true,
    },
    transports: [
      {
        type: "stdio",
        command: "npx",
        args: ["-y", "@maskera/mcp", "--root", "/path/to/workspace", "--no-raw-restore"],
      },
      {
        type: "streamable-http",
        localUrl: "http://127.0.0.1:8787/mcp",
        startCommand: "npx -y @maskera/mcp proxy --root /path/to/workspace",
        loopbackOnly: true,
      },
    ],
    capabilities: {
      tools: { listChanged: false },
      prompts: { listChanged: false },
      resources: { subscribe: false, listChanged: false },
    },
    tools,
    prompts: [
      {
        name: "maskera-workflow",
        description: "Operating instructions for working with sensitive Swedish files via Maskera.",
      },
      {
        name: "maskera-redact-file",
        description: "Guided workflow to redact a local PDF, DOCX, XLSX or text file on disk.",
      },
    ],
    resources: [
      {
        uri: "maskera://skills/maskera/SKILL.md",
        mimeType: "text/markdown",
        description: "Bundled Maskera agent workflow skill.",
      },
      {
        uri: "maskera://status",
        mimeType: "application/json",
        description: "Current local Maskera session, policy and engine status (zero PII).",
      },
    ],
    documentation: {
      overview: `${origin}/llms.txt`,
      mcpDocs: `${origin}/en/docs/mcp`,
      clientGuides: `${origin}/en/docs/clients`,
      securityAudit: "https://github.com/joelhagvall/maskera/blob/main/packages/mcp/AUDIT.md",
      agentSkill: `${origin}/.well-known/agent-skills/maskera/SKILL.md`,
    },
  }
}

/**
 * Builds the public read-only OpenAPI 3.1.0 description served at /openapi.json.
 * Documents maskera.dev's public metadata endpoints (benchmarks, MCP server
 * card, agent skills) while explicitly stating that text redaction runs locally.
 *
 * @param {{ packages: { maskera: string } }} productContract
 * @param {string} [origin]
 */
export function buildOpenApiSpec(productContract, origin = "https://maskera.dev") {
  const errorResponseRef = { $ref: "#/components/responses/ErrorResponse" }
  return {
    openapi: "3.1.0",
    info: {
      title: "Maskera Public Metadata API",
      version: productContract.packages.maskera,
      description:
        "Public, unauthenticated, read-only JSON endpoints on maskera.dev for release benchmark measurements, the @maskera/mcp server discovery card, and the Agent Skills index. Maskera hosts no PII-masking API: all personal data redaction runs locally on the user's device.",
      license: {
        name: "MIT",
        url: "https://github.com/joelhagvall/maskera/blob/main/LICENSE",
      },
      contact: {
        name: "Hägvall Labs AB",
        email: "hej@maskera.dev",
        url: `${origin}/en/about`,
      },
    },
    externalDocs: {
      description: "Maskera documentation and agent overview (llms.txt)",
      url: `${origin}/en/docs`,
    },
    servers: [
      {
        url: origin,
        description: "Maskera public documentation and metadata origin",
      },
    ],
    tags: [
      {
        name: "Metadata",
        description: "Read-only public release benchmarks and agent discovery manifests.",
      },
    ],
    paths: {
      "/api/v1/benchmarks": {
        get: {
          operationId: "getMaskeraBenchmarksV1",
          tags: ["Metadata"],
          summary: "Get Maskera release benchmark measurements",
          description:
            "Returns the published Maskera release benchmark contract including Swedish NER recall, false-positive rate, model size, and CPU latency measurements.",
          security: [],
          parameters: [
            {
              name: "format",
              in: "query",
              required: false,
              description: "Optional response format selector. Only json is supported.",
              schema: {
                type: "string",
                enum: ["json"],
                default: "json",
              },
            },
          ],
          responses: {
            200: {
              description: "Published Maskera benchmark contract",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/BenchmarkRelease" },
                },
              },
            },
            400: errorResponseRef,
            405: errorResponseRef,
          },
        },
      },
      "/api/v1/mcp-card": {
        get: {
          operationId: "getMaskeraMcpCardV1",
          tags: ["Metadata"],
          summary: "Get the @maskera/mcp server discovery card",
          description:
            "Returns the machine-readable discovery manifest for the local-first @maskera/mcp server including supported transports, tools, prompts, and resources.",
          security: [],
          responses: {
            200: {
              description: "MCP server discovery card",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/McpServerCard" },
                },
              },
            },
            405: errorResponseRef,
          },
        },
      },
      "/api/v1/skills": {
        get: {
          operationId: "getMaskeraAgentSkillsV1",
          tags: ["Metadata"],
          summary: "Get the Maskera Agent Skills discovery index",
          description:
            "Returns the Agent Skills Discovery v0.2.0 index listing the Maskera SKILL.md URL and SHA-256 content digest.",
          security: [],
          responses: {
            200: {
              description: "Agent Skills discovery index",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/AgentSkillsIndex" },
                },
              },
            },
            405: errorResponseRef,
          },
        },
      },
    },
    components: {
      responses: {
        ErrorResponse: {
          description: "Structured JSON error with machine-readable code and resolution hint",
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/ErrorEnvelope" },
            },
          },
        },
      },
      schemas: {
        ErrorEnvelope: {
          type: "object",
          required: ["error"],
          properties: {
            error: {
              type: "object",
              required: ["code", "status", "message", "hint"],
              properties: {
                code: {
                  type: "string",
                  description: "Stable machine-readable error identifier.",
                  examples: ["not_found", "invalid_parameter", "method_not_allowed"],
                },
                status: {
                  type: "integer",
                  description: "HTTP status code.",
                },
                message: {
                  type: "string",
                  description: "Human-readable error description.",
                },
                hint: {
                  type: "string",
                  description: "Actionable guidance for recovering from the error.",
                },
                links: {
                  type: "object",
                  additionalProperties: { type: "string", format: "uri" },
                },
              },
            },
          },
        },
        BenchmarkRelease: {
          type: "object",
          required: ["release"],
          properties: {
            release: {
              type: "string",
              description: "Model release identifier (for example v28).",
            },
            measuredAt: {
              type: "string",
              description: "ISO date when the benchmark run was recorded.",
            },
          },
          additionalProperties: true,
        },
        McpServerCard: {
          type: "object",
          required: ["serverInfo", "transports", "tools"],
          properties: {
            serverInfo: {
              type: "object",
              required: ["name", "version", "description"],
              properties: {
                name: { type: "string" },
                title: { type: "string" },
                version: { type: "string" },
                description: { type: "string" },
                npmPackage: { type: "string" },
              },
            },
            transports: {
              type: "array",
              items: { type: "object", additionalProperties: true },
            },
            tools: {
              type: "array",
              items: {
                type: "object",
                required: ["name", "description"],
                properties: {
                  name: { type: "string" },
                  title: { type: "string" },
                  description: { type: "string" },
                },
              },
            },
          },
          additionalProperties: true,
        },
        AgentSkillsIndex: {
          type: "object",
          required: ["$schema", "skills"],
          properties: {
            $schema: { type: "string", format: "uri" },
            skills: {
              type: "array",
              items: {
                type: "object",
                required: ["name", "type", "description", "url", "digest"],
                properties: {
                  name: { type: "string" },
                  type: { type: "string" },
                  description: { type: "string" },
                  url: { type: "string", format: "uri" },
                  digest: { type: "string" },
                },
              },
            },
          },
        },
      },
    },
  }
}

/**
 * Builds the RFC 9727 /.well-known/api-catalog linkset pointing agents to
 * /openapi.json and /en/docs.
 *
 * @param {string} [origin]
 */
export function buildApiCatalog(origin = "https://maskera.dev") {
  const serviceDesc = [
    {
      href: `${origin}/openapi.json`,
      type: "application/vnd.oai.openapi+json",
    },
  ]
  const serviceDoc = [
    {
      href: `${origin}/en/docs`,
      type: "text/html",
    },
  ]
  return {
    linkset: [
      {
        anchor: `${origin}/api/v1/benchmarks`,
        "service-desc": serviceDesc,
        "service-doc": serviceDoc,
      },
      {
        anchor: `${origin}/api/v1/mcp-card`,
        "service-desc": serviceDesc,
        "service-doc": serviceDoc,
      },
      {
        anchor: `${origin}/api/v1/skills`,
        "service-desc": serviceDesc,
        "service-doc": serviceDoc,
      },
    ],
  }
}
