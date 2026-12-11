#!/usr/bin/env node
/**
 * Read-only continuous production health, header, TLS, contract & external canary verifier.
 *
 * Checks live production surfaces without performing any writes or mutations:
 *   - maskera.dev core pages + HSTS + strict CSP + X-Frame-Options + nosniff
 *   - app.maskera.dev redirect -> /login (HTTP 200), /extension/terms, /extension/privacy, /api/me
 *   - api.maskera.dev/healthz (database=ok) & /v1/extension/policy (401 + CORS/CORP)
 *   - TLS certificate expiry >= 14 days on all 3 production hosts
 *   - Live benchmark & extension download contract sync
 *   - External AI site selector canary (when sibling maskera-extension is present)
 */
import { execFileSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import tls from "node:tls"
import { fileURLToPath } from "node:url"
import {
  extractStoreUrls,
  verifyStoreUrl,
} from "../../apps/demo/scripts/check-extension-download.mjs"

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..")
const BASELINES = JSON.parse(readFileSync(join(ROOT, "docs/qa-baselines.json"), "utf8"))
const SIBLING_EXT = resolve(ROOT, "../maskera-extension")

function checkTlsDays(host) {
  return new Promise((resolvePromise, rejectPromise) => {
    const socket = tls.connect({ host, port: 443, servername: host, timeout: 10_000 }, () => {
      const cert = socket.getPeerCertificate()
      socket.end()
      if (!cert?.valid_to) {
        rejectPromise(new Error(`No peer certificate for ${host}`))
        return
      }
      const expiresAt = Date.parse(cert.valid_to)
      const daysLeft = Math.floor((expiresAt - Date.now()) / 86_400_000)
      resolvePromise({ host, validTo: cert.valid_to, daysLeft })
    })
    socket.on("error", rejectPromise)
    socket.on("timeout", () => {
      socket.destroy()
      rejectPromise(new Error(`TLS timeout for ${host}`))
    })
  })
}

async function fetchWithTimeout(url, options = {}) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 12_000)
  try {
    return await fetch(url, { ...options, signal: controller.signal })
  } finally {
    clearTimeout(timer)
  }
}

