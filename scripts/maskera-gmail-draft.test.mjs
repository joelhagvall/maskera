import assert from "node:assert/strict"
import { describe, it } from "node:test"
import {
  buildMaskeraMime,
  ENGLISH_SIGNATURE,
  SWEDISH_SIGNATURE,
  textToCleanHtml,
  validateMaskeraDraft,
  verifyStoredDraft,
} from "./maskera-gmail-draft.mjs"

function makeMultipartStored({ to, subject, body, html = textToCleanHtml(body), threadId }) {
  return {
    message: {
      ...(threadId ? { threadId } : {}),
      payload: {
        mimeType: "multipart/alternative",
        headers: [
          { name: "From", value: "Joel Hägvall <hej@maskera.dev>" },
          { name: "Reply-To", value: "hej@maskera.dev" },
          { name: "To", value: to },
          { name: "Subject", value: subject },
        ],
        parts: [
          {
            mimeType: "text/plain",
            body: { data: Buffer.from(body, "utf8").toString("base64url") },
          },
          {
            mimeType: "text/html",
            body: { data: Buffer.from(html, "utf8").toString("base64url") },
          },
        ],
      },
    },
  }
}

describe("maskera-gmail-draft", () => {
  const validBody = [
    "Hej Anders!",
    "",
    "Joel här. Testutkast för https://maskera.dev/tjanster och https://maskera.dev/sakerhet#dpo.",
    "",
    SWEDISH_SIGNATURE,
  ].join("\n")

  it("builds multipart/alternative MIME with hej@maskera.dev headers and Gmail-native HTML", () => {
    const mime = buildMaskeraMime({
      to: "mottagare@example.com",
      subject: "Maskera personuppgifter före AI hos Exempel AB",
      body: validBody,
      language: "sv",
    })
    assert.match(mime, /^From: .*<hej@maskera\.dev>/m)
    assert.match(mime, /^Reply-To: hej@maskera\.dev$/m)
    assert.equal(/^Bcc:/im.test(mime), false)
    assert.match(mime, /^Content-Type: multipart\/alternative; boundary="=_Maskera_[0-9a-f]{24}"$/m)
    assert.match(mime, /^Content-Type: text\/plain; charset=UTF-8$/m)
    assert.match(mime, /^Content-Type: text\/html; charset=UTF-8$/m)

    const htmlPartMatch = mime.match(
      /Content-Type: text\/html; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n([\s\S]+?)\r\n--=_Maskera_/,
    )
    assert.ok(htmlPartMatch, "expected base64-encoded text/html part")
    const decodedHtml = Buffer.from(htmlPartMatch[1].replace(/\r\n/g, ""), "base64").toString(
      "utf8",
    )
    assert.match(decodedHtml, /^<div dir="ltr">/)
    assert.match(
      decodedHtml,
      /<a href="https:\/\/maskera\.dev\/tjanster">https:\/\/maskera\.dev\/tjanster<\/a>/,
    )
    assert.match(
      decodedHtml,
      /<a href="https:\/\/maskera\.dev\/sakerhet#dpo">https:\/\/maskera\.dev\/sakerhet#dpo<\/a>\./,
    )
    assert.equal(decodedHtml.includes("google.com/url"), false)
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

  it("rejects personal portfolio link joelhagvall.com/projects in Maskera outreach", () => {
    const bad = validateMaskeraDraft({
      to: "mottagare@example.com",
      subject: "Maskera test",
      body: [
        "Hej Anders!",
        "",
        "Resten av mina grejer finns på https://joelhagvall.com/projects",
        "",
        SWEDISH_SIGNATURE,
      ].join("\n"),
      language: "sv",
    })
    assert.equal(
      bad.some((e) => e.includes("joelhagvall.com/projects")),
      true,
    )
  })

  it("verifies multipart readback headers, links, HTML, and exact signature", () => {
    const stored = makeMultipartStored({
      to: "mottagare@example.com",
      subject: "Maskera personuppgifter före AI hos Exempel AB",
      body: validBody,
    })
    const problems = verifyStoredDraft(stored, {
      to: "mottagare@example.com",
      subject: "Maskera personuppgifter före AI hos Exempel AB",
      body: validBody,
      language: "sv",
    })
    assert.deepEqual(problems, [])
  })

  it("rejects text/plain-only stored drafts so Gmail never hard-wraps lines at ~70 chars", () => {
    const plainOnly = {
      message: {
        payload: {
          mimeType: "text/plain",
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
    const problems = verifyStoredDraft(plainOnly, {
      to: "mottagare@example.com",
      subject: "Maskera personuppgifter före AI hos Exempel AB",
      body: validBody,
      language: "sv",
    })
    assert.equal(
      problems.some((p) => p.includes("missing text/html part")),
      true,
    )
  })

  it("rejects google.com/url redirects inside the HTML part", () => {
    const poisonedHtml = textToCleanHtml(validBody).replace(
      'href="https://maskera.dev/tjanster"',
      'href="https://www.google.com/url?q=https://maskera.dev/tjanster"',
    )
    const stored = makeMultipartStored({
      to: "mottagare@example.com",
      subject: "Maskera personuppgifter före AI hos Exempel AB",
      body: validBody,
      html: poisonedHtml,
    })
    const problems = verifyStoredDraft(stored, {
      to: "mottagare@example.com",
      subject: "Maskera personuppgifter före AI hos Exempel AB",
      body: validBody,
      language: "sv",
    })
    assert.equal(
      problems.some((p) => p.includes("google.com/url")),
      true,
    )
  })

  it("adds In-Reply-To and References headers and verifies threadId for threaded English replies", () => {
    const englishBody = [
      "Hi Sam,",
      "",
      "Thanks for the note on Maskera (https://maskera.dev/en).",
      "",
      ENGLISH_SIGNATURE,
    ].join("\n")
    const msgId = "<abc123@mail.example.com>"
    const mime = buildMaskeraMime({
      to: "sam@example.com",
      subject: "Re: Maskera",
      body: englishBody,
      language: "en",
      inReplyTo: msgId,
    })
    assert.match(mime, /^In-Reply-To: <abc123@mail\.example\.com>$/m)
    assert.match(mime, /^References: <abc123@mail\.example\.com>$/m)

    const stored = makeMultipartStored({
      to: "sam@example.com",
      subject: "Re: Maskera",
      body: englishBody,
      threadId: "thread-42",
    })
    assert.deepEqual(
      verifyStoredDraft(stored, {
        to: "sam@example.com",
        subject: "Re: Maskera",
        body: englishBody,
        language: "en",
        threadId: "thread-42",
      }),
      [],
    )
    assert.equal(
      verifyStoredDraft(stored, {
        to: "sam@example.com",
        subject: "Re: Maskera",
        body: englishBody,
        language: "en",
        threadId: "wrong-thread",
      }).length,
      1,
    )
  })

  it("escapes HTML and preserves long lines without hard-wrapping across seeded inputs", () => {
    let seed = 0x5eed1234
    const next = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      return seed
    }
    const tokens = [
      "svenska namn",
      "<script>alert(1)</script>",
      'Team "249 kr/mån" & Pro',
      "O'Reilly",
      "(https://maskera.dev/sakerhet#dpo).",
      "https://maskera.dev,",
      "- punkt med lång rad som aldrig får radbrytas vid sjuttio tecken i html-delen",
    ]
    for (let i = 0; i < 40; i += 1) {
      const lineCount = 1 + (next() % 5)
      const lines = []
      for (let l = 0; l < lineCount; l += 1) {
        if (next() % 4 === 0) {
          lines.push("")
        } else {
          const wordCount = 2 + (next() % 6)
          const picked = Array.from({ length: wordCount }, () => tokens[next() % tokens.length])
          lines.push(picked.join(" "))
        }
      }
      const html = textToCleanHtml(lines.join("\n"))
      assert.equal(html.startsWith('<div dir="ltr">'), true)
      assert.equal(html.endsWith("</div>\n"), true)
      assert.equal(html.includes("<script>"), false)
      assert.equal(html.trimEnd().includes("\n"), false, "HTML lines must not be hard-wrapped")
      const expectedDivs = lines.length
      const actualDivs = (html.match(/<div>/g) ?? []).length
      assert.equal(actualDivs, expectedDivs)
    }
  })
})
