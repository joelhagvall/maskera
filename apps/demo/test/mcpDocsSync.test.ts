import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import en from "../src/i18n/en.json"
import sv from "../src/i18n/sv.json"

// The MCP docs page describes tool capabilities by hand. These checks derive the
// facts from packages/mcp source so a shipped capability (like image OCR in
// 0.5.5) cannot stay undocumented on the site.
const server = readFileSync(new URL("../../../packages/mcp/src/server.ts", import.meta.url), "utf8")
const cli = readFileSync(new URL("../../../packages/mcp/src/cli.ts", import.meta.url), "utf8")

function toolBlocks(): Map<string, string> {
  const blocks = new Map<string, string>()
  const parts = server.split(/\n\s+name: "(maskera_[a-z_]+)",/)
  for (let i = 1; i < parts.length; i += 2) blocks.set(parts[i] ?? "", parts[i + 1] ?? "")
  return blocks
}

function toolRows(strings: unknown): Map<string, string> {
  const rows = new Map<string, string>()
  const walk = (value: unknown) => {
    if (Array.isArray(value)) {
      const [head, ...rest] = value
      if (typeof head === "string" && /^maskera_[a-z_]+$/.test(head)) rows.set(head, rest.join(" "))
      else value.forEach(walk)
    } else if (value && typeof value === "object") Object.values(value).forEach(walk)
  }
  walk(strings)
  return rows
}

const imageTools = [...toolBlocks()]
  .filter(([, block]) => /\n\s+ocr: \{/.test(block))
  .map(([name]) => name)

describe("MCP docs stay in sync with @maskera/mcp source", () => {
  it("finds OCR-capable tools in server.ts", () => {
    expect(imageTools.length).toBeGreaterThan(0)
  })

  it.each([
    ["sv", sv, /bild/i],
    ["en", en, /image/i],
  ] as const)("documents image input and ocr: true for every OCR tool (%s)", (_, strings, word) => {
    const rows = toolRows(strings)
    for (const tool of imageTools) {
      expect(rows.get(tool), `${tool} row must mention images`).toMatch(word)
    }
    expect(JSON.stringify(strings)).toContain("ocr: true")
  })

  it.each([
    ["sv", sv],
    ["en", en],
  ] as const)("documents MASKERA_OCR when the CLI reads it (%s)", (_, strings) => {
    expect(cli).toContain("process.env.MASKERA_OCR")
    expect(JSON.stringify(strings)).toContain("MASKERA_OCR")
  })

  it.each([
    ["sv", sv],
    ["en", en],
  ] as const)(
    "documents surrogates, /_maskera/receipts, and AntiSmugglingGuard (%s)",
    (_, strings) => {
      const json = JSON.stringify(strings)
      expect(json).toContain("applySurrogates")
      expect(json).toContain("/_maskera/receipts")
      expect(json).toContain("AntiSmugglingGuard")
    },
  )
})
