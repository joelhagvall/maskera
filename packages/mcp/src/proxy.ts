import { createHash, randomUUID } from "node:crypto"
import {
  type ClientRequest,
  createServer,
  Agent as HttpAgent,
  request as httpRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http"
import { Agent as HttpsAgent, request as httpsRequest } from "node:https"
import { posix } from "node:path"
import { StringDecoder } from "node:string_decoder"
import { promisify } from "node:util"
import * as zlib from "node:zlib"
import type { RedactionProfile } from "maskera"
import { ApprovalBroker, type ApprovalMode } from "./approvals"
import { hydrateAuditLogChain, RotatingAuditLogWriter } from "./audit-log"
import { runDoctor } from "./doctor"
import {
  createMaskeraEngine,
  getFastDetectSpans,
  type MaskeraEngine,
  type MaskMode,
} from "./engine"
import { runGuard } from "./guard"
import {
  type InspectedRequest,
  type ProtectionMode,
  ProxyInspector,
  type RestoreOutcome,
  renderInspectorHtml,
} from "./inspector"
import { SpanLru } from "./lru"
import {
  computeProxyProof,
  generateProxySecret,
  isValidNonce,
  isValidProxySecret,
  PROXY_NONCE_HEADER,
  PROXY_PROOF_HEADER,
  PROXY_VERSION_HEADER,
  removeProxySecret,
  writeProxySecret,
} from "./proxy-proof"
import { C413ReceiptLedger } from "./receipts"
import { createMaskeraMcpServer, type MaskeraMcpPolicy, SERVER_VERSION } from "./server"
import { CompiledRestorerTrie, type CompiledTrieNode, SessionVault } from "./vault"

export interface ProxyOptions {
  /** Bind address. Defaults to loopback `127.0.0.1` for local safety. */
  host?: string
  /** Allow binding to a non-loopback interface (default `false`; refuses LAN exposure of local vault/MCP). */
  allowNonLoopback?: boolean
  /** Listening port. Defaults to `8787` (`0` picks an ephemeral port). */
  port?: number
  /** Explicit upstream base URL (overrides automatic Anthropic/OpenAI routing). */
  upstream?: string
  /** Upstream URL for Anthropic routes when `upstream` is unset. */
  anthropicUpstream?: string
  /** Upstream URL for OpenAI routes when `upstream` is unset. */
  openaiUpstream?: string
  /** Optional custom MaskeraEngine. */
  engine?: MaskeraEngine
  /** Optional custom SessionVault. */
  vault?: SessionVault
  /** Optional custom ApprovalBroker for browser MCP approvals. */
  approvals?: ApprovalBroker
  /** Allowed workspace roots for the co-hosted Streamable HTTP `/mcp` endpoint. */
  mcpRoots?: readonly string[]
  /** Allow `maskera_restore` / `include_map: true` over `/mcp`. Default `true`. */
  allowRawRestore?: boolean
  /** Disable file writes and session clears over `/mcp`. Default `false`. */
  readOnly?: boolean
  /** Default approval mode for `/mcp` raw PII exports. Default `"automatic"`. */
  approvalMode?: ApprovalMode
  /** Default mode if creating a new engine (`"auto"` or `"rules"`). */
  defaultMode?: MaskMode
  /** Optional built-in precision profile (`"general"` or `"clinical"`). */
  profile?: RedactionProfile
  /** Optional extra protected terms (client names, codenames, case IDs). */
  customTerms?: readonly string[]
  /** Restore placeholders in upstream responses. Default `true`. */
  restoreResponses?: boolean
  /** @deprecated Binary attachments are always blocked. */
  blockBinary?: boolean
  /** @deprecated OCR cannot authorize attachment forwarding. */
  ocr?: boolean
  /** Optional local JSONL file for metadata-only audit logs (counts only, never raw PII). */
  auditLogPath?: string
  /** Optional max byte size per audit log file before rotation (defaults to 10 MiB). */
  auditLogMaxBytes?: number
  /** Optional max rotated audit log archives to retain (defaults to 5). */
  auditLogMaxFiles?: number
  /** Optional override HMAC secret for local warm-proxy identity proof (testing). */
  proxySecret?: string
  /** Optional override directory for per-port proxy secret files (testing). */
  proxySecretDir?: string
  /** Optional safe metadata logger (never receives raw PII). */
  onLog?: (message: string) => void
}

export interface ProxyStats {
  requests: number
  redactions: number
  counts: Record<string, number>
  sessions: number
  restored: number
  unmatched: number
  warnings: number
  fallbacks: number
}

export interface RunningMaskeraProxy {
  readonly url: string
  readonly mcpUrl: string
  readonly inspectorUrl: string
  readonly host: string
  readonly port: number
  readonly server: Server
  readonly vault: SessionVault
  readonly inspector: ProxyInspector
  readonly approvals: ApprovalBroker
  readonly receiptLedger: C413ReceiptLedger
  stats(): ProxyStats
  close(): Promise<void>
}

interface RedactStats {
  redactions: number
  counts: Record<string, number>
}

const DEFAULT_ANTHROPIC_UPSTREAM = "https://api.anthropic.com"
const DEFAULT_OPENAI_UPSTREAM = "https://api.openai.com"
const MAX_BODY_BYTES = 16 * 1024 * 1024 // 16 MiB

const HOP_BY_HOP_REQUEST_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailers",
  "transfer-encoding",
  "upgrade",
  "host",
  "content-length",
  "accept-encoding",
])

const HOP_BY_HOP_RESPONSE_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailers",
  "transfer-encoding",
  "upgrade",
  "content-length",
  "content-encoding",
])

/**
 * Incremental placeholder restorer for streamed LLM responses (SSE deltas).
 *
 * Holds back only a tiny trailing suffix when it is a prefix of a known
 * placeholder (e.g. `"[NAM"` while waiting for `"N_1]"`), flushing all safe
 * characters immediately so streaming stays low-latency without dropping
 * split placeholders.
 */
const PLACEHOLDER_TOKEN_RE = /\[[A-ZÅÄÖ][A-ZÅÄÖ0-9_]*_\d+\]/g
const PLACEHOLDER_EXACT_RE = /^\[[A-ZÅÄÖ][A-ZÅÄÖ0-9_]*_\d+\]$/
const UNMATCHED_TAIL_MAX = 64

class UnmatchedPlaceholderScanner {
  private tail = ""
  count = 0
  private readonly excluded?: ReadonlySet<string>

  constructor(excluded?: ReadonlySet<string>) {
    this.excluded = excluded
  }

  get hasTail(): boolean {
    return this.tail.length > 0
  }

  feedPlain(plain: string): void {
    if (!plain || !this.tail) return
    // `plain` is guaranteed to contain no `[`, so any placeholder started by
    // `this.tail` must close within the remaining `UNMATCHED_TAIL_MAX` budget.
    const rem = UNMATCHED_TAIL_MAX - this.tail.length
    if (rem <= 0) {
      this.tail = ""
      return
    }
    const head = plain.length > rem ? plain.slice(0, rem) : plain
    const combined = this.tail + head
    PLACEHOLDER_TOKEN_RE.lastIndex = 0
    const m = PLACEHOLDER_TOKEN_RE.exec(combined)
    if (m && m.index === 0) {
      if (!this.excluded?.has(m[0])) this.count += 1
      this.tail = ""
      return
    }
    if (plain.length <= rem && !head.includes("]")) {
      this.tail = combined
    } else {
      this.tail = ""
    }
  }

  feed(chunk: string): void {
    if (!chunk) return
    if (!this.tail && !chunk.includes("[")) return
    const combined = this.tail ? this.tail + chunk : chunk
    PLACEHOLDER_TOKEN_RE.lastIndex = 0
    let lastEnd = 0
    for (;;) {
      const m = PLACEHOLDER_TOKEN_RE.exec(combined)
      if (!m) break
      const token = m[0]
      if (!this.excluded?.has(token)) {
        this.count += 1
      }
      lastEnd = m.index + token.length
    }
    const openIdx = combined.lastIndexOf("[")
    if (openIdx >= lastEnd) {
      const candidate = combined.slice(openIdx)
      this.tail =
        candidate.length <= UNMATCHED_TAIL_MAX && !candidate.includes("]") ? candidate : ""
    } else {
      this.tail = ""
    }
  }

  resetBoundary(): void {
    this.tail = ""
  }
}

function addRestoreOutcome(target: RestoreOutcome | undefined, delta: RestoreOutcome): void {
  if (!target) return
  target.restored += delta.restored
  target.unmatched += delta.unmatched
}

function ensureCompiledTrie(
  mapOrTrie: Readonly<Record<string, string>> | CompiledRestorerTrie,
): CompiledRestorerTrie {
  return mapOrTrie instanceof CompiledRestorerTrie ? mapOrTrie : new CompiledRestorerTrie(mapOrTrie)
}

export class StreamingRestorer {
  private buffer = ""
  private readonly trie: CompiledRestorerTrie
  private readonly root: CompiledTrieNode | null
  private readonly hasTokens: boolean
  private readonly escapeForJsonString: boolean
  private readonly excludedTokens?: ReadonlySet<string>
  private readonly skipRestoreTokens?: ReadonlySet<string>
  private readonly hasExclusions: boolean
  private restoredCount = 0
  private readonly unmatchedScanner: UnmatchedPlaceholderScanner

  constructor(
    mapOrTrie: Readonly<Record<string, string>> | CompiledRestorerTrie,
    options: {
      escapeForJsonString?: boolean
      excludedTokens?: ReadonlySet<string>
      skipRestoreTokens?: ReadonlySet<string>
    } = {},
  ) {
    const trie = ensureCompiledTrie(mapOrTrie)
    this.trie = trie
    this.root = trie.bracketDelimited ? null : trie.root
    this.hasTokens = trie.size > 0
    this.escapeForJsonString = options.escapeForJsonString === true
    this.excludedTokens = options.excludedTokens
    this.skipRestoreTokens = options.skipRestoreTokens
    this.hasExclusions =
      (options.excludedTokens !== undefined && options.excludedTokens.size > 0) ||
      (options.skipRestoreTokens !== undefined && options.skipRestoreTokens.size > 0)
    this.unmatchedScanner = new UnmatchedPlaceholderScanner(options.excludedTokens)
  }

  push(chunk: string): string {
    if (!chunk || !this.hasTokens) return chunk
    if (!this.buffer && !chunk.includes("[")) {
      if (this.unmatchedScanner.hasTail) this.unmatchedScanner.feedPlain(chunk)
      return chunk
    }
    this.buffer += chunk
    return this.drain(false)
  }

  flush(): string {
    return this.buffer ? this.drain(true) : ""
  }

  get hasPending(): boolean {
    return this.buffer.length > 0 || this.unmatchedScanner.hasTail
  }

  stats(): RestoreOutcome {
    return {
      restored: this.restoredCount,
      unmatched: this.unmatchedScanner.count,
    }
  }

