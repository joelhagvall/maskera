import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { join, relative, resolve } from "node:path"
import { describe, expect, it } from "vitest"
import {
  ALIAS_REDIRECTS,
  markdownPathFor,
  PAGE_PATHS,
  pathsByLocale,
  WELL_KNOWN_FILES,
} from "../src/paths"
import { renderCloudflareHeadersFile, robotsTagForStaticPath } from "../src/site-headers"
import { handleRequest, type WorkerEnv } from "../worker/index"

/**
 * src/paths.ts is the one route list; these tests keep every hand-maintained
 * carrier (Cloudflare Worker, wrangler.jsonc, sitemap.xml, the a11y route loop,
 * llms.txt and the Swedish index.html) in step with it so a new page or alias
 * cannot ship half-wired.
 */
const read = (path: string) => readFileSync(resolve(__dirname, "..", path), "utf8")
const wrangler = JSON.parse(read("wrangler.jsonc")) as {
  workers_dev?: boolean
  preview_urls?: boolean
  routes: { pattern: string; zone_name?: string; custom_domain?: boolean }[]
  assets: { run_worker_first: string[]; html_handling: string }
  r2_buckets: { binding: string; bucket_name: string }[]
}

describe("Cloudflare Worker and wrangler.jsonc", () => {
  it("routes every sub-page to its prerendered shell", async () => {
    const requested: string[] = []
    const env: WorkerEnv = {
      ASSETS: {
        async fetch(input) {
          const url = new URL(
            typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url,
          )
          requested.push(url.pathname)
          return new Response("<!doctype html>", {
            status: 200,
            headers: { "Content-Type": "text/html; charset=utf-8" },
          })
        },
      },
      MODELS_BUCKET: {
        async get() {
          return null
        },
        async head() {
          return null
        },
      },
    }
    for (const page of PAGE_PATHS) {
      if (page === "/") continue
      requested.length = 0
      const res = await handleRequest(
        new Request(`https://maskera.dev${page}`, { headers: { accept: "text/html" } }),
        env,
      )
      expect(res.status, page).toBe(200)
      expect(requested).toEqual([`${page}/index.html`])
    }
  })

  it("redirects every locale-less alias permanently to its page", async () => {
    const env: WorkerEnv = {
      ASSETS: {
        async fetch() {
          return new Response(null, { status: 404 })
        },
      },
      MODELS_BUCKET: {
        async get() {
          return null
        },
        async head() {
          return null
        },
      },
    }
    for (const [source, destination] of Object.entries(ALIAS_REDIRECTS)) {
      const res = await handleRequest(new Request(`https://maskera.dev${source}`), env)
      expect(res.status, source).toBe(308)
      expect(res.headers.get("location")).toBe(destination)
      const target = destination.split("#")[0]
      expect(PAGE_PATHS).toContain(target)
    }
  })

  it("labels the Markdown siblings text/markdown and binds maskera.dev", () => {
    const headersFile = renderCloudflareHeadersFile()
    expect(headersFile).toContain("/*.md\n  Content-Type: text/markdown; charset=utf-8")
    expect(wrangler.workers_dev).toBe(false)
    expect(wrangler.preview_urls).toBe(false)
    expect(wrangler.assets.html_handling).toBe("none")
    // Use zone routes rather than Workers Custom Domains so Cloudflare serves
    // the zone's Universal SSL cert (Let's Encrypt P-384 intermediate) instead
    // of Google Trust Services WE1 (P-256 CA distrusted by Chrome 2027-03-15).
    expect(wrangler.routes).toContainEqual({ pattern: "maskera.dev/*", zone_name: "maskera.dev" })
    expect(wrangler.routes).toContainEqual({
      pattern: "www.maskera.dev/*",
      zone_name: "maskera.dev",
    })
    expect(wrangler.routes.every((route) => !route.custom_domain)).toBe(true)
    expect(wrangler.r2_buckets).toContainEqual({
      binding: "MODELS_BUCKET",
      bucket_name: "maskera-demo-assets",
    })
  })
})

