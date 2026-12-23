import { randomUUID } from "node:crypto"
import { type PiiLabel, type Redaction, type RedactResult, restore } from "maskera"
import { LruMap } from "./lru"

export interface SessionSummary {
  sessionId: string
  entityCount: number
  countsByLabel: Record<string, number>
  createdAt: string
  updatedAt: string
}

export interface VaultSpan {
  readonly start: number
  readonly end: number
  readonly label: PiiLabel
  readonly value?: string
}

export interface CompiledTrieNode {
  v?: string
  jsonV?: string
  token?: string
  next: Map<number, CompiledTrieNode>
}

function escapeJsonStringValue(value: string): string {
  return JSON.stringify(value).slice(1, -1)
}

/**
 * Immutable, charCode-indexed restorer compiled once per session map version
 * and shared across streaming and non-streaming restorers.
 *
 * Uses an O(1) bracket-delimited snapshot (`[TOKEN]` with no interior `[`/`]`)
 * when all keys follow the standard Maskera placeholder shape, avoiding
 * O(tokens × tokenLen) per-character `Map` node allocations on incremental
 * turns, and falls back to a full charCode Trie for arbitrary custom tokens.
 */
export class CompiledRestorerTrie {
  private _root: CompiledTrieNode | null = null
  readonly size: number
  readonly sharedLead: string | null
  readonly bracketDelimited: boolean
  readonly minTokenLen: number
  readonly maxTokenLen: number
  readonly bracketMap: Readonly<Record<string, string>> | null
  readonly bodyAscii: Uint8Array | null
  readonly hasNonAsciiBody: boolean
  private readonly jsonCache: Record<string, string> | null
  private readonly rawSnapshot: Record<string, string> | null

  constructor(map: Readonly<Record<string, string>>) {
    let count = 0
    let sharedLead: string | null = null
    let leadInitialized = false
    let bracketDelimited = true
    let minLen = Number.POSITIVE_INFINITY
    let maxLen = 0
    const snapshot: Record<string, string> = Object.create(null)

    for (const token in map) {
      if (!Object.hasOwn(map, token) || !token) continue
      const value = map[token]
      if (value === undefined) continue
      snapshot[token] = value
      count += 1
      const len = token.length
      if (len < minLen) minLen = len
      if (len > maxLen) maxLen = len
      const firstChar = token[0] as string
      if (!leadInitialized) {
        sharedLead = firstChar
        leadInitialized = true
      } else if (sharedLead !== null && firstChar !== sharedLead) {
        sharedLead = null
      }
      if (
        bracketDelimited &&
        (len < 2 ||
          token.charCodeAt(0) !== 91 ||
          token.charCodeAt(len - 1) !== 93 ||
          token.indexOf("]", 1) !== len - 1 ||
          token.indexOf("[", 1) !== -1)
      ) {
        bracketDelimited = false
      }
    }

    this.size = count
    this.sharedLead = sharedLead
    this.bracketDelimited = count > 0 && bracketDelimited
    this.minTokenLen = count > 0 ? minLen : 0
    this.maxTokenLen = maxLen

    if (this.bracketDelimited) {
      const bodyAscii = new Uint8Array(128)
      let hasNonAsciiBody = false
      for (const token in snapshot) {
        for (let i = 1, lim = token.length - 1; i < lim; i++) {
          const code = token.charCodeAt(i)
          if (code < 128) bodyAscii[code] = 1
          else hasNonAsciiBody = true
        }
      }
      this.bracketMap = snapshot
      this.bodyAscii = bodyAscii
      this.hasNonAsciiBody = hasNonAsciiBody
      this.jsonCache = Object.create(null) as Record<string, string>
      this.rawSnapshot = snapshot
    } else {
      this.bracketMap = null
      this.bodyAscii = null
      this.hasNonAsciiBody = false
      this.jsonCache = null
      this.rawSnapshot = null
      this._root = CompiledRestorerTrie.buildRoot(snapshot)
    }
  }

