import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { createMaskeraEngine } from "../src/engine.js"
import { createMaskeraMcpServer } from "../src/server.js"

function createRng(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32
  }
}

describe("MCP full tool-surface fuzzing & session state machine", () => {
  it("fuzzes all 11 registered MCP tools with hostile inputs, traversal attempts, and session lifecycle transitions", async () => {
    const dir = mkdtempSync(join(tmpdir(), "maskera-mcp-tools-fuzz-"))
    try {
      const sampleFile = join(dir, "journal.txt")
      writeFileSync(sampleFile, "Patient 19900101-2385 epost anna.testsson@example.com\n", "utf8")

      const engine = createMaskeraEngine({ defaultMode: "rules" })
      const server = createMaskeraMcpServer({ engine, allowedRoots: [dir] })
      const callTool = async (name: string, args: Record<string, unknown>, id: number) =>
        server.handleMessage({
          jsonrpc: "2.0",
          id,
          method: "tools/call",
          params: { name, arguments: args },
        })

      const rng = createRng(0x20261207)
      let reqId = 1

      // Verify all 11 tools in a randomized state-machine sequence (150 steps)
      const toolOrder = [
        "maskera_redact",
        "maskera_restore",
        "maskera_read_file",
        "maskera_redact_file",
        "maskera_write_file",
        "maskera_list_files",
        "maskera_search_files",
        "maskera_list_sessions",
        "maskera_clear_session",
        "maskera_status",
        "maskera_resume",
      ] as const

      // Guarantee every single tool executes at least once before random fuzz steps
      for (const tool of toolOrder) {
        const sid = "sm-init"
        let args: Record<string, unknown> = {}
        switch (tool) {
          case "maskera_redact":
            args = { text: "Pnr 19900101-2385 anna.testsson@example.com", session_id: sid }
            break
          case "maskera_restore":
            args = { text: "Pnr [PERSONNUMMER_1]", session_id: sid }
            break
          case "maskera_read_file":
            args = { path: sampleFile, session_id: sid }
            break
          case "maskera_redact_file":
            args = {
              path: sampleFile,
              output_path: join(dir, "journal.masked.txt"),
              session_id: sid,
            }
            break
          case "maskera_write_file":
            args = { path: join(dir, "out.txt"), content: "Svar [PERSONNUMMER_1]", session_id: sid }
            break
          case "maskera_list_files":
            args = { path: dir }
            break
          case "maskera_search_files":
            args = { path: dir, query: "Patient", session_id: sid }
            break
          case "maskera_list_sessions":
            args = {}
            break
          case "maskera_clear_session":
            args = { session_id: sid }
            break
          case "maskera_status":
            args = {}
            break
          case "maskera_resume":
            args = { session_id: sid }
            break
        }
        const resp = await callTool(tool, args, reqId++)
        expect(resp).toBeDefined()
        const serialized = JSON.stringify(resp)
        if (tool !== "maskera_restore") {
          expect(serialized.includes("19900101-2385")).toBe(false)
          expect(serialized.includes("anna.testsson@example.com")).toBe(false)
        }
      }

      // 150 randomized hostile/boundary calls across all 11 tools
      const hostilePaths = [
        "../../../etc/passwd",
        "/etc/hosts",
        join(dir, "../escape.txt"),
        join(dir, "missing-\u0000-file.txt"),
        sampleFile,
      ]
      for (let i = 0; i < 150; i += 1) {
        const tool = toolOrder[Math.floor(rng() * toolOrder.length)]
        const sid = `fuzz-${Math.floor(rng() * 5)}`
        const hostilePath = hostilePaths[Math.floor(rng() * hostilePaths.length)]
        const argsByTool: Record<(typeof toolOrder)[number], Record<string, unknown>> = {
          maskera_redact: { text: `Case ${i}: 19900101-2385 u${i}@example.com`, session_id: sid },
          maskera_restore: { text: `Check [PERSONNUMMER_1] [OKAND_${i}]`, session_id: sid },
          maskera_read_file: { path: hostilePath, session_id: sid },
          maskera_redact_file: {
            path: hostilePath,
            output_path: join(dir, `m-${i}.txt`),
            session_id: sid,
          },
          maskera_write_file: {
            path: hostilePath === sampleFile ? join(dir, `w-${i}.txt`) : hostilePath,
            content: "[PERSONNUMMER_1]",
            session_id: sid,
          },
          maskera_list_files: { path: hostilePath === sampleFile ? dir : hostilePath },
          maskera_search_files: {
            path: dir,
            query: i % 2 === 0 ? "19900101-2385" : "Patient",
            session_id: sid,
          },
          maskera_list_sessions: {},
          maskera_clear_session: { session_id: sid },
          maskera_status: {},
          maskera_resume: { session_id: sid },
        }
        if (!tool) continue
        const resp = await callTool(tool, argsByTool[tool], reqId++)
        expect(resp).toBeDefined()
        const raw = JSON.stringify(resp)
        // Traversal paths outside allowedRoots must always fail closed
        if (
          (tool === "maskera_read_file" ||
            tool === "maskera_redact_file" ||
            tool === "maskera_write_file" ||
            tool === "maskera_list_files") &&
          hostilePath !== sampleFile
        ) {
          expect(
            Boolean(
              (resp as { result?: { isError?: boolean }; error?: unknown })?.result?.isError ||
                (resp as { error?: unknown })?.error,
            ),
          ).toBe(true)
        }
        // Raw PII must never leak in any non-restore tool response
        if (tool !== "maskera_restore") {
          expect(raw.includes("19900101-2385")).toBe(false)
          expect(raw.includes("anna.testsson@example.com")).toBe(false)
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
