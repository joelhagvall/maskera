import { createPublicKey } from "node:crypto"
import { EventEmitter } from "node:events"
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises"
import { createServer, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { writeFileAtomically } from "../src/atomic-write"
import {
  hydrateAuditLogChain,
  listAuditLogFilesChronological,
  parseDurationMs,
  RotatingAuditLogWriter,
  summarizeAuditLog,
} from "../src/audit-log"
import { parseMaskeraGuardCommand, runDoctor } from "../src/doctor"
import { createMaskeraEngine } from "../src/engine"
import { ProxyInspector } from "../src/inspector"
import { runInstall, runUninstall, validateInstallTargets } from "../src/install"
import { startMaskeraProxy } from "../src/proxy"
import { C413ReceiptLedger, verifyC413Ledger } from "../src/receipts"
import { runService } from "../src/service"

const cleanups: Array<() => Promise<unknown>> = []

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn()
})

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "maskera-r2-"))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  return dir
}

describe("atomic-write, install privacy, BOM handling, and uninstall", () => {
  it("preserves symlinks and existing file permissions during atomic writes", async () => {
    const dir = await makeTempDir()
    const realFile = join(dir, "real-config.json")
    const linkFile = join(dir, "link-config.json")
    await writeFile(realFile, '{"before":true}\n', { mode: 0o640 })
    await chmod(realFile, 0o640)
    await symlink(realFile, linkFile)

    await writeFileAtomically(linkFile, '{"after":true}\n')

    expect((await lstat(linkFile)).isSymbolicLink()).toBe(true)
    expect(await readFile(realFile, "utf8")).toBe('{"after":true}\n')
    if (process.platform !== "win32") {
      expect((await stat(realFile)).mode & 0o777).toBe(0o640)
    }
  })

  it("never leaks sibling MCP server secrets into install snippet, handles UTF-8 BOM, and uninstalls cleanly", async () => {
    const dir = await makeTempDir()
    const cursorCfg = join(dir, ".cursor", "mcp.json")
    await mkdir(join(dir, ".cursor"), { recursive: true })
    // UTF-8 BOM + sibling server holding a private API key
    await writeFile(
      cursorCfg,
      `\uFEFF${JSON.stringify({
        mcpServers: {
          privateDb: {
            command: "node",
            args: ["db.js"],
            env: { DB_SECRET_TOKEN: "SUPER_SECRET_SIBLING_VALUE_999" },
          },
        },
      })}\n`,
      "utf8",
    )

    const dry = await runInstall({
      client: "cursor",
      cwd: dir,
      roots: [dir],
      withHook: true,
      dryRun: true,
    })
    expect(dry.snippet).not.toContain("SUPER_SECRET_SIBLING_VALUE_999")
    expect(dry.snippet).not.toContain("privateDb")
    expect(dry.snippet).toContain('"maskera"')

    const installed = await runInstall({
      client: "cursor",
      cwd: dir,
      roots: [dir],
      withHook: true,
    })
    expect(installed.written).toBe(true)
    expect(installed.snippet).not.toContain("SUPER_SECRET_SIBLING_VALUE_999")

    // Sibling server stayed intact on disk alongside maskera.
    const onDisk = JSON.parse(await readFile(cursorCfg, "utf8")) as {
      mcpServers: Record<string, unknown>
    }
    expect(onDisk.mcpServers.privateDb).toBeDefined()
    expect(onDisk.mcpServers.maskera).toBeDefined()

    // Uninstall removes only maskera and its hook while keeping sibling servers untouched.
    const removed = await runUninstall({ client: "cursor", cwd: dir })
    expect(removed.removed).toBe(true)
    expect(removed.written).toBe(true)
    expect(removed.hookRemoved).toBe(true)
    expect(removed.hookWritten).toBe(true)

    const afterUninstall = JSON.parse(await readFile(cursorCfg, "utf8")) as {
      mcpServers: Record<string, unknown>
    }
    expect(afterUninstall.mcpServers.privateDb).toBeDefined()
    expect(afterUninstall.mcpServers.maskera).toBeUndefined()

    // Claude Code matcher group with both Maskera and a sibling hook preserves the sibling hook.
    const claudeSettings = join(dir, ".claude", "settings.json")
    await mkdir(join(dir, ".claude"), { recursive: true })
    await writeFile(
      claudeSettings,
      JSON.stringify({
        hooks: {
          UserPromptSubmit: [
            {
              matcher: "*",
              hooks: [
                { type: "command", command: "npx -y @maskera/mcp guard" },
                { type: "command", command: "echo keep-sibling" },
              ],
            },
          ],
        },
      }),
    )
    const claudeRemoved = await runUninstall({ client: "claude-code", cwd: dir })
    expect(claudeRemoved.hookRemoved).toBe(true)
    const afterClaude = JSON.parse(await readFile(claudeSettings, "utf8")) as {
      hooks: { UserPromptSubmit: Array<{ matcher?: string; hooks: Array<{ command: string }> }> }
    }
    expect(afterClaude.hooks.UserPromptSubmit).toHaveLength(1)
    expect(afterClaude.hooks.UserPromptSubmit[0]?.hooks).toEqual([
      { type: "command", command: "echo keep-sibling" },
    ])
  })

  it("reports filename on corrupt JSON in validateInstallTargets before any batch write", async () => {
    const dir = await makeTempDir()
    const badPath = join(dir, ".cursor", "mcp.json")
    await mkdir(join(dir, ".cursor"), { recursive: true })
    await writeFile(badPath, "{ broken json", "utf8")

    await expect(validateInstallTargets(["cursor", "opencode"], { cwd: dir })).rejects.toThrow(
      badPath,
    )
  })
})

