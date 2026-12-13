import { describe, expect, it, vi } from "vitest"
import { consumeStdio, createStdioMcpTransport } from "../src/stdio"

const limit = 16 * 1024 * 1024
const line = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping", params: { text: "Åäö 🚲" } })

function fixture(drain?: () => Promise<void>) {
  const err: string[] = []
  const out: string[] = []
  const transport = createStdioMcpTransport({
    writeStdout: (s) => out.push(s),
    writeStderr: (s) => err.push(s),
    drain,
  })
  const dispatch = vi.fn(async (_raw: unknown) => null)
  return { err, out, transport, dispatch }
}

async function* bytes(...chunks: Uint8Array[]) {
  yield* chunks
}

const elicit = { message: "Approve?", requestedSchema: { type: "object" as const } }

describe("bounded MCP framing", () => {
  it("preserves UTF-8 across every possible split, including CRLF and a final line", async () => {
    const input = Buffer.from(`${line}\r\n\n${line}`)
    for (let split = 0; split <= input.length; split++) {
      const { transport, dispatch, out } = fixture()
      await consumeStdio(
        bytes(input.subarray(0, split), input.subarray(split)),
        transport,
        dispatch,
      )
      expect(dispatch.mock.calls).toEqual([[JSON.parse(line)], [JSON.parse(line)]])
      expect(out).toEqual([])
      expect(transport.phase).toBe("closed")
    }
  })

  it("rejects malformed or truncated UTF-8 without replacement, suffix dispatch or stale consent", async () => {
    for (const tail of [Buffer.from('"'), Buffer.from(`"\n${line}\n`), Buffer.alloc(0)]) {
      const { transport, dispatch } = fixture()
      const consent = transport.requestElicitation(elicit)
      await expect(
        consumeStdio(bytes(Buffer.from([34, 0xc3]), tail), transport, dispatch),
      ).rejects.toThrow()
      expect(dispatch).not.toHaveBeenCalled()
      expect(await consent).toEqual({ action: "cancel" })
    }
  })

  it("bounds a line before LF, including whitespace, and stops reading on overflow", async () => {
    let chunks = 0
    async function* flood() {
      const chunk = Buffer.alloc(65536, 32)
      for (let i = 0; i < 512; i++) {
        chunks++
        yield chunk
      }
      yield Buffer.from(line)
    }
    const { transport, dispatch } = fixture()
    await expect(consumeStdio(flood(), transport, dispatch)).rejects.toThrow(
      "Message exceeds the byte limit",
    )
    expect(chunks).toBe(257)
    expect(dispatch).not.toHaveBeenCalled()
    const exact = fixture()
    await consumeStdio(
      bytes(Buffer.from(line.padEnd(limit - Buffer.byteLength(line) + line.length))),
      exact.transport,
      exact.dispatch,
    )
    expect(exact.dispatch).toHaveBeenCalledOnce()
  })

  it("cancels pending approval on invalid, ambiguous, or conflicting replies", async () => {
    for (const payload of [
      "{",
      '"id":null,',
      '"error":null,',
      '"jsonrpc":"1",',
      '"jsonrpc":"2.0","jsonrpc":"2.0",',
    ]) {
      const { transport, dispatch } = fixture()
      const confirmation = transport.requestElicitation(elicit)
      transport.handleLine(
        `{${payload}"id":"maskera_elicit_1","result":{"action":"accept","content":{"confirm":true}}}`,
        dispatch,
      )
      expect(await confirmation).toEqual({ action: "cancel" })
      await transport.whenIdle()
      expect(dispatch).not.toHaveBeenCalled()
    }
  })

  it("bounds count, bytes and structure of pending frames, including invalid input", async () => {
    for (const [raw, count] of [
      [line, 64],
      ["{", 64],
      [`"${"å".repeat(4 * 1024 * 1024)}"`, 1],
      [JSON.stringify(Array.from({ length: 100_001 }, () => [])), 1],
    ] as const) {
      const { transport, dispatch, err } = fixture()
      const request = transport.requestElicitation(elicit)
      for (let i = 0; i < count; i++) transport.handleLine(raw, dispatch)
      expect(transport.phase).toBe("open")
      transport.handleLine(raw, dispatch)
      expect(transport.phase).toBe("closed")
      expect(await request).toEqual({ action: "cancel" })
      await transport.whenIdle()
      expect(dispatch).toHaveBeenCalledTimes(raw === "{" ? 0 : count)
      expect(err).toEqual(["[maskera-mcp] stdio input limit exceeded\n"])
    }
  })

  it("waits for backpressure, preserving order and excluding raw exception messages", async () => {
    let ready!: () => void
    const blocked = new Promise<void>((resolve) => {
      ready = resolve
    })
    const { transport, dispatch, err, out } = fixture(() => blocked)
    transport.handleLine(line, async () => {
      throw new Error("local marker")
    })
    transport.handleLine(line, dispatch)
    await new Promise((resolve) => setImmediate(resolve))
    expect(dispatch).not.toHaveBeenCalled()
    ready()
    await transport.whenIdle()
    expect(dispatch).toHaveBeenCalledOnce()
    expect(out.join("")).toContain("Internal error")
    expect([...err, ...out].join("")).not.toContain("local marker")
  })
})
