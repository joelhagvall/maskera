import { redactFromDetections } from "maskera"
import { describe, expect, it } from "vitest"
import { applySurrogates } from "../src/surrogates"

function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a |= 0
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32
  }
}

describe("applySurrogates (Ghost Twins)", () => {
  it("links shared family surnames, coherent emails, genitive -s, and date intervals", () => {
    const input =
      "Klienten Johan Lindberg (johan.lindberg@example.com) och Sara Lindberg skrev avtal 2024-03-14. Johan ringde 2024-03-28."
    const redacted = redactFromDetections(input, [
      { start: 9, end: 23, value: "Johan Lindberg", label: "NAMN" },
      { start: 25, end: 51, value: "johan.lindberg@example.com", label: "EPOST" },
      { start: 57, end: 70, value: "Sara Lindberg", label: "NAMN" },
      { start: 95, end: 100, value: "Johan", label: "NAMN" },
    ])

    const twin = applySurrogates(redacted, { seed: "family-test" })
    expect(twin.text).not.toContain("Johan")
    expect(twin.text).not.toContain("Sara")
    expect(twin.text).not.toContain("Lindberg")
    expect(twin.text).not.toContain("2024-03-14")
    expect(twin.text).not.toContain("2024-03-28")

    // Both family members must share the exact same twin surname
    const johanTwin = twin.tokenToSurrogate["[NAMN_1]"] ?? ""
    const saraTwin = twin.tokenToSurrogate["[NAMN_2]"] ?? ""
    expect(johanTwin.split(" ")[1]).toBe(saraTwin.split(" ")[1])
    expect(twin.tokenToSurrogate["[EPOST_1]"]).toContain("@surrogat.example")

    // Exact 14-day interval preserved in masked text
    const shiftedDates = twin.text.match(/202\d-\d{2}-\d{2}/g) ?? []
    expect(shiftedDates).toHaveLength(2)
    const d0 = new Date(`${shiftedDates[0]}T12:00:00Z`).getTime()
    const d1 = new Date(`${shiftedDates[1]}T12:00:00Z`).getTime()
    expect(Math.round((d1 - d0) / 86_400_000)).toBe(14)

    // Restores full reply including shortened names and genitive -s
    const twinSur = johanTwin.split(" ")[1] as string
    const reply = `Svar till ${johanTwin} och ${saraTwin.split(" ")[0]}: ${twinSur}s avtal från ${shiftedDates[0]} följs upp ${shiftedDates[1]}.`
    expect(twin.restore(reply)).toBe(
      "Svar till Johan Lindberg och Sara: Lindbergs avtal från 2024-03-14 följs upp 2024-03-28.",
    )

    // Standalone genitive token ("Annas") must stay linked to the same person ("Åsas"), not invent a third person
    const genInput = "Anna Lindqvist ringde. Annas mejl kom fram."
    const genRedacted = redactFromDetections(genInput, [
      { start: 0, end: 14, value: "Anna Lindqvist", label: "NAMN" },
      { start: 23, end: 28, value: "Annas", label: "NAMN" },
    ])
    const genTwin = applySurrogates(genRedacted, { seed: "gen-test" })
    const annaFirst = (genTwin.tokenToSurrogate["[NAMN_1]"] ?? "").split(" ")[0] as string
    const expectedGen = /[sxz]$/i.test(annaFirst) ? annaFirst : `${annaFirst}s`
    expect(genTwin.tokenToSurrogate["[NAMN_2]"]).toBe(expectedGen)
    expect(genTwin.restore(genTwin.text)).toBe(genInput)
  })

  it("passes 150 seeded fuzz roundtrips without boundary corruption or PII leaks", () => {
    const rng = mulberry32(20261210)
    const male = ["Johan", "Erik", "Bo", "Per", "Anders", "Marcus"]
    const female = ["Anna", "Sara", "Karin", "Emma", "Elin", "Maria"]
    const surs = ["Lindberg", "Karlsson", "Berg", "Lind", "Nilsson", "Olsson"]

    for (let i = 0; i < 150; i++) {
      const f1 = male[Math.floor(rng() * male.length)] as string
      const f2 = female[Math.floor(rng() * female.length)] as string
      const sur = surs[Math.floor(rng() * surs.length)] as string
      const email = `${f1.toLowerCase()}.${sur.toLowerCase()}@example.com`
      const text = `${f1} ${sur} (${email}) och ${f2} ${sur} möttes 2024-05-01. Bostad och perspektiv på lindring.`
      const idx1 = text.indexOf(`${f1} ${sur}`)
      const idxE = text.indexOf(email)
      const idx2 = text.indexOf(`${f2} ${sur}`)

      const redacted = redactFromDetections(text, [
        {
          start: idx1,
          end: idx1 + f1.length + 1 + sur.length,
          value: `${f1} ${sur}`,
          label: "NAMN",
        },
        { start: idxE, end: idxE + email.length, value: email, label: "EPOST" },
        {
          start: idx2,
          end: idx2 + f2.length + 1 + sur.length,
          value: `${f2} ${sur}`,
          label: "NAMN",
        },
      ])
      const twin = applySurrogates(redacted, { seed: `fuzz-${i}` })
      expect(twin.replacements.length).toBeGreaterThanOrEqual(3)
      expect(twin.text).not.toContain(email)
      expect(twin.text).not.toContain("2024-05-01")
      const restored = twin.restore(twin.text)
      expect(restored).toBe(text)
      expect(restored).toContain("Bostad")
      expect(restored).toContain("perspektiv")
      expect(restored).toContain("lindring")
    }
  })

  it("links >20 persons via slug maps, avoids forbidden words, and restores initials/genitives/non-persons in O(N)", () => {
    const map: Record<string, string> = {}
    const chunks: string[] = ["Torstens avtal med Astrid och Provgatan 14 gäller."]
    for (let i = 1; i <= 25; i++) {
      const f = i % 2 === 0 ? `Kund${i}` : `Handlaggare${i}`
      const s = `Efternamn${i}`
      map[`[NAMN_${i}]`] = `${f} ${s}`
      map[`[EPOST_${i}]`] = `${f.toLowerCase()}.${s.toLowerCase()}@example.com`
      chunks.push(`[NAMN_${i}] nås på [EPOST_${i}].`)
    }
    const fakeResult = {
      text: chunks.join(" "),
      map,
      redactions: [],
      counts: {},
      restore: (s: string) => s,
    } as Parameters<typeof applySurrogates>[0]

    const twin = applySurrogates(fakeResult, { seed: "scale-test", shiftDates: false })
    // Forbidden words already in input ("Torsten", "Astrid") must not be picked as first names
    for (let i = 1; i <= 25; i++) {
      const surName = twin.tokenToSurrogate[`[NAMN_${i}]`] ?? ""
      const first = surName.split(" ")[0] ?? ""
      expect(first.toLowerCase()).not.toBe("torsten")
      expect(first.toLowerCase()).not.toBe("astrid")
      // Each email must link to the person twin rather than falling back to kontaktN
      expect(twin.tokenToSurrogate[`[EPOST_${i}]`]).not.toMatch(/^kontakt\d+@/)
    }

    // Verify full name, initial + multi-space + genitive -s, uppercase, and email restore
    const p1Twin = twin.tokenToSurrogate["[NAMN_1]"] ?? ""
    const [f1, s1] = p1Twin.split(" ")
    const e1Twin = twin.tokenToSurrogate["[EPOST_1]"] ?? ""
    const reply = `${p1Twin.toUpperCase()} (${f1?.[0]}.   ${s1}s) svarade från ${e1Twin}.`
    const restored = twin.restore(reply)
    expect(restored).toContain("HANDLAGGARE1 EFTERNAMN1")
    expect(restored).toContain("H. Efternamn1s")
    expect(restored).toContain("handlaggare1.efternamn1@example.com")
  })
})
