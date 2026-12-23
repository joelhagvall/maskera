import { createServer } from "node:http"
import { afterEach, describe, expect, it } from "vitest"
import { createMaskeraEngine, type RunningMaskeraProxy, startMaskeraProxy } from "../src/index"

const cleanups: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const NAME = "Anna Lindqvist"

/** One agent turn: question, tool call and tool result, each with text only the model can judge. */
function turn(i: number) {
  return [
    { role: "user", content: `Kolla ärende ${i} åt ${NAME}.` },
    {
      role: "assistant",
      content: [
        { type: "text", text: `Jag läser anteckning ${i} om kunden.` },
        { type: "tool_use", id: `t${i}`, name: "Read", input: { note: `Läs nummer ${i} noga` } },
      ],
    },
    {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: `t${i}`,
          content: `Kunden ${NAME} ringde om ärende ${i}.`,
        },
      ],
    },
  ]
}

async function startSession() {
  const inferred: string[] = []
  const bodies: string[] = []
  const upstream = createServer((req, res) => {
    let body = ""
    req.setEncoding("utf8").on("data", (chunk: string) => {
      body += chunk
    })
    req.on("end", () => {
      bodies.push(body)
      res.setHeader("content-type", "application/json")
      res.end('{"id":"m","content":[{"type":"text","text":"ok"}]}')
    })
  })
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve))
  cleanups.push(() => new Promise((resolve) => upstream.close(resolve)))
  const address = upstream.address()
  if (!address || typeof address === "string") throw new Error("No upstream port")

  const engine = createMaskeraEngine({
    defaultMode: "auto",
    recognizer: {
      ready: Promise.resolve(),
      async detect(text: string) {
        inferred.push(text)
        const start = text.indexOf(NAME)
        return start < 0
          ? []
          : [{ start, end: start + NAME.length, label: "NAMN" as const, value: NAME }]
      },
    },
  })
  const proxy: RunningMaskeraProxy = await startMaskeraProxy({
    port: 0,
    anthropicUpstream: `http://127.0.0.1:${address.port}`,
    engine,
  })
  cleanups.push(() => proxy.close())
  const send = async (turns: number) => {
    inferred.length = 0
    const res = await fetch(`${proxy.url}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "claude-x",
        max_tokens: 1,
        messages: Array.from({ length: turns }, (_, i) => turn(i)).flat(),
      }),
    })
    await res.text()
    expect(res.status).toBe(200)
    return [...inferred]
  }
  return { bodies, engine, send }
}

describe("resent agent history", () => {
  it("runs the model only on new text, however long the session is", async () => {
    const { bodies, engine, send } = await startSession()
    const TURNS = 400
    const first = await send(TURNS)
    expect(first.length).toBeGreaterThanOrEqual(TURNS * 3)

    const second = await send(TURNS + 1)
    expect(second.length).toBeGreaterThan(0)
    expect(second.filter((text) => !text.includes(String(TURNS)))).toEqual([])

    expect(bodies[1]).not.toContain(NAME)
    // The resent part must be byte-identical, or the provider's prompt cache misses.
    const shared = JSON.stringify(JSON.parse(bodies[0] as string).messages).slice(0, -1)
    expect(JSON.stringify(JSON.parse(bodies[1] as string).messages).startsWith(shared)).toBe(true)

    engine.clearCache()
    expect((await send(TURNS)).length).toBe(first.length)
  })
})
