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
import { execFile } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import tls from "node:tls"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import {
  extractStoreUrls,
  verifyStoreUrl,
} from "../../apps/demo/scripts/check-extension-download.mjs"

const execFileAsync = promisify(execFile)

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

/**
 * Validates that robots.txt allows Googlebot to crawl the site and machine
 * files (no Disallow directives for Googlebot or *) so X-Robots-Tag: noindex
 * headers remain observable and never trigger "Blocked by robots.txt" or
 * "Indexed, though blocked by robots.txt".
 */
export function validateRobotsTxtForGoogle(robotsTxt) {
  const groups = robotsTxt
    .split(/\r?\n\s*\r?\n/)
    .map((block) =>
      block
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line && !line.startsWith("#")),
    )
    .filter((lines) => lines.some((line) => /^User-agent:/i.test(line)))
    .map((lines) => ({
      agents: lines
        .filter((l) => /^User-agent:/i.test(l))
        .map((l) => l.slice(l.indexOf(":") + 1).trim()),
      rules: lines.filter((l) => !/^User-agent:/i.test(l)),
    }))

  const groupsFor = (agent) => {
    const exact = groups.filter((g) =>
      g.agents.some((a) => a.toLowerCase() === agent.toLowerCase()),
    )
    return exact.length > 0 ? exact : groups.filter((g) => g.agents.includes("*"))
  }

  const problems = []
  for (const agent of ["Googlebot", "*"]) {
    const matched = groupsFor(agent)
    if (matched.length === 0) {
      problems.push(`missing ${agent} group`)
      continue
    }
    const disallows = matched.flatMap((group) =>
      group.rules
        .filter((r) => /^Disallow:/i.test(r))
        .map((r) => r.slice(r.indexOf(":") + 1).trim())
        .filter(Boolean),
    )
    if (disallows.length > 0) {
      problems.push(`${agent} has Disallow rules: ${disallows.join(", ")}`)
    }
    if (!matched.some((group) => group.rules.some((r) => /^Allow:\s*\/$/i.test(r)))) {
      problems.push(`${agent} missing Allow: /`)
    }
  }
  if (!/^Sitemap:\s*https:\/\/maskera\.dev\/sitemap\.xml$/im.test(robotsTxt)) {
    problems.push("missing Sitemap: https://maskera.dev/sitemap.xml")
  }
  return problems.length === 0
    ? { ok: true, detail: "Allow: / with zero Googlebot/* Disallow rules + sitemap" }
    : { ok: false, detail: problems.join("; ") }
}

/**
 * Validates Google indexing headers on live maskera.dev responses:
 * - "canonical-page": must omit X-Robots-Tag, carry bare self rel="canonical" and match expectedContentType if given
 * - "direct-md": must send text/markdown, X-Robots-Tag: googlebot: noindex and rel="alternate"; type="text/html" without rel="canonical"
 * - "machine-noindex": must send X-Robots-Tag: googlebot: noindex (or noindex) without rel="canonical"
 */
