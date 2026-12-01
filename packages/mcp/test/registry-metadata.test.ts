import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"

const MCP_ROOT = resolve(__dirname, "..")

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
})
