import { describe, expect, it } from "vitest"
import { htmlToMarkdown } from "../scripts/html-to-markdown.mjs"
import { PAGE_PATHS } from "../src/paths"
import { handleRequest, type WorkerEnv } from "../worker/index"

const mockEnv: WorkerEnv = {
  ASSETS: {
    async fetch(input) {
      const url = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url,
      )
      if (url.pathname.endsWith(".md")) {
        return new Response("# page\n", {
          status: 200,
          headers: { "Content-Type": "text/markdown; charset=utf-8" },
        })
      }
      if (url.pathname === "/index.html" || url.pathname.endsWith("/index.html")) {
        return new Response("<!doctype html><html></html>", {
          status: 200,
          headers: { "Content-Type": "text/html; charset=utf-8" },
        })
      }
      return new Response("Not found", { status: 404 })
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

describe("apps/demo Round-3 middleware & htmlToMarkdown security fuzzing (1,500+ cases)", () => {
  it("middleware enforces JSON 404 on /api/* (even with multi-slashes), XSS-free 404s, and Vary: Accept (1,000 cases)", async () => {
    const rng = createRng(0xde03_0001)
    const accepts = [
      "text/html",
      "text/markdown",
      "application/json",
      "image/png",
      "*/*",
      "text/markdown;q=0.9, text/html;q=0.1",
      "",
    ]
    const hostilePaths = [
      "//api/redact",
      "///api/v1/mask",
      "/api//secret",
      "/en/<script>alert(1)</script>",
      "/<img src=x onerror=alert(1)>",
      "/toString",
      "/constructor",
      "/__proto__",
      "//evil-host/",
      "/%E0%A4%A",
      "/nonexistent/path",
    ]

    for (let i = 0; i < 1_000; i++) {
      const path = rng.next() < 0.3 ? rng.pick(PAGE_PATHS) : rng.pick(hostilePaths)
      const accept = rng.pick(accepts)
      const method = i % 5 === 0 ? "HEAD" : "GET"
      const req = new Request(`https://maskera.dev${path}`, {
        method,
        headers: accept ? { accept } : {},
      })
      const res = await handleRequest(req, mockEnv)
      const normalized = path.replace(/\/{2,}/g, "/").replace(/\/+$/, "") || "/"

      if (normalized === "/api" || normalized.startsWith("/api/")) {
        expect(res.status).toBe(404)
        expect(res.headers.get("content-type")).toContain("application/json")
        expect(res.headers.get("vary")).toBe("Accept")
      } else if (!PAGE_PATHS.includes(normalized)) {
        expect(res.status).toBe(404)
        expect(res.headers.get("vary")).toBe("Accept")
        if (method === "GET") {
          const text = await res.text()
          expect(text).not.toContain("<script>alert(1)")
          expect(text).not.toContain("<img src=x")
        }
      } else if (accept === "image/png") {
        expect(res.status).toBe(406)
        expect(res.headers.get("vary")).toBe("Accept")
      } else {
        expect(res.headers.get("vary")).toBe("Accept")
      }
    }
  })

  it("htmlToMarkdown strips scripts/styles/noscript/template/hidden/aria-hidden and preserves protocol-relative links (500 cases)", () => {
    const rng = createRng(0xde03_0002)
    const hiddenWrappers = [
      (s: string) => `<script>${s}</script>`,
      (s: string) => `<style>.x { content: "${s}"; }</style>`,
      (s: string) => `<noscript>${s}</noscript>`,
      (s: string) => `<template><p>${s}</p></template>`,
      (s: string) => `<div hidden>${s}</div>`,
      (s: string) => `<span aria-hidden="TRUE">${s}</span>`,
      (s: string) => `<button type="button">${s}</button>`,
      (s: string) => `<svg><title>${s}</title></svg>`,
    ]

    for (let i = 0; i < 500; i++) {
      const secret = `HIDDEN_CANARY_${i}`
      const wrap = rng.pick(hiddenWrappers)
      const html = `
        <main>
          <h1>Maskera ÅÄÖ</h1>
          <p>Synlig text ${i} med <a href="/docs">Docs</a> och <a href="//evil.example/x">Ext</a>.</p>
          ${wrap(secret)}
        </main>
      `
      const md = htmlToMarkdown(html, {
        view: "docs",
        url: "https://maskera.dev/docs",
        lang: "sv",
        alternateUrl: "https://maskera.dev/en/docs",
        alternateLang: "en",
        markdownUrl: "https://maskera.dev/docs.md",
        description: "Dokumentation för Maskera.",
      })

      expect(md).toContain("Maskera ÅÄÖ")
      expect(md).toContain(`Synlig text ${i}`)
      expect(md).toContain("https://maskera.dev/docs")
      expect(md).not.toContain(secret)
      expect(md).not.toContain("https://maskera.dev//evil.example")
    }
  }, 20_000)
})
