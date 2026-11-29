#!/usr/bin/env node
/**
 * Render Maskera's Swedish 4:5 (1080x1350) LinkedIn carousel as a single
 * upload-ready PDF plus individual slide PNGs in .tmp/distribution-drafts/carousel/.
 *
 * Prereq, once:
 *   pnpm --filter @maskera/demo exec playwright install chromium
 *
 * Run:
 *   pnpm distribution:carousel
 */
import { mkdirSync } from "node:fs"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { chromium } from "playwright"
import { buildCarouselDocumentHtml, buildCarouselSlides } from "./linkedin-carousel.mjs"

const DEMO_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)))
const REPO_ROOT = resolve(DEMO_ROOT, "..", "..")

const outIdx = process.argv.indexOf("--out")
const outDir =
  outIdx >= 0
    ? resolve(process.argv[outIdx + 1])
    : join(REPO_ROOT, ".tmp", "distribution-drafts", "carousel")

mkdirSync(outDir, { recursive: true })

const slides = buildCarouselSlides()
const html = buildCarouselDocumentHtml(slides)

const browser = await chromium.launch()
try {
  const page = await browser.newPage({ viewport: { width: 1080, height: 1350 } })
  await page.setContent(html, { waitUntil: "load" })
  await page.evaluate(() => document.fonts.ready)

  const pdfPath = join(outDir, "maskera-linkedin-carousel.pdf")
  await page.pdf({
    path: pdfPath,
    width: "1080px",
    height: "1350px",
    printBackground: true,
    preferCSSPageSize: true,
  })
  console.log(`wrote ${pdfPath}`)

  const slideLocators = page.locator("section.slide")
  const count = await slideLocators.count()
  for (let i = 0; i < count; i++) {
    const pngPath = join(outDir, `slide-${i + 1}.png`)
    await slideLocators.nth(i).screenshot({ path: pngPath })
    console.log(`wrote ${pngPath}`)
  }
} finally {
  await browser.close()
}