export function validateIndexingHeaders(path, headers, mode, expectedContentType = null) {
  const robots = headers.get("x-robots-tag")
  const link = headers.get("link") ?? ""
  const contentType = (headers.get("content-type") ?? "").toLowerCase()
  const problems = []

  if (expectedContentType && !contentType.includes(expectedContentType.toLowerCase())) {
    problems.push(`expected Content-Type ${expectedContentType}, got ${contentType || "none"}`)
  }

  if (mode === "canonical-page") {
    if (robots) problems.push(`unexpected X-Robots-Tag: ${robots}`)
    const expectedCanonical = `<https://maskera.dev${path}>; rel="canonical"`
    if (!link.includes(expectedCanonical)) {
      problems.push(`missing canonical Link ${expectedCanonical}`)
    }
  } else if (mode === "direct-md") {
    if (robots !== "googlebot: noindex") {
      problems.push(`expected X-Robots-Tag: googlebot: noindex, got ${String(robots)}`)
    }
    if (link.includes('rel="canonical"')) {
      problems.push(`direct .md must not pair noindex with rel="canonical" (${link})`)
    }
    if (!link.includes('rel="alternate"; type="text/html"')) {
      problems.push(`missing rel="alternate"; type="text/html" Link (${link})`)
    }
  } else if (mode === "machine-noindex") {
    if (robots !== "googlebot: noindex" && robots !== "noindex") {
      problems.push(`expected X-Robots-Tag noindex, got ${String(robots)}`)
    }
    if (link.includes('rel="canonical"')) {
      problems.push(`noindex machine file must not emit rel="canonical" (${link})`)
    }
  } else {
    problems.push(`unknown validation mode: ${mode}`)
  }

  return problems.length === 0
    ? { ok: true, detail: `${mode} headers valid` }
    : { ok: false, detail: problems.join("; ") }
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

  // 1. maskera.dev availability, strict security headers, and live store-link crawl (parallel)
  const liveStoreUrls = new Set()
  const sitePaths = ["/", "/tjanster", "/en", "/en/services", "/llms.txt"]
  const portalPaths = ["/login", "/extension/terms", "/extension/privacy", "/api/me"]
  const canaryScript = join(SIBLING_EXT, "scripts/canary-ai-sites.ts")

  const siteHeadersByPath = new Map()
  const sitePromise = Promise.all(
    sitePaths.map(async (path) => {
      const url = `https://maskera.dev${path}`
      try {
        const res = await fetchWithTimeout(
          url,
          path === "/" ? { headers: { Accept: "text/html" } } : {},
        )
        const body = await res.text()
        siteHeadersByPath.set(path, { status: res.status, headers: res.headers })
        for (const storeUrl of extractStoreUrls(body)) liveStoreUrls.add(storeUrl)
        if (res.status !== 200) {
          return {
            name: `site:${path}`,
            status: "fail",
            detail: `Expected HTTP 200, got ${res.status}`,
          }
        }
        if (path === "/") {
          const missing = BASELINES.security.requiredDemoHeaders.filter((h) => !res.headers.get(h))
          const csp = res.headers.get("content-security-policy") ?? ""
          if (missing.length > 0) {
            return {
              name: `site:${path}`,
              status: "fail",
              detail: `Missing security headers: ${missing.join(", ")}`,
            }
          }
          if (!csp.includes("connect-src 'self'")) {
            return {
              name: `site:${path}`,
              status: "fail",
              detail: `CSP missing connect-src 'self': ${csp}`,
            }
          }
        }
        return { name: `site:${path}`, status: "pass", detail: "HTTP 200" }
      } catch (err) {
        return {
          name: `site:${path}`,
          status: "fail",
          detail: err instanceof Error ? err.message : String(err),
        }
      }
    }),
  )

  const indexingPromise = Promise.all([
    (async () => {
      try {
        const res = await fetchWithTimeout("https://maskera.dev/robots.txt")
        const body = await res.text()
        if (res.status !== 200) {
          return { name: "seo:robots.txt", status: "fail", detail: `HTTP ${res.status}` }
        }
        const check = validateRobotsTxtForGoogle(body)
        return {
          name: "seo:robots.txt",
          status: check.ok ? "pass" : "fail",
          detail: check.detail,
        }
      } catch (err) {
        return {
          name: "seo:robots.txt",
          status: "fail",
          detail: err instanceof Error ? err.message : String(err),
        }
      }
    })(),
    ...[
      ["/", "canonical-page", { Accept: "text/markdown" }, "seo:/(markdown)", "text/markdown"],
      ["/index.md", "direct-md", {}, "seo:/index.md", "text/markdown"],
      ["/en/security.md", "direct-md", {}, "seo:/en/security.md", "text/markdown"],
      [
        "/.well-known/security.txt",
        "machine-noindex",
        {},
        "seo:/.well-known/security.txt",
        "text/plain",
      ],
    ].map(async ([path, mode, reqHeaders, label, expectedType]) => {
      try {
        const res = await fetchWithTimeout(`https://maskera.dev${path}`, {
          method: "HEAD",
          headers: reqHeaders,
        })
        if (res.status !== 200) {
          return { name: label, status: "fail", detail: `Expected HTTP 200, got ${res.status}` }
        }
        const check = validateIndexingHeaders(path, res.headers, mode, expectedType)
        return { name: label, status: check.ok ? "pass" : "fail", detail: check.detail }
      } catch (err) {
        return {
          name: label,
          status: "fail",
          detail: err instanceof Error ? err.message : String(err),
        }
      }
    }),
  ])

  const apiHealthPromise = (async () => {
    try {
      const res = await fetchWithTimeout("https://api.maskera.dev/healthz")
      const json = await res.json()
      if (res.status === 200 && json?.status === "ok" && json?.database === "ok") {
        return { name: "api:/healthz", status: "pass", detail: "HTTP 200 {status:ok, database:ok}" }
      }
      return {
        name: "api:/healthz",
        status: "fail",
        detail: `Unexpected HTTP ${res.status}: ${JSON.stringify(json)}`,
      }
    } catch (err) {
      return {
        name: "api:/healthz",
        status: "fail",
        detail: err instanceof Error ? err.message : String(err),
      }
    }
  })()

  const apiPolicyPromise = (async () => {
    try {
      const res = await fetchWithTimeout("https://app.maskera.dev/v1/extension/policy")
      const corp = res.headers.get("cross-origin-resource-policy")
      const acao = res.headers.get("access-control-allow-origin")
      if (res.status === 401 && corp === "cross-origin" && acao === "*") {
        return {
          name: "api:/v1/extension/policy",
          status: "pass",
          detail: "HTTP 401 with CORS * & CORP cross-origin",
        }
      }
      return {
        name: "api:/v1/extension/policy",
        status: "fail",
        detail: `Expected 401 + CORS/CORP, got ${res.status} (acao=${acao}, corp=${corp})`,
      }
    } catch (err) {
      return {
        name: "api:/v1/extension/policy",
        status: "fail",
        detail: err instanceof Error ? err.message : String(err),
      }
    }
  })()

  const portalPromise = Promise.all(
    portalPaths.map(async (path) => {
      const url = `https://app.maskera.dev${path}`
      try {
        const res = await fetchWithTimeout(url)
        if (res.status === 200) {
          const hsts = res.headers.get("strict-transport-security")
          return {
            name: `portal:${path}`,
            status: hsts ? "pass" : "fail",
            detail: hsts ? "HTTP 200 + HSTS" : "Missing HSTS",
          }
        }
        return {
          name: `portal:${path}`,
          status: "fail",
          detail: `Expected HTTP 200, got ${res.status}`,
        }
      } catch (err) {
        return {
          name: `portal:${path}`,
          status: "fail",
          detail: err instanceof Error ? err.message : String(err),
        }
      }
    }),
  )

  const tlsPromise = Promise.all(
    BASELINES.productionHealth.hosts.map(async (host) => {
      try {
        const info = await checkTlsDays(host)
        const ok = info.daysLeft >= BASELINES.productionHealth.tlsMinDaysRemaining
        return {
          name: `tls:${host}`,
          status: ok ? "pass" : "fail",
          detail: `${info.daysLeft} days remaining (expires ${info.validTo})`,
        }
      } catch (err) {
        return {
          name: `tls:${host}`,
          status: "fail",
          detail: err instanceof Error ? err.message : String(err),
        }
      }
    }),
  )

  const liveScriptsPromise = Promise.all(
    [
      ["live:benchmarks", "scripts/check-benchmark-live.mjs", ["--all"]],
      ["live:extension-zip", "apps/demo/scripts/check-extension-download.mjs", []],
    ].map(async ([label, script, args]) => {
      try {
        const { stdout } = await execFileAsync(process.execPath, [join(ROOT, script), ...args], {
          cwd: ROOT,
          encoding: "utf8",
          timeout: 45_000,
        })
        return { name: label, status: "pass", detail: stdout.trim().split("\n").at(-1) ?? "ok" }
      } catch (err) {
        const msg =
          err?.stderr?.toString()?.trim() || err?.stdout?.toString()?.trim() || String(err)
        return { name: label, status: "fail", detail: msg.slice(0, 300) }
      }
    }),
  )

  const canaryPromise = existsSync(canaryScript)
    ? (async () => {
        try {
          const { stdout: raw } = await execFileAsync("bun", ["run", canaryScript, "--json"], {
            cwd: SIBLING_EXT,
            encoding: "utf8",
            timeout: 45_000,
          })
          return { ok: true, parsed: JSON.parse(raw) }
        } catch (err) {
          return { ok: false, err }
        }
      })()
    : Promise.resolve(null)

  const siteRows = await sitePromise
  const reusedSiteSeoRows = [
    ["/", "canonical-page", "seo:/(html)", "text/html"],
    ["/llms.txt", "machine-noindex", "seo:/llms.txt", "text/plain"],
  ].map(([path, mode, label, expectedType]) => {
    const hit = siteHeadersByPath.get(path)
    if (hit?.status !== 200) {
      return {
        name: label,
        status: "fail",
        detail: `Expected HTTP 200, got ${hit ? hit.status : "request failed"}`,
      }
    }
    const check = validateIndexingHeaders(path, hit.headers, mode, expectedType)
    return { name: label, status: check.ok ? "pass" : "fail", detail: check.detail }
  })
  const storePromise = Promise.all(
    [...liveStoreUrls].map(async (storeUrl) => {
      const label = `live-store:${new URL(storeUrl).hostname}`
      try {
        const check = await verifyStoreUrl(storeUrl)
        return {
          name: label,
          status: check.ok ? "pass" : "fail",
          detail: `${storeUrl} (${check.detail})`,
        }
      } catch (err) {
        return {
          name: label,
          status: "fail",
          detail: `${storeUrl} (${err instanceof Error ? err.message : String(err)})`,
        }
      }
    }),
  )

  const [
    indexingRows,
    storeRows,
    apiHealthRow,
    apiPolicyRow,
    portalRows,
    tlsRows,
    liveScriptRows,
    canaryOut,
  ] = await Promise.all([
    indexingPromise,
    storePromise,
    apiHealthPromise,
    apiPolicyPromise,
    portalPromise,
    tlsPromise,
    liveScriptsPromise,
    canaryPromise,
  ])

  for (const row of [
    ...siteRows,
    ...reusedSiteSeoRows,
    ...indexingRows,
    ...storeRows,
    apiHealthRow,
    apiPolicyRow,
    ...portalRows,
    ...tlsRows,
    ...liveScriptRows,
  ]) {
    add(row.name, row.status, row.detail)
  }

  // 6. External AI site canary (honestly separates verified vs unverified_gated vs failed)
  if (canaryOut) {
    if (canaryOut.ok) {
      for (const r of canaryOut.parsed.results) {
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
    } else {
      const err = canaryOut.err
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

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err)
    process.exit(1)
  })
}
