import { createRequire } from "node:module"
import { extname, isAbsolute, join, relative, sep } from "node:path"
import { type Detection, type PiiLabel, type RedactionProfile, redactFromDetections } from "maskera"
import type { ApprovalBroker, ApprovalMode } from "./approvals"
import {
  createMaskeraEngine,
  getFastDetectSpans,
  type MaskeraEngine,
  type MaskMode,
  type RedactInputOptions,
} from "./engine"
import { createFileGuard, type FileGuard } from "./files"
import { isDocumentPath, UNSEARCHED_REASONS, type UnsearchedReason } from "./searchText"
import {
  MASKERA_PROMPTS,
  MASKERA_SKILL_MARKDOWN,
  MASKERA_SKILL_URI,
  MASKERA_STATUS_URI,
  renderMaskeraPrompt,
} from "./skill-content"
import { SessionVault } from "./vault"

declare const __MASKERA_MCP_VERSION__: string | undefined

export const SERVER_NAME = "maskera-mcp"
// Inlined at build time by tsup; falls back to reading package.json under vitest/tsx.
export const SERVER_VERSION: string =
  typeof __MASKERA_MCP_VERSION__ === "string"
    ? __MASKERA_MCP_VERSION__
    : createRequire(import.meta.url)("../package.json").version
const SUPPORTED_PROTOCOLS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"] as const
const PLACEHOLDER_QUERY_RE = /^\[[A-ZÅÄÖ][A-ZÅÄÖ0-9_]*_\d+\]$/

interface JsonRpcRequest {
  jsonrpc?: unknown
  id?: string | number | null
  method?: unknown
  params?: unknown
}

export interface JsonRpcResponse {
  jsonrpc: "2.0"
  id: string | number | null
  result?: unknown
  error?: { code: number; message: string; data?: unknown }
}

interface ToolAnnotations {
  title: string
  readOnlyHint: boolean
  destructiveHint: boolean
  idempotentHint: boolean
  openWorldHint: boolean
}

interface ToolDefinition {
  name: string
  description: string
  annotations: ToolAnnotations
  inputSchema: Record<string, unknown>
  outputSchema: Record<string, unknown>
}

export interface ElicitationRequest {
  message: string
  requestedSchema: Record<string, unknown>
}

export interface ElicitationResponse {
  action: "accept" | "decline" | "cancel"
  content?: Record<string, unknown>
}

export interface ToolCallTelemetry {
  tool: string
  sessionId?: string
  redactions: number
  counts: Record<string, number>
  durationMs: number
  isError: boolean
}

/** Each listed path is masked by the model, so a folder of scans must not list them all. */
const MAX_UNSEARCHED_FILES = 20

const COUNTS_SCHEMA = {
  type: "object",
  additionalProperties: { type: "integer" },
}

