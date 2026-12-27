import assert from "node:assert/strict"
import test from "node:test"
import {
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