async function main() {
  const jsonMode = process.argv.includes("--json")
  const results = []

  const add = (name, status, detail) => {
    results.push({ name, status, detail })
  }

  // 1. maskera.dev availability, strict security headers, and live store-link crawl
  const liveStoreUrls = new Set()
  for (const path of ["/", "/tjanster", "/en", "/en/services", "/llms.txt"]) {
    const url = `https://maskera.dev${path}`
    try {
      const res = await fetchWithTimeout(url)
      const body = await res.text()
      for (const storeUrl of extractStoreUrls(body)) liveStoreUrls.add(storeUrl)
      if (res.status !== 200) {
        add(`site:${path}`, "fail", `Expected HTTP 200, got ${res.status}`)
        continue
      }
      if (path === "/") {
        const missing = BASELINES.security.requiredDemoHeaders.filter((h) => !res.headers.get(h))
        const csp = res.headers.get("content-security-policy") ?? ""
        if (missing.length > 0) {
          add(`site:${path}`, "fail", `Missing security headers: ${missing.join(", ")}`)
          continue
        }
        if (!csp.includes("connect-src 'self'")) {
          add(`site:${path}`, "fail", `CSP missing connect-src 'self': ${csp}`)
          continue
        }
      }
      add(`site:${path}`, "pass", `HTTP 200`)
    } catch (err) {
      add(`site:${path}`, "fail", err instanceof Error ? err.message : String(err))
    }
  }

  // 1b. Every live browser-store URL linked from production maskera.dev must be public
  for (const storeUrl of liveStoreUrls) {
    const label = `live-store:${new URL(storeUrl).hostname}`
    try {
      const check = await verifyStoreUrl(storeUrl)
      add(label, check.ok ? "pass" : "fail", `${storeUrl} (${check.detail})`)
    } catch (err) {
      add(label, "fail", `${storeUrl} (${err instanceof Error ? err.message : String(err)})`)
    }
  }

  // 2. api.maskera.dev/healthz & /v1/extension/policy
  try {
    const res = await fetchWithTimeout("https://api.maskera.dev/healthz")
    const json = await res.json()
    if (res.status === 200 && json?.status === "ok" && json?.database === "ok") {
      add("api:/healthz", "pass", "HTTP 200 {status:ok, database:ok}")
    } else {
      add("api:/healthz", "fail", `Unexpected HTTP ${res.status}: ${JSON.stringify(json)}`)
    }
  } catch (err) {
    add("api:/healthz", "fail", err instanceof Error ? err.message : String(err))
  }

  try {
    const res = await fetchWithTimeout("https://app.maskera.dev/v1/extension/policy")
    const corp = res.headers.get("cross-origin-resource-policy")
    const acao = res.headers.get("access-control-allow-origin")
    if (res.status === 401 && corp === "cross-origin" && acao === "*") {
      add("api:/v1/extension/policy", "pass", "HTTP 401 with CORS * & CORP cross-origin")
    } else {
      add(
        "api:/v1/extension/policy",
        "fail",
        `Expected 401 + CORS/CORP, got ${res.status} (acao=${acao}, corp=${corp})`,
      )
    }
  } catch (err) {
    add("api:/v1/extension/policy", "fail", err instanceof Error ? err.message : String(err))
  }

  // 3. app.maskera.dev portal pages (follow redirect -> /login must be 200!)
  for (const path of ["/login", "/extension/terms", "/extension/privacy", "/api/me"]) {
    const url = `https://app.maskera.dev${path}`
    try {
      const res = await fetchWithTimeout(url)
      if (res.status === 200) {
        const hsts = res.headers.get("strict-transport-security")
        add(`portal:${path}`, hsts ? "pass" : "fail", hsts ? "HTTP 200 + HSTS" : "Missing HSTS")
      } else {
        add(`portal:${path}`, "fail", `Expected HTTP 200, got ${res.status}`)
      }
    } catch (err) {
      add(`portal:${path}`, "fail", err instanceof Error ? err.message : String(err))
    }
  }

  // 4. TLS certificate expiry >= 14 days on all 3 production hosts
  for (const host of BASELINES.productionHealth.hosts) {
    try {
      const info = await checkTlsDays(host)
      const ok = info.daysLeft >= BASELINES.productionHealth.tlsMinDaysRemaining
      add(
        `tls:${host}`,
        ok ? "pass" : "fail",
        `${info.daysLeft} days remaining (expires ${info.validTo})`,
      )
    } catch (err) {
      add(`tls:${host}`, "fail", err instanceof Error ? err.message : String(err))
    }
  }

  // 5. Live benchmark & extension download sync
  for (const [label, script, args] of [
    ["live:benchmarks", "scripts/check-benchmark-live.mjs", ["--all"]],
    ["live:extension-zip", "apps/demo/scripts/check-extension-download.mjs", []],
  ]) {
    try {
      const out = execFileSync(process.execPath, [join(ROOT, script), ...args], {
        cwd: ROOT,
        encoding: "utf8",
        timeout: 45_000,
      }).trim()
      add(label, "pass", out.split("\n").at(-1) ?? "ok")
    } catch (err) {
      const msg = err?.stderr?.toString()?.trim() || err?.stdout?.toString()?.trim() || String(err)
      add(label, "fail", msg.slice(0, 300))
    }
  }

  // 6. External AI site canary (honestly separates verified vs unverified_gated vs failed)
  const canaryScript = join(SIBLING_EXT, "scripts/canary-ai-sites.ts")
  if (existsSync(canaryScript)) {
    try {
      const raw = execFileSync("bun", ["run", canaryScript, "--json"], {
        cwd: SIBLING_EXT,
        encoding: "utf8",
        timeout: 45_000,
      })
      const parsed = JSON.parse(raw)
      for (const r of parsed.results) {
        add(
          `ai-canary:${r.id}`,
          r.status === "verified"
            ? "pass"
            : r.status === "unverified_gated"
              ? "unverified"
              : "fail",
          r.detail,
        )
      }
    } catch (err) {
      add("ai-canary", "fail", err instanceof Error ? err.message : String(err))
    }
  } else {
    add("ai-canary", "unverified", "Sibling maskera-extension checkout not present")
  }

  const passed = results.filter((r) => r.status === "pass").length
  const failed = results.filter((r) => r.status === "fail").length
  const unverified = results.filter((r) => r.status === "unverified").length
  const report = {
    checkedAt: new Date().toISOString(),
    ok: failed === 0,
    summary: { passed, failed, unverified, total: results.length },
    results,
  }

  if (jsonMode) {
    console.log(JSON.stringify(report, null, 2))
  } else {
    for (const r of results) {
      console.log(`[${r.status.toUpperCase()}] ${r.name}: ${r.detail}`)
    }
    console.log(
      `\nproduction audit: ${failed === 0 ? "PASS" : "FAIL"} (${passed} passed, ${failed} failed, ${unverified} unverified)`,
    )
  }

  if (failed > 0) process.exit(1)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