describe("robots.txt", () => {
  const robots = read("public/robots.txt")
  // RFC 9309: consecutive User-agent lines share the rules that follow them.
  const groups = robots
    .split(/\n\s*\n/)
    .map((block) => block.split("\n").filter((line) => !line.startsWith("#")))
    .filter((lines) => lines.some((line) => line.startsWith("User-agent:")))
    .map((lines) => ({
      agents: lines.filter((l) => l.startsWith("User-agent:")).map((l) => l.slice(11).trim()),
      rules: lines.filter((l) => !l.startsWith("User-agent:")),
    }))
  const groupFor = (agent: string) =>
    groups.find((group) => group.agents.includes(agent)) ??
    groups.find((group) => group.agents.includes("*"))

  const matchPattern = (pattern: string, pathname: string): number => {
    if (!pattern) return -1
    const endAnchored = pattern.endsWith("$")
    const raw = endAnchored ? pattern.slice(0, -1) : pattern
    const escaped = raw.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")
    const regex = new RegExp(`^${escaped}${endAnchored ? "$" : ""}`)
    return regex.test(pathname) ? pattern.length : -1
  }
  const isAllowedForAgent = (agent: string, pathname: string): boolean => {
    const group = groupFor(agent)
    if (!group) return true
    let bestLen = -1
    let allowed = true
    for (const line of group.rules) {
      const isAllow = line.startsWith("Allow:")
      const isDisallow = line.startsWith("Disallow:")
      if (!isAllow && !isDisallow) continue
      const pattern = line.slice(line.indexOf(":") + 1).trim()
      const len = matchPattern(pattern, pathname)
      // RFC 9309: longest matching rule wins; Allow wins ties.
      if (len > bestLen || (len === bestLen && isAllow)) {
        bestLen = len
        allowed = isAllow
      }
    }
    return allowed
  }

  it("allows AI answer, AI model and non-Google search crawlers everywhere", () => {
    const machinePaths = [
      ...PAGE_PATHS.map(markdownPathFor),
      "/setup-prompt.md",
      "/benchmark-release.json",
      "/benchmark-release.schema.json",
      "/.well-known/agent-skills/index.json",
      "/.well-known/agent-skills/maskera/SKILL.md",
      "/.well-known/mcp/server-card.json",
      "/openapi.json",
      "/.well-known/api-catalog",
      "/llms.txt",
    ]
    for (const agent of [
      "Bingbot",
      "OAI-SearchBot",
      "ChatGPT-User",
      "GPTBot",
      "Claude-SearchBot",
      "ClaudeBot",
      "PerplexityBot",
      "Google-Extended",
      "Applebot-Extended",
    ]) {
      expect(groupFor(agent)?.agents, agent).toEqual(["*"])
      expect(groupFor(agent)?.rules, agent).toContain("Allow: /")
      for (const path of machinePaths) {
        expect(isAllowedForAgent(agent, path), `${agent} ${path}`).toBe(true)
      }
    }
  })

  it("keeps Googlebot and wildcard groups free of Disallow rules", () => {
    expect(groupFor("Googlebot")?.agents).toEqual(["*"])
    // Never add a Disallow rule for Googlebot or *: blocking crawl prevents
    // Googlebot from reading X-Robots-Tag: googlebot: noindex and triggers
    // "Indexed, though blocked by robots.txt" and "Blocked by robots.txt".
    const matchingGroups = groups.filter((g) =>
      g.agents.some((a) => a === "*" || a.toLowerCase() === "googlebot"),
    )
    expect(matchingGroups.length).toBeGreaterThan(0)
    for (const group of matchingGroups) {
      const disallows = group.rules
        .filter((line) => /^Disallow:/i.test(line))
        .map((line) => line.slice(line.indexOf(":") + 1).trim())
        .filter(Boolean)
      expect(disallows, `${group.agents.join(",")} Disallow rules`).toEqual([])
      expect(
        group.rules.some((line) => /^Allow:\s*\/$/i.test(line)),
        `${group.agents.join(",")} Allow: /`,
      ).toBe(true)
    }
  })

  it("classifies every machine-readable static file in public/ and WELL_KNOWN_FILES with noindex", () => {
    const publicDir = resolve(__dirname, "..", "public")
    const skipDirs = new Set(["fonts", "hero", "models", "ocr", "og", "ort"])
    const machineExt = /\.(md|txt|json|xml|webmanifest)$/i
    const discovered = new Set<string>([...WELL_KNOWN_FILES, ...PAGE_PATHS.map(markdownPathFor)])

    const walk = (dir: string) => {
      for (const entry of readdirSync(dir)) {
        if (dir === publicDir && skipDirs.has(entry)) continue
        const full = join(dir, entry)
        if (statSync(full).isDirectory()) {
          walk(full)
        } else {
          const rel = `/${relative(publicDir, full).replaceAll("\\", "/")}`
          if (machineExt.test(rel) || rel.startsWith("/.well-known/")) {
            discovered.add(rel)
          }
        }
      }
    }
    walk(publicDir)

    const allowedWithoutNoindex = new Set(["/robots.txt", "/whitepaper.pdf"])
    const checked: string[] = []
    for (const path of discovered) {
      if (allowedWithoutNoindex.has(path)) continue
      const tag = robotsTagForStaticPath(path)
      expect(
        tag === "noindex" || tag === "googlebot: noindex",
        `${path} must send X-Robots-Tag noindex or googlebot: noindex (got ${String(tag)})`,
      ).toBe(true)
      checked.push(path)
    }
    expect(checked.length).toBeGreaterThan(PAGE_PATHS.length)
  })

  it("declares search, ai-input and ai-train Content-Signal and points to sitemap and llms files", () => {
    for (const group of groups) {
      expect(group.rules).toContain("Content-Signal: search=yes, ai-input=yes, ai-train=yes")
    }
    expect(robots).toContain("Sitemap: https://maskera.dev/sitemap.xml")
    expect(robots).toContain("https://maskera.dev/llms.txt")
    expect(robots).toContain("https://maskera.dev/llms-full.txt")
  })
})

