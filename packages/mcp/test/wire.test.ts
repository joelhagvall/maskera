import { describe, expect, it, vi } from "vitest"
import {
  loopbackOrigin,
  MAX_BODY_BYTES,
  MessageBuffer,
  MessageLimitError,
  parseBoundedJson,
  readResponseBody,
} from "../src/wire"

describe("bounded wire transport utilities", () => {
  it("counts payload bytes, limits allocation, and cancels an oversized reader", async () => {
    const store = new MessageBuffer()
    for (let i = 0; i < 8192; i++) store.append(Uint8Array.of(i % 256))
    expect(store.view().length).toBe(8192)
    expect(store.view()[8191]).toBe(255)
    store.clear()
    expect(store.view().length).toBe(0)

    const cancel = vi.fn()
    const block = Buffer.alloc(64 * 1024)
    const response = new Response(
      new ReadableStream({
        pull(controller) {
          controller.enqueue(block)
        },
        cancel,
      }),
      { headers: { "content-length": "3" } },
    )
    await expect(readResponseBody(response)).rejects.toThrow(MessageLimitError)
    expect(cancel).toHaveBeenCalledOnce()
    expect(response.body?.locked).toBe(false)

    const exact = Buffer.alloc(MAX_BODY_BYTES)
    expect((await readResponseBody(new Response(exact))).length).toBe(MAX_BODY_BYTES)
  })

  it("rejects duplicate JSON object keys, deep nesting, and oversized node graphs", () => {
    expect(() => parseBoundedJson('{"a":1,"a":2}')).toThrow()
    expect(() => parseBoundedJson('{"a":1,"\\u0061":2}')).toThrow()
    expect(() =>
      parseBoundedJson('{"k1":1,"k2":2,"k3":3,"k4":4,"k5":5,"k6":6,"k7":7,"k8":8,"k9":9,"k3":10}'),
    ).toThrow()
    expect(
      parseBoundedJson(
        '{"escaped":"a\\\\\\"b","plain":"after","k1":1,"k2":2,"k3":3,"k4":4,"k5":5,"k6":6,"k7":7,"k8":8,"k9":9}',
      ),
    ).toEqual({
      escaped: 'a\\"b',
      plain: "after",
      k1: 1,
      k2: 2,
      k3: 3,
      k4: 4,
      k5: 5,
      k6: 6,
      k7: 7,
      k8: 8,
      k9: 9,
    })
    expect(() => parseBoundedJson(`${"[".repeat(65)}${"]".repeat(65)}`)).toThrow(MessageLimitError)
    let measured = 0
    expect(parseBoundedJson('{"ok":true,"items":[1,2,3]}', (n) => (measured = n))).toEqual({
      ok: true,
      items: [1, 2, 3],
    })
    expect(measured).toBeGreaterThan(0)

    // Large string with repeated backslash escapes exercises indexOf jump loop
    const escapedBig = JSON.stringify({
      payload: `${'rad\\med\\escapes\n"citat"'.repeat(2_000)}`,
      tail: "ok",
    })
    expect((parseBoundedJson(escapedBig) as { tail: string }).tail).toBe("ok")
  })

  it("allows only plain HTTP loopback origins without credentials or fragments", () => {
    expect(loopbackOrigin("http://127.0.0.1:8787/health")).toBe("http://127.0.0.1:8787")
    expect(loopbackOrigin("http://localhost:8787")).toBe("http://localhost:8787")
    expect(loopbackOrigin("http://[::1]:8787")).toBe("http://[::1]:8787")
    expect(loopbackOrigin("https://127.0.0.1:8787")).toBeNull()
    expect(loopbackOrigin("http://user:pass@127.0.0.1:8787")).toBeNull()
    expect(loopbackOrigin("http://127.0.0.1:8787#frag")).toBeNull()
    expect(loopbackOrigin("http://example.com:8787")).toBeNull()
  })
})