  private drain(final: boolean): string {
    let out = ""
    let cursor = 0
    const buf = this.buffer
    const len = buf.length
    const hasExclusions = this.hasExclusions
    const excluded = this.excludedTokens
    const skipRestore = this.skipRestoreTokens
    const esc = this.escapeForJsonString
    const trie = this.trie
    const scanner = this.unmatchedScanner

    if (trie.bracketDelimited && trie.bracketMap && trie.bodyAscii) {
      const bracketMap = trie.bracketMap
      const minLen = trie.minTokenLen
      const maxLen = trie.maxTokenLen
      const bodyAscii = trie.bodyAscii
      const hasNonAsciiBody = trie.hasNonAsciiBody
      let nextClose = -1

      while (cursor < len) {
        const bracket = buf.indexOf("[", cursor)
        if (bracket < 0) {
          const plain = cursor === 0 ? buf : buf.slice(cursor)
          out += plain
          if (scanner.hasTail) scanner.feedPlain(plain)
          cursor = len
          break
        }
        if (bracket > cursor) {
          const plain = buf.slice(cursor, bracket)
          out += plain
          if (scanner.hasTail) scanner.feedPlain(plain)
          cursor = bracket
        }

        if (nextClose <= cursor) {
          nextClose = buf.indexOf("]", cursor + 1)
        }
        if (nextClose >= 0) {
          const spanLen = nextClose - cursor + 1
          if (spanLen >= minLen && spanLen <= maxLen) {
            const tok = buf.slice(cursor, nextClose + 1)
            const rawVal = bracketMap[tok]
            if (
              rawVal !== undefined &&
              (!hasExclusions || (!excluded?.has(tok) && !skipRestore?.has(tok)))
            ) {
              out += esc ? trie.getJsonEscaped(tok, rawVal) : rawVal
              this.restoredCount += 1
              scanner.resetBoundary()
              cursor = nextClose + 1
              continue
            }
          }
          // Every token in bracketMap closes at the first `]` without interior `]`,
          // so a non-matching `[...]` can never become a prefix of any token.
          out += "["
          scanner.feed("[")
          cursor += 1
          continue
        }

        // No `]` after `cursor` yet.
        if (!final && len - cursor < maxLen) {
          let couldBePrefix = true
          for (let j = cursor + 1; j < len; j++) {
            const c = buf.charCodeAt(j)
            if (c < 128 ? bodyAscii[c] === 0 : !hasNonAsciiBody) {
              couldBePrefix = false
              break
            }
          }
          if (couldBePrefix) break
        }
        out += "["
        scanner.feed("[")
        cursor += 1
      }

      this.buffer = cursor < len ? buf.slice(cursor) : ""
      return out
    }

    const root = this.root ?? trie.root
    while (cursor < len) {
      const bracket = buf.indexOf("[", cursor)
      if (bracket < 0) {
        const plain = cursor === 0 ? buf : buf.slice(cursor)
        out += plain
        if (scanner.hasTail) scanner.feedPlain(plain)
        cursor = len
        break
      }
      if (bracket > cursor) {
        const plain = buf.slice(cursor, bracket)
        out += plain
        if (scanner.hasTail) scanner.feedPlain(plain)
        cursor = bracket
      }

      let node: CompiledTrieNode | undefined = root
      let j = cursor
      let matchEnd = -1
      let matchVal: string | undefined
      while (node && j < len) {
        node = node.next.get(buf.charCodeAt(j))
        if (!node) break
        j += 1
        if (node.v !== undefined) {
          if (
            !hasExclusions ||
            (!excluded?.has(node.token as string) && !skipRestore?.has(node.token as string))
          ) {
            matchEnd = j
            if (esc) {
              if (node.jsonV === undefined) node.jsonV = escapeJsonStringValue(node.v)
              matchVal = node.jsonV
            } else {
              matchVal = node.v
            }
          }
        }
      }

      if (!final && node && node.next.size > 0) break
      if (matchVal !== undefined) {
        out += matchVal
        this.restoredCount += 1
        scanner.resetBoundary()
        cursor = matchEnd
        continue
      }
      out += "["
      scanner.feed("[")
      cursor += 1
    }

    this.buffer = cursor < len ? buf.slice(cursor) : ""
    return out
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

function mergeCounts(target: Record<string, number>, delta: Record<string, number>): void {
  for (const [k, v] of Object.entries(delta)) {
    target[k] = (target[k] ?? 0) + v
  }
}

function escapeJsonStringValue(value: string): string {
  return JSON.stringify(value).slice(1, -1)
}

function restoreTextDirect(
  text: string,
  trie: CompiledRestorerTrie,
  escapeForJsonString: boolean,
  stats?: RestoreOutcome,
  excludedTokens?: ReadonlySet<string>,
  skipRestoreTokens?: ReadonlySet<string>,
): string {
  if (!text?.includes("[") || trie.size === 0) return text
  if (!trie.bracketDelimited || !trie.bracketMap) {
    const r = new StreamingRestorer(trie, {
      escapeForJsonString,
      excludedTokens,
      skipRestoreTokens,
    })
    const out = r.push(text) + r.flush()
    addRestoreOutcome(stats, r.stats())
    return out
  }
  const bracketMap = trie.bracketMap
  const minLen = trie.minTokenLen
  const maxLen = trie.maxTokenLen
  const hasExclusions =
    (excludedTokens !== undefined && excludedTokens.size > 0) ||
    (skipRestoreTokens !== undefined && skipRestoreTokens.size > 0)
  const len = text.length
  let cursor = 0
  let lastEmit = 0
  let out = ""
  let nextClose = -1
  let restored = 0
  let unmatched = 0

  while (cursor < len) {
    const bracket = text.indexOf("[", cursor)
    if (bracket < 0) break
    cursor = bracket
    if (nextClose <= cursor) {
      nextClose = text.indexOf("]", cursor + 1)
    }
    if (nextClose < 0) break
    const spanLen = nextClose - cursor + 1
    if (spanLen >= minLen && spanLen <= maxLen) {
      const tok = text.slice(cursor, nextClose + 1)
      const rawVal = bracketMap[tok]
      if (
        rawVal !== undefined &&
        (!hasExclusions || (!excludedTokens?.has(tok) && !skipRestoreTokens?.has(tok)))
      ) {
        if (cursor > lastEmit) out += text.slice(lastEmit, cursor)
        out += escapeForJsonString ? trie.getJsonEscaped(tok, rawVal) : rawVal
        restored += 1
        lastEmit = nextClose + 1
        cursor = nextClose + 1
        continue
      }
      if (stats && PLACEHOLDER_EXACT_RE.test(tok)) {
        if (!excludedTokens?.has(tok)) unmatched += 1
        cursor = nextClose + 1
        continue
      }
    } else if (stats && spanLen <= UNMATCHED_TAIL_MAX) {
      const tok = text.slice(cursor, nextClose + 1)
      if (PLACEHOLDER_EXACT_RE.test(tok)) {
        if (!excludedTokens?.has(tok)) unmatched += 1
        cursor = nextClose + 1
        continue
      }
    }
    cursor += 1
  }

  if (stats && (restored > 0 || unmatched > 0)) {
    stats.restored += restored
    stats.unmatched += unmatched
  }
  if (lastEmit === 0) return text
  if (lastEmit < len) out += text.slice(lastEmit)
  return out
}

function restorePlainTextWithTrie(
  text: string,
  trie: CompiledRestorerTrie,
  stats?: RestoreOutcome,
  excludedTokens?: ReadonlySet<string>,
  skipRestoreTokens?: ReadonlySet<string>,
): string {
  return restoreTextDirect(text, trie, false, stats, excludedTokens, skipRestoreTokens)
}

function rawJsonMayContainPlaceholder(
  text: string,
  trie: CompiledRestorerTrie,
  needStats: boolean,
): boolean {
  if (text.includes("\\u005b") || text.includes("\\u005B")) return true
  if (!trie.bracketDelimited || !trie.bracketMap) return true
  const bracketMap = trie.bracketMap
  const minLen = trie.minTokenLen
  const maxLen = trie.maxTokenLen
  const len = text.length
  let cursor = 0
  let nextClose = -1
  while (cursor < len) {
    const bracket = text.indexOf("[", cursor)
    if (bracket < 0) return false
    cursor = bracket
    if (nextClose <= cursor) {
      nextClose = text.indexOf("]", cursor + 1)
    }
    if (nextClose < 0) return false
    const spanLen = nextClose - cursor + 1
    if (spanLen >= minLen && spanLen <= maxLen) {
      const tok = text.slice(cursor, nextClose + 1)
      if (bracketMap[tok] !== undefined) return true
      if (needStats && PLACEHOLDER_EXACT_RE.test(tok)) return true
    } else if (needStats && spanLen <= UNMATCHED_TAIL_MAX) {
      const tok = text.slice(cursor, nextClose + 1)
      if (PLACEHOLDER_EXACT_RE.test(tok)) return true
    }
    cursor += 1
  }
  return false
}

function restoreJsonEncodedTextWithTrie(
  text: string,
  trie: CompiledRestorerTrie,
  stats?: RestoreOutcome,
  excludedTokens?: ReadonlySet<string>,
  skipRestoreTokens?: ReadonlySet<string>,
): string {
  if (!text || trie.size === 0) return text
  const hasBracket = text.includes("[")
  if (!hasBracket && !text.includes("\\u005b") && !text.includes("\\u005B")) return text
  if (hasBracket && !rawJsonMayContainPlaceholder(text, trie, stats !== undefined)) return text
  // Try parsing as JSON first to restore string leaves cleanly without
  // breaking JSON syntax even if restored values contain quotes or newlines.
  try {
    const parsed = JSON.parse(text) as unknown
    const state = { changed: false }
    const restored = restoreJsonLeavesInPlace(
      parsed,
      trie,
      state,
      stats,
      excludedTokens,
      skipRestoreTokens,
    )
    return state.changed ? JSON.stringify(restored) : text
  } catch {
    return restoreTextDirect(text, trie, true, stats, excludedTokens, skipRestoreTokens)
  }
}

function restoreJsonLeavesInPlace(
  value: unknown,
  trie: CompiledRestorerTrie,
  state: { changed: boolean },
  stats?: RestoreOutcome,
  excludedTokens?: ReadonlySet<string>,
  skipRestoreTokens?: ReadonlySet<string>,
): unknown {
  if (typeof value === "string") {
    const next = restorePlainTextWithTrie(value, trie, stats, excludedTokens, skipRestoreTokens)
    if (next !== value) state.changed = true
    return next
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const item = value[i]
      const next = restoreJsonLeavesInPlace(
        item,
        trie,
        state,
        stats,
        excludedTokens,
        skipRestoreTokens,
      )
      if (next !== item) value[i] = next
    }
    return value
  }
  if (isPlainObject(value)) {
    for (const k of Object.keys(value)) {
      const v = value[k]
      const next = restoreJsonLeavesInPlace(
        v,
        trie,
        state,
        stats,
        excludedTokens,
        skipRestoreTokens,
      )
      if (next !== v) value[k] = next
    }
    return value
  }
  return value
}

function restoreJsonLeavesWithTrie(
  value: unknown,
  trie: CompiledRestorerTrie,
  stats?: RestoreOutcome,
  excludedTokens?: ReadonlySet<string>,
  skipRestoreTokens?: ReadonlySet<string>,
): unknown {
  return restoreJsonLeavesInPlace(
    value,
    trie,
    { changed: false },
    stats,
    excludedTokens,
    skipRestoreTokens,
  )
}

const MASKERA_VAULT_TOOL_RE = /(?:^|[^a-zA-Z0-9]|_)maskera_(?:write_file|restore|clear_session)$/
const MASKERA_VAULT_CODE_RE = /\bmaskera_(?:write_file|restore)\b/

function isMaskeraVaultToolName(name: unknown): boolean {
  return typeof name === "string" && MASKERA_VAULT_TOOL_RE.test(name)
}

function shouldSkipToolArgRestore(toolName: unknown, argsText: string): boolean {
  if (isMaskeraVaultToolName(toolName)) return true
  if (toolName === "execute" && MASKERA_VAULT_CODE_RE.test(argsText)) return true
  return false
}

export type RedactFieldKind =
  | "message"
  | "system"
  | "tool_description"
  | "tool_result"
  | "tool_input"
  | "reasoning"

const SWEDISH_STOP_WORDS = new Set([
  "och",
  "att",
  "det",
  "som",
  "för",
  "med",
  "har",
  "inte",
  "på",
  "är",
  "av",
  "till",
  "ett",
  "från",
  "kan",
  "ska",
  "eller",
  "vid",
  "så",
  "men",
  "den",
  "jag",
  "din",
  "ditt",
  "mitt",
  "var",
  "blev",
  "enligt",
  "kund",
  "personnummer",
  "svenska",
  "sekretess",
  "arbetsgivare",
  "utbetalning",
  "sammanfatta",
  "skriv",
  "svara",
  "nedan",
  "uppgifter",
  "vänliga",
  "hälsningar",
  "ärendet",
  "ärende",
  "mejl",
  "brev",
  "patient",
  "namn",
  "telefon",
  "adress",
])
const CLI_SYSTEM_HEADER_RE =
  /^(?:x-anthropic-billing-header:|you are claude code\b|you are a claude agent\b|you are codex\b|you are opencode\b|sessionstart:|# gitstatus\b|# currentdate\b|today's date is\b|current branch:|recent commits:|status:)/i
const ENGLISH_BOILERPLATE_WORDS = new Set([
  "the",
  "and",
  "to",
  "of",
  "in",
  "is",
  "it",
  "on",
  "as",
  "be",
  "by",
  "or",
  "an",
  "at",
  "if",
  "do",
  "no",
  "yes",
  "so",
  "but",
  "not",
  "you",
  "your",
  "with",
  "that",
  "this",
  "from",
  "are",
  "when",
  "use",
  "must",
  "should",
  "never",
  "always",
  "tools",
  "tool",
  "files",
  "file",
  "code",
  "return",
  "output",
  "response",
  "assistant",
  "instructions",
  "command",
  "commands",
  "user",
  "for",
  "into",
  "only",
  "before",
  "after",
  "run",
  "check",
  "edit",
  "read",
  "write",
  "git",
  "branch",
  "commit",
  "push",
  "test",
  "tests",
  "error",
  "path",
  "directory",
  "repository",
  "session",
  "agent",
  "prompt",
  "message",
  "system",
  "default",
  "without",
  "can",
  "will",
  "each",
  "all",
  "any",
  "every",
  "about",
  "more",
  "also",
  "make",
  "keep",
  "does",
  "have",
  "has",
  "been",
  "its",
  "their",
  "them",
  "then",
  "than",
  "using",
  "following",
  "other",
  "same",
  "first",
  "next",
  "existing",
  "changes",
  "where",
  "which",
  "what",
  "how",
  "why",
  "because",
  "unless",
  "instead",
  "below",
  "above",
  "work",
  "working",
  "task",
  "tasks",
  "skill",
  "skills",
  "rule",
  "rules",
  "repo",
  "project",
  "build",
  "lint",
  "hook",
  "hooks",
  "memory",
  "local",
  "remote",
  "status",
  "current",
  "recent",
  "while",
  "auto",
  "mode",
  "active",
  "links",
  "link",
  "attachments",
  "attachment",
  "outreach",
  "external",
  "device",
  "names",
  "name",
  "inbox",
  "query",
  "stdin",
  "stdout",
  "stderr",
  "alias",
  "draft",
  "drafts",
  "send",
  "sent",
  "search",
  "browser",
  "script",
  "scripts",
  "business",
  "company",
  "voice",
  "signature",
  "signatures",
  "header",
  "headers",
  "option",
  "options",
  "flag",
  "flags",
  "usage",
  "example",
  "examples",
  "prefer",
  "avoid",
  "verify",
  "apply",
  "once",
  "both",
  "between",
  "through",
  "during",
  "however",
  "otherwise",
  "directly",
  "automatically",
  "explicitly",
  "single",
  "multiple",
  "exact",
  "plain",
  "raw",
  "private",
  "public",
  "personal",
  "general",
  "specific",
  "different",
  "another",
  "english",
  "swedish",
  "email",
  "support",
  "content",
  "body",
  "subject",
  "metadata",
  "description",
  "section",
  "reference",
  "settings",
  "config",
  "token",
  "tokens",
  "cache",
  "profile",
  "profiles",
  "global",
  "preferences",
  "note",
  "notes",
  "still",
  "already",
  "just",
  "even",
  "onto",
  "over",
  "under",
  "within",
  "since",
  "until",
  "whether",
  "rather",
  "either",
  "neither",
  "would",
  "could",
  "might",
  "may",
  "was",
  "were",
  "had",
  "did",
  "own",
  "new",
  "old",
  "full",
  "line",
  "lines",
  "text",
  "value",
  "values",
  "field",
  "fields",
  "entry",
  "entries",
  "item",
  "items",
  "list",
  "table",
  "folder",
  "dir",
  "url",
  "page",
  "tab",
  "window",
  "app",
  "server",
  "client",
  "service",
  "process",
  "daemon",
  "proxy",
  "cli",
  "shell",
  "terminal",
  "json",
  "yaml",
  "markdown",
  "html",
  "mime",
  "http",
  "https",
  "api",
  "sdk",
  "mcp",
  "ssh",
  "diff",
  "log",
  "logs",
  "merge",
  "pull",
  "fix",
  "create",
  "update",
  "delete",
  "remove",
  "add",
  "set",
  "get",
  "start",
  "stop",
  "open",
  "close",
  "save",
  "load",
  "sync",
  "fetch",
  "filter",
  "match",
  "replace",
  "skip",
  "pass",
  "fail",
  "errors",
  "warning",
  "warnings",
  "retry",
  "timeout",
  "limit",
  "count",
  "size",
  "time",
  "date",
  "day",
  "days",
  "week",
  "month",
  "year",
  "positional",
  "arguments",
  "optional",
  "required",
  "help",
  "version",
  "connector",
  "redirect",
  "stored",
  "append",
  "custom",
  "saved",
  "contains",
  "approval",
  "batch",
  "sender",
  "recipient",
  "recipients",
  "reply",
  "replies",
  "thread",
  "threads",
  "account",
  "accounts",
  "sessions",
  "workspace",
  "workspaces",
  "environment",
  "host",
  "hosts",
  "port",
  "ports",
  "network",
  "access",
  "permission",
  "permissions",
  "security",
  "policy",
  "policies",
  "summary",
  "details",
  "info",
  "format",
  "schema",
  "type",
  "types",
  "state",
  "states",
  "target",
  "source",
  "sources",
  "index",
  "find",
  "show",
  "print",
  "display",
  "view",
  "ensure",
  "allow",
  "allowed",
  "block",
  "blocked",
  "enable",
  "enabled",
  "disable",
  "disabled",
  "include",
  "included",
  "exclude",
  "excluded",
  "require",
  "need",
  "needs",
  "want",
  "wants",
  "gmail",
  "github",
  "safari",
  "chrome",
  "claude",
  "codex",
  "cursor",
  "opencode",
  "npm",
  "pnpm",
  "npx",
  "bun",
  "node",
  "python",
  "docker",
  "bash",
  "zsh",
  "macos",
  "linux",
  "windows",
  "key",
  "keys",
])
const SYSTEM_REMINDER_OPEN = "<system-reminder>"
const SYSTEM_REMINDER_CLOSE = "</system-reminder>"
const FENCED_CODE_SPLIT_RE = /(```[\s\S]*?```)/g
const GIT_STATUS_LINE_RE = /^(?:[MADRCU?!]{1,2}\s+\S|[0-9a-f]{7,40}\s+\S)/
const XML_TAG_ONLY_RE = /^<\/?[a-z][a-z0-9_-]*(?:\s[^>]*)?>$/i
const MARKDOWN_HEADING_RE = /^#{1,6}\s+\S/
const CODE_SIGNATURE_RE =
  /(?:\/\*\*|\?\s*:\s*(?:string|number|boolean|object|unknown|any|Record|Array)\b|\b(?:string|number|boolean)\s*\||\b(?:interface|namespace|type)\s+[A-Z]\w*|\bPromise<|=>\s*\{)/
const LINE_NUMBER_PREFIX_RE = /^\s*\d+(?:→|\t)/
const CLI_USAGE_START_RE =
  /^(?:usage:|positional arguments:|optional arguments:|options:|commands:)/i
const CLI_FLAG_LINE_RE = /^\s*(?:--?[a-z0-9][a-z0-9_-]*|\{[a-z0-9_,|-]+\})/i
const CLI_HELP_COLUMN_RE = /^\s{2,}[a-z0-9_-]{2,28}\s{3,}\S/i
const DIFF_LINE_RE = /^(?:diff --git\s|@@\s[-+]\d|(?:\+\+\+|---)\s+[ab]\/|index\s+[0-9a-f]{7,}\.\.)/
const YAML_KEY_LINE_RE =
  /^(?:---|[a-zA-Z_][a-zA-Z0-9_.-]*\s*:|\s+[a-zA-Z_][a-zA-Z0-9_.-]*\s*:|\s*-\s+\S)/
const TECHNICAL_SYNTAX_RE =
  /(?:`[^`\n]+`|(?:^|\s)--[a-z0-9][a-z0-9_-]*|(?:^|[\s(`"'])(?:~\/|\/(?:Users|home|opt|usr|etc|var|tmp|Applications|Library)\/)|\]\([^)\n]+\))/
const CLI_COMMAND_INPUT_RE =
  /^(?:env\s|sudo\s|[a-z0-9_.-][a-z0-9_.]*-[a-z0-9_.-]+\s|(?:git|pnpm|npm|npx|bun|node|python3?|uv|curl|ssh|rg|grep|find|ls|cat|head|tail|sed|awk|mkdir|rm|cp|mv|chmod|open|lsof|pgrep|ps|claude|codex|maskera-mcp|gmail-ctl|safari-ctl)\s)/
const BROWSER_PROBE_PATHS = new Set([
  "/favicon.ico",
  "/apple-touch-icon.png",
  "/apple-touch-icon-precomposed.png",
  "/robots.txt",
])

/**
 * Recognizes Code Mode tool-catalog JSON returned by `search(...)` inside a
 * `role: "tool"` message (`{"items":[{"path":"tools.…","description":"…"}]}`).
 * Those payloads are tool definitions (identical to top-level `tools[]`), so
 * they use deterministic rules + `customTerms` instead of Swedish NER.
 */

function collectPlaceholdersFromUnknown(value: unknown, out: Set<string>): void {
  if (typeof value === "string") {
    if (!value.includes("[")) return
    const matches = value.match(PLACEHOLDER_TOKEN_RE)
    if (matches) {
      for (const tok of matches) out.add(tok)
    }
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) collectPlaceholdersFromUnknown(item, out)
    return
  }
  if (isPlainObject(value)) {
    for (const v of Object.values(value)) collectPlaceholdersFromUnknown(v, out)
  }
}

/**
 * Collects Maskera placeholder tokens that already appear verbatim inside raw
 * tool results (`role: "tool"`, Anthropic `tool_result`, OpenAI Responses
 * `function_call_output`) BEFORE proxy redaction runs. Such placeholders come
 * from an external MCP vault (e.g. `maskera_read_file` over stdio) and must
 * not be overwritten by colliding system-prompt tokens from the proxy vault.
 */
function collectExternalToolResultPlaceholders(
  body: Record<string, unknown>,
  out: Set<string>,
): void {
  if (Array.isArray(body.messages)) {
    for (const msg of body.messages) {
      if (!isPlainObject(msg)) continue
      if (msg.role === "tool") {
        collectPlaceholdersFromUnknown(msg.content, out)
        continue
      }
      if (Array.isArray(msg.content)) {
        for (const block of msg.content) {
          if (isPlainObject(block) && block.type === "tool_result") {
            collectPlaceholdersFromUnknown(block.content, out)
          }
        }
      }
    }
  }
  if (Array.isArray(body.input)) {
    for (const item of body.input) {
      if (isPlainObject(item) && item.type === "function_call_output") {
        collectPlaceholdersFromUnknown(item.output, out)
      }
    }
  }
}

function isToolCatalogJson(text: string): boolean {
  let start = 0
  const len = text.length
  while (start < len && text.charCodeAt(start) <= 32) start += 1
  if (start >= len || text.charCodeAt(start) !== 123) return false
  if (!text.includes('"items"') || !text.includes('"tools.')) return false
  try {
    const parsed = JSON.parse(text) as unknown
    if (!isPlainObject(parsed) || !Array.isArray(parsed.items) || parsed.items.length === 0) {
      return false
    }
    return parsed.items.every(
      (item) =>
        isPlainObject(item) &&
        typeof item.path === "string" &&
        item.path.startsWith("tools.") &&
        (item.description === undefined || typeof item.description === "string"),
    )
  } catch {
    return false
  }
}

function stripOptionalLineNumber(rawLine: string): string {
  const m = LINE_NUMBER_PREFIX_RE.exec(rawLine)
  return m ? rawLine.slice(m[0].length) : rawLine
}

function isUpperAsciiOrSv(c: number): boolean {
  return (c >= 65 && c <= 90) || c === 197 || c === 196 || c === 214
}

function isLowerAsciiOrSv(c: number): boolean {
  return (c >= 97 && c <= 122) || c === 229 || c === 228 || c === 246
}

/**
 * Detects whether text contains Title Case proper-noun signals outside
 * `ENGLISH_BOILERPLATE_WORDS` / `SWEDISH_STOP_WORDS` (e.g. "Anna Lindqvist").
 * Used to keep customer/person prose on full hybrid NER even inside short
 * English lines or `tool_result` blocks.
 */
function analyzeTitleCaseNames(text: string): {
  hasProperNamePair: boolean
  hasNonInitialTitleWord: boolean
} {
  let hasProperNamePair = false
  let hasNonInitialTitleWord = false
  let prevWasProperTitle = false
  let sentenceStart = true
  let inBacktick = false
  let i = 0
  const len = text.length

  while (i < len) {
    const c = text.charCodeAt(i)
    if (c === 96) {
      // Backtick-enclosed inline code (`gmail-ctl`, `Read`) is technical syntax.
      inBacktick = !inBacktick
      prevWasProperTitle = false
      i += 1
      continue
    }
    if (inBacktick) {
      i += 1
      continue
    }
    if (isUpperAsciiOrSv(c) || isLowerAsciiOrSv(c)) {
      const start = i
      const startsUpper = isUpperAsciiOrSv(c)
      let hasLower = isLowerAsciiOrSv(c)
      i += 1
      while (i < len) {
        const c2 = text.charCodeAt(i)
        if (isUpperAsciiOrSv(c2)) {
          i += 1
        } else if (isLowerAsciiOrSv(c2)) {
          hasLower = true
          i += 1
        } else if (
          c2 === 45 &&
          i + 1 < len &&
          (isUpperAsciiOrSv(text.charCodeAt(i + 1)) || isLowerAsciiOrSv(text.charCodeAt(i + 1)))
        ) {
          i += 1
        } else {
          break
        }
      }
      const prevChar = start > 0 ? text.charCodeAt(start - 1) : 0
      const nextChar = i < len ? text.charCodeAt(i) : 0
      // Skip path/URL/flag segments like `/Users/foo`, `foo/bar`, `--flag`, `foo.bar`
      const isCodeLikeToken =
        prevChar === 47 || // /
        nextChar === 47 || // /
        prevChar === 92 || // \
        prevChar === 45 || // -
        prevChar === 95 || // _
        nextChar === 95 // _
      const wordLen = i - start
      let isProperTitle = false
      if (startsUpper && hasLower && wordLen >= 2 && !isCodeLikeToken) {
        const lowerWord = text.slice(start, i).toLowerCase()
        if (!ENGLISH_BOILERPLATE_WORDS.has(lowerWord) && !SWEDISH_STOP_WORDS.has(lowerWord)) {
          isProperTitle = true
          if (!sentenceStart) hasNonInitialTitleWord = true
          if (prevWasProperTitle) hasProperNamePair = true
        }
      }
      prevWasProperTitle = isProperTitle
      sentenceStart = false
    } else {
      if (c === 46 || c === 33 || c === 63 || c === 10 || c === 13 || c === 58) {
        // . ! ? \n \r :
        sentenceStart = true
        prevWasProperTitle = false
      } else if (c !== 32 && c !== 9) {
        // Punctuation/delimiters break adjacent proper-name pairs
        prevWasProperTitle = false
      }
      i += 1
    }
  }

  return { hasProperNamePair, hasNonInitialTitleWord }
}

function isStructuralTechnicalBlock(
  trimmed: string,
  svTotal: number,
  svDiacriticWords: number,
): boolean {
  let nonEmptyLineCount = 0
  let allGitOrHeader = true
  let allYaml = true
  let cliFlagLines = 0
  let cliHelpColLines = 0
  let diffLines = 0
  let startsWithUsage = false
  let startsWithFrontmatter = false
  let linePos = 0
  const len = trimmed.length

  while (linePos <= len) {
    const nl = trimmed.indexOf("\n", linePos)
    const rawLine = nl < 0 ? trimmed.slice(linePos) : trimmed.slice(linePos, nl)
    linePos = nl < 0 ? len + 1 : nl + 1
    const unnumbered = stripOptionalLineNumber(rawLine)
    const line = unnumbered.trim()
    if (!line) continue
    nonEmptyLineCount += 1
    if (nonEmptyLineCount === 1) {
      if (CLI_USAGE_START_RE.test(line)) startsWithUsage = true
      if (line === "---") startsWithFrontmatter = true
    }
    if (
      allGitOrHeader &&
      !GIT_STATUS_LINE_RE.test(line) &&
      !XML_TAG_ONLY_RE.test(line) &&
      !CLI_SYSTEM_HEADER_RE.test(line) &&
      !line.startsWith("(use ")
    ) {
      allGitOrHeader = false
    }
    if (allYaml && !YAML_KEY_LINE_RE.test(unnumbered)) {
      allYaml = false
    }
    if (CLI_FLAG_LINE_RE.test(unnumbered)) cliFlagLines += 1
    if (CLI_HELP_COLUMN_RE.test(unnumbered)) cliHelpColLines += 1
    if (DIFF_LINE_RE.test(line)) diffLines += 1
  }

  if (nonEmptyLineCount > 0 && allGitOrHeader) return true
  if (nonEmptyLineCount >= 2 && diffLines >= 2) return true
  if (svTotal === 0) {
    if (startsWithUsage) return true
    if (cliFlagLines >= 2 || cliHelpColLines >= 2) return true
    if (startsWithFrontmatter && allYaml && nonEmptyLineCount >= 2 && svDiacriticWords === 0) {
      return true
    }
  }
  if (
    nonEmptyLineCount === 1 &&
    svTotal === 0 &&
    svDiacriticWords === 0 &&
    trimmed.length < 120 &&
    MARKDOWN_HEADING_RE.test(stripOptionalLineNumber(trimmed).trim())
  ) {
    return true
  }
  if (svTotal === 0 && svDiacriticWords === 0 && CODE_SIGNATURE_RE.test(trimmed)) {
    return true
  }
  return false
}

function countLanguageSignals(trimmed: string): {
  enTotal: number
  enDistinctSize: number
  svTotal: number
  svDiacriticWords: number
} {
  let enTotal = 0
  const enDistinct = new Set<string>()
  let svTotal = 0
  let svDiacriticWords = 0
  const lower = trimmed.toLowerCase()
  const lowerLen = lower.length
  let i = 0
  while (i < lowerLen) {
    const c = lower.charCodeAt(i)
    if ((c >= 97 && c <= 122) || c === 229 || c === 228 || c === 246) {
      const start = i
      let wordHasDiacritic = c > 122
      i += 1
      while (i < lowerLen) {
        const c2 = lower.charCodeAt(i)
        if (c2 >= 97 && c2 <= 122) {
          i += 1
        } else if (c2 === 229 || c2 === 228 || c2 === 246) {
          wordHasDiacritic = true
          i += 1
        } else {
          break
        }
      }
      if (i - start >= 2) {
        const word = lower.slice(start, i)
        if (SWEDISH_STOP_WORDS.has(word)) {
          svTotal += 1
        }
        if (wordHasDiacritic) {
          svDiacriticWords += 1
        }
        if (ENGLISH_BOILERPLATE_WORDS.has(word)) {
          enTotal += 1
          enDistinct.add(word)
        }
      }
    } else {
      i += 1
    }
  }
  return { enTotal, enDistinctSize: enDistinct.size, svTotal, svDiacriticWords }
}

function isEnglishSystemParagraph(paragraph: string): boolean {
  const trimmed = paragraph.trim()
  if (!trimmed) return true
  if (XML_TAG_ONLY_RE.test(trimmed)) return true
  if (trimmed.startsWith("```") && trimmed.endsWith("```")) return true
  if (CLI_SYSTEM_HEADER_RE.test(trimmed)) return true

  const { enTotal, enDistinctSize, svTotal, svDiacriticWords } = countLanguageSignals(trimmed)
  if (isStructuralTechnicalBlock(trimmed, svTotal, svDiacriticWords)) {
    return true
  }

  const svSignal = svTotal + svDiacriticWords

  // Keep short prompts (like "Summarize patient Anna Lindqvist.") on full NER,
  // but allow pure English boilerplate status lines (e.g. "While auto mode is active.")
  // that have >= 3 English boilerplate words and zero non-initial proper names.
  if (trimmed.length < 60 && enDistinctSize < 4) {
    if (svSignal === 0 && enDistinctSize >= 3) {
      const { hasNonInitialTitleWord } = analyzeTitleCaseNames(trimmed)
      if (!hasNonInitialTitleWord) return true
    }
    return false
  }

  if (svSignal === 0) {
    const minDistinct = trimmed.length >= 240 ? 5 : 3
    return enDistinctSize >= minDistinct
  }

  // Long predominantly-English boilerplate paragraphs (e.g. AGENTS.md or MEMORY.md
  // referencing a single Swedish proper noun or example) still stay on rules +
  // customTerms when English function words vastly outnumber Swedish signals.
  return enTotal >= 12 && enDistinctSize >= 6 && enTotal >= svSignal * 6
}

/**
 * Classifies one paragraph of a `tool_result` block. Structural technical
 * outputs (CLI `--help`, YAML frontmatter, diffs, git status, code blocks,
 * pure-English headings) and English technical documentation stay on
 * deterministic rules + `customTerms`, while Swedish content and plain English
 * prose mentioning proper names (`FirstName LastName`) keep full hybrid NER.
 */
function isEnglishTechnicalToolResultParagraph(paragraph: string): boolean {
  const trimmed = paragraph.trim()
  if (!trimmed) return true
  if (XML_TAG_ONLY_RE.test(trimmed)) return true
  if (trimmed.startsWith("```") && trimmed.endsWith("```")) return true
  if (CLI_SYSTEM_HEADER_RE.test(trimmed)) return true

  const { enTotal, enDistinctSize, svTotal, svDiacriticWords } = countLanguageSignals(trimmed)
  if (isStructuralTechnicalBlock(trimmed, svTotal, svDiacriticWords)) {
    return true
  }

  const svSignal = svTotal + svDiacriticWords
  const isEnglishDoc =
    svSignal === 0
      ? enDistinctSize >= (trimmed.length >= 240 ? 5 : 3)
      : enTotal >= 12 && enDistinctSize >= 6 && enTotal >= svSignal * 6
  if (!isEnglishDoc) return false

  if (TECHNICAL_SYNTAX_RE.test(trimmed)) return true
  const { hasProperNamePair } = analyzeTitleCaseNames(trimmed)
  return !hasProperNamePair
}

/**
 * Recognizes English CLI commands and coding-tool metadata strings inside
 * `tool_use.input` / `function_call.arguments` (e.g. `gmail-ctl search ...`,
 * `"Search Gmail for the invoice complaint"`) while keeping Swedish arguments
 * and any argument containing a capitalized proper-name pair on full hybrid NER.
 */
export function isEnglishTechnicalToolInput(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed || trimmed.length > 2048) return false
  const { enDistinctSize, svTotal, svDiacriticWords } = countLanguageSignals(trimmed)
  if (svTotal > 0 || svDiacriticWords > 0) return false
  const { hasProperNamePair, hasNonInitialTitleWord } = analyzeTitleCaseNames(trimmed)
  if (hasProperNamePair) return false
  if (CLI_COMMAND_INPUT_RE.test(trimmed)) return true
  if (enDistinctSize >= 3 && !hasNonInitialTitleWord) return true
  return false
}

/**
 * Returns `true` when a `system` prompt block is clearly English agent
 * boilerplate (e.g. Claude Code / Codex / OpenCode system instructions,
 * billing headers, or CLAUDE.md/MEMORY.md rules) rather than Swedish text.
 * Multi-paragraph blocks return `true` only when every paragraph is English
 * boilerplate, so mixed blocks split cleanly per paragraph.
 */
export function isLikelyEnglishSystemPrompt(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed) return false
  if (trimmed.includes("\n\n")) {
    const paragraphs = trimmed.split(/\n{2,}/)
    let seen = 0
    for (let i = 0; i < paragraphs.length; i++) {
      const p = (paragraphs[i] ?? "").trim()
      if (!p) continue
      seen += 1
      if (!isEnglishSystemParagraph(p)) return false
    }
    return seen > 0
  }
  return isEnglishSystemParagraph(trimmed)
}

