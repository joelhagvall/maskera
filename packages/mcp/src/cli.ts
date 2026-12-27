#!/usr/bin/env node
import { readFile, stat, writeFile } from "node:fs/promises"
import { basename, delimiter, dirname, extname, join } from "node:path"
import { format } from "node:util"
import type { RedactionProfile } from "maskera"
import type { ApprovalMode } from "./approvals"
import type { MaskeraEngine, MaskMode } from "./engine"
import type { InstallClient, InstallResult, InstallTransport, UninstallResult } from "./install"
import type { ServiceAction } from "./service"
import { updateNotice } from "./update-notice"

declare const __MASKERA_MCP_VERSION__: string | undefined

const CLI_NAME = "maskera-mcp"
const MAX_DEFAULT_FILE_BYTES = 25 * 1024 * 1024 // 25 MiB
const SUPPORTED_CLIENTS = [
  "claude-code",
  "claude-desktop",
  "codex",
  "cursor",
  "opencode",
  "t3-code",
] as const

function isInstallClient(value: string): value is InstallClient {
  return (SUPPORTED_CLIENTS as readonly string[]).includes(value)
}

async function resolveCliVersion(): Promise<string> {
  if (typeof __MASKERA_MCP_VERSION__ === "string") return __MASKERA_MCP_VERSION__
  const { createRequire } = await import("node:module")
  return (createRequire(import.meta.url)("../package.json") as { version: string }).version
}

type Subcommand =
  | "mcp"
  | "proxy"
  | "wrap"
  | "guard"
  | "redact"
  | "install"
  | "uninstall"
  | "audit"
  | "doctor"
  | "service"

interface ParsedCli {
  command: Subcommand
  roots: string[]
  defaultMode: MaskMode
  profile?: RedactionProfile
  customTerms: string[]
  allowRawRestore: boolean
  readOnly: boolean
  approvalMode: ApprovalMode
  help: boolean
  version: boolean
  // proxy & wrap flags
  host: string
  port: number
  portExplicit: boolean
  upstream?: string
  anthropicUpstream?: string
  openaiUpstream?: string
  restoreResponses: boolean
  blockBinary: boolean
  ocr: boolean
  auditLogPath?: string
  openInspector: boolean
  // wrap child command
  wrapCommand?: string
  wrapArgs: string[]
  // guard & redact flags
  redact: boolean
  noProxy: boolean
  file?: string
  outFile?: string
  // install flags
  client?: InstallClient | "all"
  transport: InstallTransport
  mcpUrl?: string
  configPath?: string
  apply: boolean
  project: boolean
  withHook: boolean
  dryRun: boolean
  verify: boolean
  // service flags
  serviceAction?: ServiceAction
  // audit flags
  auditAction?: "summary"
  since?: string
  // doctor / receipt flags
  proxyUrl?: string
  receiptPath?: string
  json: boolean
}

function parseApprovalMode(raw: string): ApprovalMode {
  const v = raw.trim().toLowerCase()
  if (v === "automatic" || v === "browser" || v === "native") return v
  throw new Error(`Invalid --approval-mode "${raw}": expected "automatic", "browser", or "native".`)
}

function isServiceAction(value: string): value is ServiceAction {
  return value === "install" || value === "status" || value === "uninstall"
}

