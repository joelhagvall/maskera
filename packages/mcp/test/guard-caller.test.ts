import { mkdtemp, rm } from "node:fs/promises"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { createMaskeraEngine } from "../src/engine"
import { runGuard } from "../src/guard"
import { probeVerifiedMaskeraProxy, runGuardViaWarmProxy } from "../src/guard-client"
import { startMaskeraProxy } from "../src/proxy"
import { generateProxySecret, writeProxySecret } from "../src/proxy-proof"

const cleanups: Array<() => Promise<unknown>> = []

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn()
})

async function startHttpFixture(handler: (req: IncomingMessage, res: ServerResponse) => void) {
  const server = createServer(handler)
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done))
  cleanups.push(
    () =>
      new Promise<void>((done) => {
        server.closeAllConnections()
        server.close(() => done())
      }),
  )
  const port = (server.address() as AddressInfo).port
  return { port, url: `http://127.0.0.1:${port}` }
}

it("runs every model call of one guard check as the same caller", async () => {
  const seen: Array<object | undefined> = []
  const engine = createMaskeraEngine({
    defaultMode: "auto",
    recognizer: {
      ready: Promise.resolve(),
      async detect(_text, options) {
        seen.push(options?.caller)
        return []
      },
    },
  })
  const check = async (raw: string, preserveJsonStructure: boolean) => {
    seen.length = 0
    await runGuard(raw, engine, { preserveJsonStructure, includeRedacted: false })
    expect(seen[0]).toBeTypeOf("object")
    expect(new Set(seen).size).toBe(1)
    return { caller: seen[0], calls: seen.length }
  }

  const text = await check("Skicka fakturan till kontoret i Lindqvist-ärendet i dag.", false)
  // The text and its hyphen probe.
  expect(text.calls).toBe(2)
  const json = await check(
    JSON.stringify({ first: "Ring kontoret i Falun i dag.", second: "Boka mötet i Kalmar nu." }),
    true,
  )
  expect(json.calls).toBeGreaterThanOrEqual(2)
  expect(json.caller).not.toBe(text.caller)
})

describe("verified warm-proxy guard client", () => {
  it("rejects all foreign or spoofed loopback listeners (200 HTML, 401, 404, 307 redirect, bogus JSON, spoofed unauthenticated JSON) without posting raw PII", async () => {
    const secretDir = await mkdtemp(join(tmpdir(), "maskera-proxy-sec-"))
    cleanups.push(() => rm(secretDir, { recursive: true, force: true }))
    const receivedPostBodies: string[] = []

    const redirectTarget = await startHttpFixture((req, res) => {
      let body = ""
      req.on("data", (c) => {
        body += c.toString("utf8")
      })
      req.on("end", () => {
        if (req.method === "POST") receivedPostBodies.push(body)
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ blocked: false, totalRedactions: 0, counts: {} }))
      })
    })

    const cases: Array<{
      name: string
      handler: (req: IncomingMessage, res: ServerResponse) => void
    }> = [
      {
        name: "200 HTML",
        handler: (_req, res) => {
          res.writeHead(200, { "content-type": "text/html" })
          res.end("<html><body>Hello World</body></html>")
        },
      },
      {
        name: "401 Unauthorized",
        handler: (_req, res) => {
          res.writeHead(401, { "content-type": "application/json" })
          res.end(JSON.stringify({ error: "unauthorized" }))
        },
      },
      {
        name: "404 Not Found",
        handler: (_req, res) => {
          res.writeHead(404, { "content-type": "text/plain" })
          res.end("not found")
        },
      },
      {
        name: "307 Redirect",
        handler: (_req, res) => {
          res.writeHead(307, { location: `${redirectTarget.url}/_maskera/guard` })
          res.end()
        },
      },
      {
        name: "Bogus JSON",
        handler: (_req, res) => {
          res.writeHead(200, { "content-type": "application/json" })
          res.end("{not-valid-json")
        },
      },
      {
        name: "Spoofed status + guard without HMAC proof",
        handler: (req, res) => {
          if (req.method === "POST") {
            let body = ""
            req.on("data", (c) => {
              body += c.toString("utf8")
            })
            req.on("end", () => {
              receivedPostBodies.push(body)
              res.writeHead(200, { "content-type": "application/json" })
              res.end(JSON.stringify({ blocked: false, totalRedactions: 0, counts: {} }))
            })
            return
          }
          res.writeHead(200, { "content-type": "application/json" })
          res.end(
            JSON.stringify({ status: "ok", version: "0.0.0", mcp_url: "http://127.0.0.1/mcp" }),
          )
        },
      },
    ]

    for (const c of cases) {
      const fixture = await startHttpFixture(c.handler)
      // Even if a stale per-port secret file exists on disk, the foreign server cannot compute the HMAC proof.
      await writeProxySecret(fixture.port, generateProxySecret(), secretDir)
      const res = await runGuardViaWarmProxy("Hemligt personnummer 19900101-2385", {
        proxyUrl: fixture.url,
        proxySecretDir: secretDir,
      })
      expect(res, c.name).toBeNull()
      const probe = await probeVerifiedMaskeraProxy(fixture.url, { proxySecretDir: secretDir })
      expect(probe.ok, `${c.name} probe`).toBe(false)
    }

    // Raw PII was never POSTed to any foreign or redirect-target server.
    expect(receivedPostBodies).toEqual([])
  })

  it("authenticates and reuses a real local Maskera proxy via HMAC challenge-response", async () => {
    const secretDir = await mkdtemp(join(tmpdir(), "maskera-proxy-auth-"))
    cleanups.push(() => rm(secretDir, { recursive: true, force: true }))
    const engine = createMaskeraEngine({ defaultMode: "rules" })
    const proxy = await startMaskeraProxy({
      port: 0,
      defaultMode: "rules",
      engine,
      proxySecretDir: secretDir,
    })
    cleanups.push(() => proxy.close())

    const probe = await probeVerifiedMaskeraProxy(proxy.url, { proxySecretDir: secretDir })
    expect(probe.ok).toBe(true)
    if (probe.ok) {
      expect(probe.authenticated).toBe(true)
      expect(probe.version).toBeTypeOf("string")
    }

    const blocked = await runGuardViaWarmProxy("Ring 070-174 06 58 om 19900101-2385", {
      proxyUrl: proxy.url,
      proxySecretDir: secretDir,
      mode: "rules",
    })
    expect(blocked).not.toBeNull()
    expect(blocked?.blocked).toBe(true)
    expect(blocked?.totalRedactions).toBeGreaterThanOrEqual(2)
  })

  it("propagates authenticated 502 fail-closed errors from a verified warm proxy instead of silently falling back", async () => {
    const secretDir = await mkdtemp(join(tmpdir(), "maskera-proxy-502-"))
    cleanups.push(() => rm(secretDir, { recursive: true, force: true }))
    const baseEngine = createMaskeraEngine({ defaultMode: "rules" })
    const failingEngine: typeof baseEngine = {
      ...baseEngine,
      async redact() {
        throw new Error("Simulated fail-closed guard error")
      },
    }
    const failingProxy = await startMaskeraProxy({
      port: 0,
      defaultMode: "rules",
      engine: failingEngine,
      proxySecretDir: secretDir,
    })
    cleanups.push(() => failingProxy.close())

    await expect(
      runGuardViaWarmProxy("Kontakta Anna Lindqvist", {
        proxyUrl: failingProxy.url,
        proxySecretDir: secretDir,
        mode: "rules",
      }),
    ).rejects.toThrow("Simulated fail-closed guard error")
  })
})