  private static buildRoot(snapshot: Record<string, string>): CompiledTrieNode {
    const root: CompiledTrieNode = { next: new Map() }
    for (const token in snapshot) {
      const value = snapshot[token]
      if (value === undefined) continue
      let node = root
      for (let i = 0; i < token.length; i++) {
        const code = token.charCodeAt(i)
        let child = node.next.get(code)
        if (!child) {
          child = { next: new Map() }
          node.next.set(code, child)
        }
        node = child
      }
      node.v = value
      node.token = token
    }
    return root
  }

  get root(): CompiledTrieNode {
    if (this._root === null) {
      this._root = this.rawSnapshot
        ? CompiledRestorerTrie.buildRoot(this.rawSnapshot)
        : { next: new Map() }
    }
    return this._root
  }

  getJsonEscaped(token: string, rawValue: string): string {
    const cache = this.jsonCache
    if (!cache) return escapeJsonStringValue(rawValue)
    let escaped = cache[token]
    if (escaped === undefined) {
      escaped = escapeJsonStringValue(rawValue)
      cache[token] = escaped
    }
    return escaped
  }

  restoreText(text: string): string {
    if (this.size === 0 || !text) return text
    if (this.bracketDelimited && this.bracketMap) {
      return restoreBracketDelimited(text, this.bracketMap, this.minTokenLen, this.maxTokenLen)
    }
    const lead = this.sharedLead
    const root = this.root
    let out = ""
    let last = 0
    let i = 0
    const len = text.length
    while (i < len) {
      if (lead !== null) {
        const nextPos = text.indexOf(lead, i)
        if (nextPos < 0) break
        i = nextPos
      }
      let node = root.next.get(text.charCodeAt(i))
      let matchEnd = -1
      let matchValue: string | undefined
      let j = i
      while (node) {
        j += 1
        if (node.v !== undefined) {
          matchEnd = j
          matchValue = node.v
        }
        node = j < len ? node.next.get(text.charCodeAt(j)) : undefined
      }
      if (matchValue === undefined) {
        i += 1
        continue
      }
      out += text.slice(last, i) + matchValue
      i = matchEnd
      last = i
    }
    return last === 0 ? text : out + text.slice(last)
  }
}

interface SessionEntry {
  id: string
  owner: string
  createdAt: string
  /** Epoch milliseconds. */
  updatedAt: number
  /** Monotonic version incremented only when `map` keys mutate. */
  version: number
  /** Length-prefixed `${label.length}:${label}:${value}` -> placeholder */
  tokenByKey: LruMap<string>
  /** Placeholder -> original value (for restore) */
  map: Record<string, string>
  /** Fast-path invariants: true iff every key in `map` is `[...]` with no interior `]`. */
  bracketDelimited: boolean
  minTokenLen: number
  maxTokenLen: number
  /** Cached version-stamped Trie for fast restore without rebuilding. */
  restorerTrie: CompiledRestorerTrie | null
  restorerTrieVersion: number
  /** Literal `[LABEL_N]` tokens already seen unmapped in session inputs; never allocated later. */
  reservedTokens: Set<string>
  /** Per-label monotonic counter */
  counters: Map<PiiLabel, number>
  /** Per-label distinct entity count */
  countsByLabel: Record<string, number>
}

function restoreBracketDelimited(
  text: string,
  map: Record<string, string>,
  minLen: number,
  maxLen: number,
): string {
  if (!text) return text
  let out = ""
  let last = 0
  let i = 0
  for (let cp = -1; ; ) {
    const p = text.indexOf("[", i)
    if (p < 0) break
    if (cp <= p) {
      cp = text.indexOf("]", p + 1)
      if (cp < 0) break
    }
    const n = cp - p + 1
    if (n >= minLen && n <= maxLen) {
      const tok = text.slice(p, cp + 1)
      const val = map[tok]
      if (val !== undefined) {
        out += text.slice(last, p) + val
        i = last = cp + 1
        continue
      }
    }
    i = p + 1
  }
  return last === 0 ? text : out + text.slice(last)
}

