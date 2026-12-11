import { describe, expect, it } from "vitest"
import { buildLlmsFullDocument, htmlToMarkdown } from "../scripts/html-to-markdown.mjs"
import { renderRoute, routeInfo } from "../src/entry-server"
import { EXTENSION_BROWSERS } from "../src/extensionBrowsers"
import { PAGE_PATHS } from "../src/paths"

const markdownCache = new Map<string, string>()

function markdownFor(pathname: string): string {
  const cached = markdownCache.get(pathname)
  if (cached !== undefined) return cached
  const rendered = htmlToMarkdown(renderRoute(pathname), routeInfo(pathname))
  markdownCache.set(pathname, rendered)
  return rendered
}

describe("htmlToMarkdown", () => {
  it("turns the home page into a title, summary and the hero copy without the live demo", () => {
    const md = markdownFor("/")
    expect(md.startsWith("# Använd AI utan att dela personuppgifter.\n\n> ")).toBe(true)
    expect(md).toContain("Canonical: https://maskera.dev/ (sv)")
    expect(md).toContain("en: https://maskera.dev/en")
    expect(md).toContain("Markdown: https://maskera.dev/index.md")
    expect(md).toContain("https://maskera.dev/llms.txt")
    expect(md).toContain("Maskera är det lokala skyddslagret framför alla AI-modeller")
    // Interactive regions and chrome are gone
    expect(md).not.toContain("Bo ska bo i Boden")
    expect(md).not.toContain("Kandidat: Sara Lindgren")
    expect(md).not.toContain("Hoppa till huvudinnehållet")
    expect(md).not.toContain("Testa ett exempel")
    expect(md).not.toContain("Kopiera")
    // One hero install link, not one per browser kind that CSS would hide,
    // and the agent link to the docs
    const chromeLive = Boolean(EXTENSION_BROWSERS.find((b) => b.id === "chrome")?.storeUrl)
    if (chromeLive) {
      expect(md.match(/Lägg till i Chrome, gratis/g)?.length).toBe(2)
    } else {
      expect(md).toContain("[Testa direkt](https://maskera.dev/#testa)")
      expect(md).toContain("[Se produkter](https://maskera.dev/tjanster)")
      expect(md).not.toContain("Lägg till i Chrome")
    }
    expect(md).not.toContain("Lägg till i Edge")
    expect(md).toContain("[Koppla till din agent](https://maskera.dev/docs)")
    // The hero title is emitted once, not three times (sr-only + two aria-hidden copies)
    expect(md.match(/Använd AI utan att dela personuppgifter\./g)?.length).toBe(1)
    expect(md.length).toBeGreaterThan(500)
  })

  it("leaves the mock product windows out of the products page", () => {
    const md = markdownFor("/tjanster")
    expect(md).toContain("## Webbläsartillägg")
    expect(md).not.toContain("Ny tråd")
    expect(md).not.toContain("781101-2397")
  })

  it("keeps headings, lists, tables, code and absolute links on the content pages", () => {
    const accuracy = markdownFor("/traffsakerhet")
    expect(accuracy).toMatch(/^\| .+ \|$/m)
    expect(accuracy).toMatch(/^\| -{3,}/m)

    const dev = markdownFor("/en/docs/sdk")
    expect(dev).toContain("```")
    expect(dev).toContain("## ")
    expect(dev).not.toMatch(/\]\(\/[a-z]/)
    expect(dev).toContain("](https://maskera.dev/")
    // Multi-line code blocks keep line breaks instead of smashing .code-line spans together.
    expect(dev).toContain("\nnpm install maskera @huggingface/transformers\n")
    expect(dev).toContain("\nconst recognizer = createNerRecognizer()\n")

    const services = markdownFor("/tjanster")
    expect(services).toContain("\nnpm install maskera @huggingface/transformers\n")
    expect(services).not.toMatch(/\]\([^)]+\)\[/)

    const about = markdownFor("/en/about")
    expect(about.startsWith("# About Maskera")).toBe(true)
    expect(about).toContain("hej@maskera.dev")
    expect(about).toContain("559598-0110")
  })

  it("produces a substantial, clean document for every page without glued text or escaped placeholders", () => {
    for (const page of PAGE_PATHS) {
      const md = markdownFor(page)
      expect(md.length, page).toBeGreaterThan(500)
      expect(md.startsWith("# "), page).toBe(true)
      expect(md, page).not.toContain("<div")
      expect(md, page).not.toContain("<svg")
      expect(md, page).not.toContain("· ·")
      expect(md, page).not.toMatch(/\b(?:i|på|in|at) · \[/)
      // Placeholder tokens render as inline code, never Turndown-escaped `\[NAMN\_1\]`.
      expect(md, page).not.toMatch(/\\\[[A-ZÅÄÖ_]+\\_?\d+\\\]/)
      // Stacked CSS spans (.plan-price, .model-description, .context-masked-label)
      // must keep explicit separators instead of gluing into adjacent words.
      expect(md, page).not.toMatch(/(?:Free|Pro|Team)SEK/)
      expect(md, page).not.toMatch(/Maskera v\d+[A-ZÅÄÖ]/)
      expect(md, page).not.toMatch(/(?:AI:n ser|The AI sees)[^\s:]/)
    }

    const servicesEn = markdownFor("/en/services")
    expect(servicesEn).toContain("Free (SEK 0)")
    expect(servicesEn).toContain("Pro (SEK 149/mo incl. VAT)")
    const chromeLive = Boolean(EXTENSION_BROWSERS.find((b) => b.id === "chrome")?.storeUrl)
    expect(servicesEn).toContain(
      chromeLive ? "[Chrome (Chrome Web Store)](" : "Chrome (Chrome Web Store) · Soon",
    )
    expect(servicesEn).toContain(
      "[Firefox (Firefox Add-ons)](https://addons.mozilla.org/en-US/firefox/addon/maskera/)",
    )
    expect(servicesEn).toContain("Safari (Mac App Store) · Soon")

    const accuracySv = markdownFor("/traffsakerhet")
    expect(accuracySv).toContain("Maskera v28 - ")
    expect(accuracySv).toContain("**AI:n ser:** `[NAMN_1]`")
  }, 15_000)

  it("builds a footer-free llms-full document when stripFooter is enabled", () => {
    const pages = ["/en", "/en/about"].map((path) => {
      const info = routeInfo(path)
      return {
        url: info.url,
        markdown: htmlToMarkdown(renderRoute(path), info, { stripFooter: true }),
      }
    })
    const combined = buildLlmsFullDocument("# Maskera (maskera.dev)\n\nOverview", pages)
    expect(combined).toContain("# Use AI without sharing personal data.")
    expect(combined).toContain("# About Maskera")
    expect(combined).not.toContain("A product by [Hägvall Labs AB]")
  })
})
