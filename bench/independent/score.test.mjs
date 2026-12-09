import assert from "node:assert/strict"
import test from "node:test"
import { mergeAdjacent, scoreCorpus, summarize, summarizeSuc3, typeOf } from "./score.mjs"

const row = (id, text, gold, clean = gold.length === 0) => ({ id, text, gold, clean })

test("typed matching is one-to-one and counts unmatched detections against precision", () => {
  const rows = [
    row("a", "Anna, Eva och Bo", [
      { start: 0, end: 4, type: "PER" },
      { start: 14, end: 16, type: "PER" },
    ]),
  ]
  // Eva is a real name but not in the gold: it counts against precision.
  const preds = new Map([
    [
      "a",
      [
        { start: 0, end: 4, label: "NAMN" },
        { start: 6, end: 9, label: "NAMN" },
      ],
    ],
  ])
  const per = scoreCorpus("maskera", rows, preds).byType.PER
  assert.deepEqual([per.tp, per.fp, per.fn], [1, 1, 1])
})

test("masked recall counts any label, typed recall only the right one", () => {
  const rows = [row("a", "Ring Anna", [{ start: 5, end: 9, type: "PER" }])]
  const preds = new Map([["a", [{ start: 5, end: 9, label: "PLATS" }]]])
  const per = scoreCorpus("maskera", rows, preds).byType.PER
  assert.equal(per.tp, 0)
  assert.equal(per.maskedRecallPct, 100)
})

test("swedish-pii first and last names merge into one detection", () => {
  const merged = mergeAdjacent("swedish-pii", "Anna Andersson bor", [
    { start: 0, end: 4, label: "PER_FIRST" },
    { start: 5, end: 14, label: "PER_LAST" },
  ])
  assert.deepEqual(merged, [{ start: 0, end: 14, label: "PER_FIRST" }])
})

test("only sentences marked clean count toward over-masking", () => {
  const rows = [row("clean", "Det regnar.", []), row("other", "Boken Röda rummet.", [], false)]
  const preds = new Map([
    ["clean", [{ start: 4, end: 10, label: "NAMN" }]],
    ["other", [{ start: 6, end: 17, label: "NAMN" }]],
  ])
  const clean = scoreCorpus("maskera", rows, preds).clean
  assert.deepEqual(clean, {
    sentences: 1,
    withDetection: 1,
    withDetectionPct: 100,
    spans: 1,
    byLabel: { NAMN: 1 },
  })
})

test("types marked * score like the plain type", () => {
  const rows = [row("a", "Ring 070-174 06 05", [{ start: 5, end: 18, type: "PHONE*" }])]
  const preds = new Map([["a", [{ start: 5, end: 18, label: "TELEFON" }]]])
  assert.equal(scoreCorpus("maskera", rows, preds).byType["PHONE*"].tp, 1)
})

test("system labels map to shared types across all Presidio configs", () => {
  assert.equal(typeOf("presidio", "PERSON"), "PER")
  assert.equal(typeOf("presidio-c-kb-bert-hbg", "SE_POSTAL_CODE"), "ZIPCODE")
  assert.equal(typeOf("presidio-c-kb-bert-hbg", "SE_PHONE_NUMBER"), "PHONE")
  assert.equal(typeOf("presidio-c-kb-bert-hbg", "SE_SAMORDNINGSNUMMER"), "PERSONNUMMER")
  assert.equal(typeOf("presidio-d-combined", "SE_PERSONNUMMER"), "PERSONNUMMER")
  assert.equal(typeOf("openai-privacy-filter", "private_address"), "ADDRESS")
  assert.equal(typeOf("swedish-pii", "SE_PERSONAL_IDENTITY_NUMBER_MALE"), "PERSONNUMMER")
  assert.equal(typeOf("maskera", "OKÄND"), null)
})

test("summary excludes SUC 3.0 from headline metrics and reports SUC separately", () => {
  const cell = (masked, entities, tp = masked, fp = 0, fn = entities - masked, clean = null) => ({
    byType: { PER: { masked, entities, tp, fp, fn } },
    clean,
  })
  const results = {
    "suc3-test-cased": {
      a: cell(9, 10, 9, 0, 1, { sentences: 100, withDetection: 20, withDetectionPct: 20 }),
      b: cell(1, 10, 1, 0, 9, { sentences: 100, withDetection: 5, withDetectionPct: 5 }),
    },
    "multiconer-sv": { a: cell(5, 10), b: cell(1, 10) },
    "ai4privacy-sv": { a: cell(6, 10) },
    "sic2-sv": {
      a: cell(4, 10, 4, 0, 6, { sentences: 50, withDetection: 10, withDetectionPct: 20 }),
      b: cell(2, 10, 2, 0, 8, { sentences: 50, withDetection: 1, withDetectionPct: 2 }),
    },
  }
  const summary = summarize(results)
  // Headline names must pool multiconer + ai4privacy + sic2 only (5+6+4 = 15/30), excluding suc3 (9/10).
  assert.equal(summary.a.names.masked, 15)
  assert.equal(summary.a.names.total, 30)
  assert.equal(summary.a.names.maskedPct, 50)
  // Headline over-masking excludes suc3 clean sentences, using sic2 only (10/50 = 20%).
  assert.deepEqual(summary.a.overMasking, { sentences: 50, withDetection: 10, pct: 20 })
  assert.equal(summary.b.names, null)

  const suc3 = summarizeSuc3(results)
  assert.equal(suc3.a.cased.byType.PER.masked, 9)
  assert.equal(suc3.b.cased.clean.withDetection, 5)
})