const TOOLS: readonly ToolDefinition[] = [
  {
    name: "maskera_redact",
    description:
      "Redact Swedish PII (names, personnummer, addresses, emails, phones, IBAN, etc.) locally on-device using Maskera's Swedish NER model and deterministic rules. Stores the restore map locally under session_id so placeholders stay consistent across calls and can be restored later without exposing raw PII to the LLM.",
    annotations: {
      title: "Redact Swedish PII locally",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string", description: "Text to redact locally." },
        session_id: {
          type: "string",
          description:
            "Optional session ID to reuse consistent placeholder numbering across calls.",
        },
        mode: {
          type: "string",
          enum: ["auto", "rules"],
          description:
            '"auto" (default) runs hybrid Swedish NER + rules; "rules" runs fast deterministic rules only.',
        },
        profile: {
          type: "string",
          enum: ["general", "clinical"],
          description: 'Optional built-in precision profile (default "general").',
        },
        custom_terms: {
          type: "array",
          items: { type: "string" },
          description: "Optional extra protected words (client names, case IDs, codenames).",
        },
        include_map: {
          type: "boolean",
          description:
            "Return the raw placeholder->value map in the response (exposes raw PII to the model). Default false.",
        },
      },
      required: ["text"],
    },
    outputSchema: {
      type: "object",
      properties: {
        redacted: { type: "string" },
        session_id: { type: "string" },
        counts: COUNTS_SCHEMA,
        total_redactions: { type: "integer" },
        mode: { type: "string", enum: ["hybrid", "rules"] },
        map: { type: "object", additionalProperties: { type: "string" } },
        status: { type: "string" },
        request_id: { type: "string" },
        approval_url: { type: "string" },
      },
    },
  },
  {
    name: "maskera_restore",
    description:
      "Restore Maskera placeholders (e.g. [NAMN_1], [PERSONNUMMER_1]) in text using a locally stored session_id or an explicit map.",
    annotations: {
      title: "Restore Maskera placeholders",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string", description: "Text containing Maskera placeholders." },
        session_id: {
          type: "string",
          description: "Session ID returned by maskera_redact or maskera_read_file.",
        },
        map: {
          type: "object",
          additionalProperties: { type: "string" },
          description: "Optional explicit placeholder -> original value map.",
        },
      },
      required: ["text"],
    },
    outputSchema: {
      type: "object",
      properties: {
        restored: { type: "string" },
        session_id: { type: ["string", "null"] },
        known_placeholders: { type: "integer" },
        status: { type: "string" },
        request_id: { type: "string" },
        approval_url: { type: "string" },
      },
    },
  },
  {
    name: "maskera_read_file",
    description:
      "Read a local UTF-8 text, PDF, DOCX, XLSX, or screenshot/image file (PNG, JPEG, WebP, GIF, BMP) and redact Swedish PII before returning its contents to the model. Stores the restore map in local memory under session_id.",
    annotations: {
      title: "Read local file, document, or image with PII redaction",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description:
            "Path to a UTF-8 text, PDF, DOCX, XLSX, or image file inside allowed workspace roots.",
        },
        ocr: {
          type: "boolean",
          description:
            "Enable local Tesseract OCR on scanned image-only PDF pages (images are always OCR'd locally). Default false.",
        },
        session_id: {
          type: "string",
          description: "Optional session ID to share placeholder numbering across multiple files.",
        },
        mode: {
          type: "string",
          enum: ["auto", "rules"],
          description: '"auto" (default) runs hybrid NER + rules; "rules" runs rules only.',
        },
        profile: {
          type: "string",
          enum: ["general", "clinical"],
          description: 'Optional built-in precision profile (default "general").',
        },
        custom_terms: {
          type: "array",
          items: { type: "string" },
          description: "Optional extra protected words (client names, project codenames).",
        },
      },
      required: ["path"],
    },
    outputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        bytes: { type: "integer" },
        format: { type: "string", enum: ["text", "pdf", "docx", "xlsx", "image"] },
        redacted: { type: "string" },
        session_id: { type: "string" },
        counts: COUNTS_SCHEMA,
        total_redactions: { type: "integer" },
        mode: { type: "string", enum: ["hybrid", "rules"] },
        total_pages: { type: "integer" },
        scanned_pages: { type: "array", items: { type: "integer" } },
        metadata_fields: { type: "array", items: { type: "string" } },
        warnings: { type: "array", items: { type: "string" } },
      },
      required: ["path", "bytes", "redacted", "session_id", "counts", "total_redactions", "mode"],
    },
  },
  {
    name: "maskera_redact_file",
    description:
      "Save a private, unverified UTF-8 text draft to a new .txt file inside allowed roots. Do not share or forward drafts. Binary file export is disabled.",
    annotations: {
      title: "Save private text draft",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        input_path: {
          type: "string",
          description: "Source UTF-8 text file inside allowed roots.",
        },
        output_path: {
          type: "string",
          description: "New .txt draft path inside allowed roots.",
        },
        session_id: {
          type: "string",
          description: "Optional session ID to share placeholder numbering across files.",
        },
        mode: {
          type: "string",
          enum: ["auto", "rules"],
          description: '"auto" (default) runs hybrid NER + rules; "rules" runs rules only.',
        },
        profile: {
          type: "string",
          enum: ["general", "clinical"],
          description: 'Optional built-in precision profile (default "general").',
        },
        custom_terms: {
          type: "array",
          items: { type: "string" },
          description: "Optional extra protected words (client names, project codenames).",
        },
      },
      required: ["input_path", "output_path"],
    },
    outputSchema: {
      type: "object",
      properties: {
        input_path: { type: "string" },
        output_path: { type: "string" },
        format: { type: "string", enum: ["text"] },
        bytes: { type: "integer" },
        session_id: { type: "string" },
        counts: COUNTS_SCHEMA,
        total_redactions: { type: "integer" },
        mode: { type: "string", enum: ["hybrid", "rules"] },
        verified: { type: "boolean", const: false },
        metadata_cleared: { type: "array", items: { type: "string" } },
        redacted_pages: { type: "array", items: { type: "integer" } },
        total_pages: { type: "integer" },
        scanned_pages: { type: "array", items: { type: "integer" } },
        warnings: { type: "array", items: { type: "string" } },
      },
      required: [
        "input_path",
        "output_path",
        "format",
        "bytes",
        "session_id",
        "counts",
        "total_redactions",
        "mode",
        "verified",
      ],
    },
  },
  {
    name: "maskera_write_file",
    description:
      "Restore Maskera placeholders from a local session_id and write the restored text directly to a local file without echoing raw PII back into the LLM context.",
    annotations: {
      title: "Restore placeholders and write local file",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Destination path inside the allowed workspace roots.",
        },
        text: {
          type: "string",
          description: "Draft text containing Maskera placeholders to restore before writing.",
        },
        session_id: {
          type: "string",
          description:
            "Session ID from maskera_read_file or maskera_redact. When omitted, the latest session that knows every placeholder in text is used; ambiguous matches are refused.",
        },
        overwrite: {
          type: "boolean",
          description: "Allow overwriting an existing file. Default false.",
        },
      },
      required: ["path", "text"],
    },
    outputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        bytes: { type: "integer" },
        session_id: { type: "string" },
        known_placeholders: { type: "integer" },
      },
      required: ["path", "bytes", "session_id", "known_placeholders"],
    },
  },
  {
    name: "maskera_list_files",
    description:
      "List regular files inside the allowed workspace roots without reading file contents. Use this before maskera_read_file or maskera_search_files.",
    annotations: {
      title: "List files inside allowed roots",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Optional subdirectory inside the allowed workspace roots.",
        },
        max_entries: {
          type: "integer",
          description: "Maximum files to return (default 200, max 1000).",
        },
        max_depth: {
          type: "integer",
          description: "Maximum directory depth (default 6, max 12).",
        },
      },
    },
    outputSchema: {
      type: "object",
      properties: {
        root: { type: "string" },
        files: {
          type: "array",
          items: {
            type: "object",
            properties: {
              path: { type: "string" },
              bytes: { type: "integer" },
            },
            required: ["path", "bytes"],
          },
        },
        truncated: { type: "boolean" },
      },
      required: ["root", "files", "truncated"],
    },
  },
  {
    name: "maskera_search_files",
    description:
      "Search UTF-8 text, PDF, DOCX and XLSX files inside the allowed workspace roots and redact Swedish PII in every matched line BEFORE returning results. Accepts either a normal search term or a known placeholder from session_id (e.g. [NAMN_1]). Text inside images is not searched; possibly_unsearched_pdfs lists PDFs that may be scans, and unsearched_files lists text, PDF, DOCX and XLSX files the search could not read. Files that look binary are skipped. truncated is true when there are more matches, more files or folders more than six levels down.",
    annotations: {
      title: "Search local files with PII redaction",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Text or session placeholder (e.g. [NAMN_1]) to search for.",
        },
        path: {
          type: "string",
          description: "Optional subdirectory inside the allowed workspace roots.",
        },
        session_id: {
          type: "string",
          description: "Optional session ID for consistent placeholders across matches.",
        },
        case_sensitive: {
          type: "boolean",
          description: "Case-sensitive search. Default false.",
        },
        max_matches: {
          type: "integer",
          description: "Maximum matched lines to return (default 50, max 200).",
        },
        mode: {
          type: "string",
          enum: ["auto", "rules"],
          description: '"auto" (default) runs hybrid NER + rules; "rules" runs rules only.',
        },
        profile: {
          type: "string",
          enum: ["general", "clinical"],
          description: 'Optional built-in precision profile (default "general").',
        },
        custom_terms: {
          type: "array",
          items: { type: "string" },
          description: "Optional extra protected words (client names, project codenames).",
        },
      },
      required: ["query"],
    },
    outputSchema: {
      type: "object",
      properties: {
        root: { type: "string" },
        scanned_files: { type: "integer" },
        session_id: { type: "string" },
        counts: COUNTS_SCHEMA,
        total_redactions: { type: "integer" },
        truncated: { type: "boolean" },
        matches: {
          type: "array",
          items: {
            type: "object",
            properties: {
              path: { type: "string" },
              line: { type: "integer" },
              redacted_line: { type: "string" },
            },
            required: ["path", "line", "redacted_line"],
          },
        },
        possibly_unsearched_pdfs: {
          type: "array",
          description: `Searched PDFs with pages that have little or no text. Lists the ${MAX_UNSEARCHED_FILES} with the most such pages.`,
          items: {
            type: "object",
            properties: {
              path: { type: "string" },
              pages: { type: "integer", description: "Number of pages with little or no text." },
            },
            required: ["path", "pages"],
          },
        },
        unsearched_files: {
          type: "array",
          description: `Files that may hold text but were not searched. Lists at most ${MAX_UNSEARCHED_FILES}.`,
          items: {
            type: "object",
            properties: {
              path: { type: "string" },
              reason: {
                type: "string",
                enum: [...UNSEARCHED_REASONS],
                description:
                  "unreadable: damaged, or not supported, such as a PDF with more than 250 pages.",
              },
            },
            required: ["path", "reason"],
          },
        },
        warnings: { type: "array", items: { type: "string" } },
      },
      required: [
        "root",
        "scanned_files",
        "session_id",
        "counts",
        "total_redactions",
        "truncated",
        "matches",
      ],
    },
  },
  {
    name: "maskera_list_sessions",
    description: "List active local redaction sessions and entity counts.",
    annotations: {
      title: "List active Maskera sessions",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: { type: "object", properties: {} },
    outputSchema: {
      type: "object",
      properties: {
        sessions: {
          type: "array",
          items: {
            type: "object",
            properties: {
              sessionId: { type: "string" },
              entityCount: { type: "integer" },
              countsByLabel: COUNTS_SCHEMA,
              createdAt: { type: "string" },
              updatedAt: { type: "string" },
            },
            required: ["sessionId", "entityCount", "countsByLabel", "createdAt", "updatedAt"],
          },
        },
      },
      required: ["sessions"],
    },
  },
  {
    name: "maskera_clear_session",
    description: "Erase a session's local in-memory restore map immediately.",
    annotations: {
      title: "Clear Maskera session vault",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        session_id: { type: "string", description: "Session ID to erase." },
      },
      required: ["session_id"],
    },
    outputSchema: {
      type: "object",
      properties: {
        session_id: { type: "string" },
        cleared: { type: "boolean" },
      },
      required: ["session_id", "cleared"],
    },
  },
  {
    name: "maskera_status",
    description:
      "Report local Maskera MCP server status: model pin, readiness, active sessions, policy, and allowed file roots. An idle engine.nerPhase is normal: the model is not in memory yet and loads on the first call that needs it.",
    annotations: {
      title: "Maskera MCP server status",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: { type: "object", properties: {} },
    outputSchema: {
      type: "object",
      properties: {
        server: { type: "string" },
        version: { type: "string" },
        engine: { type: "object" },
        active_sessions: { type: "integer" },
        allowed_roots: { type: "array", items: { type: "string" } },
        policy: {
          type: "object",
          properties: {
            read_only: { type: "boolean" },
            allow_raw_restore: { type: "boolean" },
            approval_mode: { type: "string", enum: ["automatic", "browser", "native"] },
          },
          required: ["read_only", "allow_raw_restore", "approval_mode"],
        },
      },
      required: ["server", "version", "engine", "active_sessions", "allowed_roots", "policy"],
    },
  },
  {
    name: "maskera_resume",
    description:
      "Resume a paused Maskera approval request after the user approves or declines it in the local browser inspector.",
    annotations: {
      title: "Resume pending Maskera approval",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        request_id: {
          type: "string",
          description: "Approval request_id returned by a paused tool call.",
        },
      },
      required: ["request_id"],
    },
    outputSchema: {
      type: "object",
      properties: {
        status: { type: "string" },
        request_id: { type: "string" },
      },
      required: ["status", "request_id"],
    },
  },
]

