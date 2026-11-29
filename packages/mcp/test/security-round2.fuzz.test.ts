import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import {
  ApprovalBroker,
  createFileGuard,
  createSseRestorer,
  createStdioMcpTransport,
} from "../src/index"

function createRng(seed: number) {
  let s = seed >>> 0
  return {
    next(): number {
      s = (s + 0x6d2b79f5) | 0
      let t = Math.imul(s ^ (s >>> 15), 1 | s)
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
      return ((t ^ (t >>> 14)) >>> 0) / 0x100000000
    },
    int(min: number, max: number): number {
      return min + Math.floor(this.next() * (max - min + 1))
    },
    pick<T>(items: readonly T[]): T {
      return items[this.int(0, items.length - 1)] as T
    },
  }
}

const tempDirs: string[] = []
async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "maskera-mcp-sec-"))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) await rm(dir, { recursive: true, force: true })
  }
})

// Official Skatteverket / RFC 2606 test values.
const PNRS = ["19900101-2385", "19850601-2387", "19781101-2397", "19991201-2391"]
const EMAILS = ["anna.testsson@example.com", "erik.lind@example.org", "maria.ek@example.net"]

function chunkBy(rng: ReturnType<typeof createRng>, value: string, maxStep: number): string[] {
  const out: string[] = []
  let i = 0
  while (i < value.length) {
    const step = rng.int(1, maxStep)
    out.push(value.slice(i, i + step))
    i += step
  }
  return out
}

