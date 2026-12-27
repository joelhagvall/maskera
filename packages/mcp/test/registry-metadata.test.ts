import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
import { createMaskeraEngine, createMaskeraMcpServer } from "../src/index.js"

const MCP_ROOT = resolve(__dirname, "..")
const REPO_ROOT = resolve(MCP_ROOT, "../..")

interface PackageJson {
  name: string
  mcpName?: string
  version: string
}

interface ServerJson {
  $schema: string
  name: string
  description: string
  version: string
  repository: { url: string; source: string; subfolder?: string }
  packages: Array<{
    registryType: string
    identifier: string
    version: string
    transport: { type: string }
  }>
}

describe("Official MCP Registry metadata", () => {
  it("keeps package.json mcpName and version strictly in sync with server.json", () => {
    const pkg = JSON.parse(readFileSync(resolve(MCP_ROOT, "package.json"), "utf8")) as PackageJson
    const server = JSON.parse(readFileSync(resolve(MCP_ROOT, "server.json"), "utf8")) as ServerJson

    expect(pkg.mcpName).toBe("io.github.joelhagvall/maskera")
    expect(server.name).toBe(pkg.mcpName)
    expect(server.version).toBe(pkg.version)
    expect(server.description.length).toBeGreaterThan(20)
    expect(server.description.length).toBeLessThanOrEqual(100)
    expect(server.repository).toMatchObject({
      url: "https://github.com/joelhagvall/maskera",
      source: "github",
      subfolder: "packages/mcp",
    })
    expect(server.packages).toHaveLength(1)
    expect(server.packages[0]).toMatchObject({
      registryType: "npm",
      identifier: pkg.name,
      version: pkg.version,
      transport: { type: "stdio" },
    })
  })

  it("keeps MCP tools/list schema and initialize instructions within docs/qa-baselines.json context budget", async () => {
    const baselines = JSON.parse(
      readFileSync(resolve(REPO_ROOT, "docs/qa-baselines.json"), "utf8"),
    ) as {
      mcpContextBudget: {
        toolsListMaxBytes: number
        instructionsMaxBytes: number
      }
    }
    const server = createMaskeraMcpServer({
      engine: createMaskeraEngine({ defaultMode: "rules" }),
      allowedRoots: [MCP_ROOT],
    })
    const init = await server.handleMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "budget-check", version: "1.0.0" },
      },
    })
    const list = await server.handleMessage({ jsonrpc: "2.0", id: 2, method: "tools/list" })
    const tools = (list?.result as { tools?: unknown[] } | undefined)?.tools ?? []
    const instructions = String(
      (init?.result as { instructions?: string } | undefined)?.instructions ?? "",
    )
    const toolsBytes = Buffer.byteLength(JSON.stringify(tools), "utf8")
    const instructionsBytes = Buffer.byteLength(instructions, "utf8")

    expect(tools.length).toBeGreaterThan(0)
    expect(
      toolsBytes,
      `MCP tools/list grew to ${toolsBytes} bytes (budget ${baselines.mcpContextBudget.toolsListMaxBytes}). Trim descriptions or intentionally update docs/qa-baselines.json.`,
    ).toBeLessThanOrEqual(baselines.mcpContextBudget.toolsListMaxBytes)
    expect(
      instructionsBytes,
      `MCP instructions grew to ${instructionsBytes} bytes (budget ${baselines.mcpContextBudget.instructionsMaxBytes}).`,
    ).toBeLessThanOrEqual(baselines.mcpContextBudget.instructionsMaxBytes)
  })
})