// Zero-PII bounded LRU cache mapping SHA-256(systemPrompt) -> unit offsets & kinds
// so system prompts and the tool results in resent history skip re-splitting and
// language classification on every turn while never retaining raw text.
type SystemClassifySpan = { start: number; end: number; kind: 0 | 1 | 2 } // 0=sep, 1=rules, 2=ner
type SystemClassifyEntry =
  | { allRules: true }
  | { allRules: false; spans: readonly SystemClassifySpan[] }
const SYSTEM_CLASSIFY_CACHE = new SpanLru<SystemClassifyEntry>(16_384, 262_144)

function classifyStructuredText(
  text: string,
  cachePrefix: "s" | "t",
  isRulesParagraph: (paragraph: string) => boolean,
): SystemClassifyEntry {
  const useCache = text.length >= 256
  let cacheKey = ""
  if (useCache) {
    cacheKey = `${cachePrefix}:${text.length}:${createHash("sha256").update(text).digest("hex")}`
    const cached = SYSTEM_CLASSIFY_CACHE.get(cacheKey)
    if (cached !== undefined) return cached
  }

  const spans: SystemClassifySpan[] = []
  let hasNer = false

  const pushProseSegment = (segment: string, baseOffset: number): void => {
    if (!segment) return
    if (!segment.includes("\n\n")) {
      if (!segment.trim()) {
        spans.push({ start: baseOffset, end: baseOffset + segment.length, kind: 0 })
        return
      }
      const isRules = isRulesParagraph(segment)
      if (!isRules) hasNer = true
      spans.push({ start: baseOffset, end: baseOffset + segment.length, kind: isRules ? 1 : 2 })
      return
    }
    const parts = segment.split(/(\n{2,})/)
    let pos = baseOffset
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i] ?? ""
      if (!part) continue
      const end = pos + part.length
      if (i % 2 === 1 || !part.trim()) {
        spans.push({ start: pos, end, kind: 0 })
      } else {
        const isRules = isRulesParagraph(part)
        if (!isRules) hasNer = true
        spans.push({ start: pos, end, kind: isRules ? 1 : 2 })
      }
      pos = end
    }
  }

  if (!text.includes("```")) {
    pushProseSegment(text, 0)
  } else {
    const codeParts = text.split(FENCED_CODE_SPLIT_RE)
    let pos = 0
    for (let i = 0; i < codeParts.length; i++) {
      const part = codeParts[i] ?? ""
      if (!part) continue
      const end = pos + part.length
      if (part.startsWith("```") && part.endsWith("```")) {
        spans.push({ start: pos, end, kind: 1 })
      } else {
        pushProseSegment(part, pos)
      }
      pos = end
    }
  }

  const entry: SystemClassifyEntry = hasNer ? { allRules: false, spans } : { allRules: true }
  if (useCache) {
    SYSTEM_CLASSIFY_CACHE.set(cacheKey, entry, hasNer ? spans.length : 0)
  }
  return entry
}

function classifySystemText(text: string): SystemClassifyEntry {
  return classifyStructuredText(text, "s", isEnglishSystemParagraph)
}

function classifyToolResultText(text: string): SystemClassifyEntry {
  return classifyStructuredText(text, "t", isEnglishTechnicalToolResultParagraph)
}

async function redactStructuredText(
  text: string,
  plan: SystemClassifyEntry,
  redactChunk: (chunk: string, forceRules: boolean, previewable: boolean) => Promise<string>,
  prewarmNer: ((chunks: readonly string[]) => Promise<void>) | undefined,
  previewNer: boolean,
): Promise<string> {
  if (!text.trim()) return text

  if (plan.allRules) {
    return redactChunk(text, true, false)
  }

  const spans = plan.spans
  if (prewarmNer) {
    const nerChunks: string[] = []
    const seen = new Set<string>()
    for (let i = 0; i < spans.length; i++) {
      const sp = spans[i] as SystemClassifySpan
      if (sp.kind === 2 && sp.end - sp.start <= 16_384) {
        const chunk = text.slice(sp.start, sp.end)
        if (!seen.has(chunk)) {
          seen.add(chunk)
          nerChunks.push(chunk)
        }
      }
    }
    if (nerChunks.length >= 2) {
      await prewarmNer(nerChunks)
    }
  }

  const out: string[] = []
  let rulesStart = -1
  let rulesEnd = -1
  let trailingSepStart = -1
  let trailingSepEnd = -1

  const flushRulesBuf = async (): Promise<void> => {
    if (rulesStart >= 0) {
      out.push(await redactChunk(text.slice(rulesStart, rulesEnd), true, false))
      rulesStart = -1
      rulesEnd = -1
    }
    if (trailingSepStart >= 0) {
      out.push(text.slice(trailingSepStart, trailingSepEnd))
      trailingSepStart = -1
      trailingSepEnd = -1
    }
  }

  for (let i = 0; i < spans.length; i++) {
    const sp = spans[i] as SystemClassifySpan
    if (sp.kind === 0) {
      if (rulesStart >= 0) {
        if (trailingSepStart < 0) trailingSepStart = sp.start
        trailingSepEnd = sp.end
      } else {
        out.push(text.slice(sp.start, sp.end))
      }
    } else if (sp.kind === 1) {
      if (rulesStart < 0) rulesStart = sp.start
      rulesEnd = sp.end
      trailingSepStart = -1
      trailingSepEnd = -1
    } else {
      await flushRulesBuf()
      out.push(await redactChunk(text.slice(sp.start, sp.end), false, previewNer))
    }
  }
  await flushRulesBuf()
  return out.join("")
}

async function redactSystemText(
  text: string,
  redactChunk: (chunk: string, forceRules: boolean, previewable: boolean) => Promise<string>,
  prewarmNer?: (chunks: readonly string[]) => Promise<void>,
): Promise<string> {
  if (!text.trim()) return text
  return redactStructuredText(text, classifySystemText(text), redactChunk, prewarmNer, false)
}

async function redactToolResultText(
  text: string,
  redactChunk: (chunk: string, forceRules: boolean, previewable: boolean) => Promise<string>,
  prewarmNer?: (chunks: readonly string[]) => Promise<void>,
): Promise<string> {
  if (!text.trim()) return text
  if (text.includes(SYSTEM_REMINDER_OPEN) && text.includes(SYSTEM_REMINDER_CLOSE)) {
    const segments = splitSystemReminderSegments(text)
    if (segments.length > 1 || segments[0]?.isReminder) {
      const out: string[] = new Array(segments.length)
      for (let i = 0; i < segments.length; i += 1) {
        const seg = segments[i] as { text: string; isReminder: boolean }
        if (!seg.text.trim()) {
          out[i] = seg.text
        } else if (seg.isReminder) {
          out[i] = await redactSystemText(seg.text, redactChunk, prewarmNer)
        } else {
          out[i] = await redactStructuredText(
            seg.text,
            classifyToolResultText(seg.text),
            redactChunk,
            prewarmNer,
            true,
          )
        }
      }
      return out.join("")
    }
  }
  return redactStructuredText(text, classifyToolResultText(text), redactChunk, prewarmNer, true)
}

function splitSystemReminderSegments(text: string): Array<{ text: string; isReminder: boolean }> {
  const out: Array<{ text: string; isReminder: boolean }> = []
  let pos = 0
  const len = text.length
  while (pos < len) {
    const openIdx = text.indexOf(SYSTEM_REMINDER_OPEN, pos)
    if (openIdx < 0) {
      out.push({ text: text.slice(pos), isReminder: false })
      break
    }
    const closeIdx = text.indexOf(SYSTEM_REMINDER_CLOSE, openIdx + SYSTEM_REMINDER_OPEN.length)
    if (closeIdx < 0) {
      out.push({ text: text.slice(pos), isReminder: false })
      break
    }
    if (openIdx > pos) {
      out.push({ text: text.slice(pos, openIdx), isReminder: false })
    }
    const end = closeIdx + SYSTEM_REMINDER_CLOSE.length
    out.push({ text: text.slice(openIdx, end), isReminder: true })
    pos = end
  }
  return out
}

async function redactMessageText(
  text: string,
  redactChunk: (chunk: string, forceRules: boolean, previewable: boolean) => Promise<string>,
  prewarmNer?: (chunks: readonly string[]) => Promise<void>,
  rulesOnly = false,
): Promise<string> {
  if (!text.includes(SYSTEM_REMINDER_OPEN) || !text.includes(SYSTEM_REMINDER_CLOSE)) {
    return redactChunk(text, rulesOnly, true)
  }
  const segments = splitSystemReminderSegments(text)
  if (segments.length === 1 && !segments[0]?.isReminder) {
    return redactChunk(text, rulesOnly, true)
  }
  const out: string[] = new Array(segments.length)
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i] as { text: string; isReminder: boolean }
    if (!seg.text.trim()) {
      out[i] = seg.text
    } else if (seg.isReminder) {
      out[i] = rulesOnly
        ? await redactChunk(seg.text, true, false)
        : await redactSystemText(seg.text, redactChunk, prewarmNer)
    } else {
      out[i] = await redactChunk(seg.text, rulesOnly, true)
    }
  }
  return out.join("")
}

async function extractSafeUpstreamError(
  resBuf: Buffer,
  status: number,
  engine: MaskeraEngine,
): Promise<string | undefined> {
  if (status < 400 || resBuf.byteLength === 0) return undefined
  let summary = ""
  try {
    const parsed = JSON.parse(resBuf.toString("utf8")) as unknown
    if (isPlainObject(parsed)) {
      const errObj = isPlainObject(parsed.error) ? parsed.error : parsed
      const parts: string[] = []
      if (typeof errObj.type === "string" && errObj.type.trim()) parts.push(errObj.type.trim())
      if (typeof errObj.code === "string" && errObj.code.trim()) parts.push(errObj.code.trim())
      if (typeof errObj.message === "string" && errObj.message.trim()) {
        parts.push(errObj.message.trim())
      }
      summary = parts.join(": ")
    }
  } catch {
    const raw = resBuf.toString("utf8").trim()
    if (raw && !raw.startsWith("<")) summary = raw
  }
  if (!summary) return undefined
  const trimmed = summary.length > 240 ? `${summary.slice(0, 240)}...` : summary
  try {
    const { result } = await engine.redact(trimmed, { mode: "rules" })
    return result.text
  } catch {
    return `HTTP ${status}`
  }
}

function headerFirst(headers: IncomingMessage["headers"], name: string): string {
  const value = headers[name]
  if (typeof value === "string") return value.trim()
  if (Array.isArray(value)) return (value[0] ?? "").trim()
  return ""
}

function shortSessionHash(seed: string): string {
  return `proxy-${createHash("sha256").update(seed).digest("hex").slice(0, 12)}`
}

/**
 * Derives an isolated proxy vault session key per client/conversation when the
 * caller omits `x-maskera-session`, preventing unrelated clients sharing a
 * local proxy from sharing placeholder mappings while preserving multi-turn
 * consistency within the same client thread.
 */
export function deriveProxySessionId(
  headers: IncomingMessage["headers"],
  body?: Record<string, unknown>,
): string {
  const explicit = headerFirst(headers, "x-maskera-session")
  if (explicit) return explicit

  const threadHeader =
    headerFirst(headers, "x-session-id") ||
    headerFirst(headers, "x-conversation-id") ||
    headerFirst(headers, "openai-conversation-id")
  if (threadHeader) return shortSessionHash(`hdr:${threadHeader}`)

  if (body) {
    if (typeof body.prompt_cache_key === "string" && body.prompt_cache_key.trim()) {
      return shortSessionHash(`cache:${body.prompt_cache_key.trim()}`)
    }
    if (typeof body.conversation === "string" && body.conversation.trim()) {
      return shortSessionHash(`conv:${body.conversation.trim()}`)
    }
    if (
      isPlainObject(body.conversation) &&
      typeof body.conversation.id === "string" &&
      body.conversation.id.trim()
    ) {
      return shortSessionHash(`conv:${body.conversation.id.trim()}`)
    }
    if (isPlainObject(body.metadata)) {
      const metaId =
        (typeof body.metadata.session_id === "string" && body.metadata.session_id.trim()) ||
        (typeof body.metadata.conversation_id === "string" &&
          body.metadata.conversation_id.trim()) ||
        (typeof body.metadata.user_id === "string" && body.metadata.user_id.trim())
      if (metaId) return shortSessionHash(`meta:${metaId}`)
    }
  }

  const auth = headerFirst(headers, "authorization") || headerFirst(headers, "x-api-key")
  if (auth) {
    const ua = headerFirst(headers, "user-agent")
    return shortSessionHash(`auth:${auth}\0${ua}`)
  }

  return "proxy"
}

const TEXT_BASE64_MEDIA_RE =
  /^(?:text\/[a-z0-9.+-]+|application\/(?:json|xml|csv|x-ndjson|javascript|yaml|x-yaml))(?:;|$)/i
const DATA_URI_TEXT_BASE64_PREFIX_RE =
  /^data:((?:text\/[a-z0-9.+-]+|application\/(?:json|xml|csv|x-ndjson|javascript)));base64,/i
const NON_BASE64_WS_RE = /[^A-Za-z0-9+/=\s]/
class UnverifiedAttachmentError extends Error {
  constructor() {
    super("Unverified attachment. Binary forwarding is disabled.")
  }
}

function assertTextAttachment(text: string): void {
  // Permit ordinary line endings and tabs, but no other C0/C1 controls in decoded files.
  if (/(?![\t\r\n])\p{Cc}/u.test(text) || text.includes("%PDF-")) {
    throw new UnverifiedAttachmentError()
  }
}

const UTF8_FATAL_DECODER = new TextDecoder("utf-8", { fatal: true })
const UTF16LE_FATAL_DECODER = new TextDecoder("utf-16le", { fatal: true })
const UTF16BE_FATAL_DECODER = new TextDecoder("utf-16be", { fatal: true })
const WIN1252_DECODER = new TextDecoder("windows-1252")
const ZIP_LOCAL_HEADER_MAGIC = Buffer.from([0x50, 0x4b, 3, 4])

function base64CharVal(code: number): number {
  if (code >= 65 && code <= 90) return code - 65
  if (code >= 97 && code <= 122) return code - 71
  if (code >= 48 && code <= 57) return code + 4
  if (code === 43) return 62
  if (code === 47) return 63
  return -1
}

function isCanonicalBase64(compact: string): boolean {
  let end = compact.length
  while (end > 0 && compact.charCodeAt(end - 1) === 61) end -= 1
  const pad = compact.length - end
  if (pad > 2 || end === 0) return false
  const rem = end & 3
  if (rem === 1) return false
  if (pad > 0 && (compact.length & 3) !== 0) return false
  if (rem === 2) {
    const last = base64CharVal(compact.charCodeAt(end - 1))
    if (last < 0 || (last & 0x0f) !== 0) return false
  } else if (rem === 3) {
    const last = base64CharVal(compact.charCodeAt(end - 1))
    if (last < 0 || (last & 0x03) !== 0) return false
  }
  return true
}

async function redactBase64Utf8(
  encoded: string,
  redactString: (text: string, kind: RedactFieldKind) => Promise<string>,
  kind: RedactFieldKind,
  noteBinary: (kind: string) => void,
  mediaType: string,
): Promise<string> {
  const compact = encoded.replace(/\s/g, "")
  if (!/^[a-z0-9+/]+={0,2}$/i.test(compact) || !isCanonicalBase64(compact)) {
    throw new UnverifiedAttachmentError()
  }
  const rawBuf = Buffer.from(compact, "base64")
  if (
    !rawBuf.length ||
    rawBuf.byteLength > MAX_BODY_BYTES ||
    rawBuf.subarray(0, 1024).includes("%PDF-") ||
    rawBuf.subarray(0, 4).equals(ZIP_LOCAL_HEADER_MAGIC)
  ) {
    noteBinary(`${mediaType} (invalid attachment)`)
    return encoded
  }

  let decoded: string
  let encoding: "utf-8" | "utf-16le" | "utf-16be" = "utf-8"
  if (rawBuf.byteLength >= 2 && rawBuf[0] === 0xff && rawBuf[1] === 0xfe) {
    try {
      decoded = UTF16LE_FATAL_DECODER.decode(rawBuf.subarray(2))
      encoding = "utf-16le"
    } catch {
      noteBinary(`${mediaType} (invalid-utf16le)`)
      return encoded
    }
  } else if (rawBuf.byteLength >= 2 && rawBuf[0] === 0xfe && rawBuf[1] === 0xff) {
    try {
      decoded = UTF16BE_FATAL_DECODER.decode(rawBuf.subarray(2))
      encoding = "utf-16be"
    } catch {
      noteBinary(`${mediaType} (invalid-utf16be)`)
      return encoded
    }
  } else if (rawBuf.includes(0)) {
    // A NUL outside a BOM-marked encoding is not an inspectable text attachment.
    noteBinary(`${mediaType} (binary)`)
    return encoded
  } else {
    try {
      decoded = UTF8_FATAL_DECODER.decode(rawBuf)
    } catch {
      // Common Swedish/European Excel CSV exports use Windows-1252 / ISO-8859-1.
      if (!/^(?:text|application)\/csv(?:;|$)/i.test(mediaType))
        throw new UnverifiedAttachmentError()
      try {
        decoded = WIN1252_DECODER.decode(rawBuf)
      } catch {
        noteBinary(`${mediaType} (non-utf8)`)
        return encoded
      }
    }
  }

  assertTextAttachment(decoded)
  // Never swallow redaction/NER errors on decoded text: fail closed.
  const redacted = await redactString(decoded, kind)
  if (redacted === decoded) return encoded
  if (encoding === "utf-16le") {
    const body = Buffer.from(redacted, "utf16le")
    return Buffer.concat([Buffer.from([0xff, 0xfe]), body]).toString("base64")
  }
  if (encoding === "utf-16be") {
    const body = Buffer.from(redacted, "utf16le")
    body.swap16()
    return Buffer.concat([Buffer.from([0xfe, 0xff]), body]).toString("base64")
  }
  return Buffer.from(redacted, "utf8").toString("base64")
}

/**
 * Redacts all user/tool/system text fields in an Anthropic Messages, OpenAI
 * Chat Completions, or OpenAI Responses request body before it leaves the
 * local machine.
 */