function parseArgs(argv: readonly string[]): ParsedCli {
  let startIndex = 0
  let command: Subcommand = "mcp"
  if (
    argv[0] === "proxy" ||
    argv[0] === "wrap" ||
    argv[0] === "guard" ||
    argv[0] === "redact" ||
    argv[0] === "mcp" ||
    argv[0] === "install" ||
    argv[0] === "uninstall" ||
    argv[0] === "audit" ||
    argv[0] === "doctor" ||
    argv[0] === "service"
  ) {
    command = argv[0]
    startIndex = 1
  }

  const roots: string[] = []
  const customTerms: string[] = []
  let defaultMode: MaskMode = process.env.MASKERA_MCP_MODE === "rules" ? "rules" : "auto"
  let profile: RedactionProfile | undefined
  let allowRawRestore = process.env.MASKERA_MCP_NO_RAW_RESTORE !== "1"
  let readOnly = process.env.MASKERA_MCP_READ_ONLY === "1"
  let approvalMode: ApprovalMode = process.env.MASKERA_MCP_APPROVAL_MODE
    ? parseApprovalMode(process.env.MASKERA_MCP_APPROVAL_MODE)
    : "automatic"
  let help = false
  let version = false
  let host = process.env.MASKERA_PROXY_HOST || "127.0.0.1"
  let port = Number(process.env.MASKERA_PROXY_PORT || "8787")
  let portExplicit = Boolean(process.env.MASKERA_PROXY_PORT)
  let upstream = process.env.MASKERA_PROXY_UPSTREAM || undefined
  let anthropicUpstream = process.env.MASKERA_ANTHROPIC_UPSTREAM || undefined
  let openaiUpstream = process.env.MASKERA_OPENAI_UPSTREAM || undefined
  let restoreResponses = true
  let blockBinary = process.env.MASKERA_PROXY_BLOCK_BINARY === "1"
  let ocr = process.env.MASKERA_OCR === "1"
  let auditLogPath = process.env.MASKERA_AUDIT_LOG || undefined
  let openInspector = false
  let wrapCommand: string | undefined
  const wrapArgs: string[] = []
  let redact = false
  let noProxy = process.env.MASKERA_GUARD_NO_PROXY === "1"
  let file: string | undefined
  let outFile: string | undefined
  let client: InstallClient | "all" | undefined
  let transport: InstallTransport = "stdio"
  let mcpUrl: string | undefined
  let configPath: string | undefined
  let apply = false
  let project = false
  let withHook = false
  let dryRun = false
  let verify = true
  let serviceAction: ServiceAction | undefined
  let auditAction: "summary" | undefined
  let since: string | undefined
  let proxyUrl: string | undefined
  let receiptPath: string | undefined
  let json = false

  const envRoots = process.env.MASKERA_MCP_ROOTS
  if (envRoots) {
    for (const entry of envRoots.split(delimiter)) {
      const trimmed = entry.trim()
      if (trimmed) roots.push(trimmed)
    }
  }

  const takeValue = (
    flag: string,
    arg: string,
    index: number,
    allowLeadingDash = false,
  ): { value: string; nextIndex: number } => {
    const eq = arg.indexOf("=")
    if (eq >= 0) {
      const value = arg.slice(eq + 1)
      if (!value.trim()) throw new Error(`Flag ${flag} requires a non-empty value.`)
      return { value, nextIndex: index }
    }
    const next = argv[index + 1]
    if (next === undefined || !next.trim() || (!allowLeadingDash && next.startsWith("-"))) {
      throw new Error(`Flag ${flag} requires a non-empty value.`)
    }
    return { value: next, nextIndex: index + 1 }
  }

  for (let i = startIndex; i < argv.length; i++) {
    const arg = argv[i] ?? ""

    if (command === "wrap") {
      if (arg === "--") {
        wrapCommand = argv[i + 1]
        wrapArgs.push(...argv.slice(i + 2))
        break
      }
      if (!arg.startsWith("-")) {
        wrapCommand = arg
        wrapArgs.push(...argv.slice(i + 1))
        break
      }
    }

    const eq = arg.indexOf("=")
    const flag = eq >= 0 ? arg.slice(0, eq) : arg
    const nextVal = (allowDash = false): string => {
      const res = takeValue(flag, arg, i, allowDash)
      i = res.nextIndex
      return res.value
    }

    if (flag === "--help" || flag === "-h") {
      help = true
    } else if (flag === "--version" || flag === "-v") {
      version = true
    } else if (flag === "--rules-only") {
      defaultMode = "rules"
    } else if (flag === "--no-raw-restore") {
      allowRawRestore = false
    } else if (flag === "--read-only") {
      readOnly = true
    } else if (flag === "--approval-mode" || flag === "--elicitation-mode") {
      approvalMode = parseApprovalMode(nextVal())
    } else if (flag === "--no-restore") {
      restoreResponses = false
    } else if (flag === "--block-binary") {
      blockBinary = true
    } else if (flag === "--ocr") {
      ocr = true
    } else if (flag === "--open") {
      openInspector = true
    } else if (flag === "--redact") {
      redact = true
    } else if (flag === "--no-proxy") {
      noProxy = true
    } else if (flag === "--apply") {
      apply = true
    } else if (flag === "--project") {
      project = true
    } else if (flag === "--with-hook") {
      withHook = true
    } else if (flag === "--dry-run") {
      dryRun = true
    } else if (flag === "--no-verify") {
      verify = false
    } else if (flag === "--json") {
      json = true
    } else if (flag === "--root") {
      const value = nextVal().trim()
      if (value) roots.push(value)
    } else if (flag === "--host") {
      host = nextVal().trim()
    } else if (flag === "--port") {
      const value = nextVal()
      const parsedPort = Number(value.trim())
      if (!Number.isInteger(parsedPort) || parsedPort < 0 || parsedPort > 65535) {
        throw new Error(`Invalid --port "${value}": expected integer 0..65535.`)
      }
      port = parsedPort
      portExplicit = true
    } else if (flag === "--upstream") {
      upstream = nextVal().trim()
    } else if (flag === "--anthropic-upstream") {
      anthropicUpstream = nextVal().trim()
    } else if (flag === "--openai-upstream") {
      openaiUpstream = nextVal().trim()
    } else if (flag === "--profile") {
      const value = nextVal()
      if (value !== "general" && value !== "clinical") {
        throw new Error(`Invalid --profile "${value}": expected "general" or "clinical".`)
      }
      profile = value
    } else if (flag === "--custom-term") {
      customTerms.push(nextVal(true))
    } else if (flag === "--audit-log") {
      auditLogPath = nextVal().trim() || undefined
    } else if (flag === "--file") {
      file = nextVal(true)
    } else if (flag === "--out" || flag === "-o") {
      outFile = nextVal(true)
    } else if (flag === "--transport") {
      const value = nextVal()
      if (value !== "stdio" && value !== "http") {
        throw new Error(`Invalid --transport "${value}": expected "stdio" or "http".`)
      }
      transport = value
    } else if (flag === "--url") {
      mcpUrl = nextVal().trim()
    } else if (flag === "--config") {
      configPath = nextVal(true)
    } else if (flag === "--proxy-url") {
      proxyUrl = nextVal().trim()
    } else if (flag === "--receipt") {
      receiptPath = nextVal(true)
    } else if (flag === "--since") {
      since = nextVal().trim()
    } else if (
      (command === "install" || command === "uninstall") &&
      !arg.startsWith("-") &&
      !client
    ) {
      if (arg === "all") {
        client = "all"
      } else if (isInstallClient(arg)) {
        client = arg
      } else {
        throw new Error(
          `Unknown client "${arg}". Expected one of: ${SUPPORTED_CLIENTS.join(", ")}, or all.`,
        )
      }
    } else if (command === "audit" && !arg.startsWith("-") && !auditAction) {
      if (arg !== "summary") {
        throw new Error(`Unknown audit action "${arg}". Expected: summary.`)
      }
      auditAction = "summary"
    } else if (command === "redact" && !arg.startsWith("-") && !file) {
      file = arg
    } else if (command === "service" && !arg.startsWith("-") && !serviceAction) {
      if (!isServiceAction(arg)) {
        throw new Error(`Unknown service action "${arg}". Expected: install, status, or uninstall.`)
      }
      serviceAction = arg
    } else {
      throw new Error(`Unknown option "${arg}". Run with --help for usage.`)
    }
  }

  if (roots.length === 0) roots.push(process.cwd())
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid port "${String(port)}": expected integer 0..65535.`)
  }

  return {
    command,
    roots,
    defaultMode,
    profile,
    customTerms,
    allowRawRestore,
    readOnly,
    approvalMode,
    help,
    version,
    host,
    port,
    portExplicit,
    upstream,
    anthropicUpstream,
    openaiUpstream,
    restoreResponses,
    blockBinary,
    ocr,
    auditLogPath,
    openInspector,
    wrapCommand,
    wrapArgs,
    redact,
    noProxy,
    file,
    outFile,
    client,
    transport,
    mcpUrl,
    configPath,
    apply,
    project,
    withHook,
    dryRun,
    verify,
    serviceAction,
    auditAction,
    since,
    proxyUrl,
    receiptPath,
    json,
  }
}

function printHelp(version: string): void {
  process.stdout.write(
    [
      `${CLI_NAME} ${version}`,
      "Local Swedish PII redaction for AI agents.",
      "",
      "Usage:",
      "  maskera-mcp [mcp]              [--root <dir>] [--no-raw-restore] [--read-only] [--approval-mode automatic|native] [--rules-only]",
      "  maskera-mcp proxy              [--port 8787] [--host 127.0.0.1] [--root <dir>] [--open] [--upstream <url>] [--audit-log <file.jsonl>] [--no-raw-restore] [--read-only] [--approval-mode automatic|browser] [--rules-only] [--no-restore] [--block-binary]",
      "  maskera-mcp wrap [flags] -- <cmd> [args...]",
      "  maskera-mcp guard              [--redact] [--file <path>] [--out <path>] [--proxy-url <url>] [--no-proxy] [--rules-only]",
      "  maskera-mcp redact <file>      [-o|--out <new.txt>] [--profile general|clinical] [--rules-only] [--json]",
      `  maskera-mcp install [client|all] [--transport stdio|http] [--url <http://127.0.0.1:8787/mcp>] [--root <dir>] [--apply] [--project] [--with-hook] [--no-raw-restore] [--read-only] [--config <path>] [--receipt <file.json>] [--no-verify] [--dry-run]`,
      `  maskera-mcp uninstall [client|all] [--apply] [--project] [--config <path>] [--dry-run] [--json]`,
      "  maskera-mcp audit summary      [--file <file.jsonl>] [--since 24h] [--json]",
      "  maskera-mcp doctor             [--root <dir>] [--proxy-url <url>] [--receipt <file.json>] [--rules-only] [--json]",
      "  maskera-mcp service <install|status|uninstall> [--port 8787] [--root <dir>] [--no-raw-restore] [--rules-only] [--dry-run] [--json]",
      "",
      "Subcommands:",
      "  mcp       (default) Start MCP stdio server (read/write/redact/list/search UTF-8/PDF/DOCX/XLSX files, restore, prompts, resources)",
      "  proxy     Start local Anthropic/OpenAI HTTP reverse proxy + Streamable HTTP /mcp + live inspector",
      "  wrap      Start an ephemeral local proxy, run a CLI with proxy env vars, and print a session receipt on exit",
      "  guard     Check stdin (exit 2 on detection). File checks always exit 2. Use --file with --redact --out <new.txt> for a private text draft.",
      "  redact    Save an unverified local UTF-8 draft (.txt only). Do not share.",
      `  install   Auto-detect or configure an MCP client (${SUPPORTED_CLIENTS.join(", ")}, or all) + optional guard hook (--with-hook) + setup receipt`,
      `  uninstall Remove only Maskera's MCP entry and guard hook from a client (${SUPPORTED_CLIENTS.join(", ")}, or all)`,
      "  audit     Summarize local zero-PII proxy audit logs across rotated archives (maskera-mcp audit summary)",
      "  doctor    Verify Node runtime, workspace roots, local Swedish PII roundtrip, and running proxy + /mcp",
      "  service   Install, inspect, or remove a local launchd (macOS) or systemd --user (Linux) background proxy service",
      "",
      "Common options:",
      "  --rules-only            Deterministic Swedish rules only (no ONNX model load)",
      "  --profile <p>           Precision profile: 'general' or 'clinical'",
      "  --custom-term <word>    Extra protected word/phrase (repeatable)",
      "  --no-raw-restore        Block maskera_restore and include_map=true (allow maskera_write_file only)",
      "  --read-only             Hide and block maskera_write_file and maskera_clear_session",
      "  --approval-mode <m>     Raw PII export gate: 'automatic' (default), 'browser', or 'native'",
      "  --block-binary          Compatibility flag. Binary attachments are always blocked.",
      "  --open                  Open local live inspector (/_maskera) in the browser (proxy/wrap)",
      "  -v, --version           Print version",
      "  -h, --help              Print this help",
      "",
      "Environment:",
      "  MASKERA_MCP_ROOTS           Path-delimited allowed workspace roots (mcp/proxy)",
      "  MASKERA_MCP_MODE            'auto' (default) or 'rules'",
      "  MASKERA_MCP_NO_RAW_RESTORE  '1' to disable raw PII export into model context",
      "  MASKERA_MCP_READ_ONLY       '1' to disable file writes and session clears",
      "  MASKERA_MCP_APPROVAL_MODE   'automatic', 'browser', or 'native'",
      "  MASKERA_MODEL_PATH          Local ONNX model directory base path",
      "  MASKERA_MODEL_ID            Model id (defaults to joelhagvall/maskera-sv-ner)",
      "  MASKERA_DTYPE               ONNX dtype: 'q8' (default on Node), 'q4', or 'fp32'",
      "  MASKERA_CACHE_DIR           Transformers.js cache directory",
      "  MASKERA_ALLOW_REMOTE_MODELS '0' to disable Hugging Face Hub downloads",
      "",
    ].join("\n"),
  )
}

