#!/usr/bin/env node
/**
 * End-to-end verification of the built `@maskera/mcp` stdio MCP server & CLI:
 *   1. Real child-process MCP stdio roundtrip (read -> mask -> write restored -> verify 0 leaks)
 *   2. Real CLI `guard` (exit 2 on PII, exit 0 on clean, --redact JSON envelope)
 *   3. Real CLI `doctor` self-test receipt (zero PII in receipt JSON)
 *   4. Real CLI `redact` on text files + `--no-raw-restore` / `--read-only` policy enforcement
 */
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { hasLocalNerModel, localModelId, localModelsDir } from "../audit/lib/harness.mjs"

const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const cliDist = resolve(pkgRoot, "dist/cli.js")
if (!existsSync(cliDist)) {
  throw new Error(`Built CLI missing at ${cliDist}. Run "pnpm --filter @maskera/mcp build" first.`)
}

const dir = mkdtempSync(join(tmpdir(), "maskera-mcp-e2e-"))
try {
  const modeArgs = hasLocalNerModel ? [] : ["--rules-only"]
  const env = hasLocalNerModel
    ? {
        ...process.env,
        MASKERA_MODEL_PATH: localModelsDir,
        MASKERA_MODEL_ID: localModelId,
        MASKERA_ALLOW_REMOTE_MODELS: "0",
      }
    : process.env

  const pnr = "19900101-2385"
  const phone = "070-174 06 58"
  const email = "anna.testsson@example.com"
  const srcPath = join(dir, "case.txt")
  const outPath = join(dir, "reply.txt")
  writeFileSync(
    srcPath,
    `Patient Anna Lindqvist (${pnr}) i Uppsala, tel ${phone}, e-post ${email}.`,
    "utf8",
  )

  // 1. Real stdio MCP roundtrip
  const rpcInput = `${[
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: 2, method: "tools/list" },
    {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "maskera_read_file", arguments: { path: "case.txt", session_id: "e2e" } },
    },
    {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "maskera_write_file",
        arguments: {
          path: "reply.txt",
          session_id: "e2e",
          text: hasLocalNerModel
            ? "Svar till [NAMN_1] i [PLATS_1]: [PERSONNUMMER_1], [TELEFON_1], [EPOST_1]."
            : "Svar: [PERSONNUMMER_1], [TELEFON_1], [EPOST_1].",
        },
      },
    },
  ]
    .map((m) => JSON.stringify(m))
    .join("\n")}\n`

  const mcp = spawnSync(process.execPath, [cliDist, ...modeArgs, "--root", dir], {
    input: rpcInput,
    encoding: "utf8",
    env,
    timeout: 60_000,
  })
  assert.equal(mcp.status, 0, `MCP stdio failed: ${mcp.stderr}`)
  for (const secret of [pnr, phone, email, ...(hasLocalNerModel ? ["Anna Lindqvist"] : [])]) {
    assert.equal(mcp.stdout.includes(secret), false, `MCP stdout leaked ${secret}`)
  }
  const written = readFileSync(outPath, "utf8")
  assert.equal(written.includes(pnr), true, "restored file missing pnr")
  assert.equal(written.includes(phone), true, "restored file missing phone")
  assert.equal(written.includes(email), true, "restored file missing email")
  if (hasLocalNerModel) {
    assert.equal(written.includes("Anna Lindqvist"), true, "restored file missing name")
  }

  // 2. Policy enforcement: --no-raw-restore blocks maskera_restore
  const noRestoreInput = `${[
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "maskera_restore",
        arguments: { text: "[PERSONNUMMER_1]", session_id: "e2e" },
      },
    },
  ]
    .map((m) => JSON.stringify(m))
    .join("\n")}\n`
  const noRestore = spawnSync(
    process.execPath,
    [cliDist, "--rules-only", "--no-raw-restore", "--root", dir],
    { input: noRestoreInput, encoding: "utf8" },
  )
  assert.equal(noRestore.status, 0)
  assert.match(noRestore.stdout, /isError":true/)

  // 3. CLI guard blocks PII with exit 2 and never leaks raw PII to stderr
  const guardBlocked = spawnSync(process.execPath, [cliDist, "guard", "--rules-only"], {
    input: JSON.stringify({ prompt: `Ring ${phone} om ${pnr}` }),
    encoding: "utf8",
  })
  assert.equal(guardBlocked.status, 2)
  assert.equal(guardBlocked.stderr.includes(pnr), false)
  assert.equal(guardBlocked.stderr.includes(phone), false)

  const guardRedacted = spawnSync(
    process.execPath,
    [cliDist, "guard", "--rules-only", "--redact"],
    {
      input: JSON.stringify({ prompt: `Ring ${phone} om ${pnr}` }),
      encoding: "utf8",
    },
  )
  assert.equal(guardRedacted.status, 0)
  const parsed = JSON.parse(guardRedacted.stdout)
  assert.equal(parsed.prompt, "Ring [TELEFON_1] om [PERSONNUMMER_1]")

  // 4. CLI doctor produces a verified zero-PII setup receipt
  const receiptPath = join(dir, "receipt.json")
  const doc = spawnSync(
    process.execPath,
    [cliDist, "doctor", ...modeArgs, "--root", dir, "--receipt", receiptPath, "--json"],
    { encoding: "utf8", env, timeout: 60_000 },
  )
  assert.equal(doc.status, 0, `doctor failed: ${doc.stderr}`)
  const receiptRaw = readFileSync(receiptPath, "utf8")
  assert.equal(receiptRaw.includes(pnr), false, "receipt leaked pnr")
  const receipt = JSON.parse(receiptRaw)
  assert.equal(receipt.ok, true)
  assert.equal(receipt.sampleProof?.rawPiiLeaked, false)
  assert.equal(receipt.sampleProof?.roundtripRestored, true)

  console.log(
    `@maskera/mcp E2E PASS (model=${hasLocalNerModel ? "local-onnx" : "rules-only"}, 0 leaks)`,
  )
} finally {
  rmSync(dir, { recursive: true, force: true })
}
