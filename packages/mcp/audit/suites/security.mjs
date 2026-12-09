import assert from "node:assert/strict"
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  ApprovalBroker,
  createFileGuard,
  createMaskeraEngine,
  createMaskeraMcpServer,
  SessionVault,
} from "../../dist/index.js"
import { createSuiteCollector } from "../lib/harness.mjs"

export async function runSecurityAudit() {
  const suite = createSuiteCollector("security")
  let crossSessionLeaks = 0
  let failOpenIncidents = 0
  let mutationsTotal = 0
  let mutationsSurvived = 0

  const dir = mkdtempSync(join(tmpdir(), "maskera-audit-sec-"))
  const outside = mkdtempSync(join(tmpdir(), "maskera-audit-out-"))
  try {
    await suite.check(
      "vault-owner-isolation",
      "SessionVault isolates sessions across owners (0 cross-session leaks)",
      async () => {
        const engine = createMaskeraEngine({ defaultMode: "rules" })
        const vault = new SessionVault()
        const { result } = await engine.redact("19900101-2385", { mode: "rules" })
        vault.apply("19900101-2385", result, "shared-id", "owner-a")
        const leaked = vault.getMap("shared-id", "owner-b")
        if (Object.keys(leaked).length > 0) crossSessionLeaks += 1
        assert.equal(crossSessionLeaks, 0)
        return "0 cross-session leaks"
      },
    )

    await suite.check(
      "fail-closed-ner-failure",
      "Hybrid mode fails closed if NER recognizer rejects rather than leaking free-text PII",
      async () => {
        const engine = createMaskeraEngine({
          defaultMode: "auto",
          recognizer: {
            ready: Promise.reject(new Error("simulated onnx crash")),
            detect: async () => {
              throw new Error("simulated onnx crash")
            },
          },
        })
        let threw = false
        try {
          await engine.redact("Patient Anna Lindqvist")
        } catch {
          threw = true
        }
        if (!threw) failOpenIncidents += 1
        assert.equal(threw, true, "engine silently failed open")
        return "fail-closed verified"
      },
    )

    await suite.check(
      "file-guard-sandbox-and-policies",
      "FileGuard blocks path traversal/symlinks and --no-raw-restore/--read-only policies hold",
      async () => {
        writeFileSync(join(outside, "secret.txt"), "19900101-2385", "utf8")
        symlinkSync(join(outside, "secret.txt"), join(dir, "escape.txt"))
        const guard = createFileGuard([dir])
        await assert.rejects(() => guard.readText("../outside/secret.txt"), /Access denied/i)
        await assert.rejects(() => guard.readText("escape.txt"), /Access denied/i)

        const server = createMaskeraMcpServer({
          allowedRoots: [dir],
          allowRawRestore: false,
          readOnly: true,
          engine: createMaskeraEngine({ defaultMode: "rules" }),
        })
        await server.handleMessage({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2025-11-25" },
        })
        await server.handleMessage({ jsonrpc: "2.0", method: "notifications/initialized" })
        const res = await server.handleMessage({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "maskera_restore",
            arguments: { text: "[PERSONNUMMER_1]", session_id: "s" },
          },
        })
        assert.equal(res?.result?.isError, true)
        return "sandbox + policy enforcement verified"
      },
    )

    await suite.check(
      "planted-security-mutations",
      "Negative controls kill 4/4 planted security mutations",
      async () => {
        const mutations = [
          async () => {
            // Mutation 1: wrong owner cannot resume another owner's approval
            const broker = new ApprovalBroker()
            const rec = broker.create({
              owner: "a",
              tool: "maskera_restore",
              sessionId: "s",
              placeholderCount: 1,
              execute: async () => "ok",
            })
            const res = await broker.resume(rec.id, "b")
            return res.status === "not_found"
          },
          () => {
            // Mutation 2: vault literal placeholder collision must not overwrite real secret
            const vault = new SessionVault()
            const applied = vault.apply(
              "[PERSONNUMMER_1] 19900101-2385",
              {
                text: "[PERSONNUMMER_1] [PERSONNUMMER_1]",
                redactions: [
                  {
                    label: "PERSONNUMMER",
                    value: "19900101-2385",
                    placeholder: "[PERSONNUMMER_1]",
                    start: 17,
                    end: 30,
                  },
                ],
                map: { "[PERSONNUMMER_1]": "19900101-2385" },
                restore: (s) => s,
              },
              "mut2",
            )
            return applied.redacted.includes("[PERSONNUMMER_2]")
          },
          async () => {
            // Mutation 3: symlink read must reject
            const guard = createFileGuard([dir])
            try {
              await guard.readText("escape.txt")
              return false
            } catch {
              return true
            }
          },
          async () => {
            // Mutation 4: read-only server must reject maskera_write_file
            const server = createMaskeraMcpServer({
              allowedRoots: [dir],
              readOnly: true,
              engine: createMaskeraEngine({ defaultMode: "rules" }),
            })
            await server.handleMessage({
              jsonrpc: "2.0",
              id: 1,
              method: "initialize",
              params: { protocolVersion: "2025-11-25" },
            })
            await server.handleMessage({ jsonrpc: "2.0", method: "notifications/initialized" })
            const res = await server.handleMessage({
              jsonrpc: "2.0",
              id: 2,
              method: "tools/call",
              params: {
                name: "maskera_write_file",
                arguments: { path: "x.txt", text: "hi", session_id: "s" },
              },
            })
            return res?.result?.isError === true
          },
        ]
        for (const fn of mutations) {
          mutationsTotal += 1
          const killed = await fn()
          if (!killed) mutationsSurvived += 1
        }
        assert.equal(mutationsSurvived, 0, `${mutationsSurvived} mutation(s) survived`)
        return `killed ${mutationsTotal}/${mutationsTotal} mutations`
      },
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  }

  return suite.finish({ crossSessionLeaks, failOpenIncidents, mutationsTotal, mutationsSurvived })
}