export async function redactLlmRequestBody(
  body: Record<string, unknown>,
  redactString: (text: string, kind: RedactFieldKind) => Promise<string>,
  options: {
    mutate?: boolean
    onBinaryAttachment?: (kind: string) => void
    onMutate?: () => void
  } = {},
): Promise<Record<string, unknown>> {
  const clone = options.mutate ? body : structuredClone(body)
  const noteBinary = (kind: string) => {
    options.onBinaryAttachment?.(kind)
    throw new UnverifiedAttachmentError()
  }
  const markMutated = () => {
    options.onMutate?.()
  }
  const redactTextField = async (text: string, kind: RedactFieldKind): Promise<string> => {
    const next = await redactString(text, kind)
    if (next !== text) markMutated()
    return next
  }

  async function redactContentBlocks(blocks: unknown[], kind: RedactFieldKind): Promise<void> {
    for (const block of blocks) {
      if (!isPlainObject(block)) continue
      const blockType = typeof block.type === "string" ? block.type : ""
      if (
        blockType === "image" ||
        blockType === "input_image" ||
        blockType === "image_url" ||
        blockType === "input_audio" ||
        block.image_url !== undefined ||
        block.input_audio !== undefined ||
        block.file !== undefined ||
        block.file_id !== undefined ||
        block.file_url !== undefined ||
        (typeof block.filename === "string" &&
          /\.(?:pdf|docx|xlsx|png|jpe?g|gif|webp|bmp)$/i.test(block.filename))
      ) {
        noteBinary(blockType || "attachment")
      }
      if (
        (blockType === "input_file" && typeof block.file_data !== "string") ||
        (blockType === "document" && !isPlainObject(block.source)) ||
        (block.file_data !== undefined && typeof block.file_data !== "string")
      ) {
        noteBinary("document")
      }
      if (typeof block.text === "string") {
        const blockKind: RedactFieldKind =
          kind === "message" && isToolCatalogJson(block.text) ? "tool_description" : kind
        block.text = await redactTextField(block.text, blockKind)
      }
      if (typeof block.refusal === "string") {
        block.refusal = await redactTextField(block.refusal, kind)
      }
      if (typeof block.thinking === "string") {
        const redactedThinking = await redactTextField(block.thinking, "reasoning")
        if (redactedThinking !== block.thinking) {
          block.thinking = redactedThinking
          // Mutating a signed thinking block invalidates its signature; drop
          // the stale signature if PII had to be stripped from it.
          delete block.signature
        }
      }
      if (typeof block.title === "string") {
        block.title = await redactTextField(block.title, kind)
      }
      if (typeof block.context === "string") {
        block.context = await redactTextField(block.context, kind)
      }
      if (typeof block.content === "string") {
        const blockKind: RedactFieldKind =
          blockType === "tool_result"
            ? isToolCatalogJson(block.content)
              ? "tool_description"
              : "tool_result"
            : kind
        block.content = await redactTextField(block.content, blockKind)
      } else if (Array.isArray(block.content)) {
        await redactContentBlocks(block.content, blockType === "tool_result" ? "tool_result" : kind)
      }
      if (typeof block.output === "string") {
        const blockKind: RedactFieldKind =
          kind === "message" && isToolCatalogJson(block.output)
            ? "tool_description"
            : blockType === "function_call_output" || kind === "tool_result"
              ? "tool_result"
              : kind
        block.output = await redactTextField(block.output, blockKind)
      } else if (Array.isArray(block.output)) {
        await redactContentBlocks(
          block.output,
          blockType === "function_call_output" ? "tool_result" : kind,
        )
      } else if (isPlainObject(block.output)) {
        await redactContentBlocks(
          [block.output],
          blockType === "function_call_output" ? "tool_result" : kind,
        )
      }
      if (typeof block.file_data === "string") {
        const prevFileData = block.file_data
        const match = DATA_URI_TEXT_BASE64_PREFIX_RE.exec(prevFileData)
        const payload = match ? prevFileData.slice(match[0].length) : ""
        if (match?.[1] && payload.length > 0 && !NON_BASE64_WS_RE.test(payload)) {
          const nextB64 = await redactBase64Utf8(
            payload,
            redactTextField,
            kind,
            noteBinary,
            match[1],
          )
          if (nextB64 !== payload) {
            block.file_data = `data:${match[1]};base64,${nextB64}`
            markMutated()
          }
        } else if (/^data:/i.test(prevFileData.trim())) {
          noteBinary("file_data")
        } else {
          const next = await redactBase64Utf8(
            prevFileData,
            redactTextField,
            kind,
            noteBinary,
            "text/plain",
          )
          if (next !== prevFileData) {
            block.file_data = next
            markMutated()
          }
        }
      }
      if (isPlainObject(block.source)) {
        if (block.source.type === "text" && typeof block.source.data === "string") {
          assertTextAttachment(block.source.data)
          block.source.data = await redactTextField(block.source.data, kind)
        } else if (
          block.source.type === "base64" &&
          typeof block.source.data === "string" &&
          typeof block.source.media_type === "string" &&
          TEXT_BASE64_MEDIA_RE.test(block.source.media_type)
        ) {
          const prevData = block.source.data
          const nextData = await redactBase64Utf8(
            prevData,
            redactTextField,
            kind,
            noteBinary,
            block.source.media_type,
          )
          if (nextData !== prevData) {
            block.source.data = nextData
            markMutated()
          }
        } else if (block.source.type !== "content") {
          noteBinary("document")
        }
        if (typeof block.source.content === "string") {
          assertTextAttachment(block.source.content)
          block.source.content = await redactTextField(block.source.content, kind)
        } else if (Array.isArray(block.source.content)) {
          for (const part of block.source.content) {
            if (isPlainObject(part) && typeof part.text === "string")
              assertTextAttachment(part.text)
          }
          await redactContentBlocks(block.source.content, kind)
        }
      }
      const inputKind: RedactFieldKind =
        blockType === "tool_use" || blockType === "function_call" ? "tool_input" : kind
      if (typeof block.arguments === "string") {
        block.arguments = await redactJsonStringOrText(block.arguments, inputKind)
      }
      if (typeof block.input === "string") {
        block.input = await redactJsonStringOrText(block.input, inputKind)
      } else if (isPlainObject(block.input)) {
        block.input = await redactObjectStrings(block.input, inputKind)
      }
    }
  }

  async function redactObjectStrings(value: unknown, kind: RedactFieldKind): Promise<unknown> {
    if (typeof value === "string") return redactTextField(value, kind)
    if (
      typeof value === "number" &&
      Number.isSafeInteger(value) &&
      Math.abs(value) >= 1_000_000_000
    ) {
      const asText = String(value)
      // Numeric scalars (timestamps, numeric IDs, 10/12-digit PNRs) only contain
      // digits and never free-text proper nouns, so route them through rules-only
      // instead of ONNX NER.
      const redacted = await redactTextField(asText, "tool_description")
      return redacted !== asText ? redacted : value
    }
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) {
        const item = value[i]
        const next = await redactObjectStrings(item, kind)
        if (next !== item) value[i] = next
      }
      return value
    }
    if (isPlainObject(value)) {
      for (const k of Object.keys(value)) {
        const v = value[k]
        const next = await redactObjectStrings(v, kind)
        if (next !== v) value[k] = next
      }
      return value
    }
    return value
  }

  async function redactJsonStringOrText(raw: string, kind: RedactFieldKind): Promise<string> {
    try {
      const parsed = JSON.parse(raw) as unknown
      let leafChanged = false
      const trackAndRedact = async (v: unknown): Promise<unknown> => {
        if (typeof v === "string") {
          const next = await redactString(v, kind)
          if (next !== v) leafChanged = true
          return next
        }
        if (typeof v === "number" && Number.isSafeInteger(v) && Math.abs(v) >= 1_000_000_000) {
          const asText = String(v)
          const next = await redactString(asText, "tool_description")
          if (next !== asText) {
            leafChanged = true
            return next
          }
          return v
        }
        if (Array.isArray(v)) {
          for (let i = 0; i < v.length; i++) {
            const item = v[i]
            const next = await trackAndRedact(item)
            if (next !== item) v[i] = next
          }
          return v
        }
        if (isPlainObject(v)) {
          for (const k of Object.keys(v)) {
            const val = v[k]
            const next = await trackAndRedact(val)
            if (next !== val) v[k] = next
          }
          return v
        }
        return v
      }
      const redacted = await trackAndRedact(parsed)
      if (!leafChanged) return raw
      markMutated()
      return JSON.stringify(redacted)
    } catch {
      return redactTextField(raw, kind)
    }
  }

  // Anthropic `system` / OpenAI Responses `instructions`
  if (typeof clone.system === "string") {
    clone.system = await redactTextField(clone.system, "system")
  } else if (Array.isArray(clone.system)) {
    await redactContentBlocks(clone.system, "system")
  }

  if (typeof clone.instructions === "string") {
    clone.instructions = await redactTextField(clone.instructions, "system")
  }

  // OpenAI legacy `/v1/completions` `prompt` (string or string[])
  if (typeof clone.prompt === "string") {
    clone.prompt = await redactTextField(clone.prompt, "message")
  } else if (Array.isArray(clone.prompt)) {
    for (let i = 0; i < clone.prompt.length; i++) {
      const entry = clone.prompt[i]
      if (typeof entry === "string") {
        clone.prompt[i] = await redactTextField(entry, "message")
      }
    }
  } else if (isPlainObject(clone.prompt) && isPlainObject(clone.prompt.variables)) {
    const variables = clone.prompt.variables
    for (const [name, value] of Object.entries(variables)) {
      if (typeof value === "string") variables[name] = await redactTextField(value, "message")
      else if (isPlainObject(value)) await redactContentBlocks([value], "message")
      else if (Array.isArray(value)) await redactContentBlocks(value, "message")
    }
  }

  // OpenAI `user` and Anthropic `metadata.user_id` (often carry emails/identifiers)
  if (typeof clone.user === "string") {
    clone.user = await redactTextField(clone.user, "tool_description")
  }
  if (isPlainObject(clone.metadata)) {
    clone.metadata = await redactObjectStrings(clone.metadata, "tool_description")
  }

  // Anthropic `/v1/messages/batches` `requests[].params`
  if (Array.isArray(clone.requests)) {
    for (const batchItem of clone.requests) {
      if (isPlainObject(batchItem) && isPlainObject(batchItem.params)) {
        batchItem.params = await redactLlmRequestBody(batchItem.params, redactString, {
          mutate: true,
          onBinaryAttachment: options.onBinaryAttachment,
          onMutate: options.onMutate,
        })
      }
    }
  }

  // Tool descriptions (Anthropic, OpenAI, and Codex MCP namespace tools) can
  // carry project/client names.
  async function redactToolEntries(entries: unknown[]): Promise<void> {
    for (const tool of entries) {
      if (!isPlainObject(tool)) continue
      if (typeof tool.description === "string") {
        tool.description = await redactTextField(tool.description, "tool_description")
      }
      if (isPlainObject(tool.function) && typeof tool.function.description === "string") {
        tool.function.description = await redactTextField(
          tool.function.description,
          "tool_description",
        )
      }
      if (Array.isArray(tool.tools)) {
        await redactToolEntries(tool.tools)
      }
    }
  }
  if (Array.isArray(clone.tools)) {
    await redactToolEntries(clone.tools)
  }

  // Anthropic Messages & OpenAI Chat Completions `messages`
  if (Array.isArray(clone.messages)) {
    for (const msg of clone.messages) {
      if (!isPlainObject(msg)) continue
      const msgKind: RedactFieldKind =
        msg.role === "system" || msg.role === "developer" ? "system" : "message"
      if (typeof msg.name === "string") {
        msg.name = await redactTextField(msg.name, "tool_description")
      }
      if (typeof msg.content === "string") {
        const contentKind: RedactFieldKind =
          msg.role === "tool"
            ? isToolCatalogJson(msg.content)
              ? "tool_description"
              : "tool_result"
            : msgKind
        msg.content = await redactTextField(msg.content, contentKind)
      } else if (Array.isArray(msg.content)) {
        await redactContentBlocks(msg.content, msg.role === "tool" ? "tool_result" : msgKind)
      }
      if (typeof msg.reasoning_content === "string") {
        msg.reasoning_content = await redactTextField(msg.reasoning_content, "reasoning")
      }
      if (typeof msg.reasoning === "string") {
        msg.reasoning = await redactTextField(msg.reasoning, "reasoning")
      }
      if (typeof msg.refusal === "string") {
        msg.refusal = await redactTextField(msg.refusal, msgKind)
      }
      if (isPlainObject(msg.function_call) && typeof msg.function_call.arguments === "string") {
        msg.function_call.arguments = await redactJsonStringOrText(
          msg.function_call.arguments,
          "tool_input",
        )
      }
      if (Array.isArray(msg.tool_calls)) {
        for (const call of msg.tool_calls) {
          if (isPlainObject(call) && isPlainObject(call.function)) {
            if (typeof call.function.arguments === "string") {
              call.function.arguments = await redactJsonStringOrText(
                call.function.arguments,
                "tool_input",
              )
            }
          }
        }
      }
    }
  }

  // OpenAI Responses API `input` & `/v1/embeddings` `input`
  if (typeof clone.input === "string") {
    clone.input = await redactTextField(clone.input, "message")
  } else if (Array.isArray(clone.input)) {
    for (let i = 0; i < clone.input.length; i++) {
      const item = clone.input[i]
      if (typeof item === "string") {
        clone.input[i] = await redactTextField(item, "message")
      } else if (isPlainObject(item)) {
        if (
          item.type === "input_file" ||
          item.type === "input_image" ||
          item.file_data !== undefined ||
          item.image_url !== undefined
        ) {
          await redactContentBlocks([item], "message")
          continue
        }
        const itemKind: RedactFieldKind =
          item.role === "system" || item.role === "developer" ? "system" : "message"
        if (typeof item.text === "string") item.text = await redactTextField(item.text, itemKind)
        if (typeof item.content === "string") {
          item.content = await redactTextField(item.content, itemKind)
        } else if (Array.isArray(item.content)) {
          await redactContentBlocks(item.content, itemKind)
        }
        if (typeof item.output === "string") {
          const outKind: RedactFieldKind =
            item.type === "function_call_output"
              ? isToolCatalogJson(item.output)
                ? "tool_description"
                : "tool_result"
              : itemKind
          item.output = await redactTextField(item.output, outKind)
        } else if (Array.isArray(item.output)) {
          await redactContentBlocks(
            item.output,
            item.type === "function_call_output" ? "tool_result" : itemKind,
          )
        } else if (isPlainObject(item.output)) {
          await redactContentBlocks(
            [item.output],
            item.type === "function_call_output" ? "tool_result" : itemKind,
          )
        }
        const itemInputKind: RedactFieldKind =
          item.type === "function_call" || item.type === "tool_use" ? "tool_input" : itemKind
        if (typeof item.input === "string") {
          item.input = await redactJsonStringOrText(item.input, itemInputKind)
        } else if (isPlainObject(item.input)) {
          item.input = await redactObjectStrings(item.input, itemInputKind)
        }
        if (typeof item.reasoning_content === "string") {
          item.reasoning_content = await redactTextField(item.reasoning_content, "reasoning")
        }
        if (typeof item.reasoning === "string") {
          item.reasoning = await redactTextField(item.reasoning, "reasoning")
        }
        if (typeof item.refusal === "string") {
          item.refusal = await redactTextField(item.refusal, itemKind)
        }
        if (Array.isArray(item.summary)) {
          await redactContentBlocks(item.summary, itemKind)
        }
        if (typeof item.arguments === "string") {
          item.arguments = await redactJsonStringOrText(item.arguments, itemInputKind)
        }
      }
    }
  }

  return clone
}

/**
 * Restores Maskera placeholders in a non-streaming Anthropic or OpenAI JSON
 * response without touching IDs, model names, or usage metadata.
 */
export function restoreLlmResponseBody(
  body: unknown,
  mapOrTrie: Readonly<Record<string, string>> | CompiledRestorerTrie,
  options: {
    mutate?: boolean
    reasoningExcludedTokens?: ReadonlySet<string>
    skipRestoreTokens?: ReadonlySet<string>
    stats?: RestoreOutcome
  } = {},
): unknown {
  if (!isPlainObject(body)) return body
  const trie = ensureCompiledTrie(mapOrTrie)
  if (trie.size === 0) return body
  const clone = options.mutate ? body : structuredClone(body)
  const stats = options.stats
  const reasoningExcluded = options.reasoningExcludedTokens
  const skipRestore = options.skipRestoreTokens

  // Anthropic Messages: `content: [{ type: "text", text }, { type: "tool_use", input }]`
  if (Array.isArray(clone.content)) {
    for (const block of clone.content) {
      if (!isPlainObject(block)) continue
      if (typeof block.text === "string") {
        block.text = restorePlainTextWithTrie(block.text, trie, stats, undefined, skipRestore)
      }
      if (typeof block.thinking === "string" && typeof block.signature !== "string") {
        block.thinking = restorePlainTextWithTrie(
          block.thinking,
          trie,
          stats,
          reasoningExcluded,
          skipRestore,
        )
      }
      if (isPlainObject(block.input)) {
        const skipToolRestore =
          isMaskeraVaultToolName(block.name) ||
          (block.name === "execute" &&
            typeof block.input.code === "string" &&
            MASKERA_VAULT_CODE_RE.test(block.input.code))
        if (!skipToolRestore) {
          block.input = restoreJsonLeavesWithTrie(block.input, trie, stats, undefined, skipRestore)
        }
      }
    }
  }

  // OpenAI Chat Completions: `choices[].message.{content, tool_calls[].function.arguments}`
  if (Array.isArray(clone.choices)) {
    for (const choice of clone.choices) {
      if (!isPlainObject(choice)) continue
      const msg = choice.message
      if (isPlainObject(msg)) {
        if (typeof msg.content === "string") {
          msg.content = restorePlainTextWithTrie(msg.content, trie, stats, undefined, skipRestore)
        }
        if (typeof msg.reasoning_content === "string") {
          msg.reasoning_content = restorePlainTextWithTrie(
            msg.reasoning_content,
            trie,
            stats,
            reasoningExcluded,
            skipRestore,
          )
        }
        if (typeof msg.reasoning === "string") {
          msg.reasoning = restorePlainTextWithTrie(
            msg.reasoning,
            trie,
            stats,
            reasoningExcluded,
            skipRestore,
          )
        }
        if (Array.isArray(msg.tool_calls)) {
          for (const call of msg.tool_calls) {
            if (isPlainObject(call) && isPlainObject(call.function)) {
              if (
                typeof call.function.arguments === "string" &&
                !shouldSkipToolArgRestore(call.function.name, call.function.arguments)
              ) {
                call.function.arguments = restoreJsonEncodedTextWithTrie(
                  call.function.arguments,
                  trie,
                  stats,
                  undefined,
                  skipRestore,
                )
              }
            }
          }
        }
      }
      if (typeof choice.text === "string") {
        choice.text = restorePlainTextWithTrie(choice.text, trie, stats, undefined, skipRestore)
      }
    }
  }

  // OpenAI Responses API: `output[].content[].text`, `output[].arguments`, `output_text`
  if (typeof clone.output_text === "string") {
    clone.output_text = restorePlainTextWithTrie(
      clone.output_text,
      trie,
      stats,
      undefined,
      skipRestore,
    )
  }
  if (Array.isArray(clone.output)) {
    for (const item of clone.output) {
      if (!isPlainObject(item)) continue
      if (
        typeof item.arguments === "string" &&
        !shouldSkipToolArgRestore(item.name, item.arguments)
      ) {
        item.arguments = restoreJsonEncodedTextWithTrie(
          item.arguments,
          trie,
          stats,
          undefined,
          skipRestore,
        )
      }
      if (typeof item.input === "string" && !shouldSkipToolArgRestore(item.name, item.input)) {
        item.input = restorePlainTextWithTrie(item.input, trie, stats, undefined, skipRestore)
      } else if (isPlainObject(item.input) && !isMaskeraVaultToolName(item.name)) {
        item.input = restoreJsonLeavesWithTrie(item.input, trie, stats, undefined, skipRestore)
      }
      if (Array.isArray(item.content)) {
        for (const part of item.content) {
          if (isPlainObject(part) && typeof part.text === "string") {
            part.text = restorePlainTextWithTrie(part.text, trie, stats, undefined, skipRestore)
          }
        }
      }
      if (Array.isArray(item.summary)) {
        for (const part of item.summary) {
          if (isPlainObject(part) && typeof part.text === "string") {
            part.text = restorePlainTextWithTrie(part.text, trie, stats, undefined, skipRestore)
          }
        }
      }
    }
  }

  return clone
}

type StreamChannelDescriptor =
  | { protocol: "anthropic"; kind: "text"; index: number }
  | { protocol: "anthropic"; kind: "thinking"; index: number }
  | { protocol: "openai_chat"; kind: "text"; choiceIndex: number }
  | { protocol: "openai_chat"; kind: "reasoning"; choiceIndex: number }
  | { protocol: "openai_chat"; kind: "reasoning_plain"; choiceIndex: number }
  | { protocol: "openai_responses"; kind: "text"; outputIndex: number; contentIndex: number }
  | { protocol: "openai_responses"; kind: "reasoning"; outputIndex: number; summaryIndex: number }

type ToolChannelDescriptor =
  | { protocol: "anthropic"; kind: "tool_json"; index: number }
  | { protocol: "openai_chat"; kind: "tool_args"; choiceIndex: number; toolIndex: number }
  | { protocol: "openai_responses"; kind: "tool_args"; outputIndex: number }

type SseChannelDescriptor = StreamChannelDescriptor | ToolChannelDescriptor

type ToolChannelState =
  | { mode: "passthrough"; toolName: string }
  | { mode: "buffering_execute"; toolName: string; raw: string }
  | { mode: "streaming"; toolName: string | null; restorer: StreamingRestorer }
  | { mode: "closed"; toolName: string | null }

type ActiveSseChannel =
  | { category: "stream"; descriptor: StreamChannelDescriptor; restorer: StreamingRestorer }
  | { category: "tool"; descriptor: ToolChannelDescriptor; state: ToolChannelState }

interface SseFrameState {
  buffer: string
  pendingCr: boolean
  scanPos: number
}

function formatChannelEvent(descriptor: SseChannelDescriptor, payload: string): string {
  switch (descriptor.protocol) {
    case "anthropic":
      switch (descriptor.kind) {
        case "text":
          return `event: content_block_delta\ndata: ${JSON.stringify({
            type: "content_block_delta",
            index: descriptor.index,
            delta: { type: "text_delta", text: payload },
          })}`
        case "thinking":
          return `event: content_block_delta\ndata: ${JSON.stringify({
            type: "content_block_delta",
            index: descriptor.index,
            delta: { type: "thinking_delta", thinking: payload },
          })}`
        case "tool_json":
          return `event: content_block_delta\ndata: ${JSON.stringify({
            type: "content_block_delta",
            index: descriptor.index,
            delta: { type: "input_json_delta", partial_json: payload },
          })}`
      }
      break
    case "openai_chat":
      switch (descriptor.kind) {
        case "text":
          return `data: ${JSON.stringify({
            choices: [{ index: descriptor.choiceIndex, delta: { content: payload } }],
          })}`
        case "reasoning":
          return `data: ${JSON.stringify({
            choices: [{ index: descriptor.choiceIndex, delta: { reasoning_content: payload } }],
          })}`
        case "reasoning_plain":
          return `data: ${JSON.stringify({
            choices: [{ index: descriptor.choiceIndex, delta: { reasoning: payload } }],
          })}`
        case "tool_args":
          return `data: ${JSON.stringify({
            choices: [
              {
                index: descriptor.choiceIndex,
                delta: {
                  tool_calls: [{ index: descriptor.toolIndex, function: { arguments: payload } }],
                },
              },
            ],
          })}`
      }
      break
    case "openai_responses":
      switch (descriptor.kind) {
        case "text":
          return `event: response.output_text.delta\ndata: ${JSON.stringify({
            type: "response.output_text.delta",
            output_index: descriptor.outputIndex,
            content_index: descriptor.contentIndex,
            delta: payload,
          })}`
        case "reasoning":
          return `event: response.reasoning_summary_text.delta\ndata: ${JSON.stringify({
            type: "response.reasoning_summary_text.delta",
            output_index: descriptor.outputIndex,
            summary_index: descriptor.summaryIndex,
            delta: payload,
          })}`
        case "tool_args":
          return `event: response.function_call_arguments.delta\ndata: ${JSON.stringify({
            type: "response.function_call_arguments.delta",
            output_index: descriptor.outputIndex,
            delta: payload,
          })}`
      }
  }
}

/**
 * Transforms an SSE (`text/event-stream`) stream from Anthropic or OpenAI,
 * incrementally restoring Maskera placeholders even when split across chunks.
 */
