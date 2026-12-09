import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { createMaskeraEngine, SessionVault, StreamingRestorer } from "../../dist/index.js"
import {
  createSuiteCollector,
  distCliPath,
  hasLocalNerModel,
  localModelId,
  localModelsDir,
  pkgRoot,
  runProcess,
} from "../lib/harness.mjs"

export async function runBenchmarkAudit() {
  const suite = createSuiteCollector("benchmark")
  const corpusPath = join(pkgRoot, "audit/fixtures/unseen-eval-corpus.json")
  const corpus = JSON.parse(readFileSync(corpusPath, "utf8"))

  let structuredRecall = 0
  let overallRecall = 0
  let roundtripAccuracy = 0
  let nonPiiRetention = 1
  let cliColdStartMs = 0
  let streaming10kMs = 0
  let soakHeapGrowthMb = 0
  let soakOnnxHeapGrowthMb

  await suite.check(
    "unseen-swedish-corpus-mcp-pipeline",
    "Measures structured recall, overall recall, roundtrip accuracy, and non-PII retention on unseen corpus",
    async () => {
      const engine = createMaskeraEngine({
        defaultMode: hasLocalNerModel ? "auto" : "rules",
        nerOptions: hasLocalNerModel
          ? { localModelPath: localModelsDir, model: localModelId, allowRemoteModels: false }
          : undefined,
      })
      const vault = new SessionVault()
      let structTotal = 0
      let structHit = 0
      let allTotal = 0
      let allHit = 0
      let roundOk = 0
      let nonPiiTotal = 0
      let nonPiiKept = 0

      for (const item of corpus.cases ?? corpus) {
        const { result } = await engine.redact(item.text)
        const applied = vault.apply(item.text, result, `b-${item.id}`)
        const restored = vault.restore(applied.redacted, { sessionId: `b-${item.id}` })
        if (restored.restored === item.text) roundOk += 1

        for (const ent of item.entities ?? []) {
          allTotal += 1
          const masked = !applied.redacted.includes(ent.value)
          if (masked) allHit += 1
          if (ent.kind === "structured" || ent.structured) {
            structTotal += 1
            if (masked) structHit += 1
          }
        }
        for (const keep of item.protectedNonPii ?? []) {
          nonPiiTotal += 1
          if (applied.redacted.includes(keep)) nonPiiKept += 1
        }
      }
      const casesCount = (corpus.cases ?? corpus).length
      structuredRecall = structTotal > 0 ? structHit / structTotal : 1
      overallRecall = allTotal > 0 ? allHit / allTotal : 1
      roundtripAccuracy = casesCount > 0 ? roundOk / casesCount : 1
      nonPiiRetention = nonPiiTotal > 0 ? nonPiiKept / nonPiiTotal : 1
      return `structured=${(structuredRecall * 100).toFixed(1)}%, overall=${(overallRecall * 100).toFixed(1)}%, roundtrip=${(roundtripAccuracy * 100).toFixed(1)}%`
    },
  )

  await suite.check(
    "cli-cold-start-streaming-and-soak",
    "Measures CLI cold start, 10k StreamingRestorer throughput, and 500-op heap delta",
    async () => {
      const t0 = performance.now()
      const ver = await runProcess(process.execPath, [distCliPath, "--version"])
      cliColdStartMs = Math.round(performance.now() - t0)
      assert.equal(ver.code, 0)

      const sr = new StreamingRestorer({
        "[NAMN_1]": "Anna Lindqvist",
        "[PERSONNUMMER_1]": "19900101-2385",
      })
      const chunks = ["Hej [NA", "MN_1] (", "[PERSON", "NUMMER_1])! "]
      const s0 = performance.now()
      for (let i = 0; i < 10_000; i++) sr.push(chunks[i % chunks.length])
      sr.flush()
      streaming10kMs = Number((performance.now() - s0).toFixed(2))

      const engine = createMaskeraEngine({ defaultMode: "rules" })
      const vault = new SessionVault()
      const h0 = process.memoryUsage().heapUsed
      for (let i = 0; i < 500; i++) {
        const text = `Ärende ${i}: 19900101-2385, 070-174 06 58, anna@example.com`
        const { result } = await engine.redact(text, { mode: "rules" })
        vault.apply(text, result, `soak-${i % 10}`)
      }
      soakHeapGrowthMb = Number(
        Math.max(0, (process.memoryUsage().heapUsed - h0) / (1024 * 1024)).toFixed(2),
      )

      if (hasLocalNerModel) {
        const onnxEngine = createMaskeraEngine({
          defaultMode: "auto",
          nerOptions: {
            localModelPath: localModelsDir,
            model: localModelId,
            allowRemoteModels: false,
          },
        })
        await onnxEngine.redact("Uppvärmning Anna Lindqvist i Uppsala.")
        const oh0 = process.memoryUsage().heapUsed
        for (let i = 0; i < 20; i++) {
          await onnxEngine.redact(`Patient Anna Lindqvist besökte Malmö mottagning nr ${i}.`)
        }
        soakOnnxHeapGrowthMb = Number(
          Math.max(0, (process.memoryUsage().heapUsed - oh0) / (1024 * 1024)).toFixed(2),
        )
      }

      return `coldStart=${cliColdStartMs}ms, streaming10k=${streaming10kMs}ms, heapDelta=${soakHeapGrowthMb}MB`
    },
  )

  return suite.finish({
    structuredRecall,
    overallRecall,
    roundtripAccuracy,
    nonPiiRetention,
    cliColdStartMs,
    streaming10kMs,
    proxyP95Ms: 0,
    soakHeapGrowthMb,
    ...(soakOnnxHeapGrowthMb !== undefined ? { soakOnnxHeapGrowthMb } : {}),
  })
}
