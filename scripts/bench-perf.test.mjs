import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { formatBrowserSummary, parseBenchBrowserArgs } from "../apps/demo/scripts/bench-browser.mjs"
import { buildBenchCorpus, formatPerfReport, parseBenchPerfArgs } from "./bench-perf.mjs"

describe("bench-perf helpers", () => {
  it("parses default and explicit CLI flags cleanly", () => {
    assert.deepEqual(parseBenchPerfArgs([]), {
      json: false,
      suites: ["core", "ner", "mcp"],
      dtypes: ["q4", "q8"],
      baseline: null,
      save: null,
      rounds: 1,
    })

    assert.deepEqual(
      parseBenchPerfArgs([
        "--browser",
        "--json",
        "--dtypes=q4",
        "--rounds=3",
        "--baseline",
        ".tmp/a.json",
        "--save=.tmp/b.json",
      ]),
      {
        json: true,
        suites: ["core", "ner", "mcp", "browser"],
        dtypes: ["q4"],
        baseline: ".tmp/a.json",
        save: ".tmp/b.json",
        rounds: 3,
      },
    )

    assert.throws(() => parseBenchPerfArgs(["--only=bogus"]), /Unsupported suite/)
    assert.throws(() => parseBenchPerfArgs(["--rounds=0"]), /Invalid --rounds/)
  })

  it("builds deterministic synthetic corpora sized for throughput and edit-tail checks", () => {
    const corpus = buildBenchCorpus()
    assert.ok(corpus.coreDense100k.length > 90_000)
    assert.ok(corpus.coreClean100k.length > 90_000)
    assert.ok(corpus.nerLong.length > 4_000)
    assert.notEqual(corpus.nerLong, corpus.nerEditTail)
    assert.equal(corpus.nerLong.split("\n\n").length, corpus.nerEditTail.split("\n\n").length)
  })

  it("formats baseline speedup comparisons, bootstrap CIs, and load warnings cleanly", () => {
    const current = {
      host: {
        cpu: "Test CPU",
        cores: 8,
        node: "v24.0.0",
        load: { load1: 7.2, load5: 5.0, load15: 3.0, cores: 8, loadPerCore: 0.9 },
      },
      warnings: ["Elevated host load during benchmark"],
      core: {
        dense100kMs: 4.5,
        clean100kMs: 0.9,
        denseMbPerSec: 22,
        cleanMbPerSec: 110,
        samples: { dense100kMs: [4.4, 4.5, 4.6], clean100kMs: [0.85, 0.9, 0.95] },
      },
      ner: {
        q4: {
          loadMs: 120,
          shortMs: 10,
          shortCachedMs: 0.2,
          mediumMs: 40,
          longMs: 150,
          editTailMs: 12,
          letterlessMs: 0.01,
        },
      },
    }
    const baseline = {
      core: {
        dense100kMs: 9.0,
        clean100kMs: 1.8,
        samples: { dense100kMs: [8.9, 9.0, 9.1], clean100kMs: [1.75, 1.8, 1.85] },
      },
      ner: { q4: { shortMs: 20, mediumMs: 80, longMs: 300, editTailMs: 240 } },
    }
    const out = formatPerfReport(current, baseline)
    assert.match(out, /2\.00x faster/)
    assert.match(out, /20\.00x faster/)
    assert.match(out, /95% CI/)
    assert.match(out, /Elevated host load/)
  })
})

describe("bench-browser helpers", () => {
  it("parses targets and validates unknown targets", () => {
    assert.deepEqual(parseBenchBrowserArgs(["--targets=webgpu,wasm", "--json"]), {
      json: true,
      targets: ["webgpu", "wasm"],
      baseline: null,
      save: null,
    })
    assert.throws(() => parseBenchBrowserArgs(["--targets=ie6"]), /Unsupported target/)
  })

  it("formats browser report with baseline deltas", () => {
    const report = {
      targets: [
        {
          target: "webgpu",
          crossOriginIsolated: true,
          loadMs: 500,
          shortMs: 20,
          shortCachedMs: 0.4,
          mediumMs: 32,
          longMs: 180,
          editTailMs: 25,
        },
      ],
    }
    const baseline = {
      targets: [{ target: "webgpu", shortMs: 170, mediumMs: 1000, longMs: 4300, editTailMs: 4300 }],
    }
    const summary = formatBrowserSummary(report, baseline)
    assert.match(summary, /webgpu/)
    assert.match(summary, /172\.00x faster/)
  })
})