describe("sitemap.xml", () => {
  const sitemap = read("public/sitemap.xml")
  const locs = [...sitemap.matchAll(/<loc>https:\/\/maskera\.dev([^<]*)<\/loc>/g)].map((m) =>
    m[1] === "" ? "/" : m[1],
  )

  it("lists every page exactly once and nothing else", () => {
    expect([...locs].sort()).toEqual([...PAGE_PATHS].sort())
  })

  it("pairs each page with its locale alternate", () => {
    for (const view of Object.keys(pathsByLocale.sv) as (keyof typeof pathsByLocale.sv)[]) {
      const sv = `https://maskera.dev${pathsByLocale.sv[view]}`
      const en = `https://maskera.dev${pathsByLocale.en[view]}`
      expect(sitemap).toContain(`<xhtml:link rel="alternate" hreflang="en" href="${en}" />`)
      expect(sitemap).toContain(`<xhtml:link rel="alternate" hreflang="sv" href="${sv}" />`)
      expect(sitemap).toContain(`<xhtml:link rel="alternate" hreflang="x-default" href="${sv}" />`)
    }
  })
})

describe("accessibility route loop", () => {
  it("covers every page", () => {
    const pkg = JSON.parse(read("package.json")) as { scripts: Record<string, string> }
    for (const script of ["a11y:run", "a11y:review"]) {
      const routes = pkg.scripts[script].match(/for route in ([^;]+);/)?.[1].split(" ") ?? []
      expect([...routes].sort()).toEqual([...PAGE_PATHS].sort())
    }
  })
})

describe("llms.txt", () => {
  const llms = read("public/llms.txt")

  it("names the product and tells agents when and how to use it", () => {
    expect(llms.startsWith("# Maskera (maskera.dev)\n")).toBe(true)
    expect(llms).toContain("## When to use Maskera")
    expect(llms).toContain("## How an agent should call it")
    expect(llms).toContain("## Machine-readable entry points")
  })

  it("points at the browser extension, @maskera/mcp, the Markdown renderings and the about page", () => {
    expect(llms).toContain("https://maskera.dev/tjanster")
    expect(llms).toContain("https://app.maskera.dev")
    expect(llms).toContain("@maskera/mcp")
    expect(llms).toContain("npx -y @maskera/mcp proxy")
    expect(llms).not.toContain("Gateway")
    expect(llms).not.toContain("gateway")
    expect(llms).toContain("Accept: text/markdown")
    expect(llms).toContain("https://maskera.dev/index.md")
    expect(llms).toContain("https://maskera.dev/en/about")
    expect(llms).toContain("https://maskera.dev/en/security")
    expect(llms).toContain("https://maskera.dev/sakerhet")
    expect(llms).toContain("packages/mcp/AUDIT.md")
    expect(llms).toContain("packages/mcp/audit-results.json")
    expect(llms).toContain("hej@maskera.dev")
  })

  it("keeps shared protected words and MDM in Team, not Pro", () => {
    // The portal answers 403 for Pro on shared words (maskera-cloud 33cd2d5).
    expect(llms).toContain("Team at SEK 249/user/month excl. VAT")
    for (const line of llms.split("\n").filter((l) => l.includes("Pro at SEK"))) {
      const pro = line.slice(line.indexOf("Pro at SEK"), line.indexOf("Team at SEK"))
      expect(pro).not.toMatch(/shared|MDM/)
    }
  })
})

