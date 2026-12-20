import { createServer as createHttpServer } from "node:http"
import { connect } from "node:net"
import { describe, expect, it } from "vitest"
import { renderInspectorHtml, startMaskeraProxy } from "../src/index"

function createRng(seed: number) {
  let s = seed >>> 0
  return {
    next(): number {
      s = (s + 0x6d2b79f5) | 0
      let t = Math.imul(s ^ (s >>> 15), 1 | s)
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
      return ((t ^ (t >>> 14)) >>> 0) / 0x100000000
    },
    int(min: number, max: number): number {
      return min + Math.floor(this.next() * (max - min + 1))
    },
    pick<T>(items: readonly T[]): T {
      return items[this.int(0, items.length - 1)] as T
    },
  }
}

async function rawHttpRequest(port: number, rawRequest: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const sock = connect({ host: "127.0.0.1", port }, () => {
      sock.write(rawRequest)
    })
    let data = ""
    sock.setEncoding("utf8")
    sock.on("data", (chunk) => {
      data += chunk
    })
    sock.on("end", () => resolve(data))
    sock.on("error", reject)
  })
}

describe("@maskera/mcp Round-3 local HTTP proxy & inspector security", () => {
  it("blocks DNS rebinding, missing Host, non-http Origin, cross-site SSE/approvals, and malformed approval IDs", async () => {
    const receivedHeaders: Record<string, string | string[] | undefined>[] = []
    const upstream = createHttpServer((req, res) => {
      receivedHeaders.push({ ...req.headers })
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ ok: true }))
    })
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve))
    const upAddr = upstream.address()
    const upPort = typeof upAddr === "object" && upAddr ? upAddr.port : 0

    const proxy = await startMaskeraProxy({
      port: 0,
      defaultMode: "rules",
      upstream: `http://127.0.0.1:${upPort}`,
    })

    try {
      const approval = proxy.approvals.create({
        tool: "maskera_restore",
        reason: "Approve PII restore",
        placeholderCount: 1,
        execute: async () => ({ restored: "19900101-2385" }),
      })

      // 1. Missing Host header (HTTP/1.0) on inspector routes must be rejected with 403.
      for (const path of ["/_maskera", "/_maskera/events", "/_maskera/approvals", "/healthz"]) {
        const raw = await rawHttpRequest(
          proxy.port,
          `GET ${path} HTTP/1.0\r\nConnection: close\r\n\r\n`,
        )
        expect(raw.startsWith("HTTP/1.1 403")).toBe(true)
      }

      // 2. DNS rebinding Host headers must be rejected with 403.
      for (const badHost of [
        "evil.com",
        `evil.com:${proxy.port}`,
        `127.0.0.1.evil.com:${proxy.port}`,
        `127.0.0.1:${proxy.port + 1}`,
      ]) {
        const raw = await rawHttpRequest(
          proxy.port,
          `GET /_maskera/approvals HTTP/1.1\r\nHost: ${badHost}\r\nConnection: close\r\n\r\n`,
        )
        expect(raw.startsWith("HTTP/1.1 403")).toBe(true)
      }

      // 3. Cross-origin / non-http Origin / cross-site Sec-Fetch-Site on approvals, events, vault, and POST decide.
      const badOrigins = [
        "https://evil.com",
        "http://evil.com",
        `ftp://127.0.0.1:${proxy.port}`,
        `ws://127.0.0.1:${proxy.port}`,
        `http://attacker@127.0.0.1:${proxy.port}`,
        "null",
      ]
      for (const origin of badOrigins) {
        const resDecide = await fetch(`${proxy.url}/_maskera/approvals/${approval.id}/approve`, {
          method: "POST",
          headers: { "x-maskera-action": "decide", origin },
        })
        expect(resDecide.status).toBe(403)

        const resEvents = await fetch(`${proxy.url}/_maskera/events`, {
          headers: { origin },
        })
        expect(resEvents.status).toBe(403)

        const resList = await fetch(`${proxy.url}/_maskera/approvals`, {
          headers: { origin },
        })
        expect(resList.status).toBe(403)

        const resVault = await fetch(`${proxy.url}/_maskera/vault`, {
          headers: { "x-maskera-reveal": "1", origin },
        })
        expect(resVault.status).toBe(403)
      }

      // Cross-site Sec-Fetch-Site blocked even without Origin header.
      const resCrossSite = await fetch(`${proxy.url}/_maskera/approvals/${approval.id}/approve`, {
        method: "POST",
        headers: { "x-maskera-action": "decide", "sec-fetch-site": "cross-site" },
      })
      expect(resCrossSite.status).toBe(403)

      // Approval must still be pending after all forged attempts.
      expect((await proxy.approvals.resume(approval.id)).status).toBe("pending")

      // 4. Malformed percent-encoding in approval id returns 400 (never 502).
      const resMalformed = await fetch(`${proxy.url}/_maskera/approvals/%E0%A4%A/approve`, {
        method: "POST",
        headers: { "x-maskera-action": "decide" },
      })
      expect(resMalformed.status).toBe(400)

      // 5. RFC 7230 hop-by-hop Connection directive strips named headers before forwarding upstream.
      // Use raw TCP so Node/undici fetch does not strip the Connection header before the proxy sees it.
      const resFwdRaw = await rawHttpRequest(
        proxy.port,
        `GET /v1/models HTTP/1.1\r\nHost: 127.0.0.1:${proxy.port}\r\nConnection: x-hop-secret, close\r\nX-Hop-Secret: should-not-forward\r\nX-Keep-Me: ok\r\n\r\n`,
      )
      expect(resFwdRaw).toMatch(/^HTTP\/1\.1 200\b/)
      expect(receivedHeaders).toHaveLength(1)
      expect(receivedHeaders[0]?.["x-hop-secret"]).toBeUndefined()
      expect(receivedHeaders[0]?.["x-keep-me"]).toBe("ok")
    } finally {
      await proxy.close()
      await new Promise<void>((resolve) => upstream.close(() => resolve()))
    }
  })

  it("renderInspectorHtml sanitizes hostile url, mcpUrl, and defaultMode values (1,000 cases)", () => {
    const rng = createRng(0x3033_0001)
    // Only the fixed, local icon markup may appear. Inputs cannot add or alter tags.
    const expectedTags = renderInspectorHtml({ url: "", defaultMode: "", restoreResponses: false })
      .split("<script>")[0]
      ?.match(/<[^>]+>/g)
    const payloads = [
      "<script>alert(1)</script>",
      '"><img src=x onerror=alert(1)>',
      "';alert(1);//",
      `\`$${"{alert(1)}"}\``,
      "http://127.0.0.1:8787\r\n<script>x</script>",
      "rules\\</script><svg onload=alert(1)>",
    ]

    for (let i = 0; i < 1_000; i++) {
      const url = rng.pick(payloads) + (i % 3 === 0 ? rng.pick(payloads) : "")
      const mcpUrl = rng.pick(payloads)
      const defaultMode = rng.pick(payloads)
      const html = renderInspectorHtml({
        url,
        mcpUrl,
        defaultMode,
        restoreResponses: i % 2 === 0,
      })

      // Never inject raw tags or unescaped script breakouts into the header or script literal.
      const scriptIdx = html.indexOf("<script>")
      const headerHtml = html.slice(0, scriptIdx)
      expect(headerHtml).not.toContain("<script>")
      expect(headerHtml).not.toContain("<img")
      expect(headerHtml.match(/<[^>]+>/g)).toEqual(expectedTags)
      expect(html.match(/<script>/g)).toHaveLength(1)
      expect(html.match(/<\/script>/g)).toHaveLength(1)
    }
  })
})
