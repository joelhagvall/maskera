import { readFile, stat, writeFile } from "node:fs/promises"
import { basename, delimiter, dirname, extname, join } from "node:path"
import { createInterface } from "node:readline"
import { format } from "node:util"
import {
  detectFileFormat,
  extractFileText,
  MAX_DEFAULT_FILE_BYTES,
  redactFile,
} from "@maskera/files"
import type { RedactionProfile } from "maskera"
import type { ApprovalMode } from "./approvals"
import { formatDoctorReport, runDoctor, writeDoctorReceipt } from "./doctor"
import { createMaskeraEngine, createModelProgressLogger, type MaskMode } from "./engine"
import { runGuard } from "./guard"
import {
  detectInstalledClients,
  type InstallClient,
  type InstallResult,
  type InstallTransport,
  isInstallClient,
  runInstall,
  SUPPORTED_CLIENTS,
} from "./install"
import { getSharedOcrProvider, terminateSharedOcrProvider } from "./ocr.js"
import { createMaskeraMcpServer, SERVER_NAME, SERVER_VERSION } from "./server"
import { createStdioMcpTransport } from "./stdio"

type Subcommand = "mcp" | "guard" | "redact" | "install" | "doctor"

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
  ocr: boolean
  redact: boolean
  file?: string
  outFile?: string
  overwrite: boolean
  showLabels: boolean
  client?: InstallClient | "all"
  transport: InstallTransport
  mcpUrl?: string
  configPath?: string
  apply: boolean
  project: boolean
  withHook: boolean
  dryRun: boolean
  verify: boolean
  receiptPath?: string
  json: boolean
}

function parseApprovalMode(raw: string): ApprovalMode {
  const v = raw.trim().toLowerCase()
  if (v === "automatic" || v === "native") return v
  throw new Error(`Invalid --approval-mode "${raw}": expected "automatic" or "native".`)
}

function parseArgs(argv: readonly string[]): ParsedCli {
  let startIndex = 0
  let command: Subcommand = "mcp"
  if (
    argv[0] === "guard" ||
    argv[0] === "redact" ||
    argv[0] === "mcp" ||
    argv[0] === "install" ||
    argv[0] === "doctor"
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
  let ocr = process.env.MASKERA_OCR === "1"
  let redact = false
  let file: string | undefined
  let outFile: string | undefined
  let overwrite = false
  let showLabels = true
  let client: InstallClient | "all" | undefined
  let transport: InstallTransport = "stdio"
  let mcpUrl: string | undefined
  let configPath: string | undefined
  let apply = false
  let project = false
  let withHook = false
  let dryRun = false
  let verify = true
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
    } else if (flag === "--ocr") {
      ocr = true
    } else if (flag === "--redact") {
      redact = true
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
    } else if (flag === "--profile") {
      const value = nextVal()
      if (value !== "general" && value !== "clinical") {
        throw new Error(`Invalid --profile "${value}": expected "general" or "clinical".`)
      }
      profile = value
    } else if (flag === "--custom-term") {
      customTerms.push(nextVal(true))
    } else if (flag === "--file") {
      file = nextVal(true)
    } else if (flag === "--out" || flag === "-o") {
      outFile = nextVal(true)
    } else if (flag === "--overwrite") {
      overwrite = true
    } else if (flag === "--no-labels") {
      showLabels = false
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
    } else if (flag === "--receipt") {
      receiptPath = nextVal(true)
    } else if (command === "install" && !arg.startsWith("-") && !client) {
      if (arg === "all") {
        client = "all"
      } else if (isInstallClient(arg)) {
        client = arg
      } else {
        throw new Error(
          `Unknown client "${arg}". Expected one of: ${SUPPORTED_CLIENTS.join(", ")}, or all.`,
        )
      }
    } else if (command === "redact" && !arg.startsWith("-") && !file) {
      file = arg
    } else {
      throw new Error(`Unknown option "${arg}". Run with --help for usage.`)
    }
  }

  if (roots.length === 0) roots.push(process.cwd())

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
    ocr,
    redact,
    file,
    outFile,
    overwrite,
    showLabels,
    client,
    transport,
    mcpUrl,
    configPath,
    apply,
    project,
    withHook,
    dryRun,
    verify,
    receiptPath,
    json,
  }
}