const WRITE_TOOLS = new Set(["maskera_write_file", "maskera_redact_file", "maskera_clear_session"])
const CODE_FILE_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".json",
  ".yaml",
  ".yml",
  ".toml",
  ".lock",
  ".css",
  ".scss",
  ".html",
  ".svg",
  ".map",
  ".py",
  ".rs",
  ".go",
  ".java",
  ".rb",
  ".sh",
  ".sql",
  ".env",
])
const PATH_NER_LABELS = new Set<PiiLabel>(["NAMN", "ORG", "PLATS"])
const PATH_NER_PREFIX = "Dokument om "
const MAX_PATH_ALIASES_PER_OWNER = 5_000

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function asMode(value: unknown): MaskMode | undefined {
  if (value === undefined) return undefined
  if (value === "auto" || value === "rules") return value
  throw new Error('Invalid mode: expected "auto" or "rules".')
}

function asProfile(value: unknown): RedactionProfile | undefined {
  if (value === undefined) return undefined
  if (value === "general" || value === "clinical") return value
  throw new Error('Invalid profile: expected "general" or "clinical".')
}

function asStringArray(value: unknown): string[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.some((v) => typeof v !== "string")) {
    throw new Error("custom_terms must be an array of strings.")
  }
  return value
}

function asOptionalInt(value: unknown): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error("Expected a finite integer.")
  }
  return Math.trunc(value)
}

function toolOk(payload: Record<string, unknown>) {
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    structuredContent: payload,
  }
}

function toolError(message: string) {
  return {
    isError: true,
    content: [{ type: "text", text: message }],
  }
}

export interface MaskeraMcpPolicy {
  /** Block `maskera_restore` and `maskera_redact(..., { include_map: true })`. Default: `true` (allowed). */
  allowRawRestore?: boolean
  /** Omit and block state-changing tools (`maskera_write_file`, `maskera_clear_session`). Default: `false`. */
  readOnly?: boolean
  /** Gate raw PII release (`automatic`, `browser`, or `native` MCP elicitation). Default: `"automatic"`. */
  approvalMode?: ApprovalMode
  /** Vault & approval isolation owner namespace (e.g. per Streamable HTTP `Mcp-Session-Id`). */
  sessionOwner?: string
}

interface ResolvedPolicy {
  allowRawRestore: boolean
  readOnly: boolean
  approvalMode: ApprovalMode
  sessionOwner: string
}