describe("service & doctor proxy authenticity and guard hook verification", () => {
  it("rejects a foreign HTTP 200 server in service status and doctor, and checks configured guard hooks", async () => {
    const dir = await makeTempDir()
    const foreign = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" })
      res.end("Hello World")
    })
    await new Promise<void>((done) => foreign.listen(0, "127.0.0.1", done))
    cleanups.push(
      () =>
        new Promise<void>((done) => {
          foreign.closeAllConnections()
          foreign.close(() => done())
        }),
    )
    const port = (foreign.address() as AddressInfo).port

    const svc = await runService({
      action: "status",
      host: "127.0.0.1",
      port,
      homeDir: dir,
    })
    expect(svc.running).toBe(false)

    // Foreign HTTP 200 spoofed status JSON (without local secret/HMAC) must still be rejected.
    const spoofed = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ status: "ok", mcp_url: "http://127.0.0.1:9999/mcp" }))
    })
    await new Promise<void>((done) => spoofed.listen(0, "127.0.0.1", done))
    cleanups.push(
      () =>
        new Promise<void>((done) => {
          spoofed.closeAllConnections()
          spoofed.close(() => done())
        }),
    )
    const spoofedPort = (spoofed.address() as AddressInfo).port
    const spoofedSvc = await runService({
      action: "status",
      host: "127.0.0.1",
      port: spoofedPort,
      homeDir: dir,
    })
    expect(spoofedSvc.running).toBe(false)

    // Strict guard command parser rejects shell injection and unknown flags.
    expect(parseMaskeraGuardCommand("evil; npx @maskera/mcp guard")).toBeNull()
    expect(parseMaskeraGuardCommand("npx @maskera/mcp guard | sh")).toBeNull()
    expect(
      parseMaskeraGuardCommand("npx -y --prefer-offline --no-audit @maskera/mcp guard"),
    ).toEqual({
      bin: "npx",
      args: ["-y", "--prefer-offline", "--no-audit", "@maskera/mcp", "guard"],
      guardArgs: ["guard"],
      packageVersion: null,
    })
    expect(parseMaskeraGuardCommand("npx -y @maskera/mcp@0.0.0 guard")?.packageVersion).toBe(
      "0.0.0",
    )
    // Single-quoted custom terms containing shell metacharacters (e.g. H&M, O'Brien & $HOME AB) parse safely.
    const quotedInstallDir = await makeTempDir()
    await runInstall({
      client: "claude-code",
      cwd: quotedInstallDir,
      roots: [quotedInstallDir],
      project: true,
      withHook: true,
      customTerms: ["H&M", "O'Brien & $HOME AB"],
    })
    const installedClaude = JSON.parse(
      await readFile(join(quotedInstallDir, ".claude", "settings.json"), "utf8"),
    ) as { hooks: { UserPromptSubmit: Array<{ hooks: Array<{ command: string }> }> } }
    const installedCmd = installedClaude.hooks.UserPromptSubmit[0]?.hooks[0]?.command ?? ""
    expect(parseMaskeraGuardCommand(installedCmd)?.guardArgs).toEqual([
      "guard",
      "--custom-term",
      "H&M",
      "--custom-term",
      "O'Brien & $HOME AB",
    ])
    // disableAllHooks: true in Claude Code settings fails doctor hook check.
    const disabledDir = await makeTempDir()
    await mkdir(join(disabledDir, ".claude"), { recursive: true })
    await writeFile(
      join(disabledDir, ".claude", "settings.json"),
      JSON.stringify({
        disableAllHooks: true,
        hooks: {
          UserPromptSubmit: [
            { hooks: [{ type: "command", command: "npx -y @maskera/mcp guard" }] },
          ],
        },
      }),
    )
    const disabledReport = await runDoctor({
      engine: createMaskeraEngine({ defaultMode: "rules" }),
      roots: [disabledDir],
      cwd: disabledDir,
      checkHooks: true,
      mode: "rules",
      proxyUrl: `http://127.0.0.1:${port}`,
    })
    expect(disabledReport.checks.find((c) => c.name === "hook:claude-code")?.status).toBe("fail")

    // Configure a Claude Code guard hook and verify doctor checks clean (exit 0) + PII (exit 2 with Blocked) asynchronously.
    await mkdir(join(dir, ".claude"), { recursive: true })
    await writeFile(
      join(dir, ".claude", "settings.json"),
      JSON.stringify({
        hooks: {
          UserPromptSubmit: [
            { hooks: [{ type: "command", command: "npx -y @maskera/mcp guard" }] },
          ],
        },
      }),
    )

    const engine = createMaskeraEngine({ defaultMode: "rules" })
    const okReport = await runDoctor({
      engine,
      roots: [dir],
      cwd: dir,
      checkHooks: true,
      mode: "rules",
      proxyUrl: `http://127.0.0.1:${port}`,
      execHook: async (_parsed, stdinText) => {
        if (stdinText.includes("19900101-2385")) {
          return {
            status: 2,
            stdout: "",
            stderr: "[maskera-guard] Blocked: detected 1 PII item(s) (PERSONNUMMER=1).",
          }
        }
        return { status: 0, stdout: "", stderr: "" }
      },
    })
    expect(okReport.ok).toBe(true)
    expect(okReport.checks.find((c) => c.name === "proxy")?.status).toBe("warn")
    expect(okReport.checks.find((c) => c.name === "hook:claude-code")?.status).toBe("ok")

    // Crash exit 2 on clean prompt must FAIL instead of masquerading as a working PII block.
    const crashingHookReport = await runDoctor({
      engine,
      roots: [dir],
      cwd: dir,
      checkHooks: true,
      mode: "rules",
      proxyUrl: `http://127.0.0.1:${port}`,
      execHook: async () => ({ status: 2, stdout: "", stderr: "fatal: model crash" }),
    })
    expect(crashingHookReport.ok).toBe(false)
    expect(crashingHookReport.checks.find((c) => c.name === "hook:claude-code")?.status).toBe(
      "fail",
    )

    const leakingHookReport = await runDoctor({
      engine,
      roots: [dir],
      cwd: dir,
      checkHooks: true,
      mode: "rules",
      proxyUrl: `http://127.0.0.1:${port}`,
      execHook: async () => ({ status: 0, stdout: "", stderr: "" }),
    })
    expect(leakingHookReport.ok).toBe(false)
    expect(leakingHookReport.checks.find((c) => c.name === "hook:claude-code")?.status).toBe("fail")

    // Real defaultHookRunner end-to-end execution (no execHook mock) against the built CLI.
    const realHookReport = await runDoctor({
      engine,
      roots: [dir],
      cwd: dir,
      checkHooks: true,
      mode: "rules",
      proxyUrl: `http://127.0.0.1:${port}`,
    })
    expect(realHookReport.checks.find((c) => c.name === "hook:claude-code")?.status).toBe("ok")
  })
})