describe("index.html", () => {
  const html = read("index.html")
  const jsonLd = JSON.parse(
    html.match(/<script type="application\/ld\+json">\s*([\s\S]*?)\s*<\/script>/)?.[1] ?? "null",
  ) as { "@graph": Record<string, unknown>[] }

  it("gives the Organization a contactPoint and address", () => {
    const website = jsonLd["@graph"].find((node) => node["@type"] === "WebSite") as {
      name: string
      url: string
    }
    expect(website).toMatchObject({ name: "maskera", url: "https://maskera.dev/" })

    const app = jsonLd["@graph"].find((node) => node["@type"] === "WebApplication") as {
      sameAs: string[]
    }
    expect(app.sameAs).toContain("https://www.npmjs.com/package/@maskera/mcp")

    const org = jsonLd["@graph"].find((node) => node["@type"] === "Organization") as {
      contactPoint: { email: string; contactType: string }[]
      address: { "@type": string; addressCountry: string }
      email: string
    }
    expect(org.email).toBe("hej@maskera.dev")
    expect(org.address).toMatchObject({ "@type": "PostalAddress", addressCountry: "SE" })
    expect(org.contactPoint.length).toBeGreaterThan(0)
    for (const point of org.contactPoint) {
      expect(point.email).toBe("hej@maskera.dev")
      expect(point.contactType).toBeTruthy()
    }
  })

  it("links the manifest and a localized link-preview card", () => {
    expect(html).toContain('<link rel="manifest" href="/manifest.webmanifest" />')
    expect(html).toContain('<meta property="og:image" content="https://maskera.dev/og.png" />')
    expect(html).toMatch(/property="og:image:alt"\s+content="[^"]+"/)
    for (const file of ["og.png", "og-en.png", "manifest.webmanifest", "manifest-en.webmanifest"]) {
      expect(existsSync(resolve(__dirname, "..", "public", file)), file).toBe(true)
    }
  })

  it("keeps both manifests installable and pointing at existing icons", () => {
    for (const [file, start] of [
      ["manifest.webmanifest", "/"],
      ["manifest-en.webmanifest", "/en"],
    ] as const) {
      const manifest = JSON.parse(read(`public/${file}`)) as {
        name: string
        start_url: string
        display: string
        icons: { src: string; sizes: string; purpose?: string }[]
      }
      expect(manifest.start_url).toBe(start)
      expect(manifest.display).toBe("standalone")
      expect(manifest.icons.some((icon) => icon.sizes === "512x512")).toBe(true)
      expect(manifest.icons.some((icon) => icon.purpose === "maskable")).toBe(true)
      for (const icon of manifest.icons) {
        expect(existsSync(resolve(__dirname, "..", "public", icon.src.slice(1))), icon.src).toBe(
          true,
        )
      }
    }
  })

  it("advertises the Markdown alternate", () => {
    expect(html).toContain('<link rel="alternate" type="text/markdown" href="/index.md" />')
  })
})

describe("published maskera.dev links", () => {
  const validPaths = new Set<string>([
    ...PAGE_PATHS,
    ...PAGE_PATHS.map(markdownPathFor),
    ...Object.keys(ALIAS_REDIRECTS),
    ...WELL_KNOWN_FILES,
  ])

  it.each(["public/llms.txt", "public/setup-prompt.md", "../../skills/maskera/SKILL.md"])(
    "only references real maskera.dev routes in %s",
    (relPath) => {
      const content = read(relPath)
      const urls = [...content.matchAll(/https:\/\/maskera\.dev(\/[^\s)`"'>]*)/g)].map((m) => m[1])
      expect(urls.length).toBeGreaterThan(0)
      const broken = urls
        .map((raw) => raw.replace(/[.,;:]+$/, "").split("#")[0] || "/")
        .filter((path) => path !== "/api/*" && !validPaths.has(path))
      expect(broken).toEqual([])
    },
  )
})

describe("generated HTML shell .gitignore entries", () => {
  it("ignores every top-level prerendered route directory in root .gitignore", () => {
    const gitignore = readFileSync(resolve(__dirname, "../../..", ".gitignore"), "utf8")
    const lines = new Set(gitignore.split(/\r?\n/).map((line) => line.trim()))
    const topSegments = [
      ...new Set(
        PAGE_PATHS.filter((path) => path !== "/").map((path) => path.slice(1).split("/")[0]),
      ),
    ].sort()
    const missing = topSegments
      .map((segment) => `apps/demo/${segment}/`)
      .filter((entry) => !lines.has(entry))
    expect(
      missing,
      "add each generated route directory to root .gitignore so vite.config.ts HTML shells stay untracked",
    ).toEqual([])
  })
})