export function createSseRestorer(
  mapOrTrie: Readonly<Record<string, string>> | CompiledRestorerTrie,
  options: {
    reasoningExcludedTokens?: ReadonlySet<string>
    skipRestoreTokens?: ReadonlySet<string>
  } = {},
) {
  const trie = ensureCompiledTrie(mapOrTrie)
  const reasoningExcluded = options.reasoningExcludedTokens
  const skipRestore = options.skipRestoreTokens
  const channels = new Map<string, ActiveSseChannel>()
  const frame: SseFrameState = { buffer: "", pendingCr: false, scanPos: 0 }
  const streamStats: RestoreOutcome = { restored: 0, unmatched: 0 }
  const snapshotStats: RestoreOutcome = { restored: 0, unmatched: 0 }
  let usedStreamingChannel = false

  function pushStreamByKey(
    key: string,
    chunk: string,
    makeDescriptor: () => StreamChannelDescriptor,
    useReasoningMap = false,
  ): string {
    usedStreamingChannel = true
    let entry = channels.get(key)
    if (entry?.category !== "stream") {
      entry = {
        category: "stream",
        descriptor: makeDescriptor(),
        restorer: new StreamingRestorer(trie, {
          excludedTokens: useReasoningMap ? reasoningExcluded : undefined,
          skipRestoreTokens: skipRestore,
        }),
      }
      channels.set(key, entry)
    }
    return entry.restorer.push(chunk)
  }

  function closeStreamByKey(key: string): { tail: string; descriptor?: StreamChannelDescriptor } {
    const entry = channels.get(key)
    if (entry?.category !== "stream") return { tail: "" }
    channels.delete(key)
    const tail = entry.restorer.flush()
    addRestoreOutcome(streamStats, entry.restorer.stats())
    return { tail, descriptor: entry.descriptor }
  }

  function createToolState(toolName: string): ToolChannelState {
    if (isMaskeraVaultToolName(toolName)) {
      return { mode: "passthrough", toolName }
    }
    if (toolName === "execute") {
      return { mode: "buffering_execute", toolName, raw: "" }
    }
    return {
      mode: "streaming",
      toolName,
      restorer: new StreamingRestorer(trie, {
        escapeForJsonString: true,
        skipRestoreTokens: skipRestore,
      }),
    }
  }

  function setToolNameByKey(
    key: string,
    makeDescriptor: () => ToolChannelDescriptor,
    toolName: string,
  ): void {
    const existing = channels.get(key)
    if (existing?.category === "tool" && existing.state.toolName === toolName) {
      return
    }
    channels.set(key, {
      category: "tool",
      descriptor: makeDescriptor(),
      state: createToolState(toolName),
    })
  }

  function pushToolDeltaByKey(
    key: string,
    delta: string,
    makeDescriptor: () => ToolChannelDescriptor,
  ): string {
    usedStreamingChannel = true
    let entry = channels.get(key)
    if (entry?.category !== "tool") {
      entry = {
        category: "tool",
        descriptor: makeDescriptor(),
        state: {
          mode: "streaming",
          toolName: null,
          restorer: new StreamingRestorer(trie, {
            escapeForJsonString: true,
            skipRestoreTokens: skipRestore,
          }),
        },
      }
      channels.set(key, entry)
    }
    switch (entry.state.mode) {
      case "passthrough":
        return delta
      case "buffering_execute":
        entry.state.raw += delta
        return ""
      case "streaming":
        return entry.state.restorer.push(delta)
      case "closed":
        return delta
    }
  }

  function flushToolState(state: ToolChannelState): string {
    switch (state.mode) {
      case "passthrough":
      case "closed":
        return ""
      case "buffering_execute":
        if (!state.raw) return ""
        return shouldSkipToolArgRestore(state.toolName, state.raw)
          ? state.raw
          : restoreJsonEncodedTextWithTrie(state.raw, trie, streamStats, undefined, skipRestore)
      case "streaming": {
        const tail = state.restorer.flush()
        addRestoreOutcome(streamStats, state.restorer.stats())
        return tail
      }
    }
  }

  function closeToolByKey(
    key: string,
    retainNameUntilItemDone = false,
  ): { tail: string; toolName: string | null; descriptor?: ToolChannelDescriptor } {
    const entry = channels.get(key)
    if (entry?.category !== "tool") return { tail: "", toolName: null }
    const toolName = entry.state.toolName
    const tail = flushToolState(entry.state)
    const descriptor = entry.descriptor
    if (retainNameUntilItemDone) {
      entry.state = { mode: "closed", toolName }
    } else {
      channels.delete(key)
    }
    return { tail, toolName, descriptor }
  }

  function consumeToolNameByKey(key: string): string | null {
    const entry = channels.get(key)
    if (entry?.category !== "tool") return null
    const name = entry.state.toolName
    channels.delete(key)
    return name
  }

  function drainRemainingStreams(): string[] {
    if (channels.size === 0) return []
    const toolEvents: string[] = []
    const streamEvents: string[] = []
    for (const [key, entry] of [...channels.entries()]) {
      channels.delete(key)
      if (entry.category === "tool") {
        const tail = flushToolState(entry.state)
        if (tail) toolEvents.push(formatChannelEvent(entry.descriptor, tail))
      } else {
        const tail = entry.restorer.flush()
        addRestoreOutcome(streamStats, entry.restorer.stats())
        if (tail) streamEvents.push(formatChannelEvent(entry.descriptor, tail))
      }
    }
    return [...toolEvents, ...streamEvents]
  }

  function hasPendingChannelState(): boolean {
    if (channels.size === 0) return false
    for (const entry of channels.values()) {
      if (entry.category === "tool") {
        if (entry.state.mode === "buffering_execute") return true
        if (entry.state.mode === "streaming" && entry.state.restorer.hasPending) return true
      } else if (entry.restorer.hasPending) {
        return true
      }
    }
    return false
  }

  /**
   * Returns true if `block` contains any `[` other than the unescaped top-level
   * OpenAI Chat Completions `"choices":[` array opener (never skipped if `\"`
   * precedes `choices`, which can only happen inside a JSON string literal).
   */
  function hasNonChoicesBracket(block: string): boolean {
    let pos = block.indexOf("[")
    while (pos !== -1) {
      const isChoicesArray =
        pos >= 10 &&
        block.startsWith('"choices":', pos - 10) &&
        (pos === 10 || block.charCodeAt(pos - 11) !== 92)
      if (!isChoicesArray) return true
      pos = block.indexOf("[", pos + 1)
    }
    return false
  }

  function processEventBlock(block: string): string {
    // Fast-path: when no channel holds buffered partial-placeholder/execute state
    // and the raw SSE block contains no placeholder bracket, escaped bracket,
    // tool/lifecycle marker, or error event, forward verbatim without splitting or JSON.parse.
    if (
      !hasPendingChannelState() &&
      !(trie.bracketDelimited ? hasNonChoicesBracket(block) : block.includes("[")) &&
      !block.includes("\\u005") &&
      !block.includes("tool_") &&
      !block.includes("function_call") &&
      !block.includes("_stop") &&
      !block.includes(".done") &&
      !block.includes(".completed") &&
      !block.includes(".incomplete") &&
      !block.includes('"error"') &&
      !block.includes('"finish_reason":"')
    ) {
      return block
    }
    const lines = block.split("\n")
    const outLines: string[] = []
    const extraEvents: string[] = []

    for (const line of lines) {
      if (!line.startsWith("data:")) {
        outLines.push(line)
        continue
      }
      const rawData = line.slice("data:".length).trimStart()
      if (!rawData || rawData === "[DONE]") {
        // Flush any remaining buffered text before `[DONE]`.
        extraEvents.push(...drainRemainingStreams())
        outLines.push(line)
        continue
      }

      let parsed: unknown
      try {
        parsed = JSON.parse(rawData)
      } catch {
        outLines.push(line)
        continue
      }

      if (!isPlainObject(parsed)) {
        outLines.push(line)
        continue
      }

      let mutated = false

      // 1) Anthropic Messages SSE events
      if (parsed.type === "content_block_start" && isPlainObject(parsed.content_block)) {
        const index = typeof parsed.index === "number" ? parsed.index : 0
        if (
          parsed.content_block.type === "tool_use" &&
          typeof parsed.content_block.name === "string"
        ) {
          setToolNameByKey(
            `anthropic:tool_json:${index}`,
            () => ({ protocol: "anthropic", kind: "tool_json", index }),
            parsed.content_block.name,
          )
        }
        outLines.push(line)
        continue
      }

      if (parsed.type === "content_block_delta" && isPlainObject(parsed.delta)) {
        const index = typeof parsed.index === "number" ? parsed.index : 0
        if (parsed.delta.type === "text_delta" && typeof parsed.delta.text === "string") {
          const orig = parsed.delta.text
          const next = pushStreamByKey(`anthropic:text:${index}`, orig, () => ({
            protocol: "anthropic",
            kind: "text",
            index,
          }))
          if (next !== orig) {
            parsed.delta.text = next
            mutated = true
          }
        } else if (
          parsed.delta.type === "thinking_delta" &&
          typeof parsed.delta.thinking === "string"
        ) {
          const orig = parsed.delta.thinking
          const next = pushStreamByKey(
            `anthropic:thinking:${index}`,
            orig,
            () => ({ protocol: "anthropic", kind: "thinking", index }),
            true,
          )
          if (next !== orig) {
            parsed.delta.thinking = next
            mutated = true
          }
        } else if (
          parsed.delta.type === "input_json_delta" &&
          typeof parsed.delta.partial_json === "string"
        ) {
          const orig = parsed.delta.partial_json
          const next = pushToolDeltaByKey(`anthropic:tool_json:${index}`, orig, () => ({
            protocol: "anthropic",
            kind: "tool_json",
            index,
          }))
          if (next !== orig) {
            parsed.delta.partial_json = next
            mutated = true
          }
        }
        outLines.push(mutated ? `data: ${JSON.stringify(parsed)}` : line)
        continue
      }

      if (parsed.type === "content_block_stop") {
        const index = typeof parsed.index === "number" ? parsed.index : 0
        const textClosed = closeStreamByKey(`anthropic:text:${index}`)
        if (textClosed.tail && textClosed.descriptor) {
          extraEvents.push(formatChannelEvent(textClosed.descriptor, textClosed.tail))
        }

        const thinkingClosed = closeStreamByKey(`anthropic:thinking:${index}`)
        if (thinkingClosed.tail && thinkingClosed.descriptor) {
          extraEvents.push(formatChannelEvent(thinkingClosed.descriptor, thinkingClosed.tail))
        }

        const toolClosed = closeToolByKey(`anthropic:tool_json:${index}`)
        if (toolClosed.tail && toolClosed.descriptor) {
          extraEvents.push(formatChannelEvent(toolClosed.descriptor, toolClosed.tail))
        }

        outLines.push(line)
        continue
      }

      // 2) OpenAI Chat Completions SSE events
      if (Array.isArray(parsed.choices)) {
        for (const choice of parsed.choices) {
          if (!isPlainObject(choice)) continue
          const choiceIndex = typeof choice.index === "number" ? choice.index : 0
          const delta = choice.delta
          if (isPlainObject(delta)) {
            if (typeof delta.content === "string") {
              const orig = delta.content
              const next = pushStreamByKey(`openai_chat:text:${choiceIndex}`, orig, () => ({
                protocol: "openai_chat",
                kind: "text",
                choiceIndex,
              }))
              if (next !== orig) {
                delta.content = next
                mutated = true
              }
            }
            if (typeof delta.reasoning_content === "string") {
              const orig = delta.reasoning_content
              const next = pushStreamByKey(
                `openai_chat:reasoning:${choiceIndex}`,
                orig,
                () => ({ protocol: "openai_chat", kind: "reasoning", choiceIndex }),
                true,
              )
              if (next !== orig) {
                delta.reasoning_content = next
                mutated = true
              }
            }
            if (typeof delta.reasoning === "string") {
              const orig = delta.reasoning
              const next = pushStreamByKey(
                `openai_chat:reasoning_plain:${choiceIndex}`,
                orig,
                () => ({ protocol: "openai_chat", kind: "reasoning_plain", choiceIndex }),
                true,
              )
              if (next !== orig) {
                delta.reasoning = next
                mutated = true
              }
            }
            if (Array.isArray(delta.tool_calls)) {
              for (const call of delta.tool_calls) {
                if (!isPlainObject(call)) continue
                const toolIndex = typeof call.index === "number" ? call.index : 0
                const toolKey = `openai_chat:tool_args:${choiceIndex}:${toolIndex}`
                if (isPlainObject(call.function)) {
                  if (typeof call.function.name === "string" && call.function.name) {
                    setToolNameByKey(
                      toolKey,
                      () => ({
                        protocol: "openai_chat",
                        kind: "tool_args",
                        choiceIndex,
                        toolIndex,
                      }),
                      call.function.name,
                    )
                  }
                  if (typeof call.function.arguments === "string") {
                    const orig = call.function.arguments
                    const next = pushToolDeltaByKey(toolKey, orig, () => ({
                      protocol: "openai_chat",
                      kind: "tool_args",
                      choiceIndex,
                      toolIndex,
                    }))
                    if (next !== orig) {
                      call.function.arguments = next
                      mutated = true
                    }
                  }
                }
              }
            }
          }
          if (typeof choice.finish_reason === "string" && choice.finish_reason.length > 0) {
            const { tail: textTail } = closeStreamByKey(`openai_chat:text:${choiceIndex}`)
            if (textTail) {
              if (!isPlainObject(choice.delta)) choice.delta = {}
              const d = choice.delta as Record<string, unknown>
              d.content = (typeof d.content === "string" ? d.content : "") + textTail
              mutated = true
            }
            const { tail: reasoningTail } = closeStreamByKey(`openai_chat:reasoning:${choiceIndex}`)
            if (reasoningTail) {
              if (!isPlainObject(choice.delta)) choice.delta = {}
              const d = choice.delta as Record<string, unknown>
              d.reasoning_content =
                (typeof d.reasoning_content === "string" ? d.reasoning_content : "") + reasoningTail
              mutated = true
            }
            const { tail: reasoningPlainTail } = closeStreamByKey(
              `openai_chat:reasoning_plain:${choiceIndex}`,
            )
            if (reasoningPlainTail) {
              if (!isPlainObject(choice.delta)) choice.delta = {}
              const d = choice.delta as Record<string, unknown>
              d.reasoning =
                (typeof d.reasoning === "string" ? d.reasoning : "") + reasoningPlainTail
              mutated = true
            }
            for (const [key, entry] of [...channels.entries()]) {
              if (
                entry.category === "tool" &&
                entry.descriptor.protocol === "openai_chat" &&
                entry.descriptor.choiceIndex === choiceIndex
              ) {
                channels.delete(key)
                const tail = flushToolState(entry.state)
                if (tail) extraEvents.push(formatChannelEvent(entry.descriptor, tail))
              }
            }
          }
        }
        outLines.push(mutated ? `data: ${JSON.stringify(parsed)}` : line)
        continue
      }

      // 3) OpenAI Responses API SSE events
      if (parsed.type === "response.output_item.added" && isPlainObject(parsed.item)) {
        if (parsed.item.type === "function_call" && typeof parsed.item.name === "string") {
          const outputIndex = typeof parsed.output_index === "number" ? parsed.output_index : 0
          setToolNameByKey(
            `openai_responses:tool_args:${outputIndex}`,
            () => ({ protocol: "openai_responses", kind: "tool_args", outputIndex }),
            parsed.item.name,
          )
        }
        outLines.push(line)
        continue
      }
      if (parsed.type === "response.output_text.delta" && typeof parsed.delta === "string") {
        const outputIndex = typeof parsed.output_index === "number" ? parsed.output_index : 0
        const contentIndex = typeof parsed.content_index === "number" ? parsed.content_index : 0
        const orig = parsed.delta
        const next = pushStreamByKey(
          `openai_responses:text:${outputIndex}:${contentIndex}`,
          orig,
          () => ({ protocol: "openai_responses", kind: "text", outputIndex, contentIndex }),
        )
        if (next !== orig) {
          parsed.delta = next
          mutated = true
        }
        outLines.push(mutated ? `data: ${JSON.stringify(parsed)}` : line)
        continue
      }
      if (parsed.type === "response.output_text.done") {
        const outputIndex = typeof parsed.output_index === "number" ? parsed.output_index : 0
        const contentIndex = typeof parsed.content_index === "number" ? parsed.content_index : 0
        const closed = closeStreamByKey(`openai_responses:text:${outputIndex}:${contentIndex}`)
        if (closed.tail && closed.descriptor) {
          extraEvents.push(formatChannelEvent(closed.descriptor, closed.tail))
        }
        if (typeof parsed.text === "string") {
          const orig = parsed.text
          const next = restorePlainTextWithTrie(orig, trie, undefined, undefined, skipRestore)
          if (next !== orig) {
            parsed.text = next
            mutated = true
          }
        }
        outLines.push(mutated ? `data: ${JSON.stringify(parsed)}` : line)
        continue
      }
      if (
        parsed.type === "response.reasoning_summary_text.delta" &&
        typeof parsed.delta === "string"
      ) {
        const outputIndex = typeof parsed.output_index === "number" ? parsed.output_index : 0
        const summaryIndex = typeof parsed.summary_index === "number" ? parsed.summary_index : 0
        const orig = parsed.delta
        const next = pushStreamByKey(
          `openai_responses:reasoning:${outputIndex}:${summaryIndex}`,
          orig,
          () => ({ protocol: "openai_responses", kind: "reasoning", outputIndex, summaryIndex }),
        )
        if (next !== orig) {
          parsed.delta = next
          mutated = true
        }
        outLines.push(mutated ? `data: ${JSON.stringify(parsed)}` : line)
        continue
      }
      if (parsed.type === "response.reasoning_summary_text.done") {
        const outputIndex = typeof parsed.output_index === "number" ? parsed.output_index : 0
        const summaryIndex = typeof parsed.summary_index === "number" ? parsed.summary_index : 0
        const closed = closeStreamByKey(`openai_responses:reasoning:${outputIndex}:${summaryIndex}`)
        if (closed.tail && closed.descriptor) {
          extraEvents.push(formatChannelEvent(closed.descriptor, closed.tail))
        }
        if (typeof parsed.text === "string") {
          const orig = parsed.text
          const next = restorePlainTextWithTrie(orig, trie, undefined, undefined, skipRestore)
          if (next !== orig) {
            parsed.text = next
            mutated = true
          }
        }
        outLines.push(mutated ? `data: ${JSON.stringify(parsed)}` : line)
        continue
      }
      if (
        parsed.type === "response.function_call_arguments.delta" &&
        typeof parsed.delta === "string"
      ) {
        const outputIndex = typeof parsed.output_index === "number" ? parsed.output_index : 0
        const orig = parsed.delta
        const next = pushToolDeltaByKey(`openai_responses:tool_args:${outputIndex}`, orig, () => ({
          protocol: "openai_responses",
          kind: "tool_args",
          outputIndex,
        }))
        if (next !== orig) {
          parsed.delta = next
          mutated = true
        }
        outLines.push(mutated ? `data: ${JSON.stringify(parsed)}` : line)
        continue
      }
      if (parsed.type === "response.function_call_arguments.done") {
        const outputIndex = typeof parsed.output_index === "number" ? parsed.output_index : 0
        const closed = closeToolByKey(`openai_responses:tool_args:${outputIndex}`, true)
        if (closed.tail && closed.descriptor) {
          extraEvents.push(formatChannelEvent(closed.descriptor, closed.tail))
        }
        if (
          typeof parsed.arguments === "string" &&
          !shouldSkipToolArgRestore(closed.toolName, parsed.arguments)
        ) {
          const orig = parsed.arguments
          const next = restoreJsonEncodedTextWithTrie(orig, trie, undefined, undefined, skipRestore)
          if (next !== orig) {
            parsed.arguments = next
            mutated = true
          }
        }
        outLines.push(mutated ? `data: ${JSON.stringify(parsed)}` : line)
        continue
      }
      if (parsed.type === "error") {
        // Flush any buffered deltas BEFORE the terminal error event so nothing
        // is appended after `event: error`.
        extraEvents.push(...drainRemainingStreams())
        outLines.push(line)
        continue
      }
      if (parsed.type === "response.content_part.done" && isPlainObject(parsed.part)) {
        if (typeof parsed.part.text === "string") {
          const orig = parsed.part.text
          const next = restorePlainTextWithTrie(orig, trie, undefined, undefined, skipRestore)
          if (next !== orig) {
            parsed.part.text = next
            mutated = true
          }
        }
        outLines.push(mutated ? `data: ${JSON.stringify(parsed)}` : line)
        continue
      }
      if (parsed.type === "response.output_item.done" && isPlainObject(parsed.item)) {
        const item = parsed.item
        const outputIndex = typeof parsed.output_index === "number" ? parsed.output_index : 0
        const trackedName = consumeToolNameByKey(`openai_responses:tool_args:${outputIndex}`)
        const name = typeof item.name === "string" ? item.name : trackedName
        if (typeof item.arguments === "string" && !shouldSkipToolArgRestore(name, item.arguments)) {
          const orig = item.arguments
          const next = restoreJsonEncodedTextWithTrie(orig, trie, undefined, undefined, skipRestore)
          if (next !== orig) {
            item.arguments = next
            mutated = true
          }
        }
        if (Array.isArray(item.content)) {
          for (const part of item.content) {
            if (isPlainObject(part) && typeof part.text === "string") {
              const orig = part.text
              const next = restorePlainTextWithTrie(orig, trie, undefined, undefined, skipRestore)
              if (next !== orig) {
                part.text = next
                mutated = true
              }
            }
          }
        }
        if (Array.isArray(item.summary)) {
          for (const part of item.summary) {
            if (isPlainObject(part) && typeof part.text === "string") {
              const orig = part.text
              const next = restorePlainTextWithTrie(orig, trie, undefined, undefined, skipRestore)
              if (next !== orig) {
                part.text = next
                mutated = true
              }
            }
          }
        }
        outLines.push(mutated ? `data: ${JSON.stringify(parsed)}` : line)
        continue
      }
      if (
        (parsed.type === "response.completed" || parsed.type === "response.incomplete") &&
        isPlainObject(parsed.response)
      ) {
        const completedStats: RestoreOutcome = { restored: 0, unmatched: 0 }
        parsed.response = restoreLlmResponseBody(parsed.response, trie, {
          mutate: true,
          reasoningExcludedTokens: reasoningExcluded,
          skipRestoreTokens: skipRestore,
          stats: completedStats,
        })
        if (!usedStreamingChannel) addRestoreOutcome(snapshotStats, completedStats)
        outLines.push(completedStats.restored > 0 ? `data: ${JSON.stringify(parsed)}` : line)
        continue
      }

      outLines.push(line)
    }

    const joined = outLines.join("\n")
    return extraEvents.length > 0 ? `${extraEvents.join("\n\n")}\n\n${joined}` : joined
  }

  return {
    push(chunk: string): string {
      let text = frame.pendingCr ? `\r${chunk}` : chunk
      frame.pendingCr = text.endsWith("\r")
      if (frame.pendingCr) text = text.slice(0, -1)
      if (text.includes("\r")) {
        text = text.replace(/\r\n?/g, "\n")
      }
      if (!text) return ""
      const prevLen = frame.buffer.length
      frame.buffer += text
      let out = ""
      let pos = 0
      const buf = frame.buffer
      let searchFrom = Math.max(frame.scanPos, prevLen > 0 ? prevLen - 1 : 0)
      for (;;) {
        const sep = buf.indexOf("\n\n", searchFrom)
        if (sep < 0) break
        const block = buf.slice(pos, sep)
        pos = sep + 2
        searchFrom = pos
        out += `${processEventBlock(block)}\n\n`
      }
      if (pos > 0) {
        frame.buffer = pos < buf.length ? buf.slice(pos) : ""
        frame.scanPos = Math.max(0, frame.buffer.length - 1)
      } else {
        frame.scanPos = Math.max(0, buf.length - 1)
      }
      return out
    },
    flush(): string {
      if (frame.pendingCr) {
        frame.buffer += "\n"
        frame.pendingCr = false
      }
      const parts: string[] = []
      if (frame.buffer) {
        parts.push(processEventBlock(frame.buffer))
        frame.buffer = ""
        frame.scanPos = 0
      }
      const drained = drainRemainingStreams()
      if (drained.length > 0) {
        parts.push(`${drained.join("\n\n")}\n\n`)
      }
      return parts.join("")
    },
    stats(): RestoreOutcome {
      if (usedStreamingChannel) {
        const total: RestoreOutcome = { ...streamStats }
        for (const entry of channels.values()) {
          if (entry.category === "stream") {
            addRestoreOutcome(total, entry.restorer.stats())
          } else if (entry.state.mode === "streaming") {
            addRestoreOutcome(total, entry.state.restorer.stats())
          }
        }
        return total
      }
      return { ...snapshotStats }
    },
  }
}

class PayloadTooLargeError extends Error {
  readonly statusCode = 413
}

const MAX_UPSTREAM_BODY_BYTES = 64 * 1024 * 1024 // 64 MiB

function readIncomingBodyBounded(upstreamRes: IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise((resolveBody, rejectBody) => {
    const chunks: Buffer[] = []
    let total = 0
    let done = false

    const finish = (err?: Error, buf?: Buffer) => {
      if (done) return
      done = true
      upstreamRes.off("data", onData)
      upstreamRes.off("end", onEnd)
      upstreamRes.off("error", onError)
      upstreamRes.off("aborted", onAborted)
      if (err) rejectBody(err)
      else resolveBody(buf ?? Buffer.alloc(0))
    }

    const onData = (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      if (buf.byteLength === 0) return
      total += buf.byteLength
      if (total > maxBytes) {
        const err = new PayloadTooLargeError(`Upstream response body exceeds ${maxBytes} bytes.`)
        upstreamRes.destroy()
        finish(err)
        return
      }
      chunks.push(buf)
    }

    const onEnd = () => {
      if (chunks.length === 0) finish(undefined, Buffer.alloc(0))
      else if (chunks.length === 1) finish(undefined, chunks[0])
      else finish(undefined, Buffer.concat(chunks, total))
    }

    const onError = (err: Error) => finish(err)
    const onAborted = () => finish(new Error("Upstream response aborted."))

    upstreamRes.on("data", onData)
    upstreamRes.on("end", onEnd)
    upstreamRes.on("error", onError)
    upstreamRes.on("aborted", onAborted)
  })
}