function printHelp(): void {
  process.stdout.write(
    [
      `${SERVER_NAME} ${SERVER_VERSION}`,
      "Local Swedish PII redaction MCP server and CLI for AI agents.",
      "",
      "Usage:",
      "  maskera-mcp [mcp]              [--root <dir>] [--no-raw-restore] [--read-only] [--approval-mode automatic|native] [--rules-only]",
      "  maskera-mcp guard              [--redact] [--file <path>] [--out <path>] [--overwrite] [--ocr] [--rules-only]",
      "  maskera-mcp redact <file>      [-o|--out <path>] [--overwrite] [--no-labels] [--ocr] [--profile general|clinical] [--rules-only] [--json]",
      `  maskera-mcp install [client|all] [--root <dir>] [--apply] [--project] [--with-hook] [--no-raw-restore] [--read-only] [--config <path>] [--receipt <file.json>] [--no-verify] [--dry-run]`,
      "  maskera-mcp doctor             [--root <dir>] [--receipt <file.json>] [--rules-only] [--json]",
      "",
      "Subcommands:",
      "  mcp       (default) Start MCP stdio server (read/write/redact/list/search UTF-8/PDF/DOCX/XLSX/image files, restore, prompts, resources)",
      "  guard     Check stdin or UTF-8/PDF/DOCX/XLSX/image file for PII (exits 2 if PII found, or outputs redacted text/file with --redact)",
      "  redact    Redact a local PDF, DOCX, XLSX, image, or UTF-8 text file to a verified clean output file on disk",
      `  install   Auto-detect or configure an MCP client (${SUPPORTED_CLIENTS.join(", ")}, or all) + optional guard hook (--with-hook)`,
      "  doctor    Verify Node runtime, workspace roots, and local Swedish PII roundtrip",
      "",
      "Common options:",
      "  --rules-only            Deterministic Swedish rules only (no ONNX model load)",
      "  --profile <p>           Precision profile: 'general' or 'clinical'",
      "  --custom-term <word>    Extra protected word/phrase (repeatable)",
      "  --no-raw-restore        Block maskera_restore and include_map=true (allow maskera_write_file only)",
      "  --read-only             Hide and block maskera_write_file and maskera_clear_session",
      "  --approval-mode <m>     Raw PII export gate: 'automatic' (default) or 'native'",
      "  --ocr                   Enable local OCR for scanned PDFs",
      "  -v, --version           Print version",
      "  -h, --help              Print this help",
      "",
      "Environment:",
      "  MASKERA_MCP_ROOTS           Path-delimited allowed workspace roots",
      "  MASKERA_MCP_MODE            'auto' (default) or 'rules'",
      "  MASKERA_MCP_NO_RAW_RESTORE  '1' to disable raw PII export into model context",
      "  MASKERA_MCP_READ_ONLY       '1' to disable file writes and session clears",
      "  MASKERA_MCP_APPROVAL_MODE   'automatic' or 'native'",
      "  MASKERA_MODEL_PATH          Local ONNX model directory base path",
      "  MASKERA_MODEL_ID            Model id (defaults to joelhagvall/maskera-sv-ner)",
      "  MASKERA_DTYPE               ONNX dtype: 'q8' (default on Node), 'q4', or 'fp32'",
      "  MASKERA_CACHE_DIR           Transformers.js cache directory",
      "  MASKERA_ALLOW_REMOTE_MODELS '0' to disable Hugging Face Hub downloads",
      "",
    ].join("\n"),
  )
}

