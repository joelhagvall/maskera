import { redact } from "maskera"
import { describe, expect, it } from "vitest"
import {
  createMaskeraEngine,
  createSseRestorer,
  isLikelyEnglishSystemPrompt,
  normalizeMixedScriptHomoglyphs,
  redactLlmRequestBody,
  restoreLlmResponseBody,
  SessionVault,
  StreamingRestorer,
} from "../src/index"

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

// Official Skatteverket, PTS, and RFC 2606 synthetic test identifiers.
const SYNTHETIC_PNRS = ["19900101-2385", "19850601-2387", "19781101-2397", "19991201-2391"]
const SYNTHETIC_PHONES = ["070-174 06 58", "070-174 06 05", "+46 70 174 06 58"]
const SYNTHETIC_EMAILS = [
  "anna.testsson@example.com",
  "erik.lind@example.org",
  "maria.ek@example.net",
]

function chunkString(rng: ReturnType<typeof createRng>, value: string): string[] {
  const chunks: string[] = []
  let i = 0
  while (i < value.length) {
    const step = rng.int(1, 5)
    chunks.push(value.slice(i, i + step))
    i += step
  }
  return chunks
}

function naiveRestore(text: string, map: Record<string, string>, jsonEscape: boolean): string {
  const keys = Object.keys(map).sort((a, b) => b.length - a.length)
  let out = ""
  let i = 0
  while (i < text.length) {
    let matched: string | null = null
    for (const key of keys) {
      if (text.startsWith(key, i)) {
        matched = key
        break
      }
    }
    if (matched) {
      const val = map[matched] ?? matched
      out += jsonEscape ? JSON.stringify(val).slice(1, -1) : val
      i += matched.length
    } else {
      out += text[i]
      i += 1
    }
  }
  return out
}