function streamUpstreamSse(
  upstreamRes: IncomingMessage,
  res: ServerResponse,
  sse: ReturnType<typeof createSseRestorer> | null,
  isAborted: () => boolean,
): Promise<void> {
  return new Promise((resolveStream, rejectStream) => {
    const decoder = sse ? new StringDecoder("utf8") : null
    let settled = false
    let pausedForDrain = false

    const cleanup = () => {
      upstreamRes.off("data", onData)
      upstreamRes.off("end", onEnd)
      upstreamRes.off("error", onError)
      upstreamRes.off("close", onClose)
      res.off("drain", onDrain)
    }

    const settle = (err?: Error) => {
      if (settled) return
      settled = true
      cleanup()
      if (err && !isAborted()) rejectStream(err)
      else resolveStream()
    }

    const onDrain = () => {
      pausedForDrain = false
      if (!settled && !isAborted()) upstreamRes.resume()
    }

    const writeChunk = (chunk: string | Buffer) => {
      if (isAborted() || res.destroyed || res.writableEnded) {
        upstreamRes.destroy()
        settle()
        return
      }
      if (!res.write(chunk) && !pausedForDrain) {
        pausedForDrain = true
        upstreamRes.pause()
        res.once("drain", onDrain)
      }
    }

    const onData = (chunk: Buffer | string) => {
      if (settled) return
      if (sse && decoder) {
        const text = Buffer.isBuffer(chunk) ? decoder.write(chunk) : chunk
        const transformed = sse.push(text)
        if (transformed) writeChunk(transformed)
      } else {
        writeChunk(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
      }
    }

    const onEnd = () => {
      if (settled) return
      if (sse && decoder && !isAborted() && !res.destroyed && !res.writableEnded) {
        const finalText = decoder.end()
        const tail = (finalText ? sse.push(finalText) : "") + sse.flush()
        if (tail) res.write(tail)
      }
      settle()
    }

    const onError = (err: Error) => settle(err)
    const onClose = () => {
      if (!upstreamRes.complete) {
        settle(isAborted() ? undefined : new Error("Upstream SSE stream closed prematurely."))
      }
    }

    upstreamRes.on("data", onData)
    upstreamRes.on("end", onEnd)
    upstreamRes.on("error", onError)
    upstreamRes.on("close", onClose)
  })
}

const INSPECTOR_SECURITY_HEADERS: Record<string, string> = {
  "x-frame-options": "DENY",
  "content-security-policy":
    "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cache-control": "no-store",
}

const LOOPBACK_HOST_RE = /^(127\.0\.0\.1|localhost|\[::1\])(?::(\d{1,5}))?$/i
const LOOPBACK_BIND_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"])

function isLoopbackBindHost(host: string): boolean {
  return LOOPBACK_BIND_HOSTS.has(host.trim().toLowerCase())
}

function isLoopbackRemoteAddress(remoteAddress: string | undefined): boolean {
  if (!remoteAddress) return false
  const normalized = remoteAddress.trim().toLowerCase()
  return normalized === "127.0.0.1" || normalized === "::1" || normalized === "::ffff:127.0.0.1"
}

class InvalidRequestPathError extends Error {
  readonly statusCode = 400
}

function canonicalizeRequestPath(urlPath: string): string {
  const rawPathname = urlPath.split("?")[0] ?? urlPath
  if (rawPathname.includes("\0")) {
    throw new InvalidRequestPathError("Request path contains NUL byte.")
  }
  let decoded: string
  try {
    decoded = decodeURIComponent(rawPathname)
  } catch {
    throw new InvalidRequestPathError("Malformed percent-encoding in request path.")
  }
  if (decoded.includes("\0")) {
    throw new InvalidRequestPathError("Decoded request path contains NUL byte.")
  }
  const normalized = posix.normalize(decoded.replace(/\\+/g, "/"))
  return normalized.length > 1 ? normalized.replace(/\/+$/, "") : normalized
}

function isLoopbackHost(
  hostHeader: string | undefined,
  boundHost: string,
  boundPort: number,
  requirePresent = false,
): boolean {
  if (!hostHeader) return !requirePresent
  const raw = hostHeader.trim().toLowerCase()
  const match = LOOPBACK_HOST_RE.exec(raw)
  if (match) {
    const portStr = match[2]
    if (portStr !== undefined) {
      const p = Number(portStr)
      if (!Number.isInteger(p) || p < 1 || p > 65535) return false
      if (boundPort > 0 && p !== boundPort) return false
    }
    return true
  }
  const boundLower = boundHost.toLowerCase()
  if (raw === boundLower || (boundPort > 0 && raw === `${boundLower}:${boundPort}`)) {
    return true
  }
  return false
}

function isSameOriginLoopbackRequest(
  req: IncomingMessage,
  boundHost: string,
  boundPort: number,
): boolean {
  if (!isLoopbackHost(req.headers.host, boundHost, boundPort, true)) {
    return false
  }
  const secFetchSite = String(req.headers["sec-fetch-site"] ?? "").toLowerCase()
  if (secFetchSite && secFetchSite !== "same-origin" && secFetchSite !== "none") {
    return false
  }
  const origin = req.headers.origin
  if (typeof origin === "string" && origin.trim()) {
    try {
      const parsed = new URL(origin)
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false
      if (parsed.username || parsed.password) return false
      if (!isLoopbackHost(parsed.host, boundHost, boundPort, true)) return false
      if (boundPort > 0 && parsed.port !== String(boundPort)) return false
      if (req.headers.host && parsed.host.toLowerCase() !== req.headers.host.trim().toLowerCase()) {
        return false
      }
    } catch {
      return false
    }
  }
  return true
}

function normalizeInspectorPath(rawPathname: string): string {
  let decoded = rawPathname
  try {
    decoded = decodeURIComponent(rawPathname)
  } catch {
    // Keep raw if malformed percent-encoding.
  }
  return decoded.replace(/\/{2,}/g, "/").toLowerCase()
}

class UnsupportedContentEncodingError extends Error {
  readonly statusCode = 415
}

const gunzipAsync = promisify(zlib.gunzip)
const inflateAsync = promisify(zlib.inflate)
const brotliDecompressAsync = promisify(zlib.brotliDecompress)
const rawZstdDecompress = (
  zlib as unknown as {
    zstdDecompress?: (
      buf: Buffer,
      opts: { maxOutputLength?: number },
      cb: (err: Error | null, res: Buffer) => void,
    ) => void
  }
).zstdDecompress
const zstdDecompressAsync =
  typeof rawZstdDecompress === "function" ? promisify(rawZstdDecompress) : undefined

async function decodeBodyWithLimit(
  rawBody: Buffer,
  encodingHeader: string | undefined,
  maxBytes: number,
): Promise<Buffer> {
  const enc = (encodingHeader ?? "").trim().toLowerCase()
  if (!enc || enc === "identity") return rawBody
  if (enc === "gzip") {
    return gunzipAsync(rawBody, { maxOutputLength: maxBytes })
  }
  if (enc === "deflate") {
    return inflateAsync(rawBody, { maxOutputLength: maxBytes })
  }
  if (enc === "br") {
    return brotliDecompressAsync(rawBody, { maxOutputLength: maxBytes })
  }
  if (enc === "zstd" && zstdDecompressAsync) {
    return zstdDecompressAsync(rawBody, { maxOutputLength: maxBytes })
  }
  throw new UnsupportedContentEncodingError(`Unsupported content-encoding: "${enc}".`)
}

async function decodeRequestBody(
  rawBody: Buffer,
  encodingHeader: string | undefined,
): Promise<Buffer> {
  return decodeBodyWithLimit(rawBody, encodingHeader, MAX_BODY_BYTES)
}

interface ParsedUpstreamBase {
  baseUrl: string
  origin: string | null
}

function parseUpstreamBase(rawUrl: string): ParsedUpstreamBase {
  const baseUrl = rawUrl.replace(/\/$/, "")
  try {
    return { baseUrl, origin: new URL(baseUrl).origin }
  } catch {
    return { baseUrl, origin: null }
  }
}

function resolveUpstreamTarget(
  urlPath: string,
  headers: IncomingMessage["headers"],
  options: {
    explicitUpstream?: ParsedUpstreamBase
    anthropicUpstream: ParsedUpstreamBase
    openaiUpstream: ParsedUpstreamBase
  },
): { baseUrl: string; baseOrigin: string | null; forwardPath: string } {
  if (urlPath.startsWith("/anthropic/")) {
    return {
      baseUrl: options.anthropicUpstream.baseUrl,
      baseOrigin: options.anthropicUpstream.origin,
      forwardPath: urlPath.slice("/anthropic".length),
    }
  }
  if (urlPath.startsWith("/openai/")) {
    return {
      baseUrl: options.openaiUpstream.baseUrl,
      baseOrigin: options.openaiUpstream.origin,
      forwardPath: urlPath.slice("/openai".length),
    }
  }
  if (options.explicitUpstream) {
    return {
      baseUrl: options.explicitUpstream.baseUrl,
      baseOrigin: options.explicitUpstream.origin,
      forwardPath: urlPath,
    }
  }
  const isAnthropic =
    urlPath.startsWith("/v1/messages") ||
    urlPath.startsWith("/api/") ||
    typeof headers["anthropic-version"] === "string" ||
    typeof headers["anthropic-beta"] === "string" ||
    typeof headers["x-api-key"] === "string"
  const picked = isAnthropic ? options.anthropicUpstream : options.openaiUpstream
  return {
    baseUrl: picked.baseUrl,
    baseOrigin: picked.origin,
    forwardPath: urlPath,
  }
}

async function readRequestBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.byteLength
    if (total > MAX_BODY_BYTES) {
      req.resume()
      throw new PayloadTooLargeError(`Request body exceeds ${MAX_BODY_BYTES} bytes.`)
    }
    chunks.push(buf)
  }
  return Buffer.concat(chunks)
}

function shouldRedactPath(pathname: string): boolean {
  const clean = canonicalizeRequestPath(pathname).toLowerCase()
  return (
    clean.endsWith("/messages") ||
    clean.endsWith("/messages/count_tokens") ||
    clean.endsWith("/messages/batches") ||
    clean.endsWith("/chat/completions") ||
    clean.endsWith("/completions") ||
    clean.endsWith("/responses") ||
    clean.endsWith("/responses/input_tokens") ||
    clean.endsWith("/responses/compact") ||
    clean.endsWith("/embeddings") ||
    clean.endsWith("/moderations")
  )
}

const APPROVAL_STRICTNESS: Record<ApprovalMode, number> = {
  automatic: 0,
  native: 1,
  browser: 2,
}

function parseScopedMcpPolicy(
  urlPath: string,
  base: Required<Omit<MaskeraMcpPolicy, "sessionOwner">>,
): Required<Omit<MaskeraMcpPolicy, "sessionOwner">> {
  const qIndex = urlPath.indexOf("?")
  if (qIndex < 0) return base
  const params = new URLSearchParams(urlPath.slice(qIndex + 1))

  const flagTrue = (name: string) => {
    const v = params.get(name)?.trim().toLowerCase()
    return v === "1" || v === "true" || v === "yes"
  }
  const flagFalse = (name: string) => {
    const v = params.get(name)?.trim().toLowerCase()
    return v === "0" || v === "false" || v === "no"
  }

  // Scoped URL parameters may only tighten policy, never weaken server defaults.
  const allowRawRestore =
    base.allowRawRestore && !flagTrue("no_raw_restore") && !flagFalse("allow_raw_restore")
  const readOnly = base.readOnly || flagTrue("read_only")

  let approvalMode = base.approvalMode
  const requestedMode = (params.get("approval_mode") ?? params.get("elicitation_mode") ?? "")
    .trim()
    .toLowerCase()
  if (requestedMode === "automatic" || requestedMode === "native" || requestedMode === "browser") {
    if (APPROVAL_STRICTNESS[requestedMode] >= APPROVAL_STRICTNESS[base.approvalMode]) {
      approvalMode = requestedMode
    }
  }

  return { allowRawRestore, readOnly, approvalMode }
}

type ScopedMcpPolicy = Required<Omit<MaskeraMcpPolicy, "sessionOwner">>

type McpSessionLookup =
  | { status: "active"; policy: ScopedMcpPolicy }
  | { status: "closed" }
  | { status: "unknown" }

class McpSessionStore {
  private readonly active = new Map<string, ScopedMcpPolicy>()
  private readonly closed = new Set<string>()
  private readonly maxActive: number
  private readonly maxClosed: number
  private readonly onDispose: (sessionId: string) => void

  constructor(
    onDispose: (sessionId: string) => void,
    options: { maxActive?: number; maxClosed?: number } = {},
  ) {
    this.onDispose = onDispose
    this.maxActive = options.maxActive ?? 200
    this.maxClosed = options.maxClosed ?? 500
  }

  open(policy: ScopedMcpPolicy): string {
    const id = `mcp_${randomUUID().slice(0, 16)}`
    if (this.active.size >= this.maxActive) {
      const oldest = this.active.keys().next().value
      if (oldest !== undefined) {
        this.close(oldest)
      }
    }
    this.closed.delete(id)
    this.active.set(id, policy)
    return id
  }

  lookup(id: string): McpSessionLookup {
    const policy = this.active.get(id)
    if (policy) return { status: "active", policy }
    if (this.closed.has(id)) return { status: "closed" }
    return { status: "unknown" }
  }

  close(id: string): void {
    this.active.delete(id)
    this.closed.add(id)
    this.onDispose(id)
    if (this.closed.size > this.maxClosed) {
      const first = this.closed.values().next().value
      if (first !== undefined) this.closed.delete(first)
    }
  }
}

/**
 * Starts a local, harness-agnostic LLM HTTP reverse proxy.
 *
 * Point `ANTHROPIC_BASE_URL`, `OPENAI_BASE_URL`, or any OpenAI/Anthropic SDK
 * at this proxy to automatically redact Swedish PII locally before prompts or
 * tool results leave the machine, and transparently restore placeholders in
 * both JSON and SSE streaming responses. Also serves Streamable HTTP MCP on
 * `/mcp` sharing the same warm ONNX model, session vault, and live inspector.
 */
