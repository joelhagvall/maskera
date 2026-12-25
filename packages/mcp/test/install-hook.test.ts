import { execFileSync, spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { afterEach, describe, expect, it } from "vitest"
import { runInstall } from "../src/install"

const cliDistPath = resolve(import.meta.dirname, "../dist/cli.js")
const cleanups: Array<() => Promise<unknown>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function makeTempDir(): Promise<string> {
  // npm never trusts its cached tree behind a symlink, and macOS links its temp folder.
  const dir = await realpath(await mkdtemp(join(tmpdir(), "maskera-hook-")))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  return dir
}

/** Loopback npm registry with one package whose bin names its version, then runs the built CLI. */
async function startRegistry(dir: string) {
  const versions: Record<string, { tarball: Buffer; manifest: Record<string, unknown> }> = {}
  let latest = ""
  let requests = 0
  const server = createServer((req, res) => {
    requests += 1
    const tarball = /mcp-(.+)\.tgz$/.exec(req.url ?? "")?.[1]
    if (tarball && versions[tarball]) return void res.end(versions[tarball].tarball)
    if (!/^\/@maskera(%2f|\/)mcp$/i.test(req.url ?? "")) {
      res.statusCode = 404
      return void res.end("{}")
    }
    // Always stale, so only the command itself can keep npx from asking again.
    res.setHeader("cache-control", "public, max-age=0")
    res.setHeader("content-type", "application/json")
    res.end(
      JSON.stringify({
        name: "@maskera/mcp",
        "dist-tags": { latest },
        versions: Object.fromEntries(
          Object.entries(versions).map(([version, { manifest }]) => [version, manifest]),
        ),
      }),
    )
  })
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done))
  cleanups.push(async () => {
    server.closeAllConnections()
    await new Promise((done) => server.close(done))
  })
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`

  return {
    url,
    takeRequests: () => {
      const seen = requests
      requests = 0
      return seen
    },
    publish: async (version: string) => {
      const packageDir = join(dir, version, "package")
      const manifest = {
        name: "@maskera/mcp",
        version,
        type: "module",
        bin: { "maskera-mcp": "./cli.js" },
      }
      await mkdir(packageDir, { recursive: true })
      await writeFile(join(packageDir, "package.json"), JSON.stringify(manifest))
      await writeFile(
        join(packageDir, "cli.js"),
        `#!/usr/bin/env node\nprocess.stderr.write("cli ${version}\\n")\nawait import(${JSON.stringify(pathToFileURL(cliDistPath).href)})\n`,
        { mode: 0o755 },
      )
      const tarballPath = join(dir, `${version}.tgz`)
      execFileSync("tar", ["-czf", tarballPath, "-C", join(dir, version), "package"])
      const tarball = await readFile(tarballPath)
      versions[version] = {
        tarball,
        manifest: {
          ...manifest,
          dist: {
            tarball: `${url}@maskera/mcp/-/mcp-${version}.tgz`,
            integrity: `sha512-${createHash("sha512").update(tarball).digest("base64")}`,
          },
        },
      }
      latest = version
    },
  }
}

function run(
  command: string,
  args: readonly string[],
  input: string,
  options: { cwd: string; env: NodeJS.ProcessEnv },
): Promise<{ code: number | null; stderr: string }> {
  return new Promise((done, fail) => {
    const child = spawn(command, args, { ...options, stdio: ["pipe", "ignore", "pipe"] })
    let stderr = ""
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8")
    })
    child.on("error", fail)
    child.on("close", (code) => done({ code, stderr }))
    child.stdin.end(input)
  })
}

const hookCommand = async (dir: string): Promise<string> => {
  const settings = JSON.parse(await readFile(join(dir, ".claude", "settings.json"), "utf8")) as {
    hooks: { UserPromptSubmit: Array<{ hooks: Array<{ command: string }> }> }
  }
  return settings.hooks.UserPromptSubmit[0]?.hooks[0]?.command ?? ""
}