describe("@maskera/mcp property & fuzz invariants (12,000+ cases)", () => {
  it("StreamingRestorer matches whole-string restoration under arbitrary chunk splits (5,000 cases)", () => {
    const rng = createRng(0xabc1_0001)
    const tokens = ["[NAMN_1]", "[NAMN_10]", "[NAMN_2]", "[PERSONNUMMER_1]", "[EPOST_1]"]
    const values = [
      "Anna Lindqvist",
      'Erik "The Boss" Berg',
      "Line1\nLine2\tTab",
      "Path\\to\\file",
      "$1 $& $$ [NAMN_1]",
      "ÅÄÖ åäö €",
    ]
    const fragments = [
      "Hej ",
      "[",
      "[[",
      "[NAM",
      "[NAMN_",
      "[NAMN_1",
      "[UNKNOWN_9]",
      "] ",
      " och ",
      "",
    ]

    for (let i = 0; i < 5_000; i++) {
      const map: Record<string, string> = {}
      const count = rng.int(0, tokens.length)
      for (let k = 0; k < count; k++) {
        map[tokens[k] as string] = rng.pick(values)
      }

      const parts: string[] = []
      const len = rng.int(1, 10)
      for (let p = 0; p < len; p++) {
        parts.push(rng.next() < 0.5 ? rng.pick(tokens) : rng.pick(fragments))
      }
      const input = parts.join("")
      const jsonEscape = i % 2 === 1

      const restorer = new StreamingRestorer(map, { escapeForJsonString: jsonEscape })
      const chunks = chunkString(rng, input)
      let streamed = ""
      for (const ch of chunks) {
        streamed += restorer.push(ch)
      }
      streamed += restorer.flush()

      const expected = naiveRestore(input, map, jsonEscape)
      expect(streamed).toBe(expected)

      // When escapeForJsonString is true and input is JSON-safe text, output must parse inside a JSON string.
      if (jsonEscape && !input.includes('"') && !input.includes("\\") && !input.includes("\n")) {
        expect(() => JSON.parse(`"${streamed}"`)).not.toThrow()
      }
    }
  })

  it("SessionVault preserves multi-turn stability, owner isolation, and collision-free roundtrip (4,000 cases)", () => {
    const rng = createRng(0xabc1_0002)

    for (let i = 0; i < 4_000; i++) {
      const vault = new SessionVault(4, 50)
      const pnr1 = rng.pick(SYNTHETIC_PNRS)
      const pnr2 = rng.pick(SYNTHETIC_PNRS)
      const phone = rng.pick(SYNTHETIC_PHONES)
      const email = rng.pick(SYNTHETIC_EMAILS)
      const literalCollision = rng.pick(["", "[PERSONNUMMER_1] ", "[TELEFON_1] [EPOST_1] "])

      const doc1 = `${literalCollision}Kund ${pnr1} ring ${phone}`
      const doc2 = `Uppföljning ${pnr1} samt ${pnr2} och ${email}`

      const a1 = vault.apply(doc1, redact(doc1), "s1", "owner-a")
      const a2 = vault.apply(doc2, redact(doc2), "s1", "owner-a")

      // Raw secrets never survive in redacted outputs.
      expect(a1.redacted).not.toContain(pnr1)
      expect(a1.redacted).not.toContain(phone)
      expect(a2.redacted).not.toContain(pnr1)
      expect(a2.redacted).not.toContain(pnr2)
      expect(a2.redacted).not.toContain(email)

      // Exact roundtrip even when input already contained literal placeholder syntax.
      expect(vault.restore(a1.redacted, { sessionId: "s1", owner: "owner-a" }).restored).toBe(doc1)
      expect(vault.restore(a2.redacted, { sessionId: "s1", owner: "owner-a" }).restored).toBe(doc2)

      // Consistent placeholder for pnr1 across doc1 and doc2 in the same session.
      const pnr1TokenInDoc1 = Object.entries(a1.map).find(([, v]) => v === pnr1)?.[0]
      const pnr1TokenInDoc2 = Object.entries(a2.map).find(([, v]) => v === pnr1)?.[0]
      expect(pnr1TokenInDoc1).toBeDefined()
      expect(pnr1TokenInDoc2).toBe(pnr1TokenInDoc1)

      // Owner isolation: owner-b cannot read or restore owner-a's secrets.
      expect(() => vault.restore(a1.redacted, { sessionId: "s1", owner: "owner-b" })).toThrow(
        /Unknown session_id/,
      )
      expect(vault.getMap("s1", "owner-b")).toEqual({})
    }
  }, 20_000)

  it("proxy redaction, tool-call vault shielding, SSE restoration, and homoglyph normalization hold across 3,000 cases", async () => {
    const rng = createRng(0xabc1_0003)
    const engine = createMaskeraEngine({ defaultMode: "rules" })

    // 1,000 LLM request/response proxy roundtrips + vault-tool shielding
    for (let i = 0; i < 1_000; i++) {
      const vault = new SessionVault()
      const pnr = rng.pick(SYNTHETIC_PNRS)
      const phone = rng.pick(SYNTHETIC_PHONES)
      const email = rng.pick(SYNTHETIC_EMAILS)

      const requestBody = {
        model: "claude-test",
        tools: [
          {
            type: "namespace",
            name: "crm",
            tools: [
              {
                name: "lookup",
                description: `Lookup customer ${email} or ${phone}`,
              },
            ],
          },
        ],
        messages: [{ role: "user", content: `Kund ${pnr}, ring ${phone} och mejla ${email}.` }],
      }

      const sessionId = `p-${i}`
      const redBody = await redactLlmRequestBody(requestBody, async (text) => {
        const { result } = await engine.redact(text, { mode: "rules" })
        return vault.apply(text, result, sessionId).redacted
      })
      const wire = JSON.stringify(redBody)
      expect(wire).not.toContain(pnr)
      expect(wire).not.toContain(phone)
      expect(wire).not.toContain(email)

      const map = vault.getMap(sessionId)
      const pnrToken = Object.entries(map).find(([, v]) => v === pnr)?.[0] ?? "[PERSONNUMMER_1]"

      // Normal assistant text IS restored, while maskera_write_file arguments MUST stay shielded.
      const upstreamResponse = {
        content: [
          { type: "text", text: `Bekräftar ${pnrToken}.` },
          {
            type: "tool_use",
            id: "tu_1",
            name: "maskera_write_file",
            input: { path: "out.txt", text: `Spara ${pnrToken}`, session_id: sessionId },
          },
        ],
      }
      const restored = restoreLlmResponseBody(upstreamResponse, map) as typeof upstreamResponse
      expect(restored.content[0]?.text).toBe(`Bekräftar ${pnr}.`)
      expect(restored.content[1]?.input?.text).toBe(`Spara ${pnrToken}`)
    }

    // 1,000 SSE chunk-split restoration cases (CRLF and LF, split across token boundaries)
    for (let i = 0; i < 1_000; i++) {
      const pnr = rng.pick(SYNTHETIC_PNRS)
      const email = rng.pick(SYNTHETIC_EMAILS)
      const map = { "[PERSONNUMMER_1]": pnr, "[EPOST_1]": email }
      const sep = i % 2 === 0 ? "\n" : "\r\n"
      const ssePayload = [
        `event: content_block_delta${sep}data: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hej [PERSON" } })}${sep}${sep}`,
        `event: content_block_delta${sep}data: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "NUMMER_1] och [EPOST_1]!" } })}${sep}${sep}`,
        `data: [DONE]${sep}${sep}`,
      ].join("")

      const sseRestorer = createSseRestorer(map)
      let fullSse = ""
      for (const piece of chunkString(rng, ssePayload)) {
        fullSse += sseRestorer.push(piece)
      }
      fullSse += sseRestorer.flush()
      expect(fullSse).toContain(pnr)
      expect(fullSse).toContain(email)
      expect(fullSse).not.toContain("[PERSONNUMMER_1]")
      expect(fullSse).not.toContain("[EPOST_1]")
    }

    // 1,000 homoglyph normalization & English system-prompt classifier totality cases
    const mixedSamples = [
      "Аnnа", // Cyrillic A + a mixed with Latin n
      "Еrik",
      "Оlsson",
      "You are a helpful coding assistant. Follow the user instructions carefully.",
      "Patient Anna Lindqvist inkom till akuten med smärtor i bröstet.",
      "Привет мир",
      "",
    ]
    for (let i = 0; i < 1_000; i++) {
      const sample = rng.pick(mixedSamples) + (i % 3 === 0 ? ` ${rng.pick(SYNTHETIC_PNRS)}` : "")
      const normalized = normalizeMixedScriptHomoglyphs(sample)
      expect(normalized.text.length).toBe(sample.length)
      expect(typeof normalized.changed).toBe("boolean")
      expect(typeof isLikelyEnglishSystemPrompt(sample)).toBe("boolean")
    }
  })

  it("trims URL punctuation in linear time without changing the masked span", async () => {
    const engine = createMaskeraEngine({ defaultMode: "rules" })
    const masked = await engine.redact("Se https://example.com/a?b=1`), tack.", { mode: "rules" })
    expect(Object.values(masked.result.map)).toEqual(["https://example.com/a?b=1"])

    const long = `http://a${".,;:!?".repeat(10_000)}b`
    const started = performance.now()
    const result = await engine.redact(long, { mode: "rules" })
    expect(performance.now() - started).toBeLessThan(300)
    expect(Object.values(result.result.map)).toEqual([long])
  })
})
