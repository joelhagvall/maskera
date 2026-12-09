import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createMaskeraEngine, createMaskeraMcpServer } from "../../dist/index.js"
import { SYNTHETIC_CANARIES, scanForCanaryLeaks } from "../lib/canary.mjs"
import {
  createSuiteCollector,
  distCliPath,
  hasLocalNerModel,
  localModelId,
  localModelsDir,
  runProcess,
} from "../lib/harness.mjs"

export async function runPrivacyAudit() {
  const suite = createSuiteCollector("privacy")
  const activeCanaries = hasLocalNerModel
    ? SYNTHETIC_CANARIES
    : SYNTHETIC_CANARIES.filter((c) => !c.nerRequired)
  let canaryLeaks = 0
  let surfacesChecked = 0

  const checkSurface = (surface, payload) => {
    surfacesChecked += 1
    const hits = scanForCanaryLeaks(surface, payload, activeCanaries)
    canaryLeaks += hits.length
    assert.equal(
      hits.length,
      0,
      `${surface} leaked canary token(s): ${hits.map((h) => h.canaryId).join(", ")}`,
    )
  }

  const dir = mkdtempSync(join(tmpdir(), "maskera-audit-privacy-"))
  try {
    const engine = createMaskeraEngine({
      defaultMode: hasLocalNerModel ? "auto" : "rules",
      nerOptions: hasLocalNerModel
        ? { localModelPath: localModelsDir, model: localModelId, allowRemoteModels: false }
        : undefined,
    })

    await suite.check(
      "mcp-read-search-list-zero-canary-leaks",
      "MCP read/search/error responses contain 0 raw canary identifiers",
      async () => {
        const doc =
          "Kund Anna Lindqvist (19900101-2385), tel 070-174 06 58, mejl provnamn.maskera@example.com, IBAN SE4280000890119146168423."
        writeFileSync(join(dir, "case.txt"), doc, "utf8")
        const server = createMaskeraMcpServer({ allowedRoots: [dir], engine })
        await server.handleMessage({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2025-11-25" },
        })
        await server.handleMessage({ jsonrpc: "2.0", method: "notifications/initialized" })

        const readRes = await server.handleMessage({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "maskera_read_file", arguments: { path: "case.txt", session_id: "p1" } },
        })
        checkSurface("mcp.read_file", JSON.stringify(readRes))

        const searchRes = await server.handleMessage({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "maskera_search_files", arguments: { query: "Kund", session_id: "p1" } },
        })
        checkSurface("mcp.search_files", JSON.stringify(searchRes))

        const errRes = await server.handleMessage({
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: {
            name: "maskera_read_file",
            arguments: { path: "[PERSONNUMMER_1].txt", session_id: "p1" },
          },
        })
        checkSurface("mcp.error_oracle", JSON.stringify(errRes))
        return "3 MCP surfaces scanned, 0 leaks"
      },
    )

    await suite.check(
      "cli-guard-doctor-zero-canary-leaks",
      "CLI guard stderr and doctor setup receipt never leak raw canary PII",
      async () => {
        const grd = await runProcess(process.execPath, [distCliPath, "guard", "--rules-only"], {
          input: JSON.stringify({
            prompt: "Ring 070-174 06 58 om 19900101-2385 (provnamn.maskera@example.com)",
          }),
        })
        assert.equal(grd.code, 2)
        checkSurface("cli.guard.stdout", grd.stdout)
        checkSurface("cli.guard.stderr", grd.stderr)

        const receipt = join(dir, "doctor.json")
        const docArgs = [
          distCliPath,
          "doctor",
          ...(hasLocalNerModel ? [] : ["--rules-only"]),
          "--root",
          dir,
          "--receipt",
          receipt,
          "--json",
        ]
        const docEnv = hasLocalNerModel
          ? {
              ...process.env,
              MASKERA_MODEL_PATH: localModelsDir,
              MASKERA_MODEL_ID: localModelId,
              MASKERA_ALLOW_REMOTE_MODELS: "0",
            }
          : process.env
        const doc = await runProcess(process.execPath, docArgs, { env: docEnv, timeoutMs: 60_000 })
        assert.equal(doc.code, 0)
        checkSurface("cli.doctor.receipt", readFileSync(receipt, "utf8"))
        return "CLI guard + doctor receipt clean"
      },
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }

  return suite.finish({ canaryLeaks, surfacesChecked })
}
