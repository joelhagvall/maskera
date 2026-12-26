import { spawn } from "node:child_process"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { fileURLToPath } from "node:url"
import { MASKERA_SV_NER_MODEL, MASKERA_SV_NER_REVISION, type NerRecognizer } from "maskera"
import { afterEach, describe, expect, it } from "vitest"
import { createMaskeraEngine, defaultModelCacheDir } from "../src/engine"
import { createMaskeraMcpServer } from "../src/server"
import { MASKERA_STATUS_URI } from "../src/skill-content"

const distCli = join(dirname(fileURLToPath(import.meta.url)), "../dist/cli.js")
const MODEL_FILES = [
  "config.json",
  "tokenizer.json",
  "tokenizer_config.json",
  "onnx/model_quantized.onnx",
]

const dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "maskera-lazy-"))
  dirs.push(dir)
  return dir
}

/** A cache with the right file names and the wrong bytes: present, but never valid. */
async function modelCache(files: readonly string[]): Promise<string> {
  const cacheDir = await tempDir()
  const modelDir = join(cacheDir, MASKERA_SV_NER_MODEL, MASKERA_SV_NER_REVISION)
  await mkdir(join(modelDir, "onnx"), { recursive: true })
  await Promise.all(files.map((file) => writeFile(join(modelDir, file), "{}")))
  return cacheDir
}

function countingRecognizer() {
  const seen = { loads: 0 }
  const recognizer: NerRecognizer = {
    get ready() {
      seen.loads += 1
      return new Promise<void>((resolve) => setImmediate(resolve))
    },
    async detect(text) {
      const start = text.indexOf("Anna Lindqvist")
      return start < 0
        ? []
        : [{ start, end: start + 14, value: "Anna Lindqvist", label: "NAMN" as const }]
    },
  }
  return { seen, recognizer }
}

const offlineEnv = (cacheDir: string) => ({
  PATH: process.env.PATH,
  HOME: cacheDir,
  MASKERA_CACHE_DIR: cacheDir,
  MASKERA_ALLOW_REMOTE_MODELS: "0",
})

