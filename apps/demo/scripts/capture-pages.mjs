#!/usr/bin/env node
/**
 * Full-page screenshots of every page in public/sitemap.xml, desktop and
 * mobile, plus one contact sheet per viewport, for reviewing the whole site
 * side by side (symmetry, colour, coherence) instead of page by page.
 *
 * The page list comes from the sitemap, which paths.ts keeps in step, so a
 * new page is captured without touching this script.
 *
 * Prereq, once:
 *   pnpm --filter @maskera/demo exec playwright install chromium
 *
 * Run against a running dev server or preview (default http://127.0.0.1:5179):
 *   pnpm --filter @maskera/demo capture:pages [--base=URL] [--lang=sv|en|all] [--theme=light|dark]
 *     [--only=/tjanster,/en/services] [--save-baseline=PATH] [--baseline=PATH]
 *
 * --only keeps just the listed sitemap paths (after --lang), for checking one
 * page before and after an edit without shooting the whole site.
 * --save-baseline writes metrics.json to PATH; --baseline compares current
 * page geometry (h1 size, TOC rail box, height, overflow, console errors)
 * against PATH and exits non-zero on regression.
 *
 * Writes to reports/pages/ (gitignored): <viewport>-<slug>.png,
 * sheet-<viewport>.html (a contact sheet with every page in one row) and
 * metrics.json (h1 size, TOC rail box, page height, sideways overflow per
 * page), so symmetry is compared in numbers, not by eye. Exits non-zero when
 * a page scrolls sideways.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { chromium } from "playwright"

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)))
const OUT = join(ROOT, "reports", "pages")

export const VIEWPORTS = [
  { id: "desktop", width: 1440, height: 900, isMobile: false },
  {
    id: "mobile",
    width: 390,
    height: 844,
    isMobile: true,
    // Match a phone user agent so theme-init.js sets html[data-browser="mobile"]
    // and prova checks the real phone CTA rather than desktop Chrome's.
    userAgent:
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
  },
]

function arg(name, fallback) {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`))
  return hit ? hit.slice(name.length + 3) : fallback
}

/** Sitemap paths for the chosen language: sv = the root locale, en = /en. */
export function sitemapPaths(xml, lang) {
  const all = [...xml.matchAll(/hreflang="(sv|en)" href="https:\/\/maskera\.dev([^"]*)"/g)].map(
    (m) => ({ lang: m[1], path: m[2] || "/" }),
  )
  const unique = [...new Map(all.map((p) => [`${p.lang}${p.path}`, p])).values()]
  return unique.filter((p) => lang === "all" || p.lang === lang).map((p) => p.path)
}

/**
 * Load every image before the full-page screenshot, lazy ones included: a
 * full-page capture never scrolls, so a loading="lazy" image below the fold
 * would show as an empty frame. Returns the src of every shown image that
 * still has no pixels, which the run reports as an error.
 */
export async function loadEveryImage(page) {
  return page.evaluate(async () => {
    const images = [...document.images]
    for (const img of images) img.loading = "eager"
    const settled = (img) =>
      img.complete
        ? null
        : new Promise((done) => {
            img.addEventListener("load", done, { once: true })
            img.addEventListener("error", done, { once: true })
          })
    const timeout = new Promise((done) => setTimeout(done, 10_000))
    await Promise.race([Promise.all(images.map(settled)), timeout])
    return images
      .filter((img) => getComputedStyle(img).display !== "none" && img.naturalWidth === 0)
      .map((img) => img.getAttribute("src"))
  })
}

/** Keep only the comma-separated `only` paths; an empty list keeps them all. */
export function onlyPaths(paths, only, lang = "sv") {
  const wanted = only
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean)
  if (wanted.length === 0) return paths
  const unknown = wanted.filter((p) => !paths.includes(p))
  if (unknown.length > 0) {
    // prova and this script check one locale per run (--lang, default sv).
    const hint =
      lang === "sv" ? " (English pages need --lang=en)" : " (Swedish pages need --lang=sv)"
    throw new Error(`--only paths not in the ${lang} sitemap: ${unknown.join(", ")}${hint}`)
  }
  return paths.filter((p) => wanted.includes(p))
}

function metricKey(m) {
  return `${m.viewport}|${m.theme}|${m.path}`
}

/**
 * Pure geometry/regression comparator between two capture-pages metrics arrays.
 * Non-vacuous: rejects empty baseline or current inputs instead of passing silently.
 */
