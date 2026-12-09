import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createMaskeraEngine, createMaskeraMcpServer } from "../../dist/index.js"
import { createSuiteCollector } from "../lib/harness.mjs"

export async function runProtocolAudit() {
  const suite = createSuiteCollector("protocol")
  const dir = mkdtempSync(join(tmpdir(), "maskera-audit-proto-"))
  try {
    const server = createMaskeraMcpServer({
      allowedRoots: [dir],
      engine: createMaskeraEngine({ defaultMode: "rules" }),
    })

    await suite.check(
      "jsonrpc-handshake-and-discovery",
      "initialize, ping, tools/list, prompts/list, resources/list conform to MCP",
      async () => {
        const init = await server.handleMessage({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2025-11-25" },
        })
        assert.equal(init?.jsonrpc, "2.0")
        assert.ok(init?.result?.serverInfo?.name)
        await server.handleMessage({ jsonrpc: "2.0", method: "notifications/initialized" })

        const ping = await server.handleMessage({ jsonrpc: "2.0", id: 2, method: "ping" })
        assert.deepEqual(ping?.result, {})

        const tools = await server.handleMessage({ jsonrpc: "2.0", id: 3, method: "tools/list" })
        assert.ok((tools?.result?.tools?.length ?? 0) >= 7)

        const prompts = await server.handleMessage({
          jsonrpc: "2.0",
          id: 4,
          method: "prompts/list",
        })
        assert.ok((prompts?.result?.prompts?.length ?? 0) >= 1)

        const resources = await server.handleMessage({
          jsonrpc: "2.0",
          id: 5,
          method: "resources/list",
        })
        assert.ok((resources?.result?.resources?.length ?? 0) >= 1)

        return `${tools.result.tools.length} tools, ${prompts.result.prompts.length} prompts, ${resources.result.resources.length} resources`
      },
    )

    await suite.check(
      "jsonrpc-error-codes",
      "unknown methods and malformed tool calls return standard JSON-RPC errors",
      async () => {
        const badMethod = await server.handleMessage({
          jsonrpc: "2.0",
          id: 10,
          method: "nope/unknown",
        })
        assert.equal(badMethod?.error?.code, -32601)

        const badTool = await server.handleMessage({
          jsonrpc: "2.0",
          id: 11,
          method: "tools/call",
          params: { name: "nonexistent_tool", arguments: {} },
        })
        assert.equal(badTool?.result?.isError, true)
        return "standard error codes verified"
      },
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
  return suite.finish()
}
