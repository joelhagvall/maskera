/**
 * Incremental placeholder restorer for streamed LLM responses.
 *
 * Holds back only a trailing suffix when it is a prefix of a known placeholder
 * (e.g. `"[NAM"` while waiting for `"N_1]"`), flushing all safe characters
 * immediately so streaming stays low-latency without dropping split placeholders.
 */
type RestorerTrieNode = { v?: string; next: Map<string, RestorerTrieNode> }

export class StreamingRestorer {
  private buffer = ""
  private readonly root: RestorerTrieNode = { next: new Map() }
  private readonly hasTokens: boolean

  constructor(
    map: Readonly<Record<string, string>>,
    options: { escapeForJsonString?: boolean } = {},
  ) {
    const esc = options.escapeForJsonString === true
    let count = 0
    for (const [token, value] of Object.entries(map)) {
      if (!token) continue
      count += 1
      let node = this.root
      for (let i = 0; i < token.length; i++) {
        const ch = token[i] as string
        let child = node.next.get(ch)
        if (!child) {
          child = { next: new Map() }
          node.next.set(ch, child)
        }
        node = child
      }
      node.v = esc ? JSON.stringify(value).slice(1, -1) : value
    }
    this.hasTokens = count > 0
  }

  push(chunk: string): string {
    if (!chunk || !this.hasTokens) return chunk
    if (!this.buffer && !chunk.includes("[")) return chunk
    this.buffer += chunk
    return this.drain(false)
  }

  flush(): string {
    return this.buffer ? this.drain(true) : ""
  }

  private drain(final: boolean): string {
    let out = ""
    let cursor = 0
    const buf = this.buffer

    while (cursor < buf.length) {
      const bracket = buf.indexOf("[", cursor)
      if (bracket < 0) {
        out += buf.slice(cursor)
        cursor = buf.length
        break
      }
      if (bracket > cursor) {
        out += buf.slice(cursor, bracket)
        cursor = bracket
      }

      let node: RestorerTrieNode | undefined = this.root
      let j = cursor
      let matchEnd = -1
      let matchVal: string | undefined
      while (node && j < buf.length) {
        const nextNode: RestorerTrieNode | undefined = node.next.get(buf[j] as string)
        node = nextNode
        if (!node) break
        j += 1
        if (node.v !== undefined) {
          matchEnd = j
          matchVal = node.v
        }
      }

      if (!final && node && (matchVal === undefined || node.next.size > 0)) break
      if (matchVal !== undefined) {
        out += matchVal
        cursor = matchEnd
        continue
      }
      out += "["
      cursor += 1
    }

    this.buffer = cursor < buf.length ? buf.slice(cursor) : ""
    return out
  }
}
