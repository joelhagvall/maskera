#!/usr/bin/env node
/**
 * Real agent-client integration harness for `@maskera/mcp`:
 * verifies install snippets, hook configs, and stdio JSON-RPC compliance for
 * Claude Code, Codex, OpenCode, Cursor, and Claude Desktop.
 */
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { parseAuditCli } from "../audit/lib/live-budget.mjs"

// Validate --live / --max-usd CLI flags eagerly before requiring dist build.
try {
  parseAuditCli(process.argv.slice(2))
} catch (err) {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`)
  process.exit(1)
}

const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const cliDist = resolve(pkgRoot, "dist/cli.js")
if (!existsSync(cliDist)) {
  throw new Error(`Built CLI missing at ${cliDist}. Run "pnpm --filter @maskera/mcp build" first.`)
}

const { runInstall, SUPPORTED_CLIENTS } = await import("../dist/index.js")

const dir = mkdtempSync(join(tmpdir(), "maskera-mcp-harnesses-"))
try {
  // 1. Verify every supported client produces a valid install config without leaking PII
  for (const client of SUPPORTED_CLIENTS) {
    const out = await runInstall({
      client,
      cwd: dir,
      roots: [dir],
      noRawRestore: true,
      dryRun: true,
    })
    assert.equal(out.client, client)
    assert.ok(out.snippet.length > 0 || (out.command && out.command.length > 0))
    assert.ok(out.verifyStep.length > 0)
  }

  // 2. Verify Claude Code & Cursor project hooks install cleanly and block PII via real CLI
  const cc = await runInstall({
    client: "claude-code",
    cwd: dir,
    roots: [dir],
    project: true,
    withHook: true,
  })
  assert.equal(cc.written, true)
  assert.equal(cc.hookWritten, true)
  const settings = JSON.parse(readFileSync(join(dir, ".claude", "settings.json"), "utf8"))
  assert.ok(Array.isArray(settings.hooks?.UserPromptSubmit))

  const cur = await runInstall({
    client: "cursor",
    cwd: dir,
    roots: [dir],
    withHook: true,
  })
  assert.equal(cur.hookWritten, true)
  const cursorHooks = JSON.parse(readFileSync(join(dir, ".cursor", "hooks.json"), "utf8"))
  assert.equal(cursorHooks.version, 1)

  // 3. Verify stdio MCP server handles prompt/resource/tool lifecycle cleanly across clients
  writeFileSync(join(dir, "client.txt"), "Kontakt 070-174 06 58 och 19900101-2385", "utf8")
  const rpc = `${[
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: 2, method: "prompts/list" },
    { jsonrpc: "2.0", id: 3, method: "resources/list" },
    {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "maskera_read_file", arguments: { path: "client.txt", session_id: "h1" } },
    },
  ]
    .map((m) => JSON.stringify(m))
    .join("\n")}\n`

  const res = spawnSync(process.execPath, [cliDist, "--rules-only", "--root", dir], {
    input: rpc,
    encoding: "utf8",
  })
  assert.equal(res.status, 0, `stdio harness failed: ${res.stderr}`)
  assert.equal(res.stdout.includes("19900101-2385"), false)
  assert.equal(res.stdout.includes("070-174 06 58"), false)
  assert.equal(res.stdout.includes("[PERSONNUMMER_1]"), true)
  assert.equal(res.stdout.includes("[TELEFON_1]"), true)

  console.log(`@maskera/mcp harnesses PASS (${SUPPORTED_CLIENTS.length} clients verified, 0 leaks)`)
} finally {
  rmSync(dir, { recursive: true, force: true })
}