const DEFAULT_MAX_SESSIONS = 100
const DEFAULT_MAX_ENTITIES_PER_SESSION = 5_000
const DEFAULT_OWNER = "default"
const EXISTING_TOKEN_RE = /\[[A-ZÅÄÖ][A-ZÅÄÖ0-9_]*_\d+\]/g

function hasOwn(obj: Record<string, string>, key: string): boolean {
  return Object.hasOwn(obj, key)
}

function ownerStorageKey(owner: string, id: string): string {
  return `${owner}\0${id}`
}

function normalizeOwner(owner?: string): string {
  const trimmed = owner?.trim()
  return trimmed || DEFAULT_OWNER
}

function valueKey(label: PiiLabel, value: string): string {
  return `${label.length}:${label}:${value}`
}

function labelFromKey(key: string): PiiLabel | null {
  const firstColon = key.indexOf(":")
  if (firstColon < 1) return null
  const len = Number(key.slice(0, firstColon))
  if (!Number.isInteger(len) || len <= 0) return null
  return key.slice(firstColon + 1, firstColon + 1 + len) as PiiLabel
}

/**
 * Process-local, in-memory restore vault keyed by session_id.
 *
 * Keeps raw PII values inside the local MCP process so an agent can mask
 * multiple documents under one session (receiving consistent `[NAMN_1]`
 * numbering across files) and later write restored output directly to disk
 * without ever exposing raw values to the cloud LLM.
 */
export class SessionVault {
  private readonly sessions = new Map<string, SessionEntry>()
  /** Last key in `sessions`, so repeated use of one session skips the LRU refresh. */
  private newestSessionKey: string | null = null
  private readonly maxSessions: number
  private readonly maxEntitiesPerSession: number
  private readonly evictListeners = new Set<(sessionId: string, owner: string) => void>()

  constructor(
    maxSessions = DEFAULT_MAX_SESSIONS,
    maxEntitiesPerSession = DEFAULT_MAX_ENTITIES_PER_SESSION,
  ) {
    this.maxSessions = Math.max(1, maxSessions)
    this.maxEntitiesPerSession = Math.max(1, maxEntitiesPerSession)
  }

  onEvict(listener: (sessionId: string, owner: string) => void): () => void {
    this.evictListeners.add(listener)
    return () => {
      this.evictListeners.delete(listener)
    }
  }

  private notifyEvicted(entry: SessionEntry): void {
    for (const listener of this.evictListeners) {
      listener(entry.id, entry.owner)
    }
  }

  private getOrCreate(sessionId?: string, owner?: string): SessionEntry {
    const id = sessionId?.trim() || `s_${randomUUID().slice(0, 12)}`
    const resolvedOwner = normalizeOwner(owner)
    const storageKey = ownerStorageKey(resolvedOwner, id)
    const existing = this.sessions.get(storageKey)
    if (existing) {
      // Refresh LRU position. One proxy turn calls this once per text in the history.
      if (storageKey !== this.newestSessionKey) {
        this.sessions.delete(storageKey)
        this.sessions.set(storageKey, existing)
        this.newestSessionKey = storageKey
      }
      existing.updatedAt = Date.now()
      return existing
    }
    if (this.sessions.size >= this.maxSessions) {
      const oldest = this.sessions.entries().next().value
      if (oldest !== undefined) {
        this.sessions.delete(oldest[0])
        this.notifyEvicted(oldest[1])
      }
    }
    const now = Date.now()
    const created: SessionEntry = {
      id,
      owner: resolvedOwner,
      createdAt: new Date(now).toISOString(),
      updatedAt: now,
      version: 0,
      tokenByKey: new LruMap(),
      map: Object.create(null) as Record<string, string>,
      bracketDelimited: true,
      minTokenLen: Number.POSITIVE_INFINITY,
      maxTokenLen: 0,
      restorerTrie: null,
      restorerTrieVersion: -1,
      reservedTokens: new Set(),
      counters: new Map(),
      countsByLabel: {},
    }
    this.sessions.set(storageKey, created)
    this.newestSessionKey = storageKey
    return created
  }

