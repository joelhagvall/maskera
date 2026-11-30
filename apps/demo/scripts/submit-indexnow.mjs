#!/usr/bin/env node
/**
 * Submits every canonical URL in apps/demo/public/sitemap.xml to IndexNow
 * (Bing, ChatGPT Search, Copilot, DuckDuckGo, Yandex, Seznam) using the public
 * verification key served at https://maskera.dev/indexnow-key.txt.
 *
 * Usage:
 *   node apps/demo/scripts/submit-indexnow.mjs --dry-run
 *   pnpm --filter @maskera/demo run seo:indexnow
 */
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"

const DEMO_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)))
const INDEXNOW_ENDPOINT = "https://api.indexnow.org/indexnow"
const HOST = "maskera.dev"
const KEY_LOCATION = `https://${HOST}/indexnow-key.txt`

export function buildIndexNowPayload(demoRoot = DEMO_ROOT) {
  const key = readFileSync(resolve(demoRoot, "public/indexnow-key.txt"), "utf8").trim()
  if (!/^[a-f0-9]{32}$/.test(key)) {
    throw new Error(
      `Invalid IndexNow key in public/indexnow-key.txt: expected 32 lowercase hex chars`,
    )
  }
  const sitemap = readFileSync(resolve(demoRoot, "public/sitemap.xml"), "utf8")
  const urlList = [...sitemap.matchAll(/<loc>(https:\/\/maskera\.dev[^<]*)<\/loc>/g)].map(
    (m) => m[1],
  )
  if (urlList.length === 0) {
    throw new Error("No maskera.dev <loc> URLs found in public/sitemap.xml")
  }
  return {
    host: HOST,
    key,
    keyLocation: KEY_LOCATION,
    urlList,
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const dryRun = process.argv.includes("--dry-run")
  const payload = buildIndexNowPayload()
  if (dryRun) {
    console.log(JSON.stringify(payload, null, 2))
    process.exit(0)
  }
  const response = await fetch(INDEXNOW_ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify(payload),
  })
  if (response.status !== 200 && response.status !== 202) {
    const body = await response.text().catch(() => "")
    console.error(`IndexNow failed: HTTP ${response.status} ${body}`)
    process.exit(1)
  }
  console.log(`IndexNow accepted ${payload.urlList.length} URLs (HTTP ${response.status})`)
}