describe("ProxyInspector SSE subscriber cap and backpressure protection", () => {
  function fakeSseRes(options: { needDrain?: boolean; bufferedBytes?: number } = {}) {
    const emitter = new EventEmitter()
    let statusCode = 0
    const chunks: string[] = []
    const res = Object.assign(emitter, {
      writableEnded: false,
      destroyed: false,
      writableNeedDrain: options.needDrain ?? false,
      writableLength: options.bufferedBytes ?? 0,
      writeHead(code: number) {
        statusCode = code
        return res
      },
      write(chunk: string) {
        chunks.push(chunk)
        return !options.needDrain
      },
      end() {
        res.writableEnded = true
      },
      destroy() {
        res.destroyed = true
      },
      getStatus: () => statusCode,
      chunks,
    })
    return res
  }

  it("returns 503 past maxSubscribers, drops slow backpressured consumers, and enforces init drain timeout", async () => {
    const inspector = new ProxyInspector({
      maxSubscribers: 2,
      maxBackpressureBytes: 2048,
      drainTimeoutMs: 40,
    })
    const fast = fakeSseRes()
    const slow = fakeSseRes({ needDrain: false, bufferedBytes: 0 })
    const overflow = fakeSseRes()

    expect(inspector.subscribe(fast as unknown as ServerResponse)).toBe(true)
    expect(inspector.subscribe(slow as unknown as ServerResponse)).toBe(true)
    expect(inspector.subscribe(overflow as unknown as ServerResponse)).toBe(false)
    expect(overflow.getStatus()).toBe(503)
    expect(inspector.subscriberCount).toBe(2)

    // Simulate slow consumer exceeding maxBackpressureBytes before broadcast.
    slow.writableLength = 4096
    inspector.record({
      timestamp: new Date().toISOString(),
      method: "POST",
      path: "/v1/messages",
      upstream: "https://api.anthropic.com",
      sessionId: "s1",
      status: 200,
      streamed: false,
      durationMs: 12,
      redactions: 1,
      counts: { EPOST: 1 },
      redactedPreview: [],
    })

    // Slow consumer was evicted & destroyed; fast consumer stayed subscribed.
    expect(slow.destroyed).toBe(true)
    expect(inspector.subscriberCount).toBe(1)
    expect(fast.chunks.some((c) => c.includes("event: request"))).toBe(true)

    // A subscriber that stalls (returns false without drain) already on initial `init` write is evicted after drainTimeoutMs.
    const stalledOnInit = fakeSseRes({ needDrain: true, bufferedBytes: 128 })
    expect(inspector.subscribe(stalledOnInit as unknown as ServerResponse)).toBe(true)
    expect(inspector.subscriberCount).toBe(2)
    await new Promise((r) => setTimeout(r, 70))
    expect(stalledOnInit.destroyed).toBe(true)
    expect(inspector.subscriberCount).toBe(1)
  })

  it("delivers >100 KiB init snapshot and subsequent broadcasts cleanly over real HTTP without evicting healthy readers", async () => {
    const inspector = new ProxyInspector({ maxSubscribers: 4, maxBackpressureBytes: 64 * 1024 })
    const bigPreview = "A".repeat(2000)
    for (let i = 0; i < 40; i += 1) {
      inspector.record({
        timestamp: new Date().toISOString(),
        method: "POST",
        path: "/v1/messages",
        upstream: "https://api.anthropic.com",
        sessionId: `s-${i}`,
        status: 200,
        streamed: false,
        durationMs: 10,
        redactions: 1,
        counts: { EPOST: 1 },
        redactedPreview: [bigPreview, bigPreview],
      })
    }

    const server = createServer((_req, res) => {
      inspector.subscribe(res)
    })
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done))
    cleanups.push(
      () =>
        new Promise<void>((done) => {
          inspector.closeAll()
          server.closeAllConnections()
          server.close(() => done())
        }),
    )
    const port = (server.address() as AddressInfo).port
    const controller = new AbortController()
    const res = await fetch(`http://127.0.0.1:${port}/events`, { signal: controller.signal })
    expect(res.status).toBe(200)
    const reader = res.body?.getReader()
    expect(reader).toBeDefined()
    const decoder = new TextDecoder()
    let received = ""
    // Read until full `event: init` frame arrives (>160 KiB).
    while (!received.includes("\n\n")) {
      const chunk = await reader?.read()
      if (!chunk || chunk.done) break
      received += decoder.decode(chunk.value, { stream: true })
    }
    expect(received.length).toBeGreaterThan(100_000)
    expect(inspector.subscriberCount).toBe(1)

    // Subsequent broadcast arrives cleanly on the same healthy connection.
    inspector.record({
      timestamp: new Date().toISOString(),
      method: "POST",
      path: "/v1/messages",
      upstream: "https://api.anthropic.com",
      sessionId: "live-after-init",
      status: 200,
      streamed: false,
      durationMs: 5,
      redactions: 1,
      counts: { NAMN: 1 },
      redactedPreview: [],
    })
    while (!received.includes("live-after-init")) {
      const chunk = await reader?.read()
      if (!chunk || chunk.done) break
      received += decoder.decode(chunk.value, { stream: true })
    }
    expect(received).toContain("live-after-init")
    controller.abort()
  })
})