  private getSessionTrie(session: SessionEntry): CompiledRestorerTrie {
    if (session.restorerTrie && session.restorerTrieVersion === session.version) {
      return session.restorerTrie
    }
    const compiled = new CompiledRestorerTrie(session.map)
    session.restorerTrie = compiled
    session.restorerTrieVersion = session.version
    return compiled
  }

  /**
   * Re-number a RedactResult's replacements into a persistent session so that
   * the same entity receives the exact same placeholder across multiple calls
   * and files in the same session, while avoiding collisions with literal text.
   */
  apply(
    originalInput: string,
    result: RedactResult,
    sessionId?: string,
    owner?: string,
  ): {
    sessionId: string
    redacted: string
    counts: Record<string, number>
    totalRedactions: number
    map: Record<string, string>
    redactions: Redaction[]
  } {
    return this.applySpans(originalInput, result.redactions, sessionId, owner)
  }

  /**
   * Applies validated non-overlapping spans directly into a persistent session,
   * skipping any intermediate RedactResult construction on span-cache hits.
   */
  applySpans(
    originalInput: string,
    spans: readonly VaultSpan[],
    sessionId?: string,
    owner?: string,
  ): {
    sessionId: string
    redacted: string
    counts: Record<string, number>
    totalRedactions: number
    map: Record<string, string>
    redactions: Redaction[]
  } {
    const session = this.getOrCreate(sessionId, owner)
    const maxReserved = this.maxEntitiesPerSession * 2

    if (spans.length === 0) {
      // Skip allocating existingTokens Set; still record unmapped literal
      // `[LABEL_N]` tokens into session.reservedTokens so later turns never collide.
      if (session.reservedTokens.size < maxReserved && originalInput.includes("[")) {
        EXISTING_TOKEN_RE.lastIndex = 0
        for (
          let m = EXISTING_TOKEN_RE.exec(originalInput);
          m !== null;
          m = EXISTING_TOKEN_RE.exec(originalInput)
        ) {
          const literal = m[0]
          if (!hasOwn(session.map, literal)) {
            session.reservedTokens.add(literal)
            if (session.reservedTokens.size >= maxReserved) break
          }
        }
      }
      return {
        sessionId: session.id,
        redacted: originalInput,
        counts: {},
        totalRedactions: 0,
        map: {},
        redactions: [],
      }
    }

    // Pre-index literal `[LABEL_N]` tokens once in O(N) so collision checks stay O(1).
    // Track all tokens from the current input without cap so large inputs never collide,
    // and remember up to `maxReserved` unmapped literal tokens across turns in the session
    // so a later document cannot allocate a placeholder that collides with an earlier one.
    let existingTokens: Set<string> | null = null
    if (originalInput.includes("[")) {
      EXISTING_TOKEN_RE.lastIndex = 0
      for (
        let m = EXISTING_TOKEN_RE.exec(originalInput);
        m !== null;
        m = EXISTING_TOKEN_RE.exec(originalInput)
      ) {
        const literal = m[0]
        if (!existingTokens) existingTokens = new Set<string>()
        existingTokens.add(literal)
        if (!hasOwn(session.map, literal) && session.reservedTokens.size < maxReserved) {
          session.reservedTokens.add(literal)
        }
      }
    }

    const counts: Record<string, number> = {}
    const localMap: Record<string, string> = {}
    const appliedRedactions: Redaction[] = []

    let redacted = ""
    let cursor = 0
    for (const r of spans) {
      const value = r.value ?? originalInput.slice(r.start, r.end)
      const key = valueKey(r.label, value)
      let token = session.tokenByKey.use(key)
      if (!token) {
        let next = session.counters.get(r.label) ?? 0
        for (;;) {
          next += 1
          const candidate = `[${r.label}_${next}]`
          if (
            !hasOwn(session.map, candidate) &&
            !existingTokens?.has(candidate) &&
            !session.reservedTokens.has(candidate)
          ) {
            token = candidate
            break
          }
        }
        if (session.tokenByKey.size >= this.maxEntitiesPerSession) {
          const evicted = session.tokenByKey.removeOldest()
          if (evicted) {
            delete session.map[evicted.value]
            const oldLabel = labelFromKey(evicted.key)
            if (oldLabel && session.countsByLabel[oldLabel]) {
              session.countsByLabel[oldLabel] -= 1
              if (session.countsByLabel[oldLabel] <= 0) delete session.countsByLabel[oldLabel]
            }
          }
        }
        session.counters.set(r.label, next)
        session.tokenByKey.set(key, token)
        session.map[token] = value
        if (token.length < session.minTokenLen) session.minTokenLen = token.length
        if (token.length > session.maxTokenLen) session.maxTokenLen = token.length
        if (
          session.bracketDelimited &&
          (token.length < 2 ||
            token.charCodeAt(0) !== 91 ||
            token.charCodeAt(token.length - 1) !== 93 ||
            token.indexOf("]", 1) !== token.length - 1)
        ) {
          session.bracketDelimited = false
        }
        session.countsByLabel[r.label] = (session.countsByLabel[r.label] ?? 0) + 1
        session.version += 1
      }
      localMap[token] = value
      counts[r.label] = (counts[r.label] ?? 0) + 1
      appliedRedactions.push({
        start: r.start,
        end: r.end,
        label: r.label,
        value,
        replacement: token,
      })
      redacted += originalInput.slice(cursor, r.start) + token
      cursor = r.end
    }
    redacted += originalInput.slice(cursor)

    return {
      sessionId: session.id,
      redacted,
      counts,
      totalRedactions: spans.length,
      map: localMap,
      redactions: appliedRedactions,
    }
  }