export function diffPageMetrics(baseline, current, options = {}) {
  const {
    heightTolerancePct = 5,
    heightTolerancePx = 24,
    railTolerancePx = 4,
    partial = false,
  } = options

  const regressions = []
  if (!Array.isArray(baseline) || baseline.length === 0) {
    regressions.push({ key: "baseline", reason: "baseline metrics list is empty" })
    return { checkedCount: 0, regressions }
  }
  if (!Array.isArray(current) || current.length === 0) {
    regressions.push({ key: "current", reason: "current metrics list is empty" })
    return { checkedCount: 0, regressions }
  }

  const baseByKey = new Map(baseline.map((m) => [metricKey(m), m]))
  const currentByKey = new Map(current.map((m) => [metricKey(m), m]))
  let checkedCount = 0

  for (const cur of current) {
    const key = metricKey(cur)
    const base = baseByKey.get(key)
    if (!base) {
      regressions.push({ key, reason: "page missing from baseline (re-save baseline to include)" })
      continue
    }
    checkedCount += 1

    if (base.h1 !== cur.h1) {
      regressions.push({ key, reason: `h1 fontSize changed ${base.h1} -> ${cur.h1}` })
    }

    if ((base.rail === null) !== (cur.rail === null)) {
      regressions.push({
        key,
        reason: `toc-rail presence changed (${base.rail ? "present" : "absent"} -> ${cur.rail ? "present" : "absent"})`,
      })
    } else if (base.rail && cur.rail) {
      for (const axis of ["left", "right", "top"]) {
        const delta = cur.rail[axis] - base.rail[axis]
        if (Math.abs(delta) > railTolerancePx) {
          regressions.push({
            key,
            reason: `toc-rail.${axis} shifted ${base.rail[axis]} -> ${cur.rail[axis]} (${delta > 0 ? "+" : ""}${delta}px, limit +/-${railTolerancePx}px)`,
          })
        }
      }
    }

    const allowedHeightDelta = Math.max(
      heightTolerancePx,
      Math.round(base.height * (heightTolerancePct / 100)),
    )
    const heightDelta = cur.height - base.height
    if (Math.abs(heightDelta) > allowedHeightDelta) {
      regressions.push({
        key,
        reason: `height drifted ${base.height}px -> ${cur.height}px (${heightDelta > 0 ? "+" : ""}${heightDelta}px, limit +/-${allowedHeightDelta}px)`,
      })
    }

    if (cur.overflowX > 0) {
      regressions.push({ key, reason: `sideways overflow ${cur.overflowX}px` })
    }
    if ((cur.consoleErrors?.length ?? 0) > 0) {
      regressions.push({ key, reason: `console/image errors (${cur.consoleErrors.length})` })
    }
  }

  if (!partial) {
    for (const base of baseline) {
      const key = metricKey(base)
      if (!currentByKey.has(key)) {
        regressions.push({ key, reason: "baseline page missing from current capture" })
      }
    }
  }

  return { checkedCount, regressions }
}

export function chromiumLaunchOptions(env = process.env) {
  const executablePath =
    env.DEMO_E2E_CHROME_BIN?.trim() ||
    env.CHROME_PATH?.trim() ||
    env.PUPPETEER_EXECUTABLE_PATH?.trim()
  if (executablePath) {
    return { executablePath, args: ["--no-sandbox", "--disable-dev-shm-usage"] }
  }
  return {}
}