function openStdioServer(cacheDir: string) {
  const child = spawn(process.execPath, [distCli], {
    stdio: ["pipe", "pipe", "ignore"],
    env: offlineEnv(cacheDir),
  })
  const waiting = new Map<number, (message: Record<string, unknown>) => void>()
  createInterface({ input: child.stdout }).on("line", (line) => {
    const message = JSON.parse(line) as Record<string, unknown>
    waiting.get(message.id as number)?.(message)
  })
  let id = 0
  const request = (method: string, params: Record<string, unknown> = {}) =>
    new Promise<Record<string, unknown>>((resolve) => {
      id += 1
      waiting.set(id, resolve)
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`)
    })
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const { result } = await request("tools/call", { name, arguments: args })
    return result as {
      isError?: boolean
      content: Array<{ text: string }>
      structuredContent?: { engine?: { nerPhase: string } }
    }
  }
  return {
    request,
    call,
    async nerPhase() {
      const status = await call("maskera_status")
      return status.structuredContent?.engine?.nerPhase
    },
    close() {
      child.stdin.end()
      return new Promise((resolve) => child.on("close", resolve))
    },
  }
}

describe("stdio server keeps a cached model out of memory until a call needs it", () => {
  it("loads once, and only for a call that runs the model", async () => {
    const { seen, recognizer } = countingRecognizer()
    const root = await tempDir()
    await writeFile(join(root, "a.txt"), "Anna Lindqvist ringde.\nMejl till Anna Lindqvist.\n")
    const engine = createMaskeraEngine({
      recognizer,
      nerOptions: { cacheDir: await modelCache(MODEL_FILES) },
    })
    engine.warmup({ unlessCached: true })
    const server = createMaskeraMcpServer({ engine, allowedRoots: [root] })
    let id = 0
    const send = (method: string, params: Record<string, unknown>) =>
      server.handleMessage({ jsonrpc: "2.0", id: ++id, method, params })
    const tool = (name: string, args: Record<string, unknown> = {}) =>
      send("tools/call", { name, arguments: args })

    await send("initialize", { protocolVersion: "2025-11-25", capabilities: {} })
    await send("tools/list", {})
    await send("resources/read", { uri: MASKERA_STATUS_URI })
    await tool("maskera_status")
    await tool("maskera_list_sessions")
    await tool("maskera_redact", { text: "Ring 070-174 06 58", mode: "rules" })
    expect(seen.loads).toBe(0)
    expect(engine.status()).toMatchObject({ nerPhase: "idle", nerLoaded: false, nerError: null })

    const replies = await Promise.all([
      tool("maskera_search_files", { query: "Anna" }),
      ...Array.from({ length: 8 }, (_, i) =>
        tool("maskera_redact", { text: `Ärende ${i}: Anna Lindqvist` }),
      ),
    ])
    expect(seen.loads).toBe(1)
    expect(engine.status().nerPhase).toBe("ready")
    for (const reply of replies) {
      const json = JSON.stringify(reply)
      expect(json).toContain("[NAMN_1]")
      expect(json).not.toContain("Lindqvist")
    }
  })

  it.each(MODEL_FILES)("still loads at start when %s is missing", async (missing) => {
    const { seen, recognizer } = countingRecognizer()
    const cacheDir = await modelCache(MODEL_FILES.filter((file) => file !== missing))
    const engine = createMaskeraEngine({ recognizer, nerOptions: { cacheDir } })
    engine.warmup({ unlessCached: true })
    expect(seen.loads).toBe(1)
  })

  it("looks for the files the configured model would load", async () => {
    const cacheDir = await modelCache(MODEL_FILES)
    const local = await tempDir()
    await mkdir(join(local, "own/model/onnx"), { recursive: true })
    await Promise.all(
      ["config.json", "tokenizer.json", "tokenizer_config.json", "onnx/model_q4.onnx"].map((f) =>
        writeFile(join(local, "own/model", f), "{}"),
      ),
    )
    const loadsAtStart = (nerOptions: Record<string, string>) => {
      const { seen, recognizer } = countingRecognizer()
      createMaskeraEngine({ recognizer, nerOptions }).warmup({ unlessCached: true })
      return seen.loads
    }
    expect(loadsAtStart({ localModelPath: local, model: "own/model" })).toBe(0)
    expect(loadsAtStart({ localModelPath: local, model: "own/other" })).toBe(1)
    expect(loadsAtStart({ cacheDir: local, model: "own/model", dtype: "q4" })).toBe(0)
    expect(loadsAtStart({ cacheDir: local, model: "own/model" })).toBe(1)
    expect(loadsAtStart({ cacheDir, dtype: "q4" })).toBe(1)
    expect(loadsAtStart({ cacheDir, dtype: "int4" })).toBe(1)
    expect(loadsAtStart({ cacheDir, revision: "0".repeat(40) })).toBe(1)
  })

  it("finds the cache directory Transformers.js uses by default", async () => {
    const { env } = await import("@huggingface/transformers")
    expect(defaultModelCacheDir()).toBe(resolve(String(env.cacheDir)))
  })

  it("plain warmup loads a cached model at once", async () => {
    const { seen, recognizer } = countingRecognizer()
    const nerOptions = { cacheDir: await modelCache(MODEL_FILES) }
    createMaskeraEngine({ recognizer, nerOptions }).warmup()
    expect(seen.loads).toBe(1)
  })

  it("built server stays idle through tools/list and fails closed on a bad cached model", async () => {
    const server = openStdioServer(await modelCache(MODEL_FILES))
    try {
      await server.request("initialize", { protocolVersion: "2025-11-25", capabilities: {} })
      await server.request("tools/list")
      expect(await server.nerPhase()).toBe("idle")
      for (let attempt = 0; attempt < 2; attempt++) {
        const reply = await server.call("maskera_redact", { text: "Anna Lindqvist ringde" })
        expect(reply.isError).toBe(true)
        expect(reply.content[0]?.text).toMatch(/Hybrid NER failed to run .*integrity check failed/s)
        expect(JSON.stringify(reply)).not.toContain("Lindqvist")
        expect(await server.nerPhase()).toBe("failed")
      }
    } finally {
      await server.close()
    }
  }, 20_000)

  it("built proxy loads a cached model at start, before any request", async () => {
    const child = spawn(process.execPath, [distCli, "proxy", "--port", "0"], {
      stdio: ["ignore", "ignore", "pipe"],
      env: offlineEnv(await modelCache(MODEL_FILES)),
    })
    try {
      const url = await new Promise<string>((found, failed) => {
        let log = ""
        child.stderr.on("data", (chunk) => {
          log += String(chunk)
          const listening = /listening on (http:\/\/\S+)/.exec(log)?.[1]
          if (listening) found(listening)
        })
        child.on("exit", () => failed(new Error(`proxy stopped: ${log}`)))
      })
      const status = (await (await fetch(`${url}/_maskera/status`)).json()) as {
        engine: { nerPhase: string }
      }
      expect(["loading", "failed"]).toContain(status.engine.nerPhase)
    } finally {
      const closed = new Promise((done) => child.on("close", done))
      child.kill("SIGTERM")
      await closed
    }
  }, 20_000)

  it("built server without model files loads at start, so status shows the failure", async () => {
    const server = openStdioServer(await modelCache([]))
    try {
      await server.request("initialize", { protocolVersion: "2025-11-25", capabilities: {} })
      expect(["loading", "failed"]).toContain(await server.nerPhase())
      const reply = await server.call("maskera_redact", { text: "Anna Lindqvist ringde" })
      expect(reply.isError).toBe(true)
      expect(JSON.stringify(reply)).not.toContain("Lindqvist")
    } finally {
      await server.close()
    }
  }, 20_000)
})