async function buildEngine(args: ParsedCli): Promise<MaskeraEngine> {
  const { createMaskeraEngine, createModelProgressLogger } = await import("./engine")
  const showProgress = args.command !== "mcp" && !args.json
  return createMaskeraEngine({
    defaultMode: args.defaultMode,
    onModelStatus: showProgress ? createModelProgressLogger() : undefined,
    nerOptions: {
      localModelPath: process.env.MASKERA_MODEL_PATH || undefined,
      model: process.env.MASKERA_MODEL_ID || undefined,
      dtype: process.env.MASKERA_DTYPE || undefined,
      cacheDir: process.env.MASKERA_CACHE_DIR || undefined,
      allowRemoteModels:
        process.env.MASKERA_ALLOW_REMOTE_MODELS === "0"
          ? false
          : process.env.MASKERA_ALLOW_REMOTE_MODELS === "1"
            ? true
            : undefined,
    },
  })
}

const MAX_GUARD_INPUT_BYTES = 16 * 1024 * 1024 // 16 MiB ceiling

async function readStdinAll(maxBytes = MAX_GUARD_INPUT_BYTES): Promise<string> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of process.stdin) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.byteLength
    if (total > maxBytes) {
      throw new Error(`Input exceeds max allowed size (${maxBytes} bytes).`)
    }
    chunks.push(buf)
  }
  return Buffer.concat(chunks).toString("utf8")
}

