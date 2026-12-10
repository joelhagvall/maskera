import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
import en from "../src/i18n/en.json"
import sv from "../src/i18n/sv.json"

function leafPaths(value: unknown, prefix = ""): string[] {
  if (Array.isArray(value)) {
    return value.flatMap((item, index) => leafPaths(item, `${prefix}[${index}]`))
  }
  if (value && typeof value === "object") {
    return Object.entries(value).flatMap(([key, item]) =>
      leafPaths(item, prefix ? `${prefix}.${key}` : key),
    )
  }
  return [prefix]
}

function placeholders(value: unknown): string[] {
  if (typeof value !== "string") return []
  return [...value.matchAll(/\{([^}]+)\}/g)].map((match) => match[1]).sort()
}

function leaves(value: unknown): unknown[] {
  if (Array.isArray(value)) return value.flatMap(leaves)
  if (value && typeof value === "object") return Object.values(value).flatMap(leaves)
  return [value]
}

function leafEntries(value: unknown, prefix = ""): Array<[string, unknown]> {
  if (Array.isArray(value)) {
    return value.flatMap((item, index) => leafEntries(item, `${prefix}[${index}]`))
  }
  if (value && typeof value === "object") {
    return Object.entries(value).flatMap(([key, item]) =>
      leafEntries(item, prefix ? `${prefix}.${key}` : key),
    )
  }
  return [[prefix, value]]
}

const SERVICE_NAMES = [
  "ChatGPT",
  "Claude Code",
  "Claude Desktop",
  "Gemini",
  "Copilot",
  "Perplexity",
  "Mistral",
  "Codex",
  "Cursor",
  "OpenCode",
  "T3 Code",
]

/** Named AI chats and agents in one string; "Claude" alone counts when not part of a product name. */
function serviceCount(text: string): number {
  const named = SERVICE_NAMES.filter((name) => text.includes(name)).length
  const bareClaude = /Claude(?! Code| Desktop)/.test(text) ? 1 : 0
  return named + bareClaude
}

/**
 * Joel 2026-11-26: the site listed every supported AI chat and agent in
 * several places. Marketing copy names two examples ("AI-chattar som ChatGPT
 * och Claude"); the full list lives only where the reader asked for it.
 */
const FULL_SERVICE_LISTS = new Set(["faq.groups[1].items[1].a", "guides.metaDescription"])