  restore(
    text: string,
    options: { sessionId?: string; map?: Record<string, string>; owner?: string },
  ): { restored: string; sessionId: string | null; knownPlaceholders: number } {
    const normalizedId = options.sessionId?.trim() || undefined
    if (options.map && Object.keys(options.map).length > 0) {
      return {
        restored: restore(text, options.map),
        sessionId: normalizedId ?? null,
        knownPlaceholders: Object.keys(options.map).length,
      }
    }
    if (!normalizedId) {
      throw new Error("Provide either session_id or map to restore placeholders.")
    }
    const resolvedOwner = normalizeOwner(options.owner)
    const session = this.sessions.get(ownerStorageKey(resolvedOwner, normalizedId))
    if (!session) {
      throw new Error(`Unknown session_id "${normalizedId}".`)
    }
    const known = session.tokenByKey.size
    return {
      restored:
        known === 0 || !text
          ? text
          : session.bracketDelimited
            ? restoreBracketDelimited(text, session.map, session.minTokenLen, session.maxTokenLen)
            : this.getSessionTrie(session).restoreText(text),
      sessionId: session.id,
      knownPlaceholders: known,
    }
  }

  /**
   * Picks the session that restores `text` when the caller named none.
   * Confined strictly to sessions belonging to `owner` so a missing session_id
   * can never read another client's or the proxy's vault entries.
   */
  resolveSessionFor(text: string, owner?: string): string {
    const resolvedOwner = normalizeOwner(owner)
    const tokens = [...new Set(text.match(EXISTING_TOKEN_RE) ?? [])]
    const candidates = [...this.sessions.values()].filter(
      (s) => s.owner === resolvedOwner && tokens.every((token) => hasOwn(s.map, token)),
    )
    if (candidates.length === 0) {
      throw new Error(
        tokens.length > 0
          ? `No local session knows ${tokens.slice(0, 3).join(", ")}. Read the source with maskera_read_file or maskera_redact first, then pass its session_id.`
          : "No local session exists yet. Read the source with maskera_read_file or maskera_redact first, then pass its session_id.",
      )
    }
    if (candidates.length > 1 && tokens.length > 0) {
      const first = candidates[0] as SessionEntry
      for (let i = 1; i < candidates.length; i++) {
        const other = candidates[i] as SessionEntry
        for (const tok of tokens) {
          if (other.map[tok] !== first.map[tok]) {
            throw new Error(
              `The placeholders match ${candidates.length} sessions that restore them differently (${candidates
                .map((s) => s.id)
                .join(", ")}). Pass the session_id from the maskera_read_file result.`,
            )
          }
        }
      }
    }
    const latest = candidates[candidates.length - 1]
    if (!latest) throw new Error("No local session can restore this text.")
    return latest.id
  }