function truncatePreservingPlaceholders(text: string, maxLength = 500): string {
  if (text.length <= maxLength) return text
  let cut = maxLength
  const open = text.lastIndexOf("[", cut - 1)
  if (open >= 0) {
    const close = text.indexOf("]", open)
    if (close >= cut) {
      // Avoid slicing a `[LABEL_N]` placeholder in half.
      cut = open
    }
  }
  return `${text.slice(0, cut)}...`
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

interface CompiledSecretEnforcer {
  pattern: RegExp | null
  tokenByLower: Map<string, string>
}

const EMPTY_SECRET_ENFORCER: CompiledSecretEnforcer = {
  pattern: null,
  tokenByLower: new Map(),
}

function compileSecretEnforcer(
  sessionMap: Readonly<Record<string, string>>,
): CompiledSecretEnforcer {
  const entries = Object.entries(sessionMap)
    .filter(([, value]) => value.length >= 2)
    .sort((a, b) => b[1].length - a[1].length)
  if (entries.length === 0) return EMPTY_SECRET_ENFORCER

  const tokenByLower = new Map<string, string>()
  const escapedValues: string[] = []
  for (let i = 0; i < entries.length; i++) {
    const [token, rawValue] = entries[i] as [string, string]
    const lower = rawValue.toLowerCase()
    if (tokenByLower.has(lower)) continue
    tokenByLower.set(lower, token)
    escapedValues.push(escapeRegex(rawValue))
  }
  if (escapedValues.length === 0) return EMPTY_SECRET_ENFORCER
  const pattern = new RegExp(
    `(\\[[A-ZÅÄÖ][A-ZÅÄÖ0-9_]*_\\d+\\])|(?:${escapedValues.join("|")})`,
    "giu",
  )
  return { pattern, tokenByLower }
}

function applyCompiledSecretEnforcer(
  text: string,
  enforcer: CompiledSecretEnforcer,
): { text: string; extraRedactions: number } {
  if (!enforcer.pattern || !text) return { text, extraRedactions: 0 }
  enforcer.pattern.lastIndex = 0
  let extraRedactions = 0
  const out = text.replace(enforcer.pattern, (full, existingPlaceholder: string | undefined) => {
    if (existingPlaceholder) return existingPlaceholder
    const token = enforcer.tokenByLower.get(full.toLowerCase())
    if (!token) return full
    extraRedactions += 1
    return token
  })
  return { text: out, extraRedactions }
}

export interface MaskeraMcpOptions extends MaskeraMcpPolicy {
  engine?: MaskeraEngine
  vault?: SessionVault
  files?: FileGuard
  allowedRoots?: readonly string[]
  defaultProfile?: RedactionProfile
  defaultCustomTerms?: readonly string[]
  approvals?: ApprovalBroker
  approvalBaseUrl?: string
  requestElicitation?: (req: ElicitationRequest) => Promise<ElicitationResponse>
  onToolCall?: (event: ToolCallTelemetry) => void
}

export type ClientHandshakeState =
  | { status: "uninitialized" }
  | { status: "initialized"; protocolVersion: string; supportsElicitation: boolean }

export interface MaskeraMcpServer {
  handleMessage(raw: unknown, policyOverride?: MaskeraMcpPolicy): Promise<JsonRpcResponse | null>
  getClientState(owner?: string): ClientHandshakeState
  clearOwner(owner: string): void
  clearAllOwners(): void
  readonly vault: SessionVault
}

const MAX_CLIENT_SESSIONS = 500

export function createMaskeraMcpServer(options: MaskeraMcpOptions = {}): MaskeraMcpServer {
  const engine = options.engine ?? createMaskeraEngine()
  const vault = options.vault ?? new SessionVault()
  const files = options.files ?? createFileGuard(options.allowedRoots)
  const defaultProfile = options.defaultProfile
  const defaultCustomTerms = options.defaultCustomTerms
  const approvals = options.approvals
  const approvalBaseUrl = options.approvalBaseUrl
  const requestElicitation = options.requestElicitation
  const onToolCall = options.onToolCall

  const clientSessions = new Map<string, ClientHandshakeState>()
  const ownerPathAliases = new Map<
    string,
    { toAlias: Map<string, string>; toReal: Map<string, string> }
  >()
  const secretEnforcerCache = new Map<
    string,
    { version: number; enforcer: CompiledSecretEnforcer }
  >()

  function getCachedSecretEnforcer(sessionId: string, owner: string): CompiledSecretEnforcer {
    const view = vault.getReadonlyMapWithVersion(sessionId, owner)
    if (!view || view.size === 0) return EMPTY_SECRET_ENFORCER
    const cacheKey = `${owner}\0${sessionId}`
    const cached = secretEnforcerCache.get(cacheKey)
    if (cached && cached.version === view.version) {
      return cached.enforcer
    }
    const enforcer = compileSecretEnforcer(view.map)
    if (secretEnforcerCache.size >= 200 && !secretEnforcerCache.has(cacheKey)) {
      const oldest = secretEnforcerCache.keys().next().value
      if (oldest !== undefined) secretEnforcerCache.delete(oldest)
    }
    secretEnforcerCache.set(cacheKey, { version: view.version, enforcer })
    return enforcer
  }

  async function redactIntoVault(
    text: string,
    opts: {
      mode?: MaskMode
      profile?: RedactionProfile
      customTerms?: readonly string[]
      sessionId?: string
      owner: string
    },
  ) {
    const fastDetect = getFastDetectSpans(engine)
    if (fastDetect) {
      const { spans, modeUsed } = await fastDetect(text, {
        mode: opts.mode,
        profile: opts.profile,
        customTerms: opts.customTerms,
      })
      const applied = vault.applySpans(text, spans, opts.sessionId, opts.owner)
      return { applied, modeUsed }
    }
    const { result, modeUsed } = await engine.redact(text, {
      mode: opts.mode,
      profile: opts.profile,
      customTerms: opts.customTerms,
    })
    const applied = vault.apply(text, result, opts.sessionId, opts.owner)
    return { applied, modeUsed }
  }

  function getClientHandshake(owner: string): ClientHandshakeState {
    return clientSessions.get(owner) ?? { status: "uninitialized" }
  }

  function setClientInitialized(
    owner: string,
    protocolVersion: string,
    supportsElicitation: boolean,
  ): void {
    if (clientSessions.has(owner)) {
      clientSessions.delete(owner)
    } else if (clientSessions.size >= MAX_CLIENT_SESSIONS) {
      const oldest = clientSessions.keys().next().value
      if (oldest !== undefined) clientSessions.delete(oldest)
    }
    clientSessions.set(owner, {
      status: "initialized",
      protocolVersion,
      supportsElicitation,
    })
  }

  function getPathAliasBucket(owner: string) {
    let bucket = ownerPathAliases.get(owner)
    if (!bucket) {
      bucket = { toAlias: new Map(), toReal: new Map() }
      ownerPathAliases.set(owner, bucket)
    }
    return bucket
  }

  function registerPathAlias(owner: string, realPath: string, aliasPath: string): void {
    if (realPath === aliasPath) return
    const bucket = getPathAliasBucket(owner)
    if (bucket.toAlias.size >= MAX_PATH_ALIASES_PER_OWNER && !bucket.toAlias.has(realPath)) {
      const oldestReal = bucket.toAlias.keys().next().value
      if (oldestReal !== undefined) {
        const oldestAlias = bucket.toAlias.get(oldestReal)
        bucket.toAlias.delete(oldestReal)
        if (oldestAlias !== undefined) bucket.toReal.delete(oldestAlias)
      }
    }
    bucket.toAlias.set(realPath, aliasPath)
    bucket.toReal.set(aliasPath, realPath)
  }

  const fastDetect = getFastDetectSpans(engine)

  function buildPathNerProbe(segment: string, isFinalSegment: boolean): string | null {
    const ext = isFinalSegment ? extname(segment) : ""
    const stem = ext ? segment.slice(0, -ext.length) : segment
    if (!stem.trim()) return null
    const isCodeFile = ext !== "" && CODE_FILE_EXTENSIONS.has(ext.toLowerCase())
    if (isCodeFile) return null
    const alphaWords = stem.match(/[A-Za-zÅÄÖåäöÉé]{2,}/g) ?? []
    if (alphaWords.length < 2) return null
    const titleProbe = stem
      .replace(/[_-]/g, " ")
      .replace(/(^| )([a-zåäöé])/g, (_m, lead: string, ch: string) => `${lead}${ch.toUpperCase()}`)
    return `${PATH_NER_PREFIX}${titleProbe}`
  }

  async function prewarmPathProbes(
    relPaths: readonly string[],
    opts: RedactInputOptions,
  ): Promise<void> {
    if (!fastDetect) return
    const effectiveMode = opts.mode ?? engine.status().defaultMode
    if (effectiveMode !== "auto") return
    const probes = new Set<string>()
    for (const relPath of relPaths) {
      const parts = relPath.split("/")
      for (let i = 0; i < parts.length; i++) {
        const probe = buildPathNerProbe(parts[i] ?? "", i === parts.length - 1)
        if (probe) probes.add(probe)
      }
    }
    if (probes.size < 2) return
    const caller = {}
    await Promise.all(
      [...probes].map((framed) =>
        fastDetect(framed, {
          mode: "auto",
          profile: opts.profile,
          customTerms: opts.customTerms,
          caller: opts.caller ?? caller,
        }).catch(() => {}),
      ),
    )
  }

  async function redactPathSegment(
    segment: string,
    isFinalSegment: boolean,
    opts: {
      owner: string
      sessionId?: string
      mode?: MaskMode
      profile?: RedactionProfile
      customTerms?: readonly string[]
    },
  ): Promise<{ segment: string; sessionId?: string; changed: boolean }> {
    const ext = isFinalSegment ? extname(segment) : ""
    const stem = ext ? segment.slice(0, -ext.length) : segment
    if (!stem.trim()) return { segment, sessionId: opts.sessionId, changed: false }

    // 1. Always run fast deterministic rules + customTerms with `_` turned into
    // spaces (preserving `-` so personnummer/phone/orgnr match cleanly).
    const rulesProbe = stem.replace(/_/g, " ")
    const detections: Detection[] = []
    if (fastDetect) {
      const { spans } = await fastDetect(rulesProbe, {
        mode: "rules",
        profile: opts.profile,
        customTerms: opts.customTerms,
      })
      for (const r of spans) {
        detections.push({
          start: r.start,
          end: r.end,
          label: r.label,
          value: stem.slice(r.start, r.end),
        })
      }
    } else {
      const { result: rulesRes } = await engine.redact(rulesProbe, {
        mode: "rules",
        profile: opts.profile,
        customTerms: opts.customTerms,
      })
      for (const r of rulesRes.redactions) {
        detections.push({
          start: r.start,
          end: r.end,
          label: r.label,
          value: stem.slice(r.start, r.end),
        })
      }
    }

    // 2. For non-code document filenames in hybrid auto mode, also probe with
    // ONNX NER using a 1-to-1 title-cased copy so names like `anna-lindqvist.txt`
    // are masked while code filenames (`index.ts`, `package.json`) stay untouched.
    const effectiveMode = opts.mode ?? engine.status().defaultMode
    if (effectiveMode === "auto") {
      const framed = buildPathNerProbe(segment, isFinalSegment)
      if (framed) {
        const nerSpans = fastDetect
          ? (
              await fastDetect(framed, {
                mode: "auto",
                profile: opts.profile,
                customTerms: opts.customTerms,
              })
            ).spans
          : (
              await engine.redact(framed, {
                mode: "auto",
                profile: opts.profile,
                customTerms: opts.customTerms,
              })
            ).result.redactions
        const offset = PATH_NER_PREFIX.length
        for (const r of nerSpans) {
          if (!PATH_NER_LABELS.has(r.label)) continue
          const start = r.start - offset
          const end = r.end - offset
          if (start < 0 || end <= start || end > stem.length) continue
          const overlaps = detections.some((d) => d.start < end && d.end > start)
          if (!overlaps) {
            detections.push({ start, end, label: r.label, value: stem.slice(start, end) })
          }
        }
      }
    }

    if (detections.length === 0) {
      return { segment, sessionId: opts.sessionId, changed: false }
    }
    const redactedStem = redactFromDetections(stem, detections)
    const applied = vault.apply(stem, redactedStem, opts.sessionId, opts.owner)
    return {
      segment: `${applied.redacted}${ext}`,
      sessionId: applied.sessionId,
      changed: applied.redacted !== stem,
    }
  }

  async function redactRelativePath(
    relPath: string,
    opts: {
      owner: string
      sessionId?: string
      mode?: MaskMode
      profile?: RedactionProfile
      customTerms?: readonly string[]
      rootBase?: string
      dirSegmentCache?: Map<string, { segment: string; changed: boolean }>
    },
  ): Promise<{ path: string; sessionId?: string; changed: boolean }> {
    const parts = relPath.split("/")
    const outParts: string[] = []
    let activeSession = opts.sessionId
    let anyChanged = false
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i] ?? ""
      const isFinal = i === parts.length - 1
      if (!isFinal && opts.dirSegmentCache) {
        const cachedDir = opts.dirSegmentCache.get(part)
        if (cachedDir) {
          if (cachedDir.changed) anyChanged = true
          outParts.push(cachedDir.segment)
          continue
        }
      }
      const res = await redactPathSegment(part, isFinal, {
        owner: opts.owner,
        sessionId: activeSession,
        mode: opts.mode,
        profile: opts.profile,
        customTerms: opts.customTerms,
      })
      activeSession = res.sessionId
      if (res.changed) anyChanged = true
      if (!isFinal && opts.dirSegmentCache) {
        opts.dirSegmentCache.set(part, { segment: res.segment, changed: res.changed })
      }
      outParts.push(res.segment)
    }
    const aliasedRel = outParts.join("/")
    if (anyChanged) {
      registerPathAlias(opts.owner, relPath, aliasedRel)
      if (opts.rootBase) {
        registerPathAlias(opts.owner, join(opts.rootBase, relPath), join(opts.rootBase, aliasedRel))
      }
    }
    return { path: aliasedRel, sessionId: activeSession, changed: anyChanged }
  }

  async function redactResolvedPath(
    resolvedPath: string,
    opts: {
      owner: string
      sessionId?: string
      mode?: MaskMode
      profile?: RedactionProfile
      customTerms?: readonly string[]
    },
  ): Promise<string> {
    const candidates = files.allowedRoots.flatMap((root) =>
      root.startsWith("/private/") ? [root] : [root, `/private${root}`],
    )
    let bestRoot: string | null = null
    let bestRel: string | null = null
    for (const root of candidates) {
      const rel = relative(root, resolvedPath)
      if (rel && !rel.startsWith("..") && !isAbsolute(rel)) {
        if (!bestRoot || root.length > bestRoot.length) {
          bestRoot = root
          bestRel = rel.split(sep).join("/")
        }
      }
    }
    if (!bestRoot || !bestRel) return resolvedPath
    const res = await redactRelativePath(bestRel, { ...opts, rootBase: bestRoot })
    if (!res.changed) return resolvedPath
    return join(bestRoot, res.path)
  }

  function resolveInputPath(rawPath: string, owner: string, sessionId?: string): string {
    const trimmed = rawPath.trim()
    const bucket = ownerPathAliases.get(owner)
    const direct = bucket?.toReal.get(trimmed)
    if (direct) return direct
    const normalized = trimmed.split(sep).join("/")
    const directNorm = bucket?.toReal.get(normalized)
    if (directNorm) return directNorm
    if (trimmed.includes("[") && trimmed.includes("]")) {
      try {
        const sid = sessionId?.trim() || vault.resolveSessionFor(trimmed, owner)
        const { restored } = vault.restore(trimmed, { sessionId: sid, owner })
        return restored
      } catch {
        // Fall through to FileGuard with original path if no vault session matches.
      }
    }
    return rawPath
  }

  function resolvePolicy(override?: MaskeraMcpPolicy): ResolvedPolicy {
    return {
      allowRawRestore: override?.allowRawRestore ?? options.allowRawRestore ?? true,
      readOnly: override?.readOnly ?? options.readOnly ?? false,
      approvalMode: override?.approvalMode ?? options.approvalMode ?? "automatic",
      sessionOwner: override?.sessionOwner ?? options.sessionOwner ?? "default",
    }
  }

  function visibleTools(policy: ResolvedPolicy): ToolDefinition[] {
    return TOOLS.filter((tool) => {
      if (tool.name === "maskera_resume") {
        return policy.approvalMode === "browser" && Boolean(approvals)
      }
      if (!policy.allowRawRestore && tool.name === "maskera_restore") return false
      if (policy.readOnly && WRITE_TOOLS.has(tool.name)) return false
      return true
    })
  }

  function mergeCustomTerms(callTerms: string[] | undefined): readonly string[] | undefined {
    if (!defaultCustomTerms?.length) return callTerms
    if (!callTerms?.length) return defaultCustomTerms
    return [...defaultCustomTerms, ...callTerms]
  }

  function statusPayload(policy: ResolvedPolicy): Record<string, unknown> {
    return {
      server: SERVER_NAME,
      version: SERVER_VERSION,
      engine: engine.status(),
      active_sessions: vault.sizeForOwner(policy.sessionOwner),
      allowed_roots: files.allowedRoots,
      policy: {
        read_only: policy.readOnly,
        allow_raw_restore: policy.allowRawRestore,
        approval_mode: policy.approvalMode,
      },
    }
  }

  async function gateRawPiiExport(input: {
    policy: ResolvedPolicy
    tool: string
    reason: string
    sessionId?: string | null
    placeholderCount: number
    execute: () => Promise<Record<string, unknown>>
  }): Promise<ReturnType<typeof toolOk> | ReturnType<typeof toolError>> {
    const { policy } = input
    if (!policy.allowRawRestore) {
      return toolError(
        `Raw PII export is disabled by server policy (--no-raw-restore). Use maskera_write_file to restore directly to disk without exposing raw PII to the model.`,
      )
    }

    if (policy.approvalMode === "automatic") {
      return toolOk(await input.execute())
    }

    if (policy.approvalMode === "native") {
      const handshake = getClientHandshake(policy.sessionOwner)
      if (
        !requestElicitation ||
        handshake.status !== "initialized" ||
        !handshake.supportsElicitation
      ) {
        return toolError(
          `Approval mode "native" requires an MCP client with elicitation support. Reconnect with approval_mode=browser or write restored output directly via maskera_write_file.`,
        )
      }
      const response = await requestElicitation({
        message: `${input.tool} wants to release ${input.placeholderCount} original Swedish PII value(s) into the model context.`,
        requestedSchema: {
          type: "object",
          properties: {
            confirm: {
              type: "boolean",
              title: "Release raw PII into model context",
              default: false,
            },
          },
          required: ["confirm"],
        },
      })
      if (response.action !== "accept" || response.content?.confirm !== true) {
        return toolError(
          `Raw PII export via ${input.tool} was declined. Use maskera_write_file to restore directly to disk instead.`,
        )
      }
      return toolOk(await input.execute())
    }

    if (!approvals) {
      return toolError(
        `Approval mode "browser" requires the local HTTP inspector/approval server (start "maskera-mcp proxy" and connect to /mcp?approval_mode=browser).`,
      )
    }

    const summary = approvals.create({
      tool: input.tool,
      reason: input.reason,
      sessionId: input.sessionId,
      owner: policy.sessionOwner,
      placeholderCount: input.placeholderCount,
      execute: input.execute,
    })
    const approvalUrl = approvalBaseUrl
      ? `${approvalBaseUrl.replace(/\/$/, "")}/_maskera#approval-${summary.id}`
      : "/_maskera"
    return toolOk({
      status: "approval_required",
      request_id: summary.id,
      approval_url: approvalUrl,
      tool: summary.tool,
      placeholder_count: summary.placeholderCount,
      message: `Open ${approvalUrl} to approve or decline releasing raw PII, then call maskera_resume with request_id="${summary.id}".`,
    })
  }

  async function callTool(name: string, rawArgs: unknown, policy: ResolvedPolicy) {
    const startedAt = Date.now()
    const args = asObject(rawArgs)
    const owner = policy.sessionOwner
    let telemetrySessionId: string | undefined
    let telemetryRedactions = 0
    let telemetryCounts: Record<string, number> = {}

    const finish = (result: ReturnType<typeof toolOk> | ReturnType<typeof toolError>) => {
      onToolCall?.({
        tool: name,
        sessionId: telemetrySessionId,
        redactions: telemetryRedactions,
        counts: telemetryCounts,
        durationMs: Date.now() - startedAt,
        isError: "isError" in result && result.isError === true,
      })
      return result
    }

    try {
      if (policy.readOnly && WRITE_TOOLS.has(name)) {
        return finish(toolError(`Tool "${name}" is disabled in read-only mode (--read-only).`))
      }

      if (name === "maskera_redact") {
        if (typeof args.text !== "string") return finish(toolError("Missing required string: text"))
        const wantsMap = args.include_map === true
        if (wantsMap && !policy.allowRawRestore) {
          return finish(
            toolError(
              "include_map=true is disabled by server policy (--no-raw-restore). Omit include_map and use session_id with maskera_write_file instead.",
            ),
          )
        }
        const { applied, modeUsed } = await redactIntoVault(args.text, {
          mode: asMode(args.mode),
          profile: asProfile(args.profile) ?? defaultProfile,
          customTerms: mergeCustomTerms(asStringArray(args.custom_terms)),
          sessionId: typeof args.session_id === "string" ? args.session_id : undefined,
          owner,
        })
        telemetrySessionId = applied.sessionId
        telemetryRedactions = applied.totalRedactions
        telemetryCounts = applied.counts

        const payload: Record<string, unknown> = {
          redacted: applied.redacted,
          session_id: applied.sessionId,
          counts: applied.counts,
          total_redactions: applied.totalRedactions,
          mode: modeUsed,
        }
        if (wantsMap && Object.keys(applied.map).length > 0) {
          return finish(
            await gateRawPiiExport({
              policy,
              tool: "maskera_redact",
              reason: "include_map=true requested raw placeholder map",
              sessionId: applied.sessionId,
              placeholderCount: Object.keys(applied.map).length,
              execute: async () => ({ ...payload, map: applied.map }),
            }),
          )
        }
        if (wantsMap) payload.map = applied.map
        return finish(toolOk(payload))
      }

      if (name === "maskera_restore") {
        if (!policy.allowRawRestore) {
          return finish(
            toolError(
              "Raw PII export is disabled by server policy (--no-raw-restore). Use maskera_write_file to restore directly to disk without exposing raw PII to the model.",
            ),
          )
        }
        if (typeof args.text !== "string") return finish(toolError("Missing required string: text"))
        const explicitMap =
          args.map && typeof args.map === "object" && !Array.isArray(args.map)
            ? Object.fromEntries(
                Object.entries(args.map as Record<string, unknown>).filter(
                  (entry): entry is [string, string] => typeof entry[1] === "string",
                ),
              )
            : undefined
        const sessionIdArg =
          typeof args.session_id === "string" ? args.session_id.trim() : undefined
        telemetrySessionId = sessionIdArg
        // Validate the session/map eagerly so missing sessions fail immediately.
        const preview = vault.restore(args.text, {
          sessionId: sessionIdArg,
          map: explicitMap,
          owner,
        })
        return finish(
          await gateRawPiiExport({
            policy,
            tool: "maskera_restore",
            reason: "restore placeholders into model context",
            sessionId: preview.sessionId,
            placeholderCount: preview.knownPlaceholders,
            execute: async () => ({
              restored: preview.restored,
              session_id: preview.sessionId,
              known_placeholders: preview.knownPlaceholders,
            }),
          }),
        )
      }

      if (name === "maskera_resume") {
        if (policy.approvalMode !== "browser" || !approvals) {
          return finish(toolError("maskera_resume is only available in browser approval mode."))
        }
        if (typeof args.request_id !== "string" || !args.request_id.trim()) {
          return finish(toolError("Missing required non-empty string: request_id"))
        }
        const requestId = args.request_id.trim()
        const resumed = await approvals.resume(requestId, owner)
        if (resumed.status === "not_found") {
          return finish(toolError(`Unknown approval request_id "${requestId}".`))
        }
        if (resumed.status === "failed") {
          return finish(toolError(`Approval request "${requestId}" failed: ${resumed.error}`))
        }
        if (resumed.status === "completed") {
          return finish(
            toolOk({
              status: "completed",
              request_id: requestId,
              ...resumed.result,
            }),
          )
        }
        return finish(
          toolOk({
            status: resumed.status,
            request_id: requestId,
          }),
        )
      }

      if (name === "maskera_read_file") {
        if (typeof args.path !== "string") return finish(toolError("Missing required string: path"))
        const requestedMode = asMode(args.mode)
        if (engine.status().defaultMode === "auto" && requestedMode === "rules") {
          return finish(
            toolError(
              'Downgrading mode to "rules" is not allowed on maskera_read_file when the server runs in hybrid "auto" mode.',
            ),
          )
        }
        const requestedSession = typeof args.session_id === "string" ? args.session_id : undefined
        const resolvedInputPath = resolveInputPath(args.path, owner, requestedSession)
        const file = await files.readDocument(resolvedInputPath, { ocr: args.ocr === true })
        const profile = asProfile(args.profile) ?? defaultProfile
        const customTerms = mergeCustomTerms(asStringArray(args.custom_terms))
        const { applied, modeUsed } = await redactIntoVault(file.content, {
          mode: requestedMode,
          profile,
          customTerms,
          sessionId: requestedSession,
          owner,
        })
        const safePath = await redactResolvedPath(file.resolvedPath, {
          owner,
          sessionId: applied.sessionId,
          mode: requestedMode,
          profile,
          customTerms,
        })
        telemetrySessionId = applied.sessionId
        telemetryRedactions = applied.totalRedactions
        telemetryCounts = applied.counts
        return finish(
          toolOk({
            path: safePath,
            bytes: file.bytes,
            format: file.format,
            redacted: applied.redacted,
            session_id: applied.sessionId,
            counts: applied.counts,
            total_redactions: applied.totalRedactions,
            mode: modeUsed,
            ...(file.totalPages !== undefined ? { total_pages: file.totalPages } : {}),
            ...(file.scannedPages.length > 0 ? { scanned_pages: file.scannedPages } : {}),
            ...(file.metadataFields.length > 0 ? { metadata_fields: file.metadataFields } : {}),
            ...(file.warnings.length > 0 ? { warnings: file.warnings } : {}),
          }),
        )
      }

      if (name === "maskera_redact_file") {
        if (typeof args.input_path !== "string") {
          return finish(toolError("Missing required string: input_path"))
        }
        if (typeof args.output_path !== "string") {
          return finish(toolError("Missing required string: output_path"))
        }
        const requestedMode = asMode(args.mode)
        if (engine.status().defaultMode === "auto" && requestedMode === "rules") {
          return finish(
            toolError(
              'Downgrading mode to "rules" is not allowed on maskera_redact_file when the server runs in hybrid "auto" mode.',
            ),
          )
        }
        const requestedSession = typeof args.session_id === "string" ? args.session_id : undefined
        const resolvedInputPath = resolveInputPath(args.input_path, owner, requestedSession)
        const resolvedOutputPath = resolveInputPath(args.output_path, owner, requestedSession)
        const source = await files.readBytes(resolvedInputPath)
        const { detectFileFormat, localTextDraft, redactFile } = await import("@maskera/files")
        if (
          detectFileFormat(source.bytes, source.resolvedPath).format !== "text" ||
          !resolvedOutputPath.toLowerCase().endsWith(".txt")
        ) {
          return finish(
            toolError("Unverified file. Only a local UTF-8 text draft (.txt) can be saved."),
          )
        }
        const profile = asProfile(args.profile) ?? defaultProfile
        const customTerms = mergeCustomTerms(asStringArray(args.custom_terms))

        let sessionId = requestedSession ?? ""
        let modeUsed: "hybrid" | "rules" =
          engine.status().defaultMode === "rules" ? "rules" : "hybrid"
        const redactedDoc = await redactFile(
          source.bytes,
          async (text) => {
            const { applied, modeUsed: chunkMode } = await redactIntoVault(text, {
              mode: requestedMode,
              profile,
              customTerms,
              sessionId: sessionId || undefined,
              owner,
            })
            modeUsed = chunkMode
            sessionId = applied.sessionId
            return {
              text: applied.redacted,
              redactions: applied.redactions,
              map: applied.map,
              restore: (t: string) =>
                vault.restore(t, { sessionId: applied.sessionId, owner }).restored,
            }
          },
          {
            fileName: source.resolvedPath,
            verify: true,
          },
        )
        const written = await files.writeBytes(resolvedOutputPath, localTextDraft(redactedDoc), {
          overwrite: false,
        })
        const safeInputPath = await redactResolvedPath(source.resolvedPath, {
          owner,
          sessionId: sessionId || undefined,
          mode: requestedMode,
          profile,
          customTerms,
        })
        const safeOutputPath = await redactResolvedPath(written.resolvedPath, {
          owner,
          sessionId: sessionId || undefined,
          mode: requestedMode,
          profile,
          customTerms,
        })
        telemetrySessionId = sessionId || undefined
        telemetryRedactions = redactedDoc.totalRedactions
        telemetryCounts = redactedDoc.counts
        return finish(
          toolOk({
            input_path: safeInputPath,
            output_path: safeOutputPath,
            format: redactedDoc.format,
            bytes: written.bytes,
            session_id: sessionId,
            counts: redactedDoc.counts,
            total_redactions: redactedDoc.totalRedactions,
            mode: modeUsed,
            verified: redactedDoc.verified,
            metadata_cleared: redactedDoc.metadataCleared,
            ...(redactedDoc.redactedPages ? { redacted_pages: redactedDoc.redactedPages } : {}),
            ...(redactedDoc.totalPages !== undefined
              ? { total_pages: redactedDoc.totalPages }
              : {}),
            ...(redactedDoc.scannedPages.length > 0
              ? { scanned_pages: redactedDoc.scannedPages }
              : {}),
            ...(redactedDoc.warnings.length > 0 ? { warnings: redactedDoc.warnings } : {}),
          }),
        )
      }

      if (name === "maskera_write_file") {
        if (typeof args.path !== "string") return finish(toolError("Missing required string: path"))
        if (typeof args.text !== "string") return finish(toolError("Missing required string: text"))
        const normalizedSessionId =
          typeof args.session_id === "string" && args.session_id.trim()
            ? args.session_id.trim()
            : vault.resolveSessionFor(args.text, owner)
        telemetrySessionId = normalizedSessionId
        const { restored, knownPlaceholders } = vault.restore(args.text, {
          sessionId: normalizedSessionId,
          owner,
        })
        const resolvedTargetPath = resolveInputPath(args.path, owner, normalizedSessionId)
        const written = await files.writeText(resolvedTargetPath, restored, {
          overwrite: args.overwrite === true,
        })
        const safePath = await redactResolvedPath(written.resolvedPath, {
          owner,
          sessionId: normalizedSessionId,
          profile: defaultProfile,
          customTerms: defaultCustomTerms,
        })
        return finish(
          toolOk({
            path: safePath,
            bytes: written.bytes,
            session_id: normalizedSessionId,
            known_placeholders: knownPlaceholders,
          }),
        )
      }

      if (name === "maskera_list_files") {
        const listed = await files.listFiles(
          typeof args.path === "string" ? args.path : undefined,
          {
            maxEntries: asOptionalInt(args.max_entries),
            maxDepth: asOptionalInt(args.max_depth),
          },
        )
        if (listed.files.length >= 2) {
          await prewarmPathProbes(
            listed.files.map((e) => e.path),
            { profile: defaultProfile, customTerms: defaultCustomTerms },
          )
        }
        let pathSessionId: string | undefined
        const dirSegmentCache = new Map<string, { segment: string; changed: boolean }>()
        const safeFiles = []
        for (const entry of listed.files) {
          const safe = await redactRelativePath(entry.path, {
            owner,
            sessionId: pathSessionId,
            profile: defaultProfile,
            customTerms: defaultCustomTerms,
            rootBase: listed.root,
            dirSegmentCache,
          })
          pathSessionId = safe.sessionId
          safeFiles.push({ path: safe.path, bytes: entry.bytes })
        }
        return finish(
          toolOk({
            root: listed.root,
            files: safeFiles,
            truncated: listed.truncated,
            ...(pathSessionId ? { session_id: pathSessionId } : {}),
          }),
        )
      }

      if (name === "maskera_search_files") {
        if (typeof args.query !== "string" || !args.query.trim()) {
          return finish(toolError("Missing required non-empty string: query"))
        }
        const mode = asMode(args.mode)
        if (engine.status().defaultMode === "auto" && mode === "rules") {
          return finish(
            toolError(
              'Downgrading mode to "rules" is not allowed on maskera_search_files when the server runs in hybrid "auto" mode.',
            ),
          )
        }
        const requestedSession =
          typeof args.session_id === "string" && args.session_id.trim()
            ? args.session_id.trim()
            : undefined
        let resolvedQuery = args.query.trim()
        // Allow searching by an existing Maskera placeholder (e.g. [NAMN_1])
        // by resolving it locally from the session vault without exposing it.
        if (requestedSession && PLACEHOLDER_QUERY_RE.test(resolvedQuery)) {
          const mapped = vault.getReadonlyMapWithVersion(requestedSession, owner)?.map[
            resolvedQuery
          ]
          if (mapped) {
            resolvedQuery = mapped
          }
        }
        const search = await files.searchFiles(resolvedQuery, {
          path: typeof args.path === "string" ? args.path : undefined,
          caseSensitive: args.case_sensitive === true,
          maxMatches: asOptionalInt(args.max_matches),
        })
        const profile = asProfile(args.profile) ?? defaultProfile
        const customTerms = mergeCustomTerms(asStringArray(args.custom_terms))

        const scans = search.possiblyUnsearched ?? []
        // Most pages first, so PDFs that only end in an empty page do not crowd out a real scan.
        const listedScans = [...scans]
          .sort((a, b) => b.pages - a.pages)
          .slice(0, MAX_UNSEARCHED_FILES)
        const unsearched = search.unsearched ?? []
        // Documents first, so large logs do not crowd them out.
        const listedUnsearched = [...unsearched]
          .sort((a, b) => Number(isDocumentPath(b.path)) - Number(isDocumentPath(a.path)))
          .slice(0, MAX_UNSEARCHED_FILES)

        // Batch-prewarm unique matched lines and path probes via ONNX coalescing
        // before assigning deterministic vault tokens in match order.
        if (fastDetect && mode !== "rules" && engine.status().defaultMode !== "rules") {
          const uniqueLines = new Set<string>()
          for (const m of search.matches) {
            if (m.lineText.trim() && m.lineText.length <= 16_384) uniqueLines.add(m.lineText)
          }
          const warmups: Promise<unknown>[] = []
          const caller = {}
          if (uniqueLines.size >= 2) {
            for (const line of uniqueLines) {
              warmups.push(fastDetect(line, { mode, profile, customTerms, caller }).catch(() => {}))
            }
          }
          const paths = [...search.matches, ...listedScans, ...listedUnsearched].map(
            (entry) => entry.path,
          )
          if (paths.length >= 2) {
            warmups.push(prewarmPathProbes(paths, { mode, profile, customTerms, caller }))
          }
          if (warmups.length > 0) await Promise.all(warmups)
        }

        let activeSessionId = requestedSession
        const totalCounts: Record<string, number> = {}
        let totalRedactions = 0
        const pendingMatches: Array<{ path: string; line: number; redactedLine: string }> = []
        const safePathByRaw = new Map<string, string>()
        const dirSegmentCache = new Map<string, { segment: string; changed: boolean }>()
        const toSafePath = async (rawPath: string): Promise<string> => {
          const known = safePathByRaw.get(rawPath)
          if (known !== undefined) return known
          const safe = await redactRelativePath(rawPath, {
            owner,
            sessionId: activeSessionId,
            mode,
            profile,
            customTerms,
            rootBase: search.root,
            dirSegmentCache,
          })
          activeSessionId = safe.sessionId ?? activeSessionId
          safePathByRaw.set(rawPath, safe.path)
          return safe.path
        }

        for (const match of search.matches) {
          const { applied } = await redactIntoVault(match.lineText, {
            mode,
            profile,
            customTerms,
            sessionId: activeSessionId,
            owner,
          })
          activeSessionId = applied.sessionId
          totalRedactions += applied.totalRedactions
          for (const [label, count] of Object.entries(applied.counts)) {
            totalCounts[label] = (totalCounts[label] ?? 0) + count
          }
          pendingMatches.push({
            path: await toSafePath(match.path),
            line: match.line,
            redactedLine: applied.redacted,
          })
        }

        const unsearchedPdfs: Array<{ path: string; pages: number }> = []
        for (const pdf of listedScans) {
          unsearchedPdfs.push({ path: await toSafePath(pdf.path), pages: pdf.pages })
        }
        const unsearchedFiles: Array<{ path: string; reason: UnsearchedReason }> = []
        for (const file of listedUnsearched) {
          unsearchedFiles.push({ path: await toSafePath(file.path), reason: file.reason })
        }
        const warnings: string[] = []
        if (unsearched.length > 0) {
          warnings.push(
            `${unsearched.length} file(s) could not be fully searched because they are too large, password-protected, not UTF-8, damaged or of a kind Maskera cannot read. The text you searched for may still be in them.`,
          )
        }
        if (scans.length > 0) {
          warnings.push(
            `${scans.length} PDF file(s) have pages with little or no text. Those pages may be scanned images, and text in images is not searched. Use maskera_read_file with ocr: true to read them.`,
          )
        }

        // Compile the session secret enforcer ONCE after all lines are redacted
        // (avoids O(M^2) RegExp recompilation across M matches and protects early
        // lines with secrets discovered on later lines too).
        const finalEnforcer = activeSessionId
          ? getCachedSecretEnforcer(activeSessionId, owner)
          : EMPTY_SECRET_ENFORCER
        const redactedMatches: Array<{ path: string; line: number; redacted_line: string }> =
          new Array(pendingMatches.length)
        for (let i = 0; i < pendingMatches.length; i++) {
          const pm = pendingMatches[i] as (typeof pendingMatches)[number]
          const safeguarded = applyCompiledSecretEnforcer(pm.redactedLine, finalEnforcer)
          totalRedactions += safeguarded.extraRedactions
          redactedMatches[i] = {
            path: pm.path,
            line: pm.line,
            redacted_line: truncatePreservingPlaceholders(safeguarded.text, 500),
          }
        }

        const ensuredSessionId =
          activeSessionId ??
          vault.apply(
            "",
            { text: "", map: {}, redactions: [], restore: (s) => s },
            requestedSession,
            owner,
          ).sessionId
        telemetrySessionId = ensuredSessionId
        telemetryRedactions = totalRedactions
        telemetryCounts = totalCounts

        return finish(
          toolOk({
            root: search.root,
            scanned_files: search.scannedFiles,
            session_id: ensuredSessionId,
            counts: totalCounts,
            total_redactions: totalRedactions,
            truncated: search.truncated,
            matches: redactedMatches,
            ...(unsearchedPdfs.length > 0 ? { possibly_unsearched_pdfs: unsearchedPdfs } : {}),
            ...(unsearchedFiles.length > 0 ? { unsearched_files: unsearchedFiles } : {}),
            ...(warnings.length > 0 ? { warnings } : {}),
          }),
        )
      }

      if (name === "maskera_list_sessions") {
        return finish(toolOk({ sessions: vault.list(owner) }))
      }

      if (name === "maskera_clear_session") {
        if (typeof args.session_id !== "string" || !args.session_id.trim()) {
          return finish(toolError("Missing required non-empty string: session_id"))
        }
        const normalizedSessionId = args.session_id.trim()
        telemetrySessionId = normalizedSessionId
        return finish(
          toolOk({
            session_id: normalizedSessionId,
            cleared: vault.clear(normalizedSessionId, owner),
          }),
        )
      }

      if (name === "maskera_status") {
        return finish(toolOk(statusPayload(policy)))
      }

      return finish(toolError(`Unknown tool "${name}".`))
    } catch (err) {
      let message = err instanceof Error ? err.message : String(err)
      // Never leak vault secrets back to the LLM through FileGuard/OS error
      // messages when resolveInputPath expanded a placeholder in an argument.
      // Reuse cached per-session compiled enforcers instead of cloning every map.
      for (const summary of vault.list(owner)) {
        if (summary.entityCount === 0) continue
        message = applyCompiledSecretEnforcer(
          message,
          getCachedSecretEnforcer(summary.sessionId, owner),
        ).text
      }
      return finish(toolError(message))
    }
  }

  return {
    vault,
    getClientState(owner?: string): ClientHandshakeState {
      return getClientHandshake(owner ?? options.sessionOwner ?? "default")
    },
    clearOwner(owner: string): void {
      clientSessions.delete(owner)
      ownerPathAliases.delete(owner)
      const prefix = `${owner}\0`
      for (const key of secretEnforcerCache.keys()) {
        if (key.startsWith(prefix)) secretEnforcerCache.delete(key)
      }
    },
    clearAllOwners(): void {
      clientSessions.clear()
      ownerPathAliases.clear()
      secretEnforcerCache.clear()
    },
    async handleMessage(
      raw: unknown,
      policyOverride?: MaskeraMcpPolicy,
    ): Promise<JsonRpcResponse | null> {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        return {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32600, message: "Invalid Request" },
        }
      }
      const req = raw as JsonRpcRequest
      const hasIdProp = Object.hasOwn(req, "id")
      const validId =
        typeof req.id === "string" || typeof req.id === "number" || req.id === null
          ? req.id
          : undefined

      if (
        req.jsonrpc !== "2.0" ||
        typeof req.method !== "string" ||
        (hasIdProp && validId === undefined)
      ) {
        return {
          jsonrpc: "2.0",
          id: validId ?? null,
          error: { code: -32600, message: "Invalid Request" },
        }
      }

      const id = validId
      // JSON-RPC notifications (no id) never receive a response.
      if (id === undefined) {
        return null
      }

      const policy = resolvePolicy(policyOverride)

      if (req.method === "initialize") {
        const params = asObject(req.params)
        const clientCaps = asObject(params.capabilities)
        const supportsElicitation = Boolean("elicitation" in clientCaps && clientCaps.elicitation)
        const requested =
          typeof params.protocolVersion === "string" ? params.protocolVersion : undefined
        const protocolVersion =
          requested && (SUPPORTED_PROTOCOLS as readonly string[]).includes(requested)
            ? requested
            : SUPPORTED_PROTOCOLS[0]
        setClientInitialized(policy.sessionOwner, protocolVersion, supportsElicitation)
        return {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion,
            capabilities: {
              tools: { listChanged: false },
              prompts: { listChanged: false },
              resources: { subscribe: false, listChanged: false },
            },
            serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
            instructions: [
              "Maskera redacts Swedish personal data locally on-device.",
              "Use maskera_list_files and maskera_search_files to explore sensitive folders without leaking raw PII via grep.",
              "Use maskera_read_file to read sensitive local files already redacted, maskera_redact for raw snippets, and maskera_write_file to restore placeholders directly to disk without exposing real PII to the model.",
              'Pass profile="clinical" for Swedish healthcare text and custom_terms for client codenames.',
              `Read resource ${MASKERA_SKILL_URI} or prompt "maskera-workflow" for the full operating guide.`,
            ].join(" "),
          },
        }
      }

      if (req.method === "ping") {
        return { jsonrpc: "2.0", id, result: {} }
      }

      if (req.method === "tools/list") {
        return { jsonrpc: "2.0", id, result: { tools: visibleTools(policy) } }
      }

      if (req.method === "tools/call") {
        const params = asObject(req.params)
        if (typeof params.name !== "string") {
          return {
            jsonrpc: "2.0",
            id,
            error: { code: -32602, message: "Invalid params: missing tool name" },
          }
        }
        const result = await callTool(params.name, params.arguments, policy)
        return { jsonrpc: "2.0", id, result }
      }

      if (req.method === "prompts/list") {
        return { jsonrpc: "2.0", id, result: { prompts: MASKERA_PROMPTS } }
      }

      if (req.method === "prompts/get") {
        const params = asObject(req.params)
        if (typeof params.name !== "string") {
          return {
            jsonrpc: "2.0",
            id,
            error: { code: -32602, message: "Invalid params: missing prompt name" },
          }
        }
        const rendered = renderMaskeraPrompt(params.name, asObject(params.arguments))
        if (!rendered) {
          return {
            jsonrpc: "2.0",
            id,
            error: { code: -32602, message: `Unknown prompt "${params.name}".` },
          }
        }
        return { jsonrpc: "2.0", id, result: rendered }
      }

      if (req.method === "resources/list") {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            resources: [
              {
                uri: MASKERA_SKILL_URI,
                name: "maskera-skill",
                title: "Maskera agent workflow skill",
                description:
                  "Complete local Swedish PII redaction operating guide for AI agents (proxy, MCP tools, guard, clinical profile).",
                mimeType: "text/markdown",
              },
              {
                uri: MASKERA_STATUS_URI,
                name: "maskera-status",
                title: "Maskera MCP server status",
                description: "Live local engine, session count, allowed roots, and policy state.",
                mimeType: "application/json",
              },
            ],
          },
        }
      }

      if (req.method === "resources/read") {
        const params = asObject(req.params)
        if (typeof params.uri !== "string") {
          return {
            jsonrpc: "2.0",
            id,
            error: { code: -32602, message: "Invalid params: missing resource uri" },
          }
        }
        if (params.uri === MASKERA_SKILL_URI) {
          return {
            jsonrpc: "2.0",
            id,
            result: {
              contents: [
                {
                  uri: MASKERA_SKILL_URI,
                  mimeType: "text/markdown",
                  text: MASKERA_SKILL_MARKDOWN,
                },
              ],
            },
          }
        }
        if (params.uri === MASKERA_STATUS_URI) {
          return {
            jsonrpc: "2.0",
            id,
            result: {
              contents: [
                {
                  uri: MASKERA_STATUS_URI,
                  mimeType: "application/json",
                  text: JSON.stringify(statusPayload(policy), null, 2),
                },
              ],
            },
          }
        }
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32002, message: `Resource not found: ${params.uri}` },
        }
      }

      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Method not found: ${req.method}` },
      }
    },
  }
}