describe("localized copy", () => {
  it("keeps the English and Swedish copy trees in lockstep", () => {
    expect(leafPaths(en)).toEqual(leafPaths(sv))
  })

  it("preserves interpolation variables across translations", () => {
    const svLeaves = leaves(sv)
    const enLeaves = leaves(en)
    expect(enLeaves).toHaveLength(svLeaves.length)

    for (const [index, value] of svLeaves.entries()) {
      expect(placeholders(enLeaves[index])).toEqual(placeholders(value))
    }
  })

  it("never uses em dashes in visible copy", () => {
    for (const value of [...leaves(sv), ...leaves(en)]) {
      if (typeof value === "string") expect(value).not.toContain("\u2014")
    }
  })

  it("avoids Swenglish PDF burn jargon in Swedish copy", () => {
    const offenders = leafEntries(sv)
      .filter(([, value]) => typeof value === "string" && /\bbränn(?:er|s|a|t)\b/i.test(value))
      .map(([path]) => path)
    expect(offenders).toEqual([])
  })

  it.each([
    ["sv", sv],
    ["en", en],
  ] as const)(
    "keeps site copy free of TL;DR, defensive filler, and AI-slop buzzwords (%s)",
    (_, strings) => {
      const banned = [
        /\bTL;?DR\b/i,
        /\bburned\s+out\b/i,
        /\b(?:oroa dig inte|don't worry|tänk på att|keep in mind|observera att|please note|notera att|note that|det kan verka|may look slow|kom ihåg att|remember to|kvarvarande personuppgifter|residual PII)\b/i,
        /\b(?:ingen inbyggd OCR|no built-in OCR|måste OCR-tolkas|must be converted to text via OCR)\b/i,
        /\b(?:seamless(?:ly)?|sömlös(?:t|a)?|kraftfull(?:t|a)?|leverage|delve|revolutionerande|revolutionary|thrilled|passionate|effortless(?:ly)?|cutting[- ]edge|game[- ]?chang\w+|banbrytande)\b/i,
      ]
      const offenders = leafEntries(strings)
        .filter(([, value]) => typeof value === "string" && banned.some((re) => re.test(value)))
        .map(([path]) => path)
      expect(offenders, "Follow the clean-copy skill: cut filler, jargon, and buzzwords").toEqual(
        [],
      )
    },
  )

  it.each([
    ["sv", sv],
    ["en", en],
  ] as const)("never reintroduces dormant Gateway or hosted-masking copy (%s)", (_, strings) => {
    const offenders = leafEntries(strings)
      .filter(
        ([, value]) =>
          typeof value === "string" &&
          /(?:\bgateway\b|(?<!\bno\s)\bhosted\s+masking\b)/i.test(value),
      )
      .map(([path]) => path)
    expect(
      offenders,
      "Gateway is dormant behind 404; never add public Gateway or hosted-masking copy",
    ).toEqual([])
  })

  it.each([
    ["sv", sv],
    ["en", en],
  ] as const)(
    "never cites author-written internal release gates in public copy (%s)",
    (_, strings) => {
      const internalGateMarkers = [
        /\bLogosGuard\b/i,
        /\bBards AI\b/i,
        /\bKBLab\s+lowermix\b/i,
        /\b258\s+(?:texter|synthetic)\b/i,
        /\b211\s+(?:av|of)\s+211\b/i,
        /\b205\s+(?:uppgifter|entities)\b/i,
        /\b0\/205\b/,
        /\b0\/53\b/,
        /\b100\.0%\s+span\s+F1\b/i,
      ]
      const offenders = leafEntries(strings)
        .filter(
          ([, value]) =>
            typeof value === "string" && internalGateMarkers.some((re) => re.test(value)),
        )
        .map(([path]) => path)
      expect(
        offenders,
        "Public site copy shows only independent benchmarks, never author-written internal release gates",
      ).toEqual([])
    },
  )

  it("never cites author-written internal release gates in public/llms.txt", () => {
    const llms = readFileSync(resolve(__dirname, "../public/llms.txt"), "utf8")
    for (const re of [/\bLogosGuard\b/i, /\bBards AI\b/i, /\bKBLab\s+lowermix\b/i, /\b0\/205\b/]) {
      expect(llms, String(re)).not.toMatch(re)
    }
  })

  it("translates the interface without translating the simulated Swedish AI response", () => {
    expect(en.restoreDemo.stepTitle).not.toBe(sv.restoreDemo.stepTitle)
    expect(en.restoreDemo.joinWord).toBe(sv.restoreDemo.joinWord)
    expect(en.restoreDemo.generic).toEqual(sv.restoreDemo.generic)
    expect(en.restoreDemo.replies).toEqual(sv.restoreDemo.replies)
    expect(en.demo.languageNote).toContain("Swedish text only")
  })

  it.each([
    ["sv", sv],
    ["en", en],
  ] as const)(
    "names at most three AI services outside the full supported list (%s)",
    (_, strings) => {
      const long = leafEntries(strings)
        .filter(([path, value]) => typeof value === "string" && !FULL_SERVICE_LISTS.has(path))
        .filter(([, value]) => serviceCount(value as string) > 3)
        .map(([path]) => path)
      expect(
        long,
        'say "AI-chattar som Copilot, ChatGPT och Claude" instead of listing them all',
      ).toEqual([])
    },
  )

  it("keeps the structured-data description in index.html to examples", () => {
    const html = readFileSync(resolve(__dirname, "../index.html"), "utf8")
    for (const [, description] of html.matchAll(/"description": "([^"]+)"/g)) {
      expect(serviceCount(description), description).toBeLessThanOrEqual(3)
    }
  })
})
