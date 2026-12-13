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
  if (raw.length > MAX_BODY_CHARS) throw new MessageLimitError()
  const stack: Array<Set<string> | null> = []
  let fields = 0
  let containers = 0
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === "{" || raw[i] === "[") {
      if (stack.length >= 64 || ++containers > 200_000) throw new MessageLimitError()
      stack.push(raw[i] === "{" ? new Set() : null)
    } else if (raw[i] === "," && stack.at(-1) === null) {
      if (++fields > 200_000) throw new MessageLimitError()
    } else if (raw[i] === "}" || raw[i] === "]") {
      stack.pop()
    } else if (raw[i] === '"') {
      const start = i
      while (++i < raw.length && raw[i] !== '"') if (raw[i] === "\\") i++
      let next = i + 1
      while (next < raw.length && /\s/.test(raw.charAt(next))) next++
      if (raw[next] !== ":") continue
      const object = stack.at(-1)
      const name: unknown = JSON.parse(raw.slice(start, i + 1))
      if (
        typeof name !== "string" ||
        name.length > MAX_MEMBER_CHARS ||
        !object ||
        object.has(name) ||
        ++fields > 200_000
      ) {
        throw new Error("Invalid or ambiguous JSON object member")
      }
      object.add(name)
    }
  }
  measure?.(containers + fields)
  return JSON.parse(raw)
}