export async function startMaskeraProxy(options: ProxyOptions = {}): Promise<RunningMaskeraProxy> {
  const host = options.host ?? "127.0.0.1"
  if (!options.allowNonLoopback && !isLoopbackBindHost(host)) {
    throw new Error(
      `Refusing to bind maskera-proxy to non-loopback host "${host}". Use 127.0.0.1, localhost, or ::1 (or set allowNonLoopback: true only behind external network isolation).`,
    )
  }
  const requestedPort = options.port ?? 8787
  const engine = options.engine ?? createMaskeraEngine({ defaultMode: options.defaultMode })
  const vault = options.vault ?? new SessionVault()
  const approvals = options.approvals ?? new ApprovalBroker()
  const inspector = new ProxyInspector()
  const unsubscribeApprovals = approvals.onChange((snapshot) => {
    inspector.publishApprovals(snapshot)
  })
  const restoreResponses = options.restoreResponses !== false
  const explicitUpstreamParsed = options.upstream ? parseUpstreamBase(options.upstream) : undefined
  const anthropicUpstreamParsed = parseUpstreamBase(
    options.anthropicUpstream ?? DEFAULT_ANTHROPIC_UPSTREAM,
  )
  const openaiUpstreamParsed = parseUpstreamBase(options.openaiUpstream ?? DEFAULT_OPENAI_UPSTREAM)
  const httpUpstreamAgent = new HttpAgent({
    keepAlive: true,
    maxSockets: 64,
    keepAliveMsecs: 30_000,
    scheduling: "lifo",
  })
  const httpsUpstreamAgent = new HttpsAgent({
    keepAlive: true,
    maxSockets: 64,
    keepAliveMsecs: 30_000,
    scheduling: "lifo",
  })
  const auditLogPath = options.auditLogPath
  const log = options.onLog ?? (() => {})
  const baseMcpPolicy: ScopedMcpPolicy = {
    allowRawRestore: options.allowRawRestore ?? true,
    readOnly: options.readOnly ?? false,
    approvalMode: options.approvalMode ?? "automatic",
  }
  const mcpSessionStore = new McpSessionStore((sessionId) => {
    const owner = `mcp:${sessionId}`
    vault.clearOwner(owner)
    approvals.clearOwner(owner)
    mcpServerInstance?.clearOwner(owner)
  })
  const rawConfiguredSecret = options.proxySecret ?? process.env.MASKERA_PROXY_SECRET?.trim()
  if (
    rawConfiguredSecret !== undefined &&
    rawConfiguredSecret !== "" &&
    !isValidProxySecret(rawConfiguredSecret)
  ) {
    throw new Error(
      "Invalid MASKERA_PROXY_SECRET / proxySecret: expected 32 to 128 hexadecimal characters.",
    )
  }
  const proxySecret = rawConfiguredSecret || generateProxySecret()
  const MAX_TRACKED_PROXY_SESSIONS = 200
  const messageTokensBySession = new Map<string, Set<string>>()
  const externalToolTokensBySession = new Map<string, Set<string>>()
  const unsubscribeVaultEvict = vault.onEvict((evictedSessionId, evictedOwner) => {
    if (evictedOwner === "proxy") {
      messageTokensBySession.delete(evictedSessionId)
      externalToolTokensBySession.delete(evictedSessionId)
    }
  })

  function setBoundedSessionTokenSet(
    store: Map<string, Set<string>>,
    key: string,
    set: Set<string>,
  ): void {
    if (store.has(key)) {
      store.delete(key)
    } else if (store.size >= MAX_TRACKED_PROXY_SESSIONS) {
      const oldest = store.keys().next().value
      if (oldest !== undefined) store.delete(oldest)
    }
    store.set(key, set)
  }

  let totalRequests = 0
  let totalRedactions = 0
  let totalCounts: Record<string, number> = {}
  let totalRestored = 0
  let totalUnmatched = 0
  let totalWarnings = 0
  let totalFallbacks = 0
  let boundPort = requestedPort
  let boundUrl = `http://${host}:${requestedPort}`
  let auditWriter: RotatingAuditLogWriter | null = null
  let mcpServerInstance: ReturnType<typeof createMaskeraMcpServer> | null = null
  let hydratedReceiptSeq: number | undefined
  let hydratedReceiptHash: string | undefined

  if (auditLogPath) {
    try {
      const hydrated = await hydrateAuditLogChain(auditLogPath)
      if (hydrated.lastReceiptSeq !== null && hydrated.lastReceiptHash !== null) {
        hydratedReceiptSeq = hydrated.lastReceiptSeq
        hydratedReceiptHash = hydrated.lastReceiptHash
      }
      if (hydrated.totals.requests > 0 || hydrated.skippedLines > 0) {
        totalRequests = hydrated.totals.requests
        totalRedactions = hydrated.totals.redactions
        totalCounts = { ...hydrated.totals.counts }
        totalRestored = hydrated.totals.restored
        totalUnmatched = hydrated.totals.unmatched
        totalWarnings = hydrated.totals.warnings
        totalFallbacks = hydrated.totals.fallbacks
        inspector.hydrate(hydrated.entries)
        log(
          `[maskera-proxy] hydrated ${hydrated.totals.requests} audit log entries from ${hydrated.filesRead} file(s) (${hydrated.skippedLines} skipped)`,
        )
      }
    } catch (err) {
      log(
        `[maskera-proxy] audit log read error: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
    auditWriter = new RotatingAuditLogWriter({
      filePath: auditLogPath,
      maxBytes: options.auditLogMaxBytes,
      maxFiles: options.auditLogMaxFiles,
      initialTip:
        hydratedReceiptSeq !== undefined && hydratedReceiptHash !== undefined
          ? { seq: hydratedReceiptSeq, hash: hydratedReceiptHash }
          : null,
      onError: (err) => {
        log(
          `[maskera-proxy] audit log write error: ${err instanceof Error ? err.message : String(err)}`,
        )
      },
    })
    await auditWriter.open()
  }

  const receiptLedger = new C413ReceiptLedger({
    initialSeq: hydratedReceiptSeq,
    initialPrevHash: hydratedReceiptHash,
  })

  function buildProofHeaders(req: IncomingMessage, route: string): Record<string, string> {
    const nonce = req.headers[PROXY_NONCE_HEADER]
    if (!isValidNonce(nonce)) return {}
    return {
      [PROXY_VERSION_HEADER]: SERVER_VERSION,
      [PROXY_PROOF_HEADER]: computeProxyProof(proxySecret, nonce, route),
    }
  }

  function getMcpServer() {
    if (!mcpServerInstance) {
      mcpServerInstance = createMaskeraMcpServer({
        engine,
        vault,
        allowedRoots: options.mcpRoots,
        defaultProfile: options.profile,
        defaultCustomTerms: options.customTerms,
        allowRawRestore: baseMcpPolicy.allowRawRestore,
        readOnly: baseMcpPolicy.readOnly,
        approvalMode: baseMcpPolicy.approvalMode,
        approvals,
        approvalBaseUrl: boundUrl,
        onToolCall: (event) => {
          if (event.sessionId === "doctor-http-probe") {
            vault.clear("doctor-http-probe")
            return
          }
          recordAuditAndInspector("local", {
            timestamp: new Date().toISOString(),
            method: "MCP",
            path: `/mcp/${event.tool}`,
            upstream: "local-mcp",
            sessionId: event.sessionId ?? "mcp",
            status: event.isError ? 400 : 200,
            streamed: false,
            durationMs: event.durationMs,
            redactions: event.redactions,
            counts: event.counts,
            redactedPreview: [],
          })
        },
      })
    }
    return mcpServerInstance
  }

  let cachedInspectorHtmlMode: string | null = null
  let cachedInspectorHtml = ""

  function getInspectorHtml(): string {
    const mode = engine.status().defaultMode
    if (cachedInspectorHtmlMode !== mode) {
      cachedInspectorHtml = renderInspectorHtml({
        url: boundUrl,
        mcpUrl: `${boundUrl}/mcp`,
        defaultMode: mode,
        restoreResponses,
        auditLogEnabled: Boolean(auditLogPath),
      })
      cachedInspectorHtmlMode = mode
    }
    return cachedInspectorHtml
  }

  function recordAuditAndInspector(
    disposition: "forwarded" | "local" | "blocked" | "transport-error",
    entry: Omit<InspectedRequest, "id">,
  ): void {
    totalRequests += 1
    totalRedactions += entry.redactions
    mergeCounts(totalCounts, entry.counts)
    if (entry.restore) {
      totalRestored += entry.restore.restored
      totalUnmatched += entry.restore.unmatched
    }
    if (entry.warnings && entry.warnings.length > 0) {
      totalWarnings += entry.warnings.length
    }
    if (entry.modeUsed === "rules-fallback") {
      totalFallbacks += 1
    }
    inspector.record(entry)
    // A provider error still proves the request left the proxy. A local rejection does not.
    const issueReceipt =
      disposition === "forwarded" || (disposition === "local" && entry.status < 400)
    const receipt = issueReceipt
      ? receiptLedger.issue({
          sessionId: entry.sessionId || "proxy",
          redactedText: entry.redactedPreview.join("\n"),
          upstreamHost: entry.upstream,
          totalRedactions: entry.redactions,
          countsByLabel: entry.counts,
        })
      : undefined
    if (auditWriter) {
      // Strictly metadata, counts, and zero-PII signed receipt on disk (never raw text).
      const auditLine = JSON.stringify({
        timestamp: entry.timestamp,
        method: entry.method,
        path: entry.path,
        upstream: entry.upstream,
        status: entry.status,
        streamed: entry.streamed,
        durationMs: entry.durationMs,
        ...(entry.maskingMs !== undefined ? { maskingMs: entry.maskingMs } : {}),
        ...(entry.modeUsed ? { modeUsed: entry.modeUsed } : {}),
        redactions: entry.redactions,
        counts: entry.counts,
        ...(entry.restore ? { restore: entry.restore } : {}),
        ...(entry.warnings && entry.warnings.length > 0 ? { warnings: entry.warnings } : {}),
        c413Receipt: receipt,
      })
      auditWriter.writeLine(auditLine)
    }
  }

  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const startedAt = Date.now()
    const method = req.method ?? "GET"
    const urlPath = req.url ?? "/"
    const pathname = urlPath.split("?")[0] ?? urlPath
    const normalizedPath = normalizeInspectorPath(pathname)

    const isInspectorRoute =
      normalizedPath === "/_maskera" ||
      normalizedPath.startsWith("/_maskera/") ||
      normalizedPath.includes("/_maskera/") ||
      normalizedPath.endsWith("/_maskera")
    if (isInspectorRoute || pathname === "/healthz") {
      if (
        !isLoopbackRemoteAddress(req.socket.remoteAddress) ||
        !isLoopbackHost(req.headers.host, host, boundPort, true)
      ) {
        res.writeHead(403, {
          ...INSPECTOR_SECURITY_HEADERS,
          "content-type": "application/json; charset=utf-8",
        })
        res.end(JSON.stringify({ error: "Forbidden host header for local inspector route." }))
        return
      }
    }

    if (isInspectorRoute) {
      if (method === "GET" && (pathname === "/_maskera" || pathname === "/_maskera/")) {
        res.writeHead(200, {
          ...INSPECTOR_SECURITY_HEADERS,
          "content-type": "text/html; charset=utf-8",
        })
        res.end(getInspectorHtml())
        return
      }

      if (method === "GET" && pathname === "/_maskera/events") {
        if (!isSameOriginLoopbackRequest(req, host, boundPort)) {
          res.writeHead(403, {
            ...INSPECTOR_SECURITY_HEADERS,
            "content-type": "application/json; charset=utf-8",
          })
          res.end(JSON.stringify({ error: "Cross-origin inspector event stream is forbidden." }))
          return
        }
        inspector.subscribe(res, INSPECTOR_SECURITY_HEADERS)
        return
      }

      if (method === "GET" && pathname === "/_maskera/receipts") {
        if (!isSameOriginLoopbackRequest(req, host, boundPort)) {
          res.writeHead(403, {
            ...INSPECTOR_SECURITY_HEADERS,
            "content-type": "application/json; charset=utf-8",
          })
          res.end(JSON.stringify({ error: "Cross-origin inspector receipts read is forbidden." }))
          return
        }
        const query = urlPath.includes("?") ? new URLSearchParams(urlPath.split("?")[1]) : null
        if (query?.get("format") === "csv") {
          const csvBuf = receiptLedger.toCsvBuffer()
          res.writeHead(200, {
            ...INSPECTOR_SECURITY_HEADERS,
            "content-type": "text/csv; charset=utf-8",
            "content-disposition": 'attachment; filename="maskera-c413-receipts.csv"',
            "content-length": String(csvBuf.byteLength),
          })
          res.end(csvBuf)
          return
        }
        const jsonBuf = receiptLedger.toJsonBuffer()
        res.writeHead(200, {
          ...INSPECTOR_SECURITY_HEADERS,
          "content-type": "application/json; charset=utf-8",
          "content-length": String(jsonBuf.byteLength),
        })
        res.end(jsonBuf)
        return
      }

      if (method === "GET" && pathname === "/_maskera/approvals") {
        if (!isSameOriginLoopbackRequest(req, host, boundPort)) {
          res.writeHead(403, {
            ...INSPECTOR_SECURITY_HEADERS,
            "content-type": "application/json; charset=utf-8",
          })
          res.end(JSON.stringify({ error: "Cross-origin inspector approvals read is forbidden." }))
          return
        }
        res.writeHead(200, {
          ...INSPECTOR_SECURITY_HEADERS,
          "content-type": "application/json; charset=utf-8",
        })
        res.end(JSON.stringify({ approvals: approvals.list() }))
        return
      }

      if (method === "POST" && pathname.startsWith("/_maskera/approvals/")) {
        const approvalMatch = /^\/_maskera\/approvals\/([^/]+)\/(approve|decline)$/.exec(pathname)
        if (approvalMatch) {
          if (
            req.headers["x-maskera-action"] !== "decide" ||
            !isSameOriginLoopbackRequest(req, host, boundPort)
          ) {
            res.writeHead(403, {
              ...INSPECTOR_SECURITY_HEADERS,
              "content-type": "application/json; charset=utf-8",
            })
            res.end(
              JSON.stringify({ error: "Pass x-maskera-action: decide from same-origin loopback." }),
            )
            return
          }
          let approvalId: string
          try {
            approvalId = decodeURIComponent(approvalMatch[1] ?? "")
          } catch {
            res.writeHead(400, {
              ...INSPECTOR_SECURITY_HEADERS,
              "content-type": "application/json; charset=utf-8",
            })
            res.end(JSON.stringify({ error: "Malformed approval id." }))
            return
          }
          const decision = approvalMatch[2] === "approve" ? "approve" : "decline"
          const updated = approvals.decide(approvalId, decision)
          if (!updated) {
            res.writeHead(404, {
              ...INSPECTOR_SECURITY_HEADERS,
              "content-type": "application/json; charset=utf-8",
            })
            res.end(JSON.stringify({ error: "Unknown approval id." }))
            return
          }
          res.writeHead(200, {
            ...INSPECTOR_SECURITY_HEADERS,
            "content-type": "application/json; charset=utf-8",
          })
          res.end(JSON.stringify({ approval: updated }))
          return
        }
      }

      if (method === "GET" && pathname === "/_maskera/vault") {
        if (
          req.headers["x-maskera-reveal"] !== "1" ||
          !isSameOriginLoopbackRequest(req, host, boundPort)
        ) {
          res.writeHead(403, {
            ...INSPECTOR_SECURITY_HEADERS,
            "content-type": "application/json; charset=utf-8",
          })
          res.end(JSON.stringify({ error: "Pass x-maskera-reveal: 1 to read local vault values." }))
          return
        }
        res.writeHead(200, {
          ...INSPECTOR_SECURITY_HEADERS,
          "content-type": "application/json; charset=utf-8",
        })
        res.end(JSON.stringify({ entries: vault.entries() }))
        return
      }

      if (method === "POST" && pathname === "/_maskera/clear") {
        if (
          req.headers["x-maskera-action"] !== "clear" ||
          !isSameOriginLoopbackRequest(req, host, boundPort)
        ) {
          res.writeHead(403, {
            ...INSPECTOR_SECURITY_HEADERS,
            "content-type": "application/json; charset=utf-8",
          })
          res.end(
            JSON.stringify({ error: "Pass x-maskera-action: clear from same-origin loopback." }),
          )
          return
        }
        vault.clearAll()
        approvals.clearAll()
        mcpServerInstance?.clearAllOwners()
        engine.clearCache()
        inspector.clear()
        messageTokensBySession.clear()
        externalToolTokensBySession.clear()
        totalRequests = 0
        totalRedactions = 0
        totalCounts = {}
        totalRestored = 0
        totalUnmatched = 0
        totalWarnings = 0
        totalFallbacks = 0
        res.writeHead(200, {
          ...INSPECTOR_SECURITY_HEADERS,
          "content-type": "application/json; charset=utf-8",
        })
        res.end(JSON.stringify({ cleared: true }))
        return
      }

      if (method === "POST" && pathname === "/_maskera/self-test") {
        if (
          req.headers["x-maskera-action"] !== "self-test" ||
          !isSameOriginLoopbackRequest(req, host, boundPort)
        ) {
          res.writeHead(403, {
            ...INSPECTOR_SECURITY_HEADERS,
            "content-type": "application/json; charset=utf-8",
          })
          res.end(
            JSON.stringify({
              error: "Pass x-maskera-action: self-test from same-origin loopback.",
            }),
          )
          return
        }
        const report = await runDoctor({
          engine,
          roots: options.mcpRoots ?? [process.cwd()],
          mode: engine.status().defaultMode,
          profile: options.profile,
          customTerms: options.customTerms,
          proxyUrl: boundUrl,
          mcpUrl: `${boundUrl}/mcp`,
        })
        res.writeHead(report.ok ? 200 : 500, {
          ...INSPECTOR_SECURITY_HEADERS,
          "content-type": "application/json; charset=utf-8",
        })
        res.end(JSON.stringify(report, null, 2))
        return
      }

      if (method === "POST" && pathname === "/_maskera/guard") {
        if (
          req.headers["x-maskera-action"] !== "guard" ||
          !isSameOriginLoopbackRequest(req, host, boundPort)
        ) {
          res.writeHead(403, {
            ...INSPECTOR_SECURITY_HEADERS,
            "content-type": "application/json; charset=utf-8",
          })
          res.end(
            JSON.stringify({ error: "Pass x-maskera-action: guard from same-origin loopback." }),
          )
          return
        }
        const guardBodyBuf = await readRequestBody(req)
        let parsedGuard: unknown
        try {
          parsedGuard = JSON.parse(guardBodyBuf.toString("utf8"))
        } catch {
          res.writeHead(400, {
            ...INSPECTOR_SECURITY_HEADERS,
            "content-type": "application/json; charset=utf-8",
          })
          res.end(JSON.stringify({ error: "Invalid JSON body for /_maskera/guard." }))
          return
        }
        if (!isPlainObject(parsedGuard) || typeof parsedGuard.raw !== "string") {
          res.writeHead(400, {
            ...INSPECTOR_SECURITY_HEADERS,
            "content-type": "application/json; charset=utf-8",
          })
          res.end(JSON.stringify({ error: 'Expected JSON object with string field "raw".' }))
          return
        }
        const guardMode: MaskMode | undefined =
          parsedGuard.mode === "rules" || parsedGuard.mode === "auto" ? parsedGuard.mode : undefined
        const guardProfile: RedactionProfile | undefined =
          parsedGuard.profile === "clinical" || parsedGuard.profile === "general"
            ? parsedGuard.profile
            : options.profile
        const guardTerms = Array.isArray(parsedGuard.customTerms)
          ? parsedGuard.customTerms.filter((t): t is string => typeof t === "string")
          : options.customTerms
        const includeRedacted =
          parsedGuard.includeRedacted === true || parsedGuard.preserveJsonStructure === true
        let guardRes: Awaited<ReturnType<typeof runGuard>>
        try {
          guardRes = await runGuard(parsedGuard.raw, engine, {
            mode: guardMode,
            profile: guardProfile,
            customTerms: guardTerms,
            preserveJsonStructure: parsedGuard.preserveJsonStructure === true,
            includeRedacted,
          })
        } catch (err) {
          res.writeHead(502, {
            ...INSPECTOR_SECURITY_HEADERS,
            ...buildProofHeaders(req, "/_maskera/guard"),
            "content-type": "application/json; charset=utf-8",
          })
          res.end(
            JSON.stringify({
              error: {
                message: err instanceof Error ? err.message : String(err),
              },
            }),
          )
          return
        }
        res.writeHead(200, {
          ...INSPECTOR_SECURITY_HEADERS,
          ...buildProofHeaders(req, "/_maskera/guard"),
          "content-type": "application/json; charset=utf-8",
        })
        res.end(
          JSON.stringify({
            blocked: guardRes.blocked,
            totalRedactions: guardRes.totalRedactions,
            counts: guardRes.counts,
            modeUsed: guardRes.modeUsed,
            ...(includeRedacted ? { redacted: guardRes.redacted } : {}),
          }),
        )
        return
      }
    }

    if (method === "GET" && (pathname === "/healthz" || pathname === "/_maskera/status")) {
      const payload = {
        status: "ok",
        inspector_url: `${boundUrl}/_maskera`,
        mcp_url: `${boundUrl}/mcp`,
        engine: engine.status(),
        requests_proxied: totalRequests,
        total_redactions: totalRedactions,
        counts: { ...totalCounts },
        restore: { restored: totalRestored, unmatched: totalUnmatched },
        warnings_count: totalWarnings,
        fallbacks_count: totalFallbacks,
        receipts_count: receiptLedger.size,
        audit_log_enabled: Boolean(auditLogPath),
        pending_approvals: approvals.pendingCount(),
        sessions: vault.list(),
      }
      res.writeHead(200, {
        ...INSPECTOR_SECURITY_HEADERS,
        ...buildProofHeaders(req, "/_maskera/status"),
        "content-type": "application/json; charset=utf-8",
      })
      res.end(JSON.stringify(payload, null, 2))
      return
    }

    if (isInspectorRoute) {
      res.writeHead(404, {
        ...INSPECTOR_SECURITY_HEADERS,
        "content-type": "application/json; charset=utf-8",
      })
      res.end(JSON.stringify({ error: "Unknown inspector route." }))
      return
    }

    if ((method === "GET" || method === "HEAD") && BROWSER_PROBE_PATHS.has(normalizedPath)) {
      res.writeHead(204, INSPECTOR_SECURITY_HEADERS)
      res.end()
      return
    }

    // Streamable HTTP MCP endpoint sharing the warm ONNX engine and live
    // inspector while strictly isolating each MCP session's vault & approvals.
    if (normalizedPath === "/mcp" || normalizedPath === "/mcp/") {
      if (
        !isLoopbackRemoteAddress(req.socket.remoteAddress) ||
        !isLoopbackHost(req.headers.host, host, boundPort, true)
      ) {
        res.writeHead(403, {
          ...INSPECTOR_SECURITY_HEADERS,
          "content-type": "application/json; charset=utf-8",
        })
        res.end(JSON.stringify({ error: "Forbidden host header for local MCP endpoint." }))
        return
      }
      if (req.headers.origin && !isSameOriginLoopbackRequest(req, host, boundPort)) {
        res.writeHead(403, {
          ...INSPECTOR_SECURITY_HEADERS,
          "content-type": "application/json; charset=utf-8",
        })
        res.end(
          JSON.stringify({ error: "Cross-origin requests to local MCP endpoint are forbidden." }),
        )
        return
      }

      const incomingSessionId =
        typeof req.headers["mcp-session-id"] === "string"
          ? req.headers["mcp-session-id"].trim()
          : ""

      if (method === "DELETE") {
        if (incomingSessionId) {
          mcpSessionStore.close(incomingSessionId)
        }
        res.writeHead(204, INSPECTOR_SECURITY_HEADERS)
        res.end()
        return
      }

      if (method === "GET") {
        res.writeHead(405, {
          ...INSPECTOR_SECURITY_HEADERS,
          allow: "POST, DELETE",
          "content-type": "application/json; charset=utf-8",
        })
        res.end(
          JSON.stringify({
            error: "Streamable HTTP MCP expects JSON-RPC POST requests on /mcp.",
          }),
        )
        return
      }

      if (method !== "POST") {
        res.writeHead(405, {
          ...INSPECTOR_SECURITY_HEADERS,
          allow: "POST, DELETE",
          "content-type": "application/json; charset=utf-8",
        })
        res.end(JSON.stringify({ error: `Unsupported HTTP method ${method} for /mcp.` }))
        return
      }

      const incomingSessionState = incomingSessionId
        ? mcpSessionStore.lookup(incomingSessionId)
        : null
      if (incomingSessionState?.status === "closed") {
        res.writeHead(404, {
          ...INSPECTOR_SECURITY_HEADERS,
          "content-type": "application/json; charset=utf-8",
        })
        res.end(JSON.stringify({ error: "MCP session has been closed." }))
        return
      }

      const mcpBody = await readRequestBody(req)
      let parsedMcp: unknown
      try {
        parsedMcp = JSON.parse(mcpBody.toString("utf8"))
      } catch {
        res.writeHead(400, {
          ...INSPECTOR_SECURITY_HEADERS,
          "content-type": "application/json; charset=utf-8",
        })
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: null,
            error: { code: -32700, message: "Parse error" },
          }),
        )
        return
      }

      const messages = Array.isArray(parsedMcp) ? parsedMcp : [parsedMcp]
      const isInit = messages.some((m) => isPlainObject(m) && m.method === "initialize")
      if (!isInit && incomingSessionState?.status === "unknown") {
        res.writeHead(404, {
          ...INSPECTOR_SECURITY_HEADERS,
          "content-type": "application/json; charset=utf-8",
        })
        res.end(JSON.stringify({ error: "Unknown MCP session." }))
        return
      }

      const sessionBasePolicy =
        incomingSessionState?.status === "active" ? incomingSessionState.policy : baseMcpPolicy
      const effectivePolicy = parseScopedMcpPolicy(urlPath, sessionBasePolicy)
      const mcpServer = getMcpServer()

      const responseSessionId = isInit ? mcpSessionStore.open(effectivePolicy) : incomingSessionId

      const sessionOwner = responseSessionId ? `mcp:${responseSessionId}` : "mcp:stateless"
      const scopedPolicy: MaskeraMcpPolicy = { ...effectivePolicy, sessionOwner }

      const responses = []
      for (const msg of messages) {
        const reply = await mcpServer.handleMessage(msg, scopedPolicy)
        if (reply !== null) responses.push(reply)
      }

      const mcpHeaders: Record<string, string> = {
        ...INSPECTOR_SECURITY_HEADERS,
      }
      if (responseSessionId) mcpHeaders["mcp-session-id"] = responseSessionId

      if (responses.length === 0) {
        res.writeHead(202, mcpHeaders)
        res.end()
        return
      }

      mcpHeaders["content-type"] = "application/json; charset=utf-8"
      res.writeHead(200, mcpHeaders)
      res.end(JSON.stringify(Array.isArray(parsedMcp) ? responses : responses[0]))
      return
    }

    if (String(req.headers.upgrade ?? "").toLowerCase() === "websocket") {
      res.writeHead(426, {
        "content-type": "application/json; charset=utf-8",
        connection: "close",
      })
      res.end(
        JSON.stringify({
          error: {
            message: "WebSocket transport is not supported by maskera-proxy; retry over HTTP SSE.",
          },
        }),
      )
      return
    }

    const { baseUrl, baseOrigin, forwardPath } = resolveUpstreamTarget(urlPath, req.headers, {
      explicitUpstream: explicitUpstreamParsed,
      anthropicUpstream: anthropicUpstreamParsed,
      openaiUpstream: openaiUpstreamParsed,
    })
    if (!forwardPath.startsWith("/") || forwardPath.startsWith("//")) {
      res.writeHead(400, { "content-type": "application/json; charset=utf-8" })
      res.end(JSON.stringify({ error: { message: "Invalid request path." } }))
      return
    }
    let needsRedaction: boolean
    try {
      needsRedaction = shouldRedactPath(forwardPath)
    } catch (err) {
      if (err instanceof InvalidRequestPathError) {
        res.writeHead(400, { "content-type": "application/json; charset=utf-8" })
        res.end(JSON.stringify({ error: { message: err.message } }))
        return
      }
      throw err
    }
    const upstreamUrl = `${baseUrl}${forwardPath}`
    let parsedUpstreamUrl: URL
    try {
      parsedUpstreamUrl = new URL(upstreamUrl)
      if (baseOrigin === null || parsedUpstreamUrl.origin !== baseOrigin) {
        res.writeHead(400, { "content-type": "application/json; charset=utf-8" })
        res.end(JSON.stringify({ error: { message: "Upstream origin mismatch." } }))
        return
      }
      if (parsedUpstreamUrl.protocol !== "http:" && parsedUpstreamUrl.protocol !== "https:") {
        res.writeHead(400, { "content-type": "application/json; charset=utf-8" })
        res.end(JSON.stringify({ error: { message: "Unsupported upstream protocol." } }))
        return
      }
    } catch {
      res.writeHead(400, { "content-type": "application/json; charset=utf-8" })
      res.end(JSON.stringify({ error: { message: "Invalid upstream URL." } }))
      return
    }

    const rawBody = method === "GET" || method === "HEAD" ? undefined : await readRequestBody(req)

    let sessionId: string
    const proxyVaultOwner = "proxy"

    const stats: RedactStats = { redactions: 0, counts: {} }
    const redactedPreview: string[] = []
    const requestWarningsList: string[] = []
    let maskingMs: number | undefined
    let modeUsed: ProtectionMode | undefined
    let outgoingBody: Buffer | undefined = rawBody
    let rewroteRequestBody = false
    const contentType = String(req.headers["content-type"] ?? "")
      .trim()
      .toLowerCase()
    const contentEncoding =
      typeof req.headers["content-encoding"] === "string"
        ? req.headers["content-encoding"]
        : undefined
    const mayBeJson =
      contentType === "" || contentType.includes("json") || contentType.startsWith("text/plain")

    if (rawBody?.length && !needsRedaction) {
      recordAuditAndInspector("blocked", {
        timestamp: new Date().toISOString(),
        method,
        path: "/blocked",
        upstream: baseUrl,
        sessionId: "proxy",
        redactedPreview,
        status: 415,
        streamed: false,
        durationMs: Date.now() - startedAt,
        redactions: 0,
        counts: {},
        warnings: ["Uninspected request body. Forwarding disabled."],
      })
      res.writeHead(415, { "content-type": "application/json; charset=utf-8" })
      res.end(
        JSON.stringify({ error: { message: "Uninspected request body. Forwarding disabled." } }),
      )
      return
    }
    if (rawBody && rawBody.byteLength > 0 && needsRedaction) {
      if (!mayBeJson) {
        res.writeHead(415, { "content-type": "application/json; charset=utf-8" })
        res.end(
          JSON.stringify({
            error: {
              message: `Refusing to forward unredacted content-type "${contentType}" on LLM redaction endpoint.`,
            },
          }),
        )
        return
      }
      let decodedBody: Buffer
      try {
        decodedBody = await decodeRequestBody(rawBody, contentEncoding)
      } catch (err) {
        if (err instanceof UnsupportedContentEncodingError) {
          res.writeHead(415, { "content-type": "application/json; charset=utf-8" })
          res.end(JSON.stringify({ error: { message: err.message } }))
          return
        }
        res.writeHead(400, { "content-type": "application/json; charset=utf-8" })
        res.end(JSON.stringify({ error: { message: "Invalid compressed request body." } }))
        return
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(decodedBody.toString("utf8"))
      } catch {
        res.writeHead(400, { "content-type": "application/json; charset=utf-8" })
        res.end(JSON.stringify({ error: { message: "Invalid JSON request body." } }))
        return
      }
      if (!isPlainObject(parsed)) {
        res.writeHead(400, { "content-type": "application/json; charset=utf-8" })
        res.end(JSON.stringify({ error: { message: "Expected JSON object request body." } }))
        return
      }
      sessionId = deriveProxySessionId(req.headers, parsed)
      let externalTokensForSession = externalToolTokensBySession.get(sessionId)
      const incomingToolTokens = new Set<string>()
      collectExternalToolResultPlaceholders(parsed, incomingToolTokens)
      if (incomingToolTokens.size > 0) {
        if (!externalTokensForSession) {
          externalTokensForSession = new Set<string>()
          setBoundedSessionTokenSet(
            externalToolTokensBySession,
            sessionId,
            externalTokensForSession,
          )
        }
        for (const tok of incomingToolTokens) externalTokensForSession.add(tok)
      }
      let messageTokensForSession = messageTokensBySession.get(sessionId)
      let redactedObj: Record<string, unknown>
      let bodyMutated = false
      const maskStartedAt = Date.now()
      let sawHybrid = false
      let sawRules = false
      const fallbackReasons = new Set<string>()
      const recordEngineMode = (used: "hybrid" | "rules", fallbackReason?: string) => {
        if (fallbackReason) {
          fallbackReasons.add(fallbackReason)
        } else if (used === "hybrid") {
          sawHybrid = true
        } else {
          sawRules = true
        }
      }
      const resolveModeUsed = (): ProtectionMode | undefined => {
        if (fallbackReasons.size > 0) return "rules-fallback"
        if (sawHybrid) return "hybrid"
        if (sawRules) return "rules"
        return engine.status().defaultMode === "rules" ? "rules" : undefined
      }
      try {
        const messagePreviews: string[] = []
        const fallbackPreviews: string[] = []
        const fastDetect = getFastDetectSpans(engine)
        // Every text in this request belongs to one caller, so a long request keeps the model
        // batches it gets when it is alone.
        const caller = {}
        const prewarmCache = new Map<string, Awaited<ReturnType<NonNullable<typeof fastDetect>>>>()
        const redactChunk = async (
          chunk: string,
          forceRules: boolean,
          previewable: boolean,
        ): Promise<string> => {
          if (!chunk.trim()) return chunk
          let applied: ReturnType<SessionVault["applySpans"]>
          if (fastDetect) {
            const cached = !forceRules ? prewarmCache.get(chunk) : undefined
            const {
              spans,
              modeUsed: chunkMode,
              fallbackReason,
            } = cached ??
            (await fastDetect(chunk, {
              mode: forceRules ? "rules" : undefined,
              profile: options.profile,
              customTerms: options.customTerms,
              caller,
            }))
            recordEngineMode(chunkMode, fallbackReason)
            applied = vault.applySpans(chunk, spans, sessionId, proxyVaultOwner)
          } else {
            const {
              result,
              modeUsed: chunkMode,
              fallbackReason,
            } = await engine.redact(chunk, {
              mode: forceRules ? "rules" : undefined,
              profile: options.profile,
              customTerms: options.customTerms,
              caller,
            })
            recordEngineMode(chunkMode, fallbackReason)
            applied = vault.apply(chunk, result, sessionId, proxyVaultOwner)
          }
          stats.redactions += applied.totalRedactions
          mergeCounts(stats.counts, applied.counts)
          if (previewable && applied.totalRedactions > 0) {
            if (!messageTokensForSession) {
              messageTokensForSession = new Set<string>()
              setBoundedSessionTokenSet(messageTokensBySession, sessionId, messageTokensForSession)
            }
            for (const tok of Object.keys(applied.map)) {
              messageTokensForSession.add(tok)
            }
          }
          const snippet =
            applied.redacted.length > 1200
              ? `${applied.redacted.slice(0, 1200)}...`
              : applied.redacted
          if (previewable) {
            if (messagePreviews.length < 6) messagePreviews.push(snippet)
          } else if (applied.totalRedactions > 0 && fallbackPreviews.length < 4) {
            fallbackPreviews.push(snippet)
          }
          return applied.redacted
        }
        // Pre-warm spanCache for multi-message hybrid requests concurrently so
        // maskera's microtask batch coalescer runs ONNX in 1-2 batched passes
        // before redactLlmRequestBody assigns vault tokens in exact deterministic order.
        // Skip system/developer messages (routed to redactSystemText + prewarmSystemNer)
        // and tool catalog JSON (routed to rules-only) to avoid wasted ONNX runs.
        if (
          fastDetect &&
          engine.status().defaultMode !== "rules" &&
          parsed &&
          typeof parsed === "object"
        ) {
          const prewarm: string[] = []
          const seenPrewarm = new Set<string>()
          const pushCandidate = (chunk: string) => {
            if (chunk.length <= 16_384 && chunk.trim() && !seenPrewarm.has(chunk)) {
              seenPrewarm.add(chunk)
              prewarm.push(chunk)
            }
          }
          const collectClassifiedSpans = (
            rawText: string,
            classifier: (t: string) => SystemClassifyEntry,
          ) => {
            if (!rawText.trim()) return
            const plan = classifier(rawText)
            if (plan.allRules) return
            for (let i = 0; i < plan.spans.length; i++) {
              const sp = plan.spans[i] as SystemClassifySpan
              if (sp.kind === 2 && sp.end - sp.start <= 16_384) {
                pushCandidate(rawText.slice(sp.start, sp.end))
              }
            }
          }
          const collectSystemSpans = (sysText: string) =>
            collectClassifiedSpans(sysText, classifySystemText)
          const collectToolResultSpans = (toolText: string) =>
            collectClassifiedSpans(toolText, classifyToolResultText)
          const collectText = (
            v: unknown,
            mode: "message" | "system" | "tool_result" = "message",
          ) => {
            if (typeof v === "string") {
              if (!v.trim()) return
              if (mode === "system") {
                collectSystemSpans(v)
                return
              }
              if (v.includes(SYSTEM_REMINDER_OPEN) && v.includes(SYSTEM_REMINDER_CLOSE)) {
                for (const seg of splitSystemReminderSegments(v)) {
                  if (!seg.text.trim()) continue
                  if (seg.isReminder) collectSystemSpans(seg.text)
                  else if (mode === "tool_result") {
                    if (!isToolCatalogJson(seg.text)) collectToolResultSpans(seg.text)
                  } else if (!isToolCatalogJson(seg.text)) {
                    pushCandidate(seg.text)
                  }
                }
                return
              }
              if (isToolCatalogJson(v)) return
              if (mode === "tool_result") {
                collectToolResultSpans(v)
              } else {
                pushCandidate(v)
              }
            } else if (Array.isArray(v)) {
              for (const item of v) {
                if (item && typeof item === "object") {
                  const rec = item as Record<string, unknown>
                  const itemMode: "message" | "system" | "tool_result" =
                    mode === "system" || rec.role === "system" || rec.role === "developer"
                      ? "system"
                      : mode === "tool_result" ||
                          rec.role === "tool" ||
                          rec.type === "tool_result" ||
                          rec.type === "function_call_output"
                        ? "tool_result"
                        : "message"
                  if (typeof rec.text === "string") collectText(rec.text, itemMode)
                  if (typeof rec.content === "string" || Array.isArray(rec.content)) {
                    collectText(rec.content, itemMode)
                  }
                  if (typeof rec.output === "string" || Array.isArray(rec.output)) {
                    collectText(rec.output, itemMode)
                  }
                  if (Array.isArray(rec.parts)) collectText(rec.parts, itemMode)
                }
              }
            }
          }
          const bodyRec = parsed as Record<string, unknown>
          if (typeof bodyRec.system === "string" || Array.isArray(bodyRec.system)) {
            collectText(bodyRec.system, "system")
          }
          if (typeof bodyRec.instructions === "string") {
            collectSystemSpans(bodyRec.instructions)
          }
          if (Array.isArray(bodyRec.messages)) collectText(bodyRec.messages)
          else if (Array.isArray(bodyRec.input)) collectText(bodyRec.input)
          else if (Array.isArray(bodyRec.contents)) collectText(bodyRec.contents)
          if (prewarm.length >= 2) {
            await Promise.all(
              prewarm.map(async (chunk) => {
                try {
                  const res = await fastDetect(chunk, {
                    profile: options.profile,
                    customTerms: options.customTerms,
                    caller,
                  })
                  prewarmCache.set(chunk, res)
                } catch {
                  // Leave uncached so redactChunk fails closed deterministically.
                }
              }),
            )
          }
        }
        const isRulesOnlyMode = engine.status().defaultMode === "rules"
        const prewarmSystemNer =
          fastDetect && !isRulesOnlyMode
            ? async (chunks: readonly string[]) => {
                await Promise.all(
                  chunks.map(async (chunk) => {
                    if (prewarmCache.has(chunk)) return
                    try {
                      const res = await fastDetect(chunk, {
                        profile: options.profile,
                        customTerms: options.customTerms,
                        caller,
                      })
                      prewarmCache.set(chunk, res)
                    } catch {
                      // Leave uncached so redactChunk fails closed deterministically.
                    }
                  }),
                )
              }
            : undefined
        redactedObj = await redactLlmRequestBody(
          parsed,
          async (text, kind) => {
            if (!text.trim()) return text
            if (kind === "tool_description") {
              return redactChunk(text, true, false)
            }
            // Long coding-agent system prompts often mix English boilerplate
            // sections with user-supplied Swedish sections (e.g. AGENTS.md).
            // Evaluate per paragraph/line in hybrid mode so English boilerplate
            // runs fast rules + customTerms without Swedish NER false positives
            // while Swedish paragraphs keep full hybrid NER protection. In
            // rules-only mode, skip paragraph language classification entirely.
            if (kind === "system" || kind === "reasoning") {
              if (isRulesOnlyMode) return redactChunk(text, true, false)
              return redactSystemText(text, redactChunk, prewarmSystemNer)
            }
            if (kind === "tool_result") {
              if (isRulesOnlyMode) return redactChunk(text, true, false)
              return redactToolResultText(text, redactChunk, prewarmSystemNer)
            }
            if (kind === "tool_input") {
              if (isRulesOnlyMode || isEnglishTechnicalToolInput(text)) {
                return redactChunk(text, true, false)
              }
              return redactMessageText(text, redactChunk, prewarmSystemNer, false)
            }
            return redactMessageText(text, redactChunk, prewarmSystemNer, isRulesOnlyMode)
          },
          {
            mutate: true,
            onMutate: () => {
              bodyMutated = true
            },
          },
        )
        redactedPreview.push(...(messagePreviews.length > 0 ? messagePreviews : fallbackPreviews))
        maskingMs = Date.now() - maskStartedAt
        modeUsed = resolveModeUsed()
        if (fallbackReasons.size > 0) {
          for (const reason of fallbackReasons) {
            requestWarningsList.push(`AI-modellen föll tillbaka till regler: ${reason}`)
          }
        }
      } catch (err) {
        maskingMs = Date.now() - maskStartedAt
        modeUsed = resolveModeUsed()
        const blocked = err instanceof UnverifiedAttachmentError
        if (blocked) requestWarningsList.push(err.message)
        recordAuditAndInspector("blocked", {
          timestamp: new Date().toISOString(),
          method,
          path: "/blocked",
          upstream: baseUrl,
          sessionId: "proxy",
          status: blocked ? 415 : 502,
          streamed: false,
          durationMs: Date.now() - startedAt,
          maskingMs,
          modeUsed,
          redactions: stats.redactions,
          counts: stats.counts,
          redactedPreview,
          ...(requestWarningsList.length > 0 ? { warnings: requestWarningsList } : {}),
        })
        if (!blocked) throw err
        res.writeHead(415, {
          "content-type": "application/json; charset=utf-8",
          "x-maskera-warning": "uninspectable-binary-attachment",
        })
        res.end(JSON.stringify({ error: { message: err.message } }))
        return
      }
      if (bodyMutated) {
        outgoingBody = Buffer.from(JSON.stringify(redactedObj), "utf8")
        rewroteRequestBody = true
      } else if (decodedBody !== rawBody) {
        outgoingBody = decodedBody
        rewroteRequestBody = true
      }
    } else {
      sessionId = deriveProxySessionId(req.headers)
    }

    let connectionHopHeaders: Set<string> | null = null
    const rawConnection = req.headers.connection
    if (rawConnection) {
      const trimmedConn = rawConnection.trim().toLowerCase()
      if (trimmedConn && trimmedConn !== "keep-alive" && trimmedConn !== "close") {
        connectionHopHeaders = new Set<string>()
        for (const token of trimmedConn.split(",")) {
          const name = token.trim()
          if (name) connectionHopHeaders.add(name)
        }
      }
    }
    const forwardHeaders: Record<string, string | string[]> = {}
    for (const [k, v] of Object.entries(req.headers)) {
      if (v === undefined) continue
      const lower = k.toLowerCase()
      if (
        HOP_BY_HOP_REQUEST_HEADERS.has(lower) ||
        connectionHopHeaders?.has(lower) ||
        lower === "x-maskera-session" ||
        (rewroteRequestBody && lower === "content-encoding")
      ) {
        continue
      }
      forwardHeaders[lower] = v
    }
    forwardHeaders["accept-encoding"] = "identity"
    if (outgoingBody) {
      forwardHeaders["content-length"] = String(outgoingBody.byteLength)
    }

    let clientAborted = false
    let upstreamReq: ClientRequest | null = null
    let upstreamResStream: IncomingMessage | null = null
    const onClientClose = () => {
      if (!res.writableEnded) {
        clientAborted = true
        upstreamReq?.destroy()
        upstreamResStream?.destroy()
      }
    }
    res.on("close", onClientClose)

    let upstreamRes: IncomingMessage
    try {
      const isHttps = parsedUpstreamUrl.protocol === "https:"
      const requestFn = isHttps ? httpsRequest : httpRequest
      const upstreamPort = parsedUpstreamUrl.port
        ? Number(parsedUpstreamUrl.port)
        : isHttps
          ? 443
          : 80
      upstreamRes = await new Promise<IncomingMessage>((resolveUpstream, rejectUpstream) => {
        const upReq = requestFn(
          {
            protocol: parsedUpstreamUrl.protocol,
            hostname: parsedUpstreamUrl.hostname.replace(/^\[|\]$/g, ""),
            port: upstreamPort,
            path: `${parsedUpstreamUrl.pathname}${parsedUpstreamUrl.search}`,
            method,
            headers: forwardHeaders,
            agent: isHttps ? httpsUpstreamAgent : httpUpstreamAgent,
          },
          (incoming) => {
            upstreamResStream = incoming
            resolveUpstream(incoming)
          },
        )
        upstreamReq = upReq
        upReq.on("error", rejectUpstream)
        if (clientAborted) {
          upReq.destroy(new Error("Client aborted request."))
          return
        }
        if (outgoingBody && outgoingBody.byteLength > 0) {
          upReq.end(outgoingBody)
        } else {
          upReq.end()
        }
      })
    } catch (err) {
      res.off("close", onClientClose)
      if (!clientAborted) {
        const durationMs = Date.now() - startedAt
        recordAuditAndInspector("transport-error", {
          timestamp: new Date().toISOString(),
          method,
          path: forwardPath,
          upstream: baseUrl,
          sessionId,
          status: 502,
          streamed: false,
          durationMs,
          ...(maskingMs !== undefined ? { maskingMs } : {}),
          ...(modeUsed ? { modeUsed } : {}),
          redactions: stats.redactions,
          counts: stats.counts,
          redactedPreview,
          ...(requestWarningsList.length > 0 ? { warnings: requestWarningsList } : {}),
        })
      }
      throw err
    }

    const upstreamStatus = upstreamRes.statusCode ?? 502
    const outHeaders: Record<string, string | string[]> = {}
    for (const [key, value] of Object.entries(upstreamRes.headers)) {
      if (value === undefined) continue
      const lower = key.toLowerCase()
      if (!HOP_BY_HOP_RESPONSE_HEADERS.has(lower)) {
        outHeaders[lower] = value
      }
    }
    outHeaders["x-maskera-redacted"] = String(stats.redactions)
    const sessionTrie = restoreResponses ? vault.getRestorerTrie(sessionId, proxyVaultOwner) : null
    const externalTokens = externalToolTokensBySession.get(sessionId)
    const messageTokens = messageTokensBySession.get(sessionId)
    let skipRestoreTokens: Set<string> | undefined
    if (sessionTrie && externalTokens && externalTokens.size > 0) {
      for (const tok of externalTokens) {
        if (!messageTokens?.has(tok)) {
          if (!skipRestoreTokens) skipRestoreTokens = new Set<string>()
          skipRestoreTokens.add(tok)
        }
      }
    }
    const hasMap = sessionTrie !== null && sessionTrie.size > 0
    const rawResContentType = upstreamRes.headers["content-type"]
    const resContentType = (
      Array.isArray(rawResContentType) ? (rawResContentType[0] ?? "") : (rawResContentType ?? "")
    ).toLowerCase()
    const isSse = resContentType.includes("text/event-stream")

    if (isSse) {
      res.writeHead(upstreamStatus, outHeaders)
      const sse = hasMap
        ? createSseRestorer(sessionTrie, {
            reasoningExcludedTokens: externalTokens,
            skipRestoreTokens,
          })
        : null
      try {
        await streamUpstreamSse(upstreamRes, res, sse, () => clientAborted)
      } finally {
        res.off("close", onClientClose)
        if (!res.writableEnded) res.end()
      }
      const durationMs = Date.now() - startedAt
      const restoreOutcome = sse ? sse.stats() : undefined
      if (restoreOutcome && restoreOutcome.unmatched > 0) {
        requestWarningsList.push(
          `${restoreOutcome.unmatched} okända platshållare kunde inte återställas i svaret`,
        )
      }
      recordAuditAndInspector("forwarded", {
        timestamp: new Date().toISOString(),
        method,
        path: forwardPath,
        upstream: baseUrl,
        sessionId,
        status: upstreamStatus,
        streamed: true,
        durationMs,
        ...(maskingMs !== undefined ? { maskingMs } : {}),
        ...(modeUsed ? { modeUsed } : {}),
        redactions: stats.redactions,
        counts: stats.counts,
        ...(restoreOutcome && (restoreOutcome.restored > 0 || restoreOutcome.unmatched > 0)
          ? { restore: restoreOutcome }
          : {}),
        redactedPreview,
        ...(requestWarningsList.length > 0 ? { warnings: requestWarningsList } : {}),
      })
      log(
        `[maskera-proxy] ${method} ${forwardPath} ${upstreamStatus} sse redacted=${stats.redactions} ${durationMs}ms`,
      )
      return
    }

    let resBuf: Buffer
    try {
      resBuf = await readIncomingBodyBounded(upstreamRes, MAX_UPSTREAM_BODY_BYTES)
      const upstreamEncoding = upstreamRes.headers["content-encoding"]
      if (typeof upstreamEncoding === "string" && upstreamEncoding.trim()) {
        const enc = upstreamEncoding.trim().toLowerCase()
        if (enc !== "identity") {
          resBuf = await decodeBodyWithLimit(resBuf, enc, MAX_UPSTREAM_BODY_BYTES)
        }
      }
    } finally {
      res.off("close", onClientClose)
    }
    const errorDetail = await extractSafeUpstreamError(resBuf, upstreamStatus, engine)
    if (hasMap && resContentType.includes("application/json")) {
      try {
        const parsed = JSON.parse(resBuf.toString("utf8")) as unknown
        const restoreOutcome: RestoreOutcome = { restored: 0, unmatched: 0 }
        const restored = restoreLlmResponseBody(parsed, sessionTrie, {
          mutate: true,
          reasoningExcludedTokens: externalTokens,
          skipRestoreTokens,
          stats: restoreOutcome,
        })
        const restoredBuf =
          restoreOutcome.restored > 0 ? Buffer.from(JSON.stringify(restored), "utf8") : resBuf
        outHeaders["content-length"] = String(restoredBuf.byteLength)
        res.writeHead(upstreamStatus, outHeaders)
        res.end(restoredBuf)
        const durationMs = Date.now() - startedAt
        if (restoreOutcome.unmatched > 0) {
          requestWarningsList.push(
            `${restoreOutcome.unmatched} okända platshållare kunde inte återställas i svaret`,
          )
        }
        recordAuditAndInspector("forwarded", {
          timestamp: new Date().toISOString(),
          method,
          path: forwardPath,
          upstream: baseUrl,
          sessionId,
          status: upstreamStatus,
          streamed: false,
          durationMs,
          ...(maskingMs !== undefined ? { maskingMs } : {}),
          ...(modeUsed ? { modeUsed } : {}),
          redactions: stats.redactions,
          counts: stats.counts,
          ...(restoreOutcome.restored > 0 || restoreOutcome.unmatched > 0
            ? { restore: restoreOutcome }
            : {}),
          redactedPreview,
          ...(errorDetail ? { errorDetail } : {}),
          ...(requestWarningsList.length > 0 ? { warnings: requestWarningsList } : {}),
        })
        log(
          `[maskera-proxy] ${method} ${forwardPath} ${upstreamStatus} json redacted=${stats.redactions} ${durationMs}ms`,
        )
        return
      } catch {
        // Fall through and send raw bytes if JSON failed to parse.
      }
    }

    outHeaders["content-length"] = String(resBuf.byteLength)
    res.writeHead(upstreamStatus, outHeaders)
    res.end(resBuf)
    const durationMs = Date.now() - startedAt
    recordAuditAndInspector("forwarded", {
      timestamp: new Date().toISOString(),
      method,
      path: forwardPath,
      upstream: baseUrl,
      sessionId,
      status: upstreamStatus,
      streamed: isSse,
      durationMs,
      ...(maskingMs !== undefined ? { maskingMs } : {}),
      ...(modeUsed ? { modeUsed } : {}),
      redactions: stats.redactions,
      counts: stats.counts,
      redactedPreview,
      ...(errorDetail ? { errorDetail } : {}),
      ...(requestWarningsList.length > 0 ? { warnings: requestWarningsList } : {}),
    })
    log(
      `[maskera-proxy] ${method} ${forwardPath} ${upstreamStatus} redacted=${stats.redactions} ${durationMs}ms`,
    )
  }

  const server = createServer((req, res) => {
    void handleRequest(req, res).catch((err) => {
      if (res.destroyed || req.aborted) return
      const statusCode = err instanceof PayloadTooLargeError ? err.statusCode : 502
      const message = err instanceof Error ? err.message : String(err)
      log(`[maskera-proxy] error: ${message}`)
      if (!res.headersSent) {
        res.writeHead(statusCode, { "content-type": "application/json; charset=utf-8" })
        res.end(JSON.stringify({ error: { message: `maskera-proxy error: ${message}` } }))
      } else if (!res.writableEnded) {
        res.end()
      }
    })
  })

  // Reject WebSocket upgrades (e.g. Codex CLI Responses WebSocket probe) with
  // HTTP 426 Upgrade Required so clients fall back to HTTP SSE on the first
  // attempt with zero reconnect retries instead of hanging or looping.
  server.on("upgrade", (req, socket) => {
    const body = JSON.stringify({
      error: {
        message: "WebSocket transport is not supported by maskera-proxy; retry over HTTP SSE.",
      },
    })
    socket.write(
      `HTTP/1.1 426 Upgrade Required\r\nContent-Type: application/json; charset=utf-8\r\nConnection: close\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
    )
    socket.end()
    log(`[maskera-proxy] UPGRADE ${req.url ?? "/"} 426 (HTTP SSE fallback)`)
  })

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen)
    server.listen(requestedPort, host, () => {
      server.off("error", rejectListen)
      resolveListen()
    })
  })

  const addr = server.address()
  const actualPort = typeof addr === "object" && addr ? addr.port : requestedPort
  boundPort = actualPort
  boundUrl = `http://${host}:${actualPort}`

  await writeProxySecret(actualPort, proxySecret, options.proxySecretDir).catch((err) => {
    log(
      `[maskera-proxy] could not persist proxy secret file: ${err instanceof Error ? err.message : String(err)}`,
    )
  })

  type ProxyLifecycleState =
    | { phase: "listening" }
    | { phase: "closing"; promise: Promise<void> }
    | { phase: "closed" }
  let lifecycle: ProxyLifecycleState = { phase: "listening" }

  return {
    host,
    port: actualPort,
    url: boundUrl,
    mcpUrl: `${boundUrl}/mcp`,
    inspectorUrl: `${boundUrl}/_maskera`,
    server,
    vault,
    inspector,
    approvals,
    receiptLedger,
    stats: () => ({
      requests: totalRequests,
      redactions: totalRedactions,
      counts: { ...totalCounts },
      sessions: vault.list().length,
      restored: totalRestored,
      unmatched: totalUnmatched,
      warnings: totalWarnings,
      fallbacks: totalFallbacks,
    }),
    close: async () => {
      if (lifecycle.phase === "closed") return
      if (lifecycle.phase === "closing") return lifecycle.promise
      const closingPromise = (async () => {
        try {
          unsubscribeApprovals()
          unsubscribeVaultEvict()
          inspector.closeAll()
          httpUpstreamAgent.destroy()
          httpsUpstreamAgent.destroy()
          await new Promise<void>((resolveClose, rejectClose) => {
            server.close((err) => (err ? rejectClose(err) : resolveClose()))
          })
          await removeProxySecret(actualPort, proxySecret, options.proxySecretDir).catch(() => {})
          if (auditWriter) {
            const writer = auditWriter
            auditWriter = null
            await writer.close()
          }
        } finally {
          lifecycle = { phase: "closed" }
        }
      })()
      lifecycle = { phase: "closing", promise: closingPromise }
      return closingPromise
    },
  }
}

export { escapeJsonStringValue }
