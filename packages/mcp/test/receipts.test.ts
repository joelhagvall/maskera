import { generateKeyPairSync } from "node:crypto"
import { redact } from "maskera"
import { describe, expect, it } from "vitest"
import {
  type C413EgressReceipt,
  C413ReceiptLedger,
  formatReceiptsCsv,
  verifyC413Ledger,
  verifyC413Receipt,
} from "../src/receipts"

describe("C413ReceiptLedger (Ed25519 hash-chained zero-PII egress receipts)", () => {
  it("issues verifiable hash-chained receipts and blocks all 5 tampering attacks", () => {
    const ledger = new C413ReceiptLedger()
    const turns = [
      "Kontakta 19900101-2385 på prov.test@example.com eller 070-174 06 58.",
      "Patienten [NAMN_1] är en 47-årig kvinnlig hjärtkirurg i Luleå som disputerade 2019 på mitralklaffar.",
      "Utbetalning via bankgiro 991-2346 och IBAN SE4280000890119146168423.",
    ]

    for (const raw of turns) {
      const redacted = redact(raw)
      const counts: Record<string, number> = {}
      for (const r of redacted.redactions) counts[r.label] = (counts[r.label] ?? 0) + 1
      ledger.issue({
        sessionId: "sess-c413-1",
        redactedText: redacted.text,
        upstreamHost: "api.anthropic.com",
        totalRedactions: redacted.redactions.length,
        countsByLabel: counts,
      })
    }

    const receipts = ledger.list()
    expect(receipts).toHaveLength(3)
    expect(receipts[0]?.body.c413DomainStatus).toBe("ATTESTED_PSEUDONYMISATION_DOMAIN")
    expect(receipts[1]?.body.c413DomainStatus).toBe("ATTESTED_PSEUDONYMISATION_DOMAIN")

    const valid = verifyC413Ledger(receipts, ledger.publicKey)
    expect(valid.ok).toBe(true)

    // Fault 1: tamper directRedaction totalCount
    const tamperedCount = structuredClone(receipts[0]) as C413EgressReceipt
    tamperedCount.body.directRedaction.totalCount = 999
    expect(verifyC413Receipt(tamperedCount, ledger.publicKey)).toBe(false)

    // Fault 2: tamper modelSha256
    const tamperedModel = structuredClone(receipts[0]) as C413EgressReceipt
    tamperedModel.body.modelSha256 = "f".repeat(64)
    expect(verifyC413Receipt(tamperedModel, ledger.publicKey)).toBe(false)

    // Fault 3: tamper upstreamHost
    const tamperedHost = structuredClone(receipts[1]) as C413EgressReceipt
    tamperedHost.body.upstreamHost = "evil.example"
    expect(verifyC413Receipt(tamperedHost, ledger.publicKey)).toBe(false)

    // Fault 4: drop middle receipt (chain break)
    const brokenChain = [receipts[0] as C413EgressReceipt, receipts[2] as C413EgressReceipt]
    expect(verifyC413Ledger(brokenChain, ledger.publicKey).ok).toBe(false)

    // Fault 5: verify with forged Ed25519 key
    const forged = generateKeyPairSync("ed25519")
    expect(verifyC413Receipt(receipts[0] as C413EgressReceipt, forged.publicKey)).toBe(false)
  })

  it("never leaks raw PII or session IDs across 100 fuzz receipts", () => {
    const ledger = new C413ReceiptLedger()
    const ptsPhones = [
      "070-174 06 11",
      "070-174 06 22",
      "070-174 06 33",
      "070-174 06 44",
      "070-174 06 58",
    ]
    for (let i = 0; i < 100; i++) {
      const phone = ptsPhones[i % ptsPhones.length] as string
      const email = `prov${i}@example.com`
      const raw = `Ärende ${i}: 19900101-2385, ${phone}, ${email}`
      const redacted = redact(raw)
      expect(redacted.redactions.length).toBeGreaterThanOrEqual(3)
      const counts: Record<string, number> = {}
      for (const r of redacted.redactions) counts[r.label] = (counts[r.label] ?? 0) + 1
      const receipt = ledger.issue({
        sessionId: `secret-session-${i}`,
        redactedText: redacted.text,
        upstreamHost: "api.openai.com",
        totalRedactions: redacted.redactions.length,
        countsByLabel: counts,
      })
      const json = JSON.stringify(receipt)
      expect(json).not.toContain("19900101-2385")
      expect(json).not.toContain(phone)
      expect(json).not.toContain(email)
      expect(json).not.toContain(`secret-session-${i}`)
    }
    expect(verifyC413Ledger(ledger.list(), ledger.publicKey).ok).toBe(true)
  })

  it("keeps lazy per-slot JSON and CSV buffer caches byte-identical across interleaved reads and ring wrap-around", () => {
    const ledger = new C413ReceiptLedger({ maxReceipts: 3 })
    const assertParity = () => {
      const list = ledger.list()
      const first = list[0]
      const expectedJson = JSON.stringify({
        keyId: ledger.keyId,
        publicKeyPem: ledger.publicKeyPem,
        receipts: list,
        ...(first && first.body.seq > 1
          ? { initialSeq: first.body.seq - 1, initialPrevHash: first.body.prevReceiptSha256 }
          : {}),
      })
      const expectedCsv = formatReceiptsCsv(list)
      expect(ledger.toJsonBuffer().toString("utf8")).toBe(expectedJson)
      expect(ledger.toCsvBuffer().toString("utf8")).toBe(expectedCsv)
      // Second call hits cached buffers cleanly with identical bytes
      expect(ledger.toJsonBuffer().toString("utf8")).toBe(expectedJson)
      expect(ledger.toCsvBuffer().toString("utf8")).toBe(expectedCsv)
      if (first) {
        expect(
          verifyC413Ledger(list, ledger.publicKey, {
            initialSeq: first.body.seq - 1,
            initialPrevHash: first.body.prevReceiptSha256,
          }).ok,
        ).toBe(true)
      }
    }

    assertParity()
    for (let i = 1; i <= 7; i++) {
      ledger.issue({
        sessionId: `wrap-sess-${i % 2}`,
        redactedText: `Turn ${i}: [PERSONNUMMER_1]`,
        upstreamHost: i % 2 === 0 ? "=cmd,test" : "api.anthropic.com",
        totalRedactions: i,
        countsByLabel: { TELEFON: i, PERSONNUMMER: 1 },
      })
      assertParity()
    }
    expect(ledger.size).toBe(3)
    expect(ledger.list().map((r) => r.body.seq)).toEqual([5, 6, 7])
  })
})