function formatSingleInstallHuman(installed: InstallResult): string {
  const lines: string[] = []
  if (installed.applied && installed.command) {
    lines.push(`Registered Maskera in ${installed.client} (${installed.transport}):`)
    lines.push(`  ${installed.command}`)
    if (installed.applyOutput) lines.push(`  ${installed.applyOutput}`)
  } else if (installed.written && installed.configPath) {
    lines.push(`Updated ${installed.configPath} for ${installed.client} (${installed.transport}).`)
  } else if (installed.command) {
    lines.push(
      `Run this command for ${installed.client} (or pass --apply to run it automatically):`,
    )
    lines.push("")
    lines.push(`  ${installed.command}`)
  } else if (installed.configPath) {
    lines.push(`Dry run for ${installed.client} (${installed.configPath}):`)
    lines.push("")
    lines.push(installed.snippet.trimEnd())
  } else {
    lines.push(`Add this to ${installed.client}:`)
    lines.push("")
    lines.push(installed.snippet.trimEnd())
  }
  if (installed.hookPath) {
    lines.push(
      installed.hookWritten
        ? `Installed PII guard hook in ${installed.hookPath}.`
        : `Dry run: would install PII guard hook in ${installed.hookPath}.`,
    )
  }
  return `${lines.join("\n")}\n`
}

function formatSingleUninstallHuman(removed: UninstallResult): string {
  const lines: string[] = []
  if (removed.applied && removed.command) {
    lines.push(`Removed Maskera from ${removed.client}:`)
    lines.push(`  ${removed.command}`)
    if (removed.applyOutput) lines.push(`  ${removed.applyOutput}`)
  } else if (removed.written && removed.configPath) {
    lines.push(`Removed Maskera from ${removed.configPath} (${removed.client}).`)
  } else if (removed.command) {
    lines.push(
      `Run this command to remove Maskera from ${removed.client} (or pass --apply to run it automatically):`,
    )
    lines.push(`  ${removed.command}`)
  } else if (removed.removed && removed.configPath) {
    lines.push(`Dry run: would remove Maskera from ${removed.configPath} (${removed.client}).`)
  } else {
    lines.push(`No Maskera MCP entry found for ${removed.client}.`)
  }
  if (removed.hookRemoved && removed.hookPath) {
    lines.push(
      removed.hookWritten
        ? `Removed Maskera PII guard hook from ${removed.hookPath}.`
        : `Dry run: would remove Maskera PII guard hook from ${removed.hookPath}.`,
    )
  }
  return `${lines.join("\n")}\n`
}