describe("rotating audit log, hash-chain continuity, and audit summary", () => {
  it("rotates logs across maxBytes/maxFiles, preserves C-413 hash chain across restarts, and summarizes latencies", async () => {
    const dir = await makeTempDir()
    const logPath = join(dir, "audit.jsonl")
    const ledger = new C413ReceiptLedger()
    const writer = new RotatingAuditLogWriter({
      filePath: logPath,
      maxBytes: 600,
      maxFiles: 3,
    })
    await writer.open()

    const baseTime = Date.parse("2026-12-27T08:00:00.000Z")
    for (let i = 0; i < 6; i += 1) {
      const receipt = ledger.issue({
        sessionId: "sess-1",
        redactedText: `Redacted ${i}`,
        upstreamHost: "https://api.anthropic.com",
        totalRedactions: 1,
        countsByLabel: { EPOST: 1 },
      })
      writer.writeLine(
        JSON.stringify({
          timestamp: new Date(baseTime + i * 60_000).toISOString(),
          method: "POST",
          path: "/v1/messages",
          upstream: "https://api.anthropic.com",
          status: 200,
          streamed: false,
          durationMs: 100 + i * 20,
          maskingMs: 5 + i * 2,
          modeUsed: i === 2 ? "rules-fallback" : "hybrid",
          redactions: 1,
          counts: { EPOST: 1 },
          restore: { restored: 1, unmatched: i === 4 ? 1 : 0 },
          c413Receipt: receipt,
        }),
      )
    }
    await writer.close()

    const files = await listAuditLogFilesChronological(logPath)
    expect(files.length).toBeGreaterThan(1)
    expect(files.length).toBeLessThanOrEqual(4) // active + up to 3 rotated

    const hydrated = await hydrateAuditLogChain(logPath)
    expect(hydrated.lastReceiptSeq).toBe(6)
    expect(hydrated.lastReceiptHash).toMatch(/^[a-f0-9]{64}$/)

    // A restarted proxy continues the sequence and prevReceiptSha256 from the hydrated tip.
    const nextLedger = new C413ReceiptLedger({
      initialSeq: hydrated.lastReceiptSeq ?? undefined,
      initialPrevHash: hydrated.lastReceiptHash ?? undefined,
    })
    const continued = nextLedger.issue({
      sessionId: "sess-1",
      redactedText: "After restart",
      upstreamHost: "https://api.anthropic.com",
      totalRedactions: 1,
      countsByLabel: { NAMN: 1 },
    })
    expect(continued.body.seq).toBe(7)
    expect(continued.body.prevReceiptSha256).toBe(hydrated.lastReceiptHash)
    expect(
      verifyC413Ledger([continued], nextLedger.publicKey, {
        initialSeq: 6,
        initialPrevHash: hydrated.lastReceiptHash ?? undefined,
      }).ok,
    ).toBe(true)

    // Summary aggregates all rotated files and respects --since window.
    const fullSummary = await summarizeAuditLog({ filePath: logPath })
    expect(fullSummary.entries).toBeGreaterThanOrEqual(3)
    expect(fullSummary.maskingMs.p50).toBeTypeOf("number")
    expect(fullSummary.durationMs.p90).toBeTypeOf("number")

    const recentOnly = await summarizeAuditLog({
      filePath: logPath,
      sinceMs: parseDurationMs("2m"),
      nowMs: baseTime + 5 * 60_000,
    })
    expect(recentOnly.entries).toBe(3) // minutes 3, 4, 5
    expect(recentOnly.unmatched).toBe(1)
    expect(() => parseDurationMs("bogus")).toThrow(/Invalid duration/)
  })

  it("proxy writes rotated audit logs and re-hydrates across restarts", async () => {
    const dir = await makeTempDir()
    const logPath = join(dir, "proxy-audit.jsonl")
    const upstream = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(
        JSON.stringify({
          id: "m1",
          type: "message",
          role: "assistant",
          content: [{ type: "text", text: "Svar" }],
        }),
      )
    })
    await new Promise<void>((done) => upstream.listen(0, "127.0.0.1", done))
    cleanups.push(
      () =>
        new Promise<void>((done) => {
          upstream.closeAllConnections()
          upstream.close(() => done())
        }),
    )
    const upUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`

    const proxy1 = await startMaskeraProxy({
      port: 0,
      upstream: upUrl,
      defaultMode: "rules",
      auditLogPath: logPath,
      auditLogMaxBytes: 512,
      auditLogMaxFiles: 3,
      proxySecretDir: dir,
    })
    for (let i = 0; i < 3; i += 1) {
      const r = await fetch(`${proxy1.url}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ messages: [{ role: "user", content: `Mail a${i}@example.com` }] }),
      })
      expect(r.status).toBe(200)
      await r.arrayBuffer()
    }
    await proxy1.close()

    const proxy2 = await startMaskeraProxy({
      port: 0,
      upstream: upUrl,
      defaultMode: "rules",
      auditLogPath: logPath,
      proxySecretDir: dir,
    })
    cleanups.push(() => proxy2.close())
    expect(proxy2.stats().requests).toBe(3)
    expect(proxy2.stats().redactions).toBe(3)

    // After restart, new receipts continue seq 4 and `/_maskera/receipts` exports anchor fields
    // so README's `verifyC413Ledger` command passes over HTTP!
    const r4 = await fetch(`${proxy2.url}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", content: "Mail after@example.com" }] }),
    })
    expect(r4.status).toBe(200)
    await r4.arrayBuffer()

    const receiptsRes = await fetch(`${proxy2.url}/_maskera/receipts`)
    expect(receiptsRes.status).toBe(200)
    const receiptsJson = (await receiptsRes.json()) as {
      publicKeyPem: string
      initialSeq?: number
      initialPrevHash?: string
      receipts: Parameters<typeof verifyC413Ledger>[0]
    }
    expect(receiptsJson.initialSeq).toBe(3)
    expect(receiptsJson.initialPrevHash).toMatch(/^[a-f0-9]{64}$/)
    expect(
      verifyC413Ledger(receiptsJson.receipts, createPublicKey(receiptsJson.publicKeyPem), {
        initialSeq: receiptsJson.initialSeq,
        initialPrevHash: receiptsJson.initialPrevHash,
      }).ok,
    ).toBe(true)

    // Two restarts with only blocked/non-receipt entries rotating out all older receipt segments
    // still preserve the chain tip via `.tip.json`.
    const blockedOnlyDir = await makeTempDir()
    const blockedLog = join(blockedOnlyDir, "blocked-rot.jsonl")
    const ledgerSeed = new C413ReceiptLedger()
    const firstWriter = new RotatingAuditLogWriter({
      filePath: blockedLog,
      maxBytes: 400,
      maxFiles: 2,
    })
    await firstWriter.open()
    const r1 = ledgerSeed.issue({
      sessionId: "s1",
      redactedText: "seed",
      upstreamHost: "https://api.anthropic.com",
      totalRedactions: 1,
      countsByLabel: { EPOST: 1 },
    })
    firstWriter.writeLine(
      JSON.stringify({
        timestamp: new Date().toISOString(),
        method: "POST",
        path: "/v1/messages",
        upstream: "https://api.anthropic.com",
        status: 200,
        streamed: false,
        durationMs: 10,
        redactions: 1,
        counts: { EPOST: 1 },
        c413Receipt: r1,
      }),
    )
    await firstWriter.close()

    // Restart 1: hydrate tip (seq=1), then write only blocked (no c413Receipt) entries until r1 rotates out.
    const h1 = await hydrateAuditLogChain(blockedLog)
    expect(h1.lastReceiptSeq).toBe(1)
    const secondWriter = new RotatingAuditLogWriter({
      filePath: blockedLog,
      maxBytes: 400,
      maxFiles: 2,
      initialTip:
        h1.lastReceiptSeq && h1.lastReceiptHash
          ? { seq: h1.lastReceiptSeq, hash: h1.lastReceiptHash }
          : null,
    })
    await secondWriter.open()
    for (let i = 0; i < 8; i += 1) {
      secondWriter.writeLine(
        JSON.stringify({
          timestamp: new Date().toISOString(),
          method: "POST",
          path: "/blocked",
          upstream: "https://api.anthropic.com",
          status: 415,
          streamed: false,
          durationMs: 2,
          redactions: 0,
          counts: {},
        }),
      )
    }
    await secondWriter.close()

    // Restart 2: even though no surviving log file holds r1, `.tip.json` preserves seq=1 + hash!
    const h2 = await hydrateAuditLogChain(blockedLog)
    expect(h2.lastReceiptSeq).toBe(1)
    expect(h2.lastReceiptHash).toBe(h1.lastReceiptHash)
  })
})