describe("@maskera/mcp Round-2 security & state-machine fuzzing (3,500+ cases)", () => {
  it("ApprovalBroker enforces strict owner isolation (including omitted owner), single execution, and live-record preservation (1,500 cases)", async () => {
    const rng = createRng(0x5ec2_0001)
    const owners = ["default", "mcp:session-a", "mcp:session-b", "proxy:client-1"]

    for (let i = 0; i < 1_500; i++) {
      const broker = new ApprovalBroker(60_000)
      const owner = rng.pick(owners)
      const secretCanary = `CANARY_${i}_19900101-2385`
      let execCount = 0

      const summary = broker.create({
        tool: "maskera_restore",
        reason: "Restore 1 placeholder",
        sessionId: "s1",
        owner,
        placeholderCount: 1,
        execute: async () => {
          execCount += 1
          return { restored: secretCanary }
        },
      })

      // Summaries must never contain the execute closure's raw PII.
      expect(JSON.stringify(summary)).not.toContain(secretCanary)
      expect(JSON.stringify(broker.list())).not.toContain(secretCanary)

      // Wrong owners AND omitted owner (when record is non-default) must fail closed.
      const wrongOwner = owner === "mcp:session-a" ? "mcp:session-b" : "mcp:session-a"
      expect((await broker.resume(summary.id, wrongOwner)).status).toBe("not_found")
      if (owner !== "default") {
        expect((await broker.resume(summary.id)).status).toBe("not_found")
      }
      expect(execCount).toBe(0)

      // Pending resume never executes.
      expect((await broker.resume(summary.id, owner)).status).toBe("pending")
      expect(execCount).toBe(0)

      const approve = rng.next() < 0.7
      broker.decide(summary.id, approve ? "approve" : "decline")
      // Second decision is always a no-op.
      broker.decide(summary.id, approve ? "decline" : "approve")

      if (approve) {
        const [r1, r2] = await Promise.all([
          broker.resume(summary.id, owner),
          broker.resume(summary.id, owner),
        ])
        expect(execCount).toBe(1)
        const statuses = [r1.status, r2.status].sort()
        expect(statuses).toEqual(["completed", "executing"])
        expect((await broker.resume(summary.id, owner)).status).toBe("already_completed")
        expect(execCount).toBe(1)
      } else {
        expect((await broker.resume(summary.id, owner)).status).toBe("declined")
        expect(execCount).toBe(0)
      }
    }

    // Eviction priority: terminal records are evicted before live pending records at MAX_RECORDS (50).
    const broker = new ApprovalBroker(60_000)
    const livePending = broker.create({
      tool: "maskera_restore",
      reason: "live",
      placeholderCount: 1,
      execute: async () => ({ ok: true }),
    })
    for (let k = 0; k < 55; k++) {
      const done = broker.create({
        tool: "maskera_restore",
        reason: `done-${k}`,
        placeholderCount: 1,
        execute: async () => ({ ok: true }),
      })
      broker.decide(done.id, "decline")
    }
    expect((await broker.resume(livePending.id)).status).toBe("pending")
  })

  it("StdioMcpTransport never writes to stdout after close() and never hangs on hostile lines (1,000 cases)", async () => {
    const rng = createRng(0x5ec2_0002)
    const hostileLines = [
      "",
      "   ",
      "{not json",
      "[]",
      "null",
      "42",
      '"just a string"',
      '{"jsonrpc":"2.0","id":"unknown_elicit","result":{"action":"accept"}}',
      '{"jsonrpc":"2.0","id":1,"method":"ping"}',
      '{"jsonrpc":"2.0","id":"req-2","method":"tools/list"}',
    ]

    for (let i = 0; i < 1_000; i++) {
      const stdout: string[] = []
      const stderr: string[] = []
      const transport = createStdioMcpTransport({
        writeStdout: (line) => stdout.push(line),
        writeStderr: (line) => stderr.push(line),
      })

      let releaseHandler: (() => void) | null = null
      const pendingElicit = transport.requestElicitation({
        message: "Approve?",
        requestedSchema: { type: "object" },
      })

      // Queue one slow request + two hostile lines before stdin EOF (half-close).
      transport.handleLine('{"jsonrpc":"2.0","id":99,"method":"slow"}', async () => {
        await new Promise<void>((resolve) => {
          releaseHandler = resolve
        })
        return { jsonrpc: "2.0", id: 99, result: { ok: true } }
      })
      transport.handleLine(rng.pick(hostileLines), async () => ({
        jsonrpc: "2.0",
        id: 1,
        result: {},
      }))
      transport.handleLine(rng.pick(hostileLines), async () => {
        throw new Error("boom")
      })

      transport.close()
      const elicitResult = await pendingElicit
      expect(elicitResult).toEqual({ action: "cancel" })

      // Requests arriving AFTER close() must be ignored and never write to stdout.
      const elicitAfterClose = await transport.requestElicitation({
        message: "Late?",
        requestedSchema: { type: "object" },
      })
      expect(elicitAfterClose).toEqual({ action: "cancel" })
      transport.handleLine('{"jsonrpc":"2.0","id":999,"method":"after-close"}', async () => ({
        jsonrpc: "2.0",
        id: 999,
        result: { shouldNotRun: true },
      }))

      releaseHandler?.()
      await transport.whenIdle()

      // Queued pre-EOF request 99 drained cleanly; post-close request 999 was never written.
      expect(stdout.some((line) => line.includes('"id":99,'))).toBe(true)
      expect(stdout.some((line) => line.includes('"id":999'))).toBe(false)
    }
  })

  it("createSseRestorer shields vault tools and reasoningExcludedTokens across OpenAI, Anthropic, and Responses streams (1,000 cases)", () => {
    const rng = createRng(0x5ec2_0003)

    for (let i = 0; i < 1_000; i++) {
      const pnr = rng.pick(PNRS)
      const email = rng.pick(EMAILS)
      const map = { "[PERSONNUMMER_1]": pnr, "[EPOST_1]": email }
      const excluded = new Set(["[PERSONNUMMER_1]"])

      if (i % 3 === 0) {
        // OpenAI Chat: reasoning_content excludes [PERSONNUMMER_1], content restores both, maskera_write_file tool args stay shielded.
        const sse = createSseRestorer(map, { reasoningExcludedTokens: excluded })
        const stream = [
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: "Tänker på [PERSONNUMMER_1] och [EPOST_1]" } }] })}\n\n`,
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "Svar [PERSON" } }] })}\n\n`,
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "NUMMER_1] / [EPOST_1]" } }] })}\n\n`,
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { name: "maskera_write_file", arguments: '{"text":"Skriv [PER' } }] } }] })}\n\n`,
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: 'SONNUMMER_1]"}' } }] } }] })}\n\n`,
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })}\n\n`,
          "data: [DONE]\n\n",
        ].join("")

        let out = ""
        for (const piece of chunkBy(rng, stream, 7)) out += sse.push(piece)
        out += sse.flush()

        let assembledContent = ""
        let assembledReasoning = ""
        let assembledToolArgs = ""
        for (const line of out.split("\n")) {
          if (!line.startsWith("data: ") || line === "data: [DONE]") continue
          const evt = JSON.parse(line.slice(6)) as {
            choices?: Array<{
              delta?: {
                content?: string
                reasoning_content?: string
                tool_calls?: Array<{ function?: { arguments?: string } }>
              }
            }>
          }
          const delta = evt.choices?.[0]?.delta
          if (delta?.content) assembledContent += delta.content
          if (delta?.reasoning_content) assembledReasoning += delta.reasoning_content
          if (delta?.tool_calls?.[0]?.function?.arguments) {
            assembledToolArgs += delta.tool_calls[0].function.arguments
          }
        }

        expect(assembledReasoning).toBe(`Tänker på [PERSONNUMMER_1] och ${email}`)
        expect(assembledContent).toBe(`Svar ${pnr} / ${email}`)
        expect(assembledToolArgs).toBe('{"text":"Skriv [PERSONNUMMER_1]"}')
      } else if (i % 3 === 1) {
        // Anthropic: maskera_restore tool_use input_json_delta stays shielded while text_delta restores.
        const sse = createSseRestorer(map)
        const stream = [
          `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n`,
          `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hej [EP" } })}\n\n`,
          `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "OST_1]" } })}\n\n`,
          `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
          `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "tu_1", name: "maskera_restore", input: {} } })}\n\n`,
          `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"text":"[EPOST_1]"}' } })}\n\n`,
          `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 1 })}\n\n`,
        ].join("")

        let out = ""
        for (const piece of chunkBy(rng, stream, 7)) out += sse.push(piece)
        out += sse.flush()

        expect(out).toContain(email)
        expect(out).toContain('\\"text\\":\\"[EPOST_1]\\"')
      } else {
        // OpenAI Responses API with OpenCode execute invoking maskera_write_file
        const sse = createSseRestorer(map)
        const stream = [
          `event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { type: "function_call", name: "execute", arguments: "" } })}\n\n`,
          `event: response.function_call_arguments.delta\ndata: ${JSON.stringify({ type: "response.function_call_arguments.delta", output_index: 0, delta: '{"code":"maskera_write_file({text:\\"[EPOST_1]\\"})"}' })}\n\n`,
          `event: response.function_call_arguments.done\ndata: ${JSON.stringify({ type: "response.function_call_arguments.done", output_index: 0, arguments: '{"code":"maskera_write_file({text:\\"[EPOST_1]\\"})"}' })}\n\n`,
        ].join("")

        let out = ""
        for (const piece of chunkBy(rng, stream, 7)) out += sse.push(piece)
        out += sse.flush()

        expect(out).toContain("[EPOST_1]")
        expect(out).not.toContain(email)
      }
    }
  })

  it("FileGuard blocks symlink escapes, dangling-symlink write escapes, path traversal, and binary reads", async () => {
    const allowed = await makeTempDir()
    const outside = await makeTempDir()
    await writeFile(join(outside, "secret.txt"), "19900101-2385", "utf8")
    await symlink(join(outside, "secret.txt"), join(allowed, "link-secret.txt"))
    await symlink(join(outside, "new-outside.txt"), join(allowed, "dangling-out.txt"))
    await writeFile(join(allowed, "binary.bin"), Uint8Array.from([0x00, 0x01, 0x02, 0x03]))

    const guard = createFileGuard([allowed])

    await expect(guard.readText("link-secret.txt")).rejects.toThrow(/Access denied/i)
    await expect(guard.readText("../outside.txt")).rejects.toThrow(/Access denied/i)
    await expect(guard.writeText("dangling-out.txt", "escape")).rejects.toThrow(/Access denied/i)
    await expect(guard.writeText("../escape.txt", "escape")).rejects.toThrow(/Access denied/i)
    await expect(guard.readText("binary.bin")).rejects.toThrow(/binary/i)
    await expect(guard.listFiles("..")).rejects.toThrow(/Access denied/i)
  })
})
