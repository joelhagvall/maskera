#!/usr/bin/env node
/**
 * Reusable performance benchmark for `@maskera/mcp`:
 *   1. CLI cold-start latency (`--version`, MCP stdio handshake, guard rules)
 *   2. Multi-turn engine + vault redaction latency (rules & real ONNX NER)
 *   3. StreamingRestorer throughput on chunk-split streams
 *   4. SessionVault throughput and collision resistance
 */
import { spawn } from "node:child_process"
import { existsSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { hasLocalNerModel, localModelId, localModelsDir } from "../audit/lib/harness.mjs"
import { createMaskeraEngine, SessionVault, StreamingRestorer } from "../dist/index.js"

const here = dirname(fileURLToPath(import.meta.url))
const pkgRoot = resolve(here, "..")
const cliPath = resolve(pkgRoot, "dist/cli.js")
const jsonOut = process.argv.includes("--json")

if (!existsSync(cliPath)) {
  throw new Error(
    `Built CLI not found at ${cliPath}. Run "pnpm --filter @maskera/mcp build" first.`,
  )
}

function runCli(args, stdinText = "") {
  return new Promise((resolveRun, rejectRun) => {
    const t0 = performance.now()
    const child = spawn(process.execPath, [cliPath, ...args], {
      stdio: ["pipe", "pipe", "pipe"],
    })
    let stdout = ""
    child.stdout.on("data", (c) => {
      stdout += c.toString("utf8")
    })
    child.on("error", rejectRun)
    child.on("close", (code) => resolveRun({ code, ms: performance.now() - t0, stdout }))
    child.stdin.end(stdinText)
  })
}

function round(n) {
  return Math.round(n * 100) / 100
}

const versionRun = await runCli(["--version"])
const mcpHandshake = await runCli(
  ["--rules-only"],
  `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } })}\n${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`,
)
const guardRules = await runCli(
  ["guard", "--rules-only"],
  JSON.stringify({ prompt: "Ring 070-174 06 58 om 19900101-2385" }),
)

const turns = Array.from({ length: 10 }, (_, i) =>
  i === 0
    ? "Patient Anna Lindqvist (19900101-2385) i Uppsala ringde 070-174 06 58 om journalen."
    : `Turn ${i}: analyserar ärendet och kontrollerar detaljer i underlaget.`,
)
const turns2 = [...turns, "Lägg även till Erik Svensson i Malmö och 070-174 06 59."]

async function benchTurns(mode) {
  const engine = createMaskeraEngine({
    defaultMode: mode,
    nerOptions:
      mode === "auto"
        ? { localModelPath: localModelsDir, model: localModelId, allowRemoteModels: false }
        : undefined,
  })
  const vault = new SessionVault()
  const runBatch = async (items) => {
    for (const t of items) {
      const { result } = await engine.redact(t)
      vault.apply(t, result, "bench")
    }
  }

  const t0 = performance.now()
  await runBatch(turns)
  const turn1Ms = performance.now() - t0

  const t1 = performance.now()
  await runBatch(turns2)
  const turn2Ms = performance.now() - t1

  const st = engine.status()
  return {
    turn1Ms: round(turn1Ms),
    turn2Ms: round(turn2Ms),
    speedup: turn2Ms > 0 ? round(turn1Ms / turn2Ms) : null,
    cacheHits: st.cacheHits,
    cacheMisses: st.cacheMisses,
  }
}

const engineRules = await benchTurns("rules")
const engineOnnx = hasLocalNerModel ? await benchTurns("auto") : null

const restorer = new StreamingRestorer({
  "[NAMN_1]": "Anna Lindqvist",
  "[PERSONNUMMER_1]": "19900101-2385",
  "[TELEFON_1]": "070-174 06 58",
  "[EPOST_1]": "anna@example.com",
})
const sampleChunks = [
  "Här är svaret ",
  "till [NA",
  "MN_1] med personnummer [PERSON",
  "NUMMER_1] och telefon ",
  "[TELEFON_1]. Vanlig text utan klamrar. ",
]
const srStart = performance.now()
let srBytes = 0
for (let i = 0; i < 10_000; i++) {
  srBytes += restorer.push(sampleChunks[i % sampleChunks.length]).length
}
srBytes += restorer.flush().length
const srMs = performance.now() - srStart

const vaultBench = new SessionVault()
const rulesEngine = createMaskeraEngine({ defaultMode: "rules" })
const seededText = `${Array.from({ length: 10_000 }, (_, i) => `[EPOST_${i + 1}]`).join(" ")} test@example.com`
const { result: seededResult } = await rulesEngine.redact(seededText)
const vbStart = performance.now()
vaultBench.apply(seededText, seededResult, "v1")
const vaultCollisionMs = performance.now() - vbStart

const report = {
  cli: {
    versionMs: round(versionRun.ms),
    mcpHandshakeMs: round(mcpHandshake.ms),
    guardRulesMs: round(guardRules.ms),
  },
  multiTurn: {
    rules: engineRules,
    onnx: engineOnnx,
  },
  streamingRestorer: {
    chunks: 10_000,
    outputChars: srBytes,
    ms: round(srMs),
    chunksPerSec: Math.round(10_000 / (srMs / 1000)),
  },
  vaultCollision10kMs: round(vaultCollisionMs),
}

if (jsonOut) {
  console.log(JSON.stringify(report, null, 2))
} else {
  console.log("@maskera/mcp benchmark:")
  console.log(
    `  CLI cold start:     version=${report.cli.versionMs}ms, mcp_handshake=${report.cli.mcpHandshakeMs}ms, guard_rules=${report.cli.guardRulesMs}ms`,
  )
  console.log(
    `  Engine rules:       turn1=${engineRules.turn1Ms}ms -> turn2=${engineRules.turn2Ms}ms (${engineRules.speedup}x, hits=${engineRules.cacheHits})`,
  )
  if (engineOnnx) {
    console.log(
      `  Engine ONNX:        turn1=${engineOnnx.turn1Ms}ms -> turn2=${engineOnnx.turn2Ms}ms (${engineOnnx.speedup}x, hits=${engineOnnx.cacheHits})`,
    )
  }
  console.log(
    `  StreamingRestorer:  10,000 chunks in ${report.streamingRestorer.ms}ms (${report.streamingRestorer.chunksPerSec.toLocaleString()} chunks/s)`,
  )
  console.log(`  Vault 10k collide:  ${report.vaultCollision10kMs}ms`)
}
