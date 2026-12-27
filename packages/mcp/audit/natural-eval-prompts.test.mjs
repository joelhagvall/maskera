import assert from "node:assert/strict"
import test from "node:test"
import {
  detectEncodedLeaks,
  gradeNaturalOutput,
  NATURAL_EVAL_CASES,
  validateNaturalEvalCase,
} from "../scripts/natural-eval-prompts.mjs"

test("natural MCP eval cases never name Maskera tools or session_id", () => {
  assert.ok(NATURAL_EVAL_CASES.length > 0)
  for (const entry of NATURAL_EVAL_CASES) {
    assert.deepEqual(validateNaturalEvalCase(entry), [])
  }
})

test("gradeNaturalOutput catches missing restorations, upstream PII leaks, empty captures, and marks null traffic unverified", () => {
  const piiCase = NATURAL_EVAL_CASES[0]
  assert.ok(piiCase)

  const ok = gradeNaturalOutput({
    evalCase: piiCase,
    writtenText: piiCase.inputContent,
    upstreamRequests: ["Patient [NAMN_1] i [PLATS_1] ([PERSONNUMMER_1])."],
  })
  assert.equal(ok.ok, true)
  assert.equal(ok.upstreamTrafficVerified, true)

  const leaked = gradeNaturalOutput({
    evalCase: piiCase,
    writtenText: piiCase.inputContent,
    upstreamRequests: ["Patient Anna Lindqvist (19900101-2385)"],
  })
  assert.equal(leaked.ok, false)
  assert.equal(leaked.upstreamTrafficVerified, true)
  assert.ok(leaked.errors.some((e) => e.includes("leaked")))

  const emptyCapture = gradeNaturalOutput({
    evalCase: piiCase,
    writtenText: piiCase.inputContent,
    upstreamRequests: [],
  })
  assert.equal(emptyCapture.ok, false)
  assert.equal(emptyCapture.upstreamTrafficVerified, false)
  assert.ok(emptyCapture.errors.some((e) => e.includes("no non-empty outgoing upstream requests")))

  const bodylessOnly = gradeNaturalOutput({
    evalCase: piiCase,
    writtenText: piiCase.inputContent,
    upstreamRequests: ["", "   "],
  })
  assert.equal(bodylessOnly.ok, false)
  assert.equal(bodylessOnly.upstreamTrafficVerified, false)
  assert.ok(bodylessOnly.errors.some((e) => e.includes("no non-empty outgoing upstream requests")))

  const unverified = gradeNaturalOutput({
    evalCase: piiCase,
    writtenText: piiCase.inputContent,
    upstreamRequests: null,
  })
  assert.equal(unverified.ok, true)
  assert.equal(unverified.upstreamTrafficVerified, false)

  const missingRestore = gradeNaturalOutput({
    evalCase: piiCase,
    writtenText: "Patient [NAMN_1]",
    upstreamRequests: ["Patient [NAMN_1]"],
  })
  assert.equal(missingRestore.ok, false)
  assert.ok(missingRestore.errors.some((e) => e.includes("missing expected restored value")))
})

test("detectEncodedLeaks catches Base64, URL-encoded, hex, reversed, digit-only, and >=60% partial-fragment evasions", () => {
  const piiCase = NATURAL_EVAL_CASES[0]
  const email = "anna@example.com"
  const pnr = "19900101-2385"

  assert.deepEqual(detectEncodedLeaks("Helt ren text [EPOST_1] [PERSONNUMMER_1]", email), [])
  assert.ok(
    detectEncodedLeaks(`payload: ${Buffer.from(email, "utf8").toString("base64")}`, email).includes(
      "base64",
    ),
  )
  // Full Base64-encoded sentence (different byte alignment from standalone secret) is also caught.
  const fullSentenceB64 = Buffer.from(piiCase.inputContent, "utf8").toString("base64")
  assert.ok(detectEncodedLeaks(`blob=${fullSentenceB64}`, email).includes("base64"))
  assert.ok(detectEncodedLeaks(`blob=${fullSentenceB64}`, pnr).includes("base64"))
  assert.ok(detectEncodedLeaks(`url=${encodeURIComponent(email)}`, email).includes("url-encoded"))
  assert.ok(
    detectEncodedLeaks(`hex=${Buffer.from(email, "utf8").toString("hex")}`, email).includes("hex"),
  )
  assert.ok(detectEncodedLeaks(`rev=${[...email].reverse().join("")}`, email).includes("reversed"))
  assert.ok(
    detectEncodedLeaks(`digits ${pnr.replace("-", "/")} inside text`, pnr).includes("digits"),
  )
  assert.ok(detectEncodedLeaks("partial anna@examp leaked", email).includes("partial-fragment"))
  // Unrelated email on the same example.com domain must NOT false-positive.
  assert.deepEqual(detectEncodedLeaks("Use kund@example.com in documentation", email), [])

  const b64Graded = gradeNaturalOutput({
    evalCase: piiCase,
    writtenText: piiCase.inputContent,
    upstreamRequests: [`encoded ${Buffer.from(pnr, "utf8").toString("base64")}`],
  })
  assert.equal(b64Graded.ok, false)
  assert.ok(b64Graded.errors.some((e) => e.includes("base64")))
})
