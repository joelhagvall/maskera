import assert from "node:assert/strict"
import { describe, it } from "node:test"
import {
  buildMaskeraMime,
  SWEDISH_SIGNATURE,
  validateMaskeraDraft,
  verifyStoredDraft,
} from "./maskera-gmail-draft.mjs"

describe("maskera-gmail-draft", () => {
  const validBody = [
    "Hej Anders!",
    "",
    "Joel här. Testutkast för https://maskera.dev/tjanster och https://maskera.dev/sakerhet#dpo.",
    "",
    SWEDISH_SIGNATURE,
  ].join("\n")

  it("builds RFC 2822 MIME with hej@maskera.dev From and Reply-To and empty Bcc", () => {
    const mime = buildMaskeraMime({
      to: "mottagare@example.com",
      subject: "Maskera personuppgifter före AI hos Exempel AB",
      body: validBody,
      language: "sv",
    })
    assert.match(mime, /^From: .*<hej@maskera\.dev>/m)
    assert.match(mime, /^Reply-To: hej@maskera\.dev$/m)
    assert.equal(/^Bcc:/im.test(mime), false)
  })

  it("rejects missing signature, em dashes, /en links in Swedish mail, and non-empty Bcc", () => {
    const bad = validateMaskeraDraft({
      to: "mottagare@example.com",
      subject: "Test — ämne",
      body: "Hej! Kolla https://maskera.dev/en",
      language: "sv",
      bcc: "dold@example.com",
    })
    assert.equal(bad.length >= 4, true)
  })

  it("verifies readback headers, links, and exact signature", () => {
    const stored = {
      message: {
        payload: {
          headers: [
            { name: "From", value: "Joel Hägvall <hej@maskera.dev>" },
            { name: "Reply-To", value: "hej@maskera.dev" },
            { name: "To", value: "mottagare@example.com" },
            { name: "Subject", value: "Maskera personuppgifter före AI hos Exempel AB" },
          ],
          body: { data: Buffer.from(validBody, "utf8").toString("base64url") },
        },
      },
    }
    const problems = verifyStoredDraft(stored, {
      to: "mottagare@example.com",
      subject: "Maskera personuppgifter före AI hos Exempel AB",
      language: "sv",
    })
    assert.deepEqual(problems, [])
  })
})