async function main(): Promise<void> {
  // Never let a closed stderr pipe turn a guard block (exit 2) into exit 0.
  process.stderr.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code === "EPIPE") return
    throw err
  })
  process.stdout.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code === "EPIPE") process.exit(isGuardCommand ? 2 : 0)
    throw err
  })

  const args = parseArgs(process.argv.slice(2))

  if (args.version) {
    process.stdout.write(`${CLI_NAME} ${await resolveCliVersion()}\n`)
    return
  }

  if (args.help) {
    printHelp(await resolveCliVersion())
    return
  }

  // Route third-party console output (Transformers.js / ONNX warnings) to
  // stderr so stdout stays clean for MCP JSON-RPC, install/doctor --json, and guard --redact.
  const writeStderr = (...items: unknown[]) => {
    process.stderr.write(`${format(...items)}\n`)
  }
  console.log = writeStderr
  console.info = writeStderr
  console.debug = writeStderr
  console.warn = writeStderr

  if (args.command === "service") {
    const { runService } = await import("./service")
    const action: ServiceAction = args.serviceAction ?? "status"
    const res = await runService({
      action,
      host: args.host,
      port: args.port,
      roots: args.roots,
      rulesOnly: args.defaultMode === "rules",
      noRawRestore: !args.allowRawRestore,
      readOnly: args.readOnly,
      approvalMode: args.approvalMode,
      profile: args.profile,
      customTerms: args.customTerms,
      auditLogPath: args.auditLogPath,
      dryRun: args.dryRun,
    })
    if (args.json) {
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`)
    } else {
      process.stdout.write(`${res.detail}\n`)
      if (args.dryRun && res.snippet) {
        process.stdout.write(`\n${res.snippet}`)
      } else if (res.action === "install" && res.installed) {
        process.stdout.write(
          `  Inspector:           ${res.inspectorUrl}\n  Streamable HTTP MCP: ${res.mcpUrl}\n`,
        )
      }
    }
    if (res.manager === "unsupported" && action !== "status") process.exit(1)
    return
  }

  if (args.command === "audit") {
    const filePath = args.file ?? args.auditLogPath
    if (!filePath) {
      throw new Error("Missing audit log path. Pass --file <path.jsonl> or set MASKERA_AUDIT_LOG.")
    }
    const { formatAuditSummary, parseDurationMs, summarizeAuditLog } = await import("./audit-log")
    const sinceMs = args.since ? parseDurationMs(args.since) : undefined
    const summary = await summarizeAuditLog({ filePath, sinceMs })
    if (args.json) {
      process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`)
    } else {
      process.stdout.write(formatAuditSummary(summary))
    }
    return
  }

  if (args.command === "uninstall") {
    const { detectInstalledClients, runUninstall } = await import("./install")
    let targets: InstallClient[] = []
    if (!args.client) {
      const detected = await detectInstalledClients()
      if (detected.length === 1 && detected[0]) {
        targets = [detected[0]]
      } else if (detected.length > 1) {
        if (args.json) {
          process.stdout.write(`${JSON.stringify({ detected }, null, 2)}\n`)
          return
        }
        process.stdout.write(
          [
            `Detected clients: ${detected.join(", ")}`,
            "",
            "Run uninstall for one client, or pass 'all' to remove Maskera from all detected clients:",
            ...detected.map((c) => `  npx -y @maskera/mcp uninstall ${c}`),
            "  npx -y @maskera/mcp uninstall all",
            "",
          ].join("\n"),
        )
        return
      } else {
        throw new Error(
          `No supported AI client detected. Specify one explicitly: maskera-mcp uninstall <${SUPPORTED_CLIENTS.join("|")}>`,
        )
      }
    } else if (args.client === "all") {
      const detected = await detectInstalledClients()
      if (detected.length === 0) {
        throw new Error(
          `No supported AI client detected for "uninstall all". Specify one explicitly: maskera-mcp uninstall <${SUPPORTED_CLIENTS.join("|")}>`,
        )
      }
      targets = detected
    } else {
      targets = [args.client]
    }
    const results: Array<UninstallResult | { client: InstallClient; error: string }> = []
    let hadError = false
    for (const targetClient of targets) {
      try {
        results.push(
          await runUninstall({
            client: targetClient,
            configPath: targets.length === 1 ? args.configPath : undefined,
            apply: args.apply,
            project: args.project,
            dryRun: args.dryRun,
          }),
        )
      } catch (err) {
        hadError = true
        results.push({
          client: targetClient,
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }
    if (args.json) {
      process.stdout.write(
        `${JSON.stringify(results.length === 1 ? results[0] : { clients: results }, null, 2)}\n`,
      )
    } else {
      for (const item of results) {
        if ("error" in item) {
          process.stderr.write(`Failed to uninstall ${item.client}: ${item.error}\n`)
        } else {
          process.stdout.write(formatSingleUninstallHuman(item))
        }
      }
    }
    if (hadError) process.exit(1)
    return
  }

  if (args.command === "install") {
    const { detectInstalledClients, runInstall, validateInstallTargets } = await import("./install")
    let targets: InstallClient[] = []
    if (!args.client) {
      const detected = await detectInstalledClients()
      if (detected.length === 1 && detected[0]) {
        targets = [detected[0]]
      } else if (detected.length > 1) {
        if (args.json) {
          process.stdout.write(`${JSON.stringify({ detected }, null, 2)}\n`)
          return
        }
        process.stdout.write(
          [
            `Detected clients: ${detected.join(", ")}`,
            "",
            "Run install for one client, or pass 'all' to configure all detected clients:",
            ...detected.map(
              (c) =>
                `  npx -y @maskera/mcp install ${c} --root . --no-raw-restore${c === "claude-code" || c === "codex" ? " --apply" : ""}${c === "claude-code" || c === "cursor" ? " --with-hook" : ""}`,
            ),
            "  npx -y @maskera/mcp install all --root . --no-raw-restore",
            "",
          ].join("\n"),
        )
        return
      } else {
        throw new Error(
          `No supported AI client detected automatically. Specify one explicitly: maskera-mcp install <${SUPPORTED_CLIENTS.join("|")}>`,
        )
      }
    } else if (args.client === "all") {
      const detected = await detectInstalledClients()
      if (detected.length === 0) {
        throw new Error(
          `No supported AI client detected for "install all". Specify one explicitly: maskera-mcp install <${SUPPORTED_CLIENTS.join("|")}>`,
        )
      }
      targets = detected
    } else {
      targets = [args.client]
    }

    await validateInstallTargets(targets, {
      configPath: targets.length === 1 ? args.configPath : undefined,
      project: args.project,
      withHook: args.withHook,
    })

    const results: InstallResult[] = []
    for (const targetClient of targets) {
      results.push(
        await runInstall({
          client: targetClient,
          transport: args.transport,
          mcpUrl: args.mcpUrl,
          roots: args.roots,
          noRawRestore: !args.allowRawRestore,
          readOnly: args.readOnly,
          approvalMode: args.approvalMode,
          rulesOnly: args.defaultMode === "rules",
          profile: args.profile,
          customTerms: args.customTerms,
          configPath: targets.length === 1 ? args.configPath : undefined,
          apply: args.apply,
          project: args.project,
          withHook: args.withHook,
          dryRun: args.dryRun,
        }),
      )
    }

    const primary = results[0]
    if (!primary) return

    let receipt: Awaited<ReturnType<typeof import("./doctor")["runDoctor"]>> | undefined
    let receiptSavedPath: string | undefined
    let formatDoctorReportFn: typeof import("./doctor")["formatDoctorReport"] | undefined
    if (args.verify) {
      const [{ formatDoctorReport, runDoctor, writeDoctorReceipt }, verifyEngine] =
        await Promise.all([import("./doctor"), buildEngine(args)])
      formatDoctorReportFn = formatDoctorReport
      receipt = await runDoctor({
        engine: verifyEngine,
        roots: args.roots,
        cwd: process.cwd(),
        checkHooks: !args.dryRun && Boolean(args.withHook),
        mode: args.defaultMode,
        profile: args.profile,
        customTerms: args.customTerms.length > 0 ? args.customTerms : undefined,
        proxyUrl: args.proxyUrl,
        mcpUrl: args.transport === "http" ? args.mcpUrl : undefined,
        client: targets.length === 1 ? primary.client : targets.join(","),
        transport: primary.transport,
        configPath: targets.length === 1 ? primary.configPath : null,
      })
      if (args.receiptPath) {
        receiptSavedPath = await writeDoctorReceipt(args.receiptPath, receipt)
      }
    }

    if (args.json) {
      const payload =
        results.length === 1
          ? {
              ...primary,
              ...(receipt ? { receipt } : {}),
              ...(receiptSavedPath ? { receiptPath: receiptSavedPath } : {}),
            }
          : {
              clients: results,
              ...(receipt ? { receipt } : {}),
              ...(receiptSavedPath ? { receiptPath: receiptSavedPath } : {}),
            }
      process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`)
      if (receipt && !receipt.ok) process.exit(1)
      return
    }

    for (const installed of results) {
      process.stdout.write(formatSingleInstallHuman(installed))
    }
    if (receipt && formatDoctorReportFn) {
      process.stdout.write(
        `\n${formatDoctorReportFn(
          receipt,
          `Setup receipt (${receipt.ok ? "OK" : "FAILED"}, @maskera/mcp ${receipt.version}, mode=${receipt.mode}):`,
        )}`,
      )
      if (receiptSavedPath) {
        process.stdout.write(`Saved receipt: ${receiptSavedPath}\n`)
      }
    }
    process.stdout.write(`\nVerify: ${primary.verifyStep}\n`)
    if (receipt && !receipt.ok) process.exit(1)
    return
  }

  async function readBoundedRegularFile(filePath: string, maxBytes: number): Promise<Buffer> {
    const info = await stat(filePath)
    if (!info.isFile()) {
      throw new Error(`"${filePath}" is not a regular file.`)
    }
    if (info.size > maxBytes) {
      throw new Error(`"${filePath}" is ${info.size} bytes (max ${maxBytes} bytes).`)
    }
    const buf = await readFile(filePath)
    if (buf.byteLength > maxBytes) {
      throw new Error(`"${filePath}" is ${buf.byteLength} bytes (max ${maxBytes} bytes).`)
    }
    return buf
  }

  async function redactCliFile(bytes: Uint8Array, filePath: string, targetPath: string) {
    const { detectFileFormat, localTextDraft, redactFile } = await import("@maskera/files")
    if (
      detectFileFormat(bytes, filePath).format !== "text" ||
      !targetPath.toLowerCase().endsWith(".txt")
    ) {
      throw new Error("Unverified file. Only a local UTF-8 text draft (.txt) can be saved.")
    }
    const engine = await buildEngine(args)
    let modeUsed: "hybrid" | "rules" = args.defaultMode === "rules" ? "rules" : "hybrid"
    const res = await redactFile(
      bytes,
      async (text) => {
        const eng = await engine.redact(text, {
          mode: args.defaultMode,
          profile: args.profile,
          customTerms: args.customTerms.length > 0 ? args.customTerms : undefined,
        })
        modeUsed = eng.modeUsed
        return eng.result
      },
      {
        fileName: filePath,
        verify: true,
      },
    )
    const draft = localTextDraft(res)
    await writeFile(targetPath, draft, { flag: "wx", mode: 0o600 })
    process.stderr.write("[maskera] Unverified private text draft. Do not share.\n")
    return { res, modeUsed, size: draft.byteLength }
  }

  if (args.command === "redact") {
    if (!args.file) {
      throw new Error("Missing input file. Usage: maskera-mcp redact <file> [-o <new.txt>]")
    }
    const bytes = await readBoundedRegularFile(args.file, MAX_DEFAULT_FILE_BYTES)
    const stem = basename(args.file, extname(args.file))
    const targetPath = args.outFile ?? join(dirname(args.file), `${stem}.draft.txt`)
    const { res, modeUsed, size } = await redactCliFile(bytes, args.file, targetPath)
    const summary = {
      input: args.file,
      output: targetPath,
      format: res.format,
      bytes: size,
      mode: modeUsed,
      totalRedactions: res.totalRedactions,
      counts: res.counts,
      verified: res.verified,
    }

    if (args.json) {
      process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`)
    } else {
      const countList =
        Object.entries(res.counts)
          .map(([k, v]) => `${k}=${v}`)
          .join(", ") || "none"
      process.stdout.write(
        `Saved draft ${args.file} -> ${targetPath} (${res.format}, ${res.totalRedactions} redaction(s): ${countList})\n`,
      )
    }
    return
  }

  if (args.command === "guard") {
    let blockedExit = false
    let usedOcr = false
    try {
      let raw: string
      if (args.file) {
        const [{ detectFileFormat, extractFileText }, buf] = await Promise.all([
          import("@maskera/files"),
          readBoundedRegularFile(args.file, MAX_DEFAULT_FILE_BYTES),
        ])
        const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
        const detected = detectFileFormat(bytes, args.file)

        if (detected.format === "binary") {
          if (!buf.includes(0)) {
            throw new Error(`"${args.file}" is not valid UTF-8 text; convert it to UTF-8 first.`)
          }
          throw new Error(
            `"${args.file}" appears to be an unsupported binary file (${detected.mimeType}); supported formats are UTF-8 text, PDF, DOCX, XLSX, and PNG/JPEG/WebP/GIF/BMP images.`,
          )
        }

        if (args.redact) {
          if (!args.outFile) throw new Error("Use --out <new.txt> to save a private text draft.")
          await redactCliFile(bytes, args.file, args.outFile)
          return
        }
        blockedExit = true
        process.stderr.write("[maskera-guard] Unverified file. Sharing blocked.\n")

        if (detected.format === "text") {
          if (buf.byteLength > MAX_GUARD_INPUT_BYTES) {
            throw new Error(
              `"${args.file}" is ${buf.byteLength} bytes (max ${MAX_GUARD_INPUT_BYTES} bytes for guard).`,
            )
          }
          raw = new TextDecoder("utf-8", { fatal: true }).decode(buf)
        } else {
          usedOcr = detected.format === "image" || args.ocr
          const ocrProvider = usedOcr
            ? await (await import("./ocr.js")).getSharedOcrProviderAsync()
            : undefined
          const extracted = await extractFileText(bytes, {
            fileName: args.file,
            maxBytes: MAX_DEFAULT_FILE_BYTES,
            ...(ocrProvider
              ? {
                  ocrProvider,
                  ocrScannedPdfPages: args.ocr,
                }
              : {}),
          })
          for (const warning of extracted.warnings) {
            process.stderr.write(`[maskera-guard] Warning: ${warning}\n`)
          }
          raw = extracted.text
        }
      } else {
        raw = await readStdinAll()
      }

      // Reuse a verified warm local proxy's already-loaded ONNX model via the
      // zero-dependency guard-client BEFORE loading `maskera` or the engine so
      // hooks finish in ~10ms instead of cold-loading 68 MB per invocation.
      const shouldTryWarmProxy =
        !args.noProxy && (args.defaultMode !== "rules" || Boolean(args.proxyUrl))
      const warmProxyUrl = args.proxyUrl ?? process.env.MASKERA_PROXY_URL ?? "http://127.0.0.1:8787"

      const warmResult = shouldTryWarmProxy
        ? await (await import("./guard-client")).runGuardViaWarmProxy(raw, {
            proxyUrl: warmProxyUrl,
            mode: args.defaultMode,
            profile: args.profile,
            customTerms: args.customTerms.length > 0 ? args.customTerms : undefined,
            preserveJsonStructure: args.redact,
            includeRedacted: args.redact,
          })
        : null

      const result =
        warmResult ??
        (await (
          await import("./guard")
        ).runGuard(raw, await buildEngine(args), {
          mode: args.defaultMode,
          profile: args.profile,
          customTerms: args.customTerms.length > 0 ? args.customTerms : undefined,
          preserveJsonStructure: args.redact,
        }))
      if (args.redact) {
        process.stdout.write(result.redacted)
        return
      }
      if (result.blocked) {
        const summary = Object.entries(result.counts)
          .map(([label, n]) => `${label}=${n}`)
          .join(", ")
        process.stderr.write(
          `[maskera-guard] Blocked: detected ${result.totalRedactions} PII item(s) (${summary}). Redact with maskera before sending.\n`,
        )
        blockedExit = true
      }
      const notice = args.file ? undefined : updateNotice(raw)
      if (notice) {
        // Claude Code shows `systemMessage` to the user. Its plain stdout would reach the model.
        if (!blockedExit && /"hook_event_name"\s*:\s*"UserPromptSubmit"/.test(raw)) {
          process.stdout.write(`${JSON.stringify({ systemMessage: notice })}\n`)
        } else {
          process.stderr.write(`[maskera-guard] ${notice}\n`)
        }
      }
    } finally {
      if (usedOcr) {
        await (await import("./ocr.js")).terminateSharedOcrProvider()
      }
    }
    if (blockedExit) {
      process.exit(2)
    }
    return
  }

  if (args.command === "wrap") {
    if (!args.wrapCommand) {
      throw new Error(
        "Missing command to wrap. Usage: maskera-mcp wrap [flags] -- <command> [args...]",
      )
    }
    const [{ runWrap }, engine] = await Promise.all([import("./wrap"), buildEngine(args)])
    const wrapRes = await runWrap({
      command: args.wrapCommand,
      args: args.wrapArgs,
      engine,
      roots: args.roots,
      host: args.host,
      port: args.portExplicit ? args.port : 0,
      upstream: args.upstream,
      anthropicUpstream: args.anthropicUpstream,
      openaiUpstream: args.openaiUpstream,
      allowRawRestore: args.allowRawRestore,
      readOnly: args.readOnly,
      approvalMode: args.approvalMode,
      profile: args.profile,
      customTerms: args.customTerms.length > 0 ? args.customTerms : undefined,
      restoreResponses: args.restoreResponses,
      blockBinary: args.blockBinary,
      ocr: args.ocr,
      auditLogPath: args.auditLogPath,
      verify: args.verify,
      receiptPath: args.receiptPath,
      openInspector: args.openInspector,
    })
    process.exit(wrapRes.exitCode)
  }

  if (args.command === "doctor") {
    const [{ formatDoctorReport, runDoctor, writeDoctorReceipt }, engine] = await Promise.all([
      import("./doctor"),
      buildEngine(args),
    ])
    const report = await runDoctor({
      engine,
      roots: args.roots,
      cwd: process.cwd(),
      checkHooks: true,
      mode: args.defaultMode,
      profile: args.profile,
      customTerms: args.customTerms.length > 0 ? args.customTerms : undefined,
      proxyUrl: args.proxyUrl,
      mcpUrl: args.mcpUrl,
    })
    const savedPath = args.receiptPath
      ? await writeDoctorReceipt(args.receiptPath, report)
      : undefined
    if (args.json) {
      process.stdout.write(
        `${JSON.stringify(savedPath ? { ...report, receiptPath: savedPath } : report, null, 2)}\n`,
      )
    } else {
      process.stdout.write(formatDoctorReport(report))
      if (savedPath) process.stdout.write(`Saved receipt: ${savedPath}\n`)
    }
    if (!report.ok) process.exit(1)
    return
  }

  if (args.command === "proxy") {
    const [{ startMaskeraProxy }, engine] = await Promise.all([
      import("./proxy"),
      buildEngine(args),
    ])
    const running = await startMaskeraProxy({
      host: args.host,
      port: args.port,
      upstream: args.upstream,
      anthropicUpstream: args.anthropicUpstream,
      openaiUpstream: args.openaiUpstream,
      engine,
      mcpRoots: args.roots,
      allowRawRestore: args.allowRawRestore,
      readOnly: args.readOnly,
      approvalMode: args.approvalMode,
      profile: args.profile,
      customTerms: args.customTerms.length > 0 ? args.customTerms : undefined,
      restoreResponses: args.restoreResponses,
      blockBinary: args.blockBinary,
      ocr: args.ocr,
      auditLogPath: args.auditLogPath,
      onLog: (line) => process.stderr.write(`${line}\n`),
    })
    engine.warmup()
    process.stderr.write(
      [
        `[maskera-proxy] listening on ${running.url} (mode=${args.defaultMode}, restore=${args.restoreResponses})`,
        `  Inspector:               ${running.inspectorUrl}`,
        `  Streamable HTTP MCP:     ${running.mcpUrl}`,
        `  Claude Code / Anthropic: ANTHROPIC_BASE_URL=${running.url}`,
        `  Codex / Cursor / OpenAI: OPENAI_BASE_URL=${running.url}/v1`,
        ...(args.auditLogPath ? [`  Local audit log (JSONL): ${args.auditLogPath}`] : []),
        "",
      ].join("\n"),
    )
    if (args.openInspector) {
      const { openUrlInBrowser } = await import("./wrap")
      openUrlInBrowser(running.inspectorUrl)
    }
    let shutdownState: "running" | "shutting_down" = "running"
    const shutdown = () => {
      if (shutdownState !== "running") return
      shutdownState = "shutting_down"
      void running.close().finally(() => process.exit(0))
    }
    process.on("SIGINT", shutdown)
    process.on("SIGTERM", shutdown)
    process.on("SIGHUP", shutdown)
    return
  }

  // Default: MCP stdio server with bidirectional elicitation support.
  const [{ createMaskeraMcpServer }, { consumeStdio, createStdioMcpTransport }, engine] =
    await Promise.all([import("./server"), import("./stdio"), buildEngine(args)])

  let backpressure = false
  const transport = createStdioMcpTransport({
    writeStdout: (line) => {
      backpressure = !process.stdout.write(line)
    },
    writeStderr: (line) => {
      process.stderr.write(line)
    },
    drain: () =>
      backpressure
        ? new Promise<void>((resolveDrain) => {
            backpressure = false
            process.stdout.once("drain", resolveDrain)
          })
        : Promise.resolve(),
  })

  const server = createMaskeraMcpServer({
    engine,
    allowedRoots: args.roots,
    defaultProfile: args.profile,
    defaultCustomTerms: args.customTerms.length > 0 ? args.customTerms : undefined,
    allowRawRestore: args.allowRawRestore,
    readOnly: args.readOnly,
    approvalMode: args.approvalMode,
    requestElicitation: (req) => transport.requestElicitation(req),
  })
  // Every open client session runs its own server, also when it never calls a tool. A cached
  // model therefore loads on the first call that needs it. A missing one downloads now.
  engine.warmup({ unlessCached: true })
  try {
    await consumeStdio(process.stdin, transport, (msg) => server.handleMessage(msg))
  } finally {
    await import("./ocr.js").then((m) => m.terminateSharedOcrProvider())
  }
}

const isGuardCommand = process.argv[2] === "guard"

void main().catch((err) => {
  process.stderr.write(`[maskera-mcp] fatal: ${err instanceof Error ? err.message : String(err)}\n`)
  // Guard fails closed with exit code 2 so agent hooks (e.g. Claude Code)
  // block rather than silently allowing unredacted prompts when guard errors.
  process.exit(isGuardCommand ? 2 : 1)
})
