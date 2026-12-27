interface LruNode<V> {
  readonly key: string
  value: V
  weight: number
  older: LruNode<V> | null
  newer: LruNode<V> | null
}

/**
 * String-keyed map in least-recently-used order. Linked nodes replace the usual
 * `delete` + `set` refresh on a Map: V8 keeps each deleted entry in its hash chain
 * until the next rehash, so a key used repeatedly in a large map got slower every time.
 */
export class LruMap<V> {
  private readonly nodes = new Map<string, LruNode<V>>()
  private oldest: LruNode<V> | null = null
  private newest: LruNode<V> | null = null
  private totalWeight = 0

  get size(): number {
    return this.nodes.size
  }

  get weight(): number {
    return this.totalWeight
  }

  /** Returns the value and marks its key as most recently used. */
  use(key: string): V | undefined {
    const node = this.nodes.get(key)
    if (!node) return undefined
    this.touch(node)
    return node.value
  }

  /** Adds or replaces the value and marks its key as most recently used. */
  set(key: string, value: V, weight = 0): void {
    const existing = this.nodes.get(key)
    if (existing) {
      this.totalWeight += weight - existing.weight
      existing.value = value
      existing.weight = weight
      this.touch(existing)
      return
    }
    const node: LruNode<V> = { key, value, weight, older: null, newer: null }
    this.nodes.set(key, node)
    this.totalWeight += weight
    this.append(node)
  }

  removeOldest(): { readonly key: string; readonly value: V } | null {
    const node = this.oldest
    if (!node) return null
    this.unlink(node)
    this.nodes.delete(node.key)
    this.totalWeight -= node.weight
    return node
  }

  clear(): void {
    this.nodes.clear()
    this.oldest = null
    this.newest = null
    this.totalWeight = 0
  }

  private touch(node: LruNode<V>): void {
    if (node === this.newest) return
    this.unlink(node)
    this.append(node)
  }

  private append(node: LruNode<V>): void {
    node.older = this.newest
    node.newer = null
    if (this.newest) this.newest.newer = node
    else this.oldest = node
    this.newest = node
  }

  private unlink(node: LruNode<V>): void {
    if (node.older) node.older.newer = node.newer
    else this.oldest = node.newer
    if (node.newer) node.newer.older = node.older
    else this.newest = node.older
  }
}

/**
 * Bounded cache for offsets derived from text, keyed by digest.
 *
 * An agent resends its whole history every turn, in order. Once one request holds more
 * texts than `maxEntries`, LRU evicts each entry just before it is needed again and the
 * hit rate drops to zero, so the bound must exceed a full context window. `maxSpans`
 * bounds memory instead when single texts carry very many spans.
 */
export class SpanLru<V> {
  private readonly entries = new LruMap<V>()
  private readonly maxEntries: number
  private readonly maxSpans: number

  constructor(maxEntries: number, maxSpans: number) {
    this.maxEntries = maxEntries
    this.maxSpans = maxSpans
  }

  get size(): number {
    return this.entries.size
  }

  get(key: string): V | undefined {
    return this.entries.use(key)
  }

  set(key: string, value: V, spanCount: number): void {
    this.entries.set(key, value, spanCount)
    while (
      this.entries.size > this.maxEntries ||
      (this.entries.weight > this.maxSpans && this.entries.size > 1)
    ) {
      this.entries.removeOldest()
    }
  }

  clear(): void {
    this.entries.clear()
  }
}