  getMap(sessionId: string, owner?: string): Record<string, string> {
    const resolvedOwner = normalizeOwner(owner)
    const session = this.sessions.get(ownerStorageKey(resolvedOwner, sessionId.trim()))
    return session ? { ...session.map } : {}
  }

  /**
   * Returns a cached, version-stamped immutable Trie for `sessionId` without
   * cloning `session.map`, or `null` when the session has no mapped tokens.
   */
  getRestorerTrie(sessionId: string, owner?: string): CompiledRestorerTrie | null {
    const resolvedOwner = normalizeOwner(owner)
    const session = this.sessions.get(ownerStorageKey(resolvedOwner, sessionId.trim()))
    if (!session || session.tokenByKey.size === 0) return null
    return this.getSessionTrie(session)
  }

  /**
   * Returns a read-only view of the session map plus its monotonic version so
   * callers can cache derived compiled matchers without cloning the map.
   */
  getReadonlyMapWithVersion(
    sessionId: string,
    owner?: string,
  ): { map: Readonly<Record<string, string>>; version: number; size: number } | null {
    const resolvedOwner = normalizeOwner(owner)
    const session = this.sessions.get(ownerStorageKey(resolvedOwner, sessionId.trim()))
    if (!session) return null
    return { map: session.map, version: session.version, size: session.tokenByKey.size }
  }

  entries(): Array<{ sessionId: string; token: string; value: string }> {
    const out: Array<{ sessionId: string; token: string; value: string }> = []
    for (const s of this.sessions.values()) {
      for (const [token, value] of Object.entries(s.map)) {
        out.push({ sessionId: s.id, token, value })
      }
    }
    return out
  }

  clearAll(): void {
    this.sessions.clear()
  }

  clearOwner(owner: string): number {
    const resolvedOwner = normalizeOwner(owner)
    let removed = 0
    for (const [key, entry] of this.sessions.entries()) {
      if (entry.owner === resolvedOwner) {
        this.sessions.delete(key)
        this.notifyEvicted(entry)
        removed += 1
      }
    }
    return removed
  }

  list(owner?: string): SessionSummary[] {
    const resolvedOwner = owner !== undefined ? normalizeOwner(owner) : undefined
    const out: SessionSummary[] = []
    for (const s of this.sessions.values()) {
      if (resolvedOwner !== undefined && s.owner !== resolvedOwner) continue
      out.push({
        sessionId: s.id,
        entityCount: s.tokenByKey.size,
        countsByLabel: { ...s.countsByLabel },
        createdAt: s.createdAt,
        updatedAt: new Date(s.updatedAt).toISOString(),
      })
    }
    return out
  }

  clear(sessionId: string, owner?: string): boolean {
    const resolvedOwner = normalizeOwner(owner)
    const storageKey = ownerStorageKey(resolvedOwner, sessionId.trim())
    const entry = this.sessions.get(storageKey)
    if (!entry) return false
    this.sessions.delete(storageKey)
    this.notifyEvicted(entry)
    return true
  }

  sizeForOwner(owner?: string): number {
    if (owner === undefined) return this.sessions.size
    const resolvedOwner = normalizeOwner(owner)
    let count = 0
    for (const s of this.sessions.values()) {
      if (s.owner === resolvedOwner) count += 1
    }
    return count
  }

  get size(): number {
    return this.sessions.size
  }
}
