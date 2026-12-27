import { createHash } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
import benchmarkIndependent from "../../../docs/benchmark-independent-v28.json"
import benchmarkRelease from "../../../docs/benchmark-release.json"
import productContract from "../../../docs/product-contract.json"
import {
  buildAgentSkillsIndex,
  buildApiCatalog,
  buildLlmsFullSvHeader,
  buildMcpServerCard,
  buildOpenApiSpec,
} from "../scripts/html-to-markdown.mjs"
import { buildIndexNowPayload } from "../scripts/submit-indexnow.mjs"
import { renderRoute } from "../src/entry-server"
import { summary as independentSummary } from "../src/independentBench"
import {
  markdownPathFor,
  PAGE_PATHS,
  pathsByLocale,
  type View,
  WELL_KNOWN_FILES,
} from "../src/paths"
import { jsonLdFor, renderRouteHtml } from "../src/routeHtml"
import {
  getViewMeta,
  MAX_DESCRIPTION_LENGTH,
  MAX_TITLE_LENGTH,
  MIN_DESCRIPTION_LENGTH,
  ROBOTS_DIRECTIVE,
  routeHtmlViews,
  viewUrl,
} from "../src/routeMeta"

const DEMO_ROOT = resolve(__dirname, "..")
const read = (relPath: string) => readFileSync(resolve(DEMO_ROOT, relPath), "utf8")

