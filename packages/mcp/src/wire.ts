/** Bounded storage for a single wire message, independent of how it was
 * fragmented. Counts decoded response bytes too, not the advertised size. */
export const MAX_BODY_BYTES = 16 * 1024 * 1024
const MAX_BODY_CHARS = MAX_BODY_BYTES
const MAX_MEMBER_CHARS = 1024

export class MessageLimitError extends Error {
  constructor() {
    super("Message exceeds the byte limit")
  }
}

export class MessageBuffer {
  private bytes = Buffer.alloc(4096)
  private used = 0

  append(chunk: Uint8Array) {
    const next = this.used + chunk.byteLength
    if (next > MAX_BODY_BYTES) throw new MessageLimitError()
    if (next > this.bytes.length) {
      const replacement = Buffer.alloc(
        Math.min(MAX_BODY_BYTES, Math.max(next, this.bytes.length * 2)),
      )
      this.bytes.copy(replacement, 0, 0, this.used)
      this.bytes = replacement
    }
    this.bytes.set(chunk, this.used)
    this.used = next
  }

  view() {
    return this.bytes.subarray(0, this.used)
  }

  /** For synchronous framing only. Any previously returned view expires. */
  clear() {
    this.used = 0
    if (this.bytes.length > 65536) this.bytes = Buffer.alloc(4096)
  }
}

export async function readResponseBody(response: Response) {
  const storage = new MessageBuffer()
  if (!response.body) return storage.view()
  const reader = response.body.getReader()
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return storage.view()
      storage.append(value)
    }
  } catch (error) {
    void reader.cancel().catch(() => {})
    throw error
  } finally {
    reader.releaseLock()
  }
}

export function loopbackOrigin(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol !== "http:" || parsed.username || parsed.password || parsed.hash)
      return null
    const host = parsed.hostname.toLowerCase()
    if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1" && host !== "[::1]") {
      return null
    }
    return parsed.origin
  } catch {
    return null
  }
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

/** Strict bounded JSON parser: enforces size, nesting depth, node count, and
 * rejects duplicate object keys so ambiguous JSON-RPC frames fail closed. */
export function parseBoundedJson(raw: string, measure?: (nodes: number) => void): unknown {
  const len = raw.length
  if (len > MAX_BODY_CHARS) throw new MessageLimitError()
  const stack: Array<string[] | Set<string> | null> = []
  let fields = 0
  let containers = 0
  let nextBs = raw.indexOf("\\")
  for (let i = 0; i < len; i++) {
    const ch = raw.charCodeAt(i)
    if (ch === 123 || ch === 91) {
      // '{' or '['
      if (stack.length >= 64 || ++containers > 200_000) throw new MessageLimitError()
      stack.push(ch === 123 ? [] : null)
    } else if (ch === 44 && stack.length > 0 && stack[stack.length - 1] === null) {
      // ',' inside array
      if (++fields > 200_000) throw new MessageLimitError()
    } else if (ch === 125 || ch === 93) {
      // '}' or ']'
      stack.pop()
    } else if (ch === 34) {
      // '"'
      const start = i
      let close = raw.indexOf('"', start + 1)
      let hasEscape = false
      if (close < 0) {
        i = len
        break
      }
      if (nextBs >= 0 && nextBs <= start) {
        nextBs = raw.indexOf("\\", start + 1)
      }
      if (nextBs >= 0 && nextBs < close) {
        hasEscape = true
        let p = nextBs
        for (;;) {
          p += 2
          if (p >= len) {
            close = len
            break
          }
          if (close < p) {
            close = raw.indexOf('"', p)
            if (close < 0) {
              close = len
              break
            }
          }
          nextBs = raw.indexOf("\\", p)
          if (nextBs < 0 || nextBs > close) break
          p = nextBs
        }
        i = close
      } else {
        i = close
      }
      let next = close + 1
      while (next < len) {
        const ws = raw.charCodeAt(next)
        if (ws === 32 || ws === 9 || ws === 10 || ws === 13) next++
        else break
      }
      if (next >= len || raw.charCodeAt(next) !== 58) continue // ':'
      const topIdx = stack.length - 1
      const object = topIdx >= 0 ? stack[topIdx] : undefined
      let name: unknown
      if (!hasEscape) {
        if (close - start - 1 > MAX_MEMBER_CHARS) {
          throw new Error("Invalid or ambiguous JSON object member")
        }
        name = raw.slice(start + 1, close)
      } else {
        name = JSON.parse(raw.slice(start, close + 1))
      }
      if (
        typeof name !== "string" ||
        name.length > MAX_MEMBER_CHARS ||
        !object ||
        ++fields > 200_000
      ) {
        throw new Error("Invalid or ambiguous JSON object member")
      }
      if (Array.isArray(object)) {
        for (let k = 0; k < object.length; k++) {
          if (object[k] === name) throw new Error("Invalid or ambiguous JSON object member")
        }
        if (object.length >= 8) {
          const set = new Set<string>(object)
          set.add(name)
          stack[topIdx] = set
        } else {
          object.push(name)
        }
      } else {
        if (object.has(name)) throw new Error("Invalid or ambiguous JSON object member")
        object.add(name)
      }
    }
  }
  measure?.(containers + fields)
  return JSON.parse(raw)
}