function slug(path) {
  return path === "/" ? "hem" : path.replace(/^\//, "").replaceAll("/", "-")
}

async function main() {
  const base = arg("base", "http://127.0.0.1:5179").replace(/\/$/, "")
  const lang = arg("lang", "sv")
  const theme = arg("theme", "light")
  const only = arg("only", "")
  const saveBaseline = arg("save-baseline", "")
  const baselinePath = arg("baseline", "")
  const heightTolerancePct = Number(arg("height-tolerance-pct", "5"))
  const paths = onlyPaths(
    sitemapPaths(readFileSync(join(ROOT, "public", "sitemap.xml"), "utf8"), lang),
    only,
    lang,
  )
  if (paths.length === 0) throw new Error(`no sitemap pages for --lang=${lang} --only=${only}`)
  mkdirSync(OUT, { recursive: true })

  const metrics = []
  const launchOpts = chromiumLaunchOptions()
  const browser = launchOpts.executablePath
    ? await chromium.launch(launchOpts)
    : await chromium.launch().catch(() => chromium.launch({ channel: "chrome" }))
  try {
    for (const vp of VIEWPORTS) {
      const context = await browser.newContext({
        viewport: { width: vp.width, height: vp.height },
        deviceScaleFactor: 1,
        isMobile: vp.isMobile,
        hasTouch: vp.isMobile,
        ...(vp.userAgent ? { userAgent: vp.userAgent } : {}),
        colorScheme: theme,
        reducedMotion: "reduce",
      })
      const page = await context.newPage()
      const pageErrors = []
      page.on("pageerror", (err) => pageErrors.push(`pageerror: ${err.message}`))
      page.on("console", (msg) => {
        if (msg.type() === "error") pageErrors.push(`console.error: ${msg.text()}`)
      })
      const shots = []
      for (const path of paths) {
        const beforeCount = pageErrors.length
        await page.goto(`${base}${path}`, { waitUntil: "networkidle" })
        await page.evaluate((t) => {
          document.documentElement.dataset.theme = t
        }, theme)
        const metric = await page.evaluate(() => {
          const box = (el) => {
            if (!el) return null
            const b = el.getBoundingClientRect()
            return {
              left: Math.round(b.left),
              right: Math.round(b.right),
              top: Math.round(b.top + scrollY),
            }
          }
          const h1 = document.querySelector("h1")
          return {
            h1: h1 ? getComputedStyle(h1).fontSize : null,
            rail: box(document.querySelector(".toc-rail")),
            height: document.documentElement.scrollHeight,
            overflowX: document.documentElement.scrollWidth - innerWidth,
          }
        })
        const brokenImages = await loadEveryImage(page)
        for (const src of brokenImages) pageErrors.push(`image did not load: ${src}`)
        const routeErrors = pageErrors.slice(beforeCount)
        metrics.push({ viewport: vp.id, theme, path, ...metric, consoleErrors: routeErrors })
        const file = `${vp.id}-${slug(path)}.png`
        await page.screenshot({ path: join(OUT, file), fullPage: true })
        shots.push({ path, file })
        process.stdout.write(`${vp.id} ${path}\n`)
      }
      await context.close()
      const cells = shots
        .map(
          (s) =>
            `<figure><figcaption>${s.path}</figcaption><img src="${s.file}" alt="${s.path}"></figure>`,
        )
        .join("\n")
      writeFileSync(
        join(OUT, `sheet-${vp.id}.html`),
        `<!doctype html><meta charset="utf-8"><title>maskera ${vp.id}</title>
<style>
body{margin:0;padding:24px;background:#e9e9ec;font:13px system-ui;display:flex;gap:24px;align-items:flex-start;width:max-content}
figure{margin:0;width:${vp.width}px}figcaption{margin:0 0 8px;font-weight:600}
img{display:block;width:100%;box-shadow:0 1px 4px rgb(0 0 0/.15)}
</style>
${cells}`,
      )
    }
  } finally {
    await browser.close()
  }
  writeFileSync(join(OUT, "metrics.json"), `${JSON.stringify(metrics, null, 2)}\n`)
  process.stdout.write(`wrote ${OUT}\n`)
  if (saveBaseline) {
    const absBaseline = resolve(saveBaseline)
    mkdirSync(dirname(absBaseline), { recursive: true })
    writeFileSync(absBaseline, `${JSON.stringify(metrics, null, 2)}\n`)
    process.stdout.write(`saved baseline ${absBaseline} (${metrics.length} entries)\n`)
  }
  if (baselinePath) {
    const absBaseline = resolve(baselinePath)
    const baseline = JSON.parse(readFileSync(absBaseline, "utf8"))
    const diff = diffPageMetrics(baseline, metrics, {
      heightTolerancePct,
      partial: Boolean(only),
    })
    writeFileSync(join(OUT, "diff.json"), `${JSON.stringify(diff, null, 2)}\n`)
    if (diff.checkedCount === 0 || diff.regressions.length > 0) {
      for (const r of diff.regressions) {
        process.stderr.write(`regression [${r.key}]: ${r.reason}\n`)
      }
      process.exitCode = 1
    } else {
      process.stdout.write(
        `baseline diff: PASS (${diff.checkedCount} page(s) within +/-${heightTolerancePct}% height tolerance)\n`,
      )
    }
  }
  const overflowing = metrics.filter((m) => m.overflowX > 0)
  if (overflowing.length > 0) {
    for (const m of overflowing)
      process.stderr.write(`${m.viewport} ${m.path} scrolls sideways by ${m.overflowX}px\n`)
    process.exitCode = 1
  }
  const withErrors = metrics.filter((m) => (m.consoleErrors?.length ?? 0) > 0)
  if (withErrors.length > 0) {
    for (const m of withErrors) {
      for (const err of m.consoleErrors) {
        process.stderr.write(`${m.viewport} (${m.theme}) ${m.path} ${err}\n`)
      }
    }
    process.exitCode = 1
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await main()
}