function buildEngine(args: ParsedCli) {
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

const MAX_GUARD_INPUT_BYTES = 16 * 1024 * 1024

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

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))

  if (args.version) {
    process.stdout.write(`${SERVER_NAME} ${SERVER_VERSION}\n`)
    return
  }

  if (args.help) {
    printHelp()
    return
  }

  const writeStderr = (...items: unknown[]) => {
    process.stderr.write(`${format(...items)}\n`)
  }
  console.log = writeStderr
  console.info = writeStderr
  console.debug = writeStderr
  console.warn = writeStderr

  if (args.command === "install") {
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

    let receipt: Awaited<ReturnType<typeof runDoctor>> | undefined
    let receiptSavedPath: string | undefined
    if (args.verify) {
      const verifyEngine = buildEngine(args)
      receipt = await runDoctor({
        engine: verifyEngine,
        roots: args.roots,
        mode: args.defaultMode,
        profile: args.profile,
        customTerms: args.customTerms.length > 0 ? args.customTerms : undefined,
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
    if (receipt) {
      process.stdout.write(
        `\n${formatDoctorReport(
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

  async function redactCliFile(bytes: Uint8Array, filePath: string, useOcr: boolean) {
    const engine = buildEngine(args)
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
        pdfStyle: { showLabels: args.showLabels },
        imageStyle: { showLabels: args.showLabels },
        ...(useOcr ? { ocrProvider: getSharedOcrProvider(), ocrScannedPdfPages: args.ocr } : {}),
        verify: true,
      },
    )
    if (!res.verified) {
      throw new Error(
        `Post-redaction verification detected ${res.verificationLeaks.length} residual item(s); refused to write output.`,
      )
    }
    if (res.scannedPages.length > 0) {
      throw new Error(
        `Blocked: PDF page(s) ${res.scannedPages.join(", ")} have no text layer (scanned image or outlined graphics) and cannot be redacted without OCR; pass --ocr to run local OCR.`,
      )
    }
    return { res, modeUsed }
  }

  if (args.command === "redact") {
    if (!args.file) {
      throw new Error(
        "Missing input file. Usage: maskera-mcp redact <file> [-o <out>] [--overwrite]",
      )
    }
    try {
      const buf = await readBoundedRegularFile(args.file, MAX_DEFAULT_FILE_BYTES)
      const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
      const detectedInput = detectFileFormat(bytes, args.file)
      const { res, modeUsed } = await redactCliFile(
        bytes,
        args.file,
        detectedInput.format === "image" || args.ocr,
      )
      const ext = extname(args.file)
      const stem = ext ? basename(args.file, ext) : basename(args.file)
      const outExt = res.format === "image" ? ".png" : ext
      const targetPath = args.outFile ?? join(dirname(args.file), `${stem}.masked${outExt}`)
      await writeFile(targetPath, res.bytes, {
        flag: args.overwrite ? "w" : "wx",
        mode: 0o600,
      }).catch((err: NodeJS.ErrnoException) => {
        if (err.code === "EEXIST") {
          throw new Error(
            `Output file already exists: "${targetPath}". Pass --overwrite to replace it.`,
          )
        }
        throw err
      })

      const summary = {
        input: args.file,
        output: targetPath,
        format: res.format,
        bytes: res.bytes.byteLength,
        mode: modeUsed,
        totalRedactions: res.totalRedactions,
        counts: res.counts,
        verified: res.verified,
        metadataCleared: res.metadataCleared,
        ...(res.redactedPages ? { redactedPages: res.redactedPages } : {}),
        ...(res.totalPages !== undefined ? { totalPages: res.totalPages } : {}),
        ...(res.scannedPages.length > 0 ? { scannedPages: res.scannedPages } : {}),
        ...(res.warnings.length > 0 ? { warnings: res.warnings } : {}),
      }

      if (args.json) {
        process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`)
      } else {
        const countList =
          Object.entries(res.counts)
            .map(([k, v]) => `${k}=${v}`)
            .join(", ") || "none"
        process.stdout.write(
          `Redacted ${args.file} -> ${targetPath} (${res.format}, ${res.totalRedactions} redaction(s): ${countList}, verified=true)\n`,
        )
        if (res.metadataCleared.length > 0) {
          process.stdout.write(`Metadata cleared: ${res.metadataCleared.join(", ")}\n`)
        }
        for (const warning of res.warnings) {
          process.stderr.write(`[maskera] Warning: ${warning}\n`)
        }
      }
    } finally {
      await terminateSharedOcrProvider()
    }
    return
  }

  if (args.command === "guard") {
    let blockedExit = false
    try {
      let raw: string
      if (args.file) {
        const buf = await readBoundedRegularFile(args.file, MAX_DEFAULT_FILE_BYTES)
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

        if (args.redact && args.outFile) {
          const { res: docRes } = await redactCliFile(
            bytes,
            args.file,
            detected.format === "image" || args.ocr,
          )
          await writeFile(args.outFile, docRes.bytes, {
            flag: args.overwrite ? "w" : "wx",
            mode: 0o600,
          })
          for (const warning of docRes.warnings) {
            process.stderr.write(`[maskera-guard] Warning: ${warning}\n`)
          }
          return
        }

        if (detected.format === "text") {
          if (buf.byteLength > MAX_GUARD_INPUT_BYTES) {
            throw new Error(
              `"${args.file}" is ${buf.byteLength} bytes (max ${MAX_GUARD_INPUT_BYTES} bytes for guard).`,
            )
          }
          raw = new TextDecoder("utf-8", { fatal: true }).decode(buf)
        } else {
          const useOcr = detected.format === "image" || args.ocr
          const extracted = await extractFileText(bytes, {
            fileName: args.file,
            maxBytes: MAX_DEFAULT_FILE_BYTES,
            ...(useOcr
              ? {
                  ocrProvider: getSharedOcrProvider(),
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

      const result = await runGuard(raw, buildEngine(args), {
        mode: args.defaultMode,
        profile: args.profile,
        customTerms: args.customTerms.length > 0 ? args.customTerms : undefined,
        preserveJsonStructure: args.redact,
      })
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
    } finally {
      await terminateSharedOcrProvider()
    }
    if (blockedExit) {
      process.exit(2)
    }
    return
  }

  const engine = buildEngine(args)

  if (args.command === "doctor") {
    const report = await runDoctor({
      engine,
      roots: args.roots,
      mode: args.defaultMode,
      profile: args.profile,
      customTerms: args.customTerms.length > 0 ? args.customTerms : undefined,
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

  const transport = createStdioMcpTransport({
    writeStdout: (line) => {
      process.stdout.write(line)
    },
    writeStderr: (line) => {
      process.stderr.write(line)
    },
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
  engine.warmup()
  const rl = createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY })

  rl.on("line", (line) => {
    transport.handleLine(line, (msg) => server.handleMessage(msg))
  })

  rl.on("close", () => {
    transport.close()
    void terminateSharedOcrProvider()
  })
}

const isGuardCommand = process.argv[2] === "guard"

void main().catch((err) => {
  process.stderr.write(`[maskera-mcp] fatal: ${err instanceof Error ? err.message : String(err)}\n`)
  process.exit(isGuardCommand ? 2 : 1)
})