describe("installed prompt hook", () => {
  it.runIf(existsSync(cliDistPath) && process.platform !== "win32")(
    "checks prompts without a registry request and follows updates fetched by the MCP server",
    async () => {
      const dir = await makeTempDir()
      const registry = await startRegistry(dir)
      await registry.publish("1.0.0")
      const options = {
        cwd: dir,
        env: {
          PATH: process.env.PATH,
          HOME: dir,
          npm_config_registry: registry.url,
          npm_config_cache: join(dir, "npm-cache"),
          npm_config_update_notifier: "false",
        },
      }
      const installed = await runInstall({
        client: "claude-code",
        cwd: dir,
        roots: [dir],
        project: true,
        withHook: true,
        rulesOnly: true,
        customTerms: ["O'Brien & $HOME AB"],
      })
      const server = (
        JSON.parse(installed.snippet) as {
          mcpServers: { maskera: { command: string; args: string[] } }
        }
      ).mcpServers.maskera
      const command = await hookCommand(dir)
      const hook = (prompt: string) =>
        run("sh", ["-c", command], JSON.stringify({ prompt }), options)

      // An empty cache still installs, which also proves that the request counter works.
      expect(await hook("Kan du refaktorera funktionen?")).toMatchObject({ code: 0 })
      expect(registry.takeRequests()).toBeGreaterThan(0)

      // The model is saved inside the installed tree, which makes npm rebuild and audit it.
      const npxDir = join(dir, "npm-cache", "_npx")
      const [tree = ""] = await readdir(npxDir)
      await mkdir(join(npxDir, tree, "node_modules", "@maskera", "mcp", ".cache"))

      for (const [prompt, code] of [
        ["Kan du refaktorera funktionen?", 0],
        ["Ring 070-174 06 58", 2],
        ["Avtal med O'Brien & $HOME AB", 2],
      ] as const) {
        const result = await hook(prompt)
        expect(result.code, prompt).toBe(code)
        expect(result.stderr).toContain("cli 1.0.0")
      }
      expect(registry.takeRequests()).toBe(0)

      await registry.publish("1.1.0")
      const started = await run(server.command, server.args, "", options)
      expect(started).toMatchObject({ code: 0, stderr: expect.stringContaining("cli 1.1.0") })
      expect(registry.takeRequests()).toBeGreaterThan(0)

      const updated = await hook("Ring 070-174 06 58")
      expect(updated).toMatchObject({ code: 2, stderr: expect.stringContaining("cli 1.1.0") })
      expect(registry.takeRequests()).toBe(0)
    },
    60_000,
  )

  it("moves an earlier hook to the cached command and keeps its flags and neighbours", async () => {
    const dir = await makeTempDir()
    const oldCommand = "npx -y @maskera/mcp guard --rules-only --custom-term 'Volvo \"X\" AB'"
    const newCommand =
      "npx -y --prefer-offline --no-audit @maskera/mcp guard --rules-only --custom-term 'Volvo \"X\" AB'"
    const other = { hooks: [{ type: "command", command: "npx -y other guard" }] }
    await mkdir(join(dir, ".claude"))
    await mkdir(join(dir, ".cursor"))
    await writeFile(
      join(dir, ".claude", "settings.json"),
      JSON.stringify({
        hooks: {
          UserPromptSubmit: [
            other,
            { hooks: [{ type: "command", command: oldCommand, timeout: 9 }] },
          ],
        },
      }),
    )
    await writeFile(
      join(dir, ".cursor", "hooks.json"),
      JSON.stringify({ version: 1, hooks: { beforeSubmitPrompt: [{ command: oldCommand }] } }),
    )

    // Twice: the second run finds the new command and must leave it alone.
    for (let i = 0; i < 2; i += 1) {
      await runInstall({ client: "claude-code", cwd: dir, project: true, withHook: true })
      await runInstall({ client: "cursor", cwd: dir, withHook: true })
      expect(JSON.parse(await readFile(join(dir, ".claude", "settings.json"), "utf8"))).toEqual({
        hooks: {
          UserPromptSubmit: [
            other,
            { hooks: [{ type: "command", command: newCommand, timeout: 9 }] },
          ],
        },
      })
      expect(JSON.parse(await readFile(join(dir, ".cursor", "hooks.json"), "utf8"))).toEqual({
        version: 1,
        hooks: { beforeSubmitPrompt: [{ command: newCommand }] },
      })
    }
  })
})