describe("SEO & AI SEO invariants", () => {
  it("gives all 30 pages unique titles and unique, untruncated meta descriptions", () => {
    const titles = new Map<string, string>()
    const descriptions = new Map<string, string>()

    for (const locale of ["sv", "en"] as const) {
      for (const [view, meta] of Object.entries(getViewMeta(locale))) {
        const key = `${locale}/${view}`
        expect(meta.title.length, `${key} title`).toBeGreaterThanOrEqual(18)
        expect(meta.title.length, `${key} title`).toBeLessThanOrEqual(MAX_TITLE_LENGTH)
        expect(meta.description.length, `${key} description`).toBeGreaterThanOrEqual(
          MIN_DESCRIPTION_LENGTH,
        )
        expect(meta.description.length, `${key} description`).toBeLessThanOrEqual(
          MAX_DESCRIPTION_LENGTH,
        )
        expect(titles.has(meta.title), `duplicate title ${meta.title}`).toBe(false)
        expect(descriptions.has(meta.description), `duplicate description on ${key}`).toBe(false)
        titles.set(meta.title, key)
        descriptions.set(meta.description, key)
      }
    }
    expect(titles.size).toBe(PAGE_PATHS.length)
    expect(descriptions.size).toBe(PAGE_PATHS.length)
  })

  it("emits robots max-snippet directive, canonical, hreflang and connected JSON-LD @graph on every page", () => {
    for (const locale of ["sv", "en"] as const) {
      for (const view of ["demo", ...routeHtmlViews] as View[]) {
        const html = renderRouteHtml(view, locale)
        const url = viewUrl(view, locale)
        const where = `${locale}/${view}`

        expect(html, where).toContain(`<meta name="robots" content="${ROBOTS_DIRECTIVE}" />`)
        expect(html, where).toContain(`<link rel="canonical" href="${url}" />`)
        expect(html, where).toContain(
          `<link rel="alternate" hreflang="sv" href="${viewUrl(view, "sv")}" />`,
        )
        expect(html, where).toContain(
          `<link rel="alternate" hreflang="en" href="${viewUrl(view, "en")}" />`,
        )
        expect(html, where).toContain(
          `<link rel="alternate" hreflang="x-default" href="${viewUrl(view, "sv")}" />`,
        )
        expect(html, where).toContain(
          `<link rel="describedby" type="text/plain" href="/llms.txt" />`,
        )
        expect(html, where).toContain(
          `type="text/plain" href="${locale === "sv" ? "/llms-full-sv.txt" : "/llms-full.txt"}"`,
        )

        const data = jsonLdFor(view, locale) as {
          "@context": string
          "@graph": Record<string, unknown>[]
        }
        expect(data["@context"], where).toBe("https://schema.org")
        const graph = data["@graph"]

        // Every @id reference anywhere in @graph must resolve to a defined node (no dangling refs).
        const definedIds = new Set<string>()
        for (const node of graph) {
          if (typeof node["@id"] === "string") definedIds.add(node["@id"])
          const logo = node.logo as { "@id"?: string } | undefined
          if (typeof logo?.["@id"] === "string") definedIds.add(logo["@id"])
        }
        const collectIdRefs = (value: unknown, refs: string[] = []): string[] => {
          if (Array.isArray(value)) {
            for (const item of value) collectIdRefs(item, refs)
          } else if (value && typeof value === "object") {
            const entries = Object.entries(value as Record<string, unknown>)
            if (
              entries.length === 1 &&
              entries[0][0] === "@id" &&
              typeof entries[0][1] === "string"
            ) {
              refs.push(entries[0][1])
            } else {
              for (const [, v] of entries) collectIdRefs(v, refs)
            }
          }
          return refs
        }
        for (const ref of collectIdRefs(graph)) {
          expect(definedIds.has(ref), `${where} dangling @id ref: ${ref}`).toBe(true)
        }

        const org = graph.find((n) => n["@type"] === "Organization") as
          | {
              logo: { "@type": string; url: string }
              contactPoint: { url: string }[]
              sameAs: string[]
            }
          | undefined
        const website = graph.find((n) => n["@type"] === "WebSite")
        const person = graph.find((n) => n["@type"] === "Person") as
          | { sameAs: string[] }
          | undefined

        expect(website, where).toBeTruthy()
        expect(org, where).toBeTruthy()
        expect(org?.logo).toMatchObject({
          "@type": "ImageObject",
          url: "https://maskera.dev/icon-512.png",
        })
        // Organization sameAs must carry org profiles only, never package/model URLs.
        for (const sameAs of org?.sameAs ?? []) {
          expect(sameAs, where).not.toContain("npmjs.com")
          expect(sameAs, where).not.toContain("chromewebstore.google.com")
          expect(sameAs, where).not.toContain("addons.mozilla.org")
          expect(sameAs, where).not.toContain("maskera-sv-ner")
        }
        // Organization contactPoint URLs must match the page's locale.
        for (const cp of org?.contactPoint ?? []) {
          if (locale === "sv") {
            expect(cp.url, where).not.toContain("/en/")
          } else {
            expect(cp.url, where).toContain("/en/")
          }
        }
        expect(person?.sameAs.length, where).toBeGreaterThanOrEqual(3)

        // Every TechArticle must carry required Article fields (image, dates, author, publisher, mainEntityOfPage).
        for (const node of graph.filter((n) => n["@type"] === "TechArticle")) {
          expect(node.image, `${where} TechArticle image`).toMatchObject({
            "@type": "ImageObject",
            width: 1200,
            height: 630,
          })
          expect(node.datePublished, `${where} TechArticle datePublished`).toBeTruthy()
          expect(node.dateModified, `${where} TechArticle dateModified`).toBe(
            benchmarkRelease.publishedAt,
          )
          expect(node.mainEntityOfPage, `${where} TechArticle mainEntityOfPage`).toBeTruthy()
          expect(node.headline, `${where} TechArticle headline`).toBeTruthy()
          expect(node.author, `${where} TechArticle author`).toBeTruthy()
          expect(node.publisher, `${where} TechArticle publisher`).toBeTruthy()
          expect(node.speakable, `${where} TechArticle speakable`).toBeTruthy()
        }

        if (view === "demo") {
          const app = graph.find((n) => n["@type"] === "WebApplication") as
            | { sameAs: string[]; screenshot: { "@type": string; url: string } }
            | undefined
          expect(app?.sameAs, where).not.toContain("https://hagvall-labs.com")
          expect(app?.screenshot).toMatchObject({ "@type": "ImageObject" })
          expect(
            graph.some((n) => n["@type"] === "WebPage"),
            `${where} WebPage`,
          ).toBe(true)
        }

        if (view !== "demo") {
          const breadcrumb = graph.find((n) => n["@type"] === "BreadcrumbList") as
            | { itemListElement: { position: number; item: string }[] }
            | undefined
          expect(breadcrumb, where).toBeTruthy()
          const isDocsSub =
            view === "docsMcp" ||
            view === "docsClients" ||
            view === "docsSdk" ||
            view === "docsTroubleshooting"
          expect(breadcrumb?.itemListElement.length, where).toBe(isDocsSub ? 3 : 2)
          expect(breadcrumb?.itemListElement.at(-1)?.item, where).toBe(url)
        }
      }
    }
  })

  it("emits rich domain-specific Schema.org types for accuracy, docs, FAQ, industries and services", () => {
    for (const locale of ["sv", "en"] as const) {
      const accuracyGraph = jsonLdFor("accuracy", locale)["@graph"] as Record<string, unknown>[]
      expect(accuracyGraph.some((n) => n["@type"] === "TechArticle")).toBe(true)
      expect(accuracyGraph.some((n) => n["@id"] === "https://maskera.dev/#model")).toBe(true)
      const dataset = accuracyGraph.find((n) => n["@type"] === "Dataset") as
        | {
            version: string
            variableMeasured: { name: string; value: string }[]
            distribution: { encodingFormat: string; contentUrl: string }[]
          }
        | undefined
      expect(dataset?.version).toBe(benchmarkRelease.release)
      expect(
        dataset?.distribution.some(
          (d) =>
            d.encodingFormat === "application/json" &&
            d.contentUrl === "https://maskera.dev/benchmark-release.json",
        ),
      ).toBe(true)
      // Raw JSON DataDownload must never point to a GitHub HTML blob page.
      for (const dist of dataset?.distribution ?? []) {
        if (dist.encodingFormat === "application/json") {
          expect(dist.contentUrl).not.toContain("/blob/")
        }
      }
      expect(
        dataset?.distribution.some(
          (d) =>
            d.encodingFormat === "application/json" &&
            d.contentUrl.startsWith(
              "https://raw.githubusercontent.com/joelhagvall/maskera/main/docs/",
            ),
        ),
      ).toBe(true)
      expect(dataset?.variableMeasured.length).toBeGreaterThanOrEqual(5)
      expect(
        dataset?.variableMeasured.some(
          (v) => v.value === `${independentSummary.maskera.names?.maskedPct.toFixed(1)}%`,
        ),
      ).toBe(true)

      const accuracyHtml = renderRouteHtml("accuracy", locale)
      expect(accuracyHtml).toContain('<meta property="og:type" content="article" />')
      expect(accuracyHtml).toContain(
        `<meta property="article:modified_time" content="${benchmarkRelease.publishedAt}" />`,
      )

      const mcpGraph = jsonLdFor("docsMcp", locale)["@graph"] as Record<string, unknown>[]
      const mcpApp = mcpGraph.find((n) => n["@type"] === "SoftwareApplication") as
        | { softwareVersion: string }
        | undefined
      expect(mcpApp?.softwareVersion).toBe(productContract.packages.mcp)

      const sdkGraph = jsonLdFor("docsSdk", locale)["@graph"] as Record<string, unknown>[]
      const sdkCode = sdkGraph.find((n) => n["@type"] === "SoftwareSourceCode") as
        | { version: string }
        | undefined
      expect(sdkCode?.version).toBe(productContract.packages.maskera)

      const clientsGraph = jsonLdFor("docsClients", locale)["@graph"] as Record<string, unknown>[]
      const howTo = clientsGraph.find((n) => n["@type"] === "HowTo") as
        | { step: unknown[] }
        | undefined
      expect(howTo?.step.length).toBeGreaterThanOrEqual(3)

      const faqGraph = jsonLdFor("faq", locale)["@graph"] as Record<string, unknown>[]
      expect(faqGraph.some((n) => n["@type"] === "FAQPage")).toBe(true)

      const industriesGraph = jsonLdFor("industries", locale)["@graph"] as Record<string, unknown>[]
      const collection = industriesGraph.find((n) => n["@type"] === "CollectionPage") as
        | { mainEntity: { itemListElement: unknown[] } }
        | undefined
      expect(collection?.mainEntity.itemListElement.length).toBe(5)
    }
  })

  it("renders exactly one h1, zero skipped heading levels and alt attributes on every img across all 30 pages", () => {
    for (const path of PAGE_PATHS) {
      const markup = renderRoute(path)
      const h1s = [...markup.matchAll(/<h1\b[^>]*>([\s\S]*?)<\/h1>/g)]
      expect(h1s.length, `${path} h1 count`).toBe(1)

      const headingLevels = [...markup.matchAll(/<h([1-6])\b/g)].map((m) => Number(m[1]))
      for (let i = 1; i < headingLevels.length; i += 1) {
        const prev = headingLevels[i - 1]
        const curr = headingLevels[i]
        expect(curr - prev, `${path} skipped heading h${prev} -> h${curr}`).toBeLessThanOrEqual(1)
      }

      const imgs = [...markup.matchAll(/<img\b[^>]*>/g)].map((m) => m[0])
      for (const img of imgs) {
        expect(img, `${path} img missing alt`).toMatch(/\balt="/)
      }
    }
  })

  it("renders clickable parent Documentation breadcrumbs on every nested docs page", () => {
    for (const locale of ["sv", "en"] as const) {
      const docsPath = pathsByLocale[locale].docs
      for (const view of ["docsMcp", "docsClients", "docsSdk", "docsTroubleshooting"] as const) {
        const markup = renderRoute(pathsByLocale[locale][view])
        const crumbs = markup.match(/<nav class="crumbs"[\s\S]*?<\/nav>/)?.[0] ?? ""
        expect(crumbs, `${locale}/${view}`).toContain(`href="${docsPath}"`)
      }
    }
  })

  it("keeps llms.txt accurate, synced to package versions and free of stale hosting/analytics claims", () => {
    const llms = read("public/llms.txt")
    expect(llms).not.toContain("Vercel")
    expect(llms).not.toContain("\u2014")
    expect(llms).toContain("Cloudflare Workers")
    expect(llms).toContain(`v${productContract.packages.mcp}`)
    expect(llms).toContain(`v${productContract.packages.core}`)
    expect(llms).toContain(`v${productContract.packages.maskera}`)
    expect(llms).toContain("https://maskera.dev/llms-full.txt")
    expect(llms).toContain("https://maskera.dev/llms-full-sv.txt")
    expect(llms).toContain("https://maskera.dev/.well-known/security.txt")
    expect(llms).toContain("https://maskera.dev/.well-known/agent-skills/index.json")
    expect(llms).toContain("https://maskera.dev/.well-known/mcp/server-card.json")
  })

  it("builds a valid Agent Skills Discovery v0.2.0 index matching skills/maskera/SKILL.md", () => {
    const skillPath = resolve(DEMO_ROOT, "../../skills/maskera/SKILL.md")
    const source = readFileSync(skillPath, "utf8")
    const index = buildAgentSkillsIndex(source)
    expect(index.$schema).toBe("https://schemas.agentskills.io/discovery/0.2.0/schema.json")
    expect(index.skills).toHaveLength(1)
    expect(index.skills[0]).toMatchObject({
      name: "maskera",
      type: "skill-md",
      url: "https://maskera.dev/.well-known/agent-skills/maskera/SKILL.md",
      digest: `sha256:${createHash("sha256").update(source, "utf8").digest("hex")}`,
    })
    expect(index.skills[0].description.length).toBeGreaterThan(40)
  })

  it("builds a valid /.well-known/mcp/server-card.json matching packages/mcp/src/server.ts", () => {
    const mcpServerSource = readFileSync(
      resolve(DEMO_ROOT, "../../packages/mcp/src/server.ts"),
      "utf8",
    )
    const card = buildMcpServerCard(mcpServerSource, productContract)
    expect(card.serverInfo.name).toBe("maskera-mcp")
    expect(card.serverInfo.version).toBe(productContract.packages.mcp)
    expect(card.deployment).toMatchObject({
      runsLocally: true,
      hostedEndpoint: false,
      sendsPiiToMaskera: false,
      telemetry: false,
    })
    expect(card.tools.length).toBe(11)
    expect(card.tools.map((t: { name: string }) => t.name)).toContain("maskera_redact")
    expect(card.tools.map((t: { name: string }) => t.name)).toContain("maskera_read_file")
    expect(card.tools.map((t: { name: string }) => t.name)).toContain("maskera_write_file")
    expect(card.prompts.length).toBe(2)
    expect(card.resources.length).toBe(2)
  })

  it("builds a valid OpenAPI 3.1.0 spec and RFC 9727 /.well-known/api-catalog", () => {
    const spec = buildOpenApiSpec(productContract)
    expect(spec.openapi).toBe("3.1.0")
    expect(spec.info.version).toBe(productContract.packages.maskera)
    expect(spec.servers[0]?.url).toBe("https://maskera.dev")
    const paths = Object.values(spec.paths) as Array<{
      get: { operationId: string; description: string; responses: Record<string, unknown> }
    }>
    const opIds = paths.map((p) => p.get.operationId)
    expect(opIds).toEqual([
      "getMaskeraBenchmarksV1",
      "getMaskeraMcpCardV1",
      "getMaskeraAgentSkillsV1",
    ])
    expect(new Set(opIds).size).toBe(opIds.length)
    for (const op of paths) {
      expect(op.get.description.length).toBeGreaterThan(40)
      expect(op.get.responses["200"]).toBeDefined()
      expect(op.get.responses["405"]).toBeDefined()
    }

    const catalog = buildApiCatalog()
    expect(catalog.linkset.length).toBe(3)
    for (const entry of catalog.linkset) {
      expect(entry["service-desc"][0]?.href).toBe("https://maskera.dev/openapi.json")
      expect(entry["service-doc"][0]?.href).toBe("https://maskera.dev/en/docs")
    }
  })

  it("builds a clean Swedish llms-full-sv.txt header synced to JSON contracts without undefined/NaN", () => {
    const header = buildLlmsFullSvHeader(productContract, benchmarkRelease, benchmarkIndependent)
    expect(header).not.toMatch(/\b(?:undefined|NaN)\b/)
    expect(header).toContain(`v${productContract.packages.mcp}`)
    expect(header).toContain(`${productContract.plans.free.monthlyAiLimit} AI-maskeringar/mån`)
    expect(header).toContain(`${productContract.plans.pro.priceSekMonthly} kr/mån`)
    expect(header).toContain(`${productContract.plans.team.priceSekMonthly} kr/användare/mån`)
    expect(header).toContain("https://maskera.dev/.well-known/mcp/server-card.json")
  })

  it("builds a valid IndexNow submission payload covering every sitemap URL", () => {
    const payload = buildIndexNowPayload(DEMO_ROOT)
    expect(payload.host).toBe("maskera.dev")
    expect(payload.key).toMatch(/^[a-f0-9]{32}$/)
    expect(payload.keyLocation).toBe("https://maskera.dev/indexnow-key.txt")
    expect(payload.urlList).toHaveLength(PAGE_PATHS.length)
    expect(payload.urlList).toContain("https://maskera.dev/")
    expect(payload.urlList).toContain("https://maskera.dev/en")
  })

  it("ships a valid RFC 9116 /.well-known/security.txt and fresh sitemap.xml lastmod dates", () => {
    const secPath = resolve(DEMO_ROOT, "public/.well-known/security.txt")
    expect(existsSync(secPath)).toBe(true)
    const sec = read("public/.well-known/security.txt")
    expect(sec).toContain("Contact: mailto:hej@maskera.dev")
    expect(sec).toContain("Canonical: https://maskera.dev/.well-known/security.txt")
    expect(sec).toContain("Policy: https://maskera.dev/en/security")
    const expires = sec.match(/^Expires:\s*(.+)$/m)?.[1]
    expect(expires).toBeTruthy()
    expect(new Date(expires ?? "").getTime()).toBeGreaterThan(Date.now())

    const sitemap = read("public/sitemap.xml")
    const lastmods = [...sitemap.matchAll(/<lastmod>(\d{4}-\d{2}-\d{2})<\/lastmod>/g)].map(
      (m) => m[1],
    )
    expect(lastmods.length).toBe(PAGE_PATHS.length)
    for (const date of lastmods) {
      expect(date >= benchmarkRelease.publishedAt, `stale sitemap lastmod ${date}`).toBe(true)
    }
  })

  it("matches every SpeakableSpecification CSS selector against real rendered markup on all 30 pages", () => {
    const matchesSelector = (html: string, selector: string): boolean => {
      if (/^[a-z][a-z0-9]*$/i.test(selector)) {
        return new RegExp(`<${selector}\\b`, "i").test(html)
      }
      if (selector.startsWith(".")) {
        const cls = selector.slice(1).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
        return new RegExp(`class="[^"]*\\b${cls}\\b[^"]*"`).test(html)
      }
      if (selector.startsWith("#")) {
        const id = selector.slice(1).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
        return new RegExp(`\\bid="${id}"`).test(html)
      }
      return false
    }

    for (const locale of ["sv", "en"] as const) {
      for (const view of Object.keys(pathsByLocale[locale]) as View[]) {
        const path = pathsByLocale[locale][view]
        const markup = renderRoute(path)
        const graph = jsonLdFor(view, locale)["@graph"] as Record<string, unknown>[]
        for (const node of graph) {
          const speakable = node.speakable as { cssSelector?: string[] } | undefined
          for (const selector of speakable?.cssSelector ?? []) {
            expect(
              matchesSelector(markup, selector),
              `${locale}/${view}: speakable selector "${selector}" missing in rendered HTML`,
            ).toBe(true)
          }
        }
      }
    }
  })

  it("keeps every commercial, docs and trust page connected with >= 3 contextual body links and zero broken internal hrefs", () => {
    const validInternal = new Set<string>([
      ...PAGE_PATHS,
      ...PAGE_PATHS.map(markdownPathFor),
      ...WELL_KNOWN_FILES,
    ])
    const bodyLinksByPath = new Map<string, Set<string>>()

    for (const path of PAGE_PATHS) {
      const markup = renderRoute(path)
      const main = markup.match(/<main\b[^>]*>([\s\S]*?)<\/main>/)?.[1] ?? ""
      const targets = new Set<string>()
      for (const match of main.matchAll(/href="(\/[^"#?]*)/g)) {
        const target = match[1].replace(/\/+$/, "") || "/"
        const isPublicFile =
          target.length > 1 && existsSync(resolve(DEMO_ROOT, "public", target.slice(1)))
        expect(
          validInternal.has(target) || isPublicFile,
          `broken internal link "${target}" inside <main> on ${path}`,
        ).toBe(true)
        if (target !== path) targets.add(target)
      }
      bodyLinksByPath.set(path, targets)
    }

    const coreViews: readonly View[] = [
      "demo",
      "services",
      "industries",
      "accuracy",
      "security",
      "faq",
      "transparency",
      "about",
      "docs",
      "docsMcp",
      "docsClients",
      "docsSdk",
      "docsTroubleshooting",
      "vsPresidio",
      "vsAvidentifiera",
      "guideChatgptGdpr",
    ]
    for (const locale of ["sv", "en"] as const) {
      for (const view of coreViews) {
        const target = pathsByLocale[locale][view]
        const inbound = [...bodyLinksByPath.entries()]
          .filter(([, links]) => links.has(target))
          .map(([src]) => src)
        expect(
          inbound.length,
          `${target} has only ${inbound.length} contextual inbound <main> links (${inbound.join(", ") || "none"})`,
        ).toBeGreaterThanOrEqual(3)
      }
    }
  })
})
