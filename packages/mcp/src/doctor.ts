import { spawn } from "node:child_process"
import { existsSync, constants as fsConstants } from "node:fs"
import { access, mkdir, readFile, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import type { RedactionProfile } from "maskera"
import { writeFileAtomically } from "./atomic-write"
import type { MaskeraEngine, MaskMode } from "./engine"
import { parseLoopbackOrigin, probeVerifiedMaskeraProxy } from "./guard-client"
import { type ParsedGuardHookCommand, parseMaskeraGuardCommand } from "./hook-command"
import { SERVER_VERSION } from "./server"
import { SessionVault } from "./vault"

export { type ParsedGuardHookCommand, parseMaskeraGuardCommand } from "./hook-command"

export type DoctorCheckStatus = "ok" | "warn" | "fail"

export interface DoctorCheck {
  name: string
  status: DoctorCheckStatus
  detail: string
}

export interface DoctorSampleProof {
  modeUsed: "hybrid" | "rules"
  maskedCount: number
  countsByLabel: Record<string, number>
  redactedPreview: string
  rawPiiLeaked: boolean
  roundtripRestored: boolean
  elapsedMs: number
}

export interface DoctorReport {
  schema: "maskera-setup-receipt/v1"
  timestamp: string
  version: string
  ok: boolean
  mode: MaskMode
  client?: string
  transport?: string
  configPath?: string | null
  sampleProof: DoctorSampleProof | null
  checks: DoctorCheck[]
}

const SYNTHETIC_SAMPLE =
  "Kontakta Anna Lindqvist (19900101-2385) på provnamn.maskera@example.com eller 070-174 06 58."
const SYNTHETIC_SECRETS = [
  "19900101-2385",
  "provnamn.maskera@example.com",
  "070-174 06 58",
] as const

function resolveTrustedMaskeraCliPath(): string | null {
  const here = dirname(fileURLToPath(import.meta.url))
  const candidates = [resolve(here, "cli.js"), resolve(here, "../dist/cli.js")]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return null
}

export type HookCommandRunner = (
  parsed: ParsedGuardHookCommand,
  stdinText: string,
  cwd: string,
) => Promise<{
  status: number | null
  stdout: string
  stderr: string
  timedOut?: boolean
  error?: Error
}>

const defaultHookRunner: HookCommandRunner = (parsed, stdinText) => {
  return new Promise((resolveRun) => {
    const trustedCli = resolveTrustedMaskeraCliPath()
    if (!trustedCli) {
      resolveRun({
        status: null,
        stdout: "",
        stderr: "",
        error: new Error("Built @maskera/mcp CLI not found next to doctor module."),
      })
      return
    }
    const guardArgs = parsed.guardArgs.includes("--rules-only")
      ? parsed.guardArgs
      : [...parsed.guardArgs, "--rules-only"]
    // Run the trusted installed Maskera CLI directly via `process.execPath` from `tmpdir()`
    // instead of invoking `npx` in the workspace, so untrusted repo `.npmrc` (`script-shell`)
    // or local `node_modules/.bin` can never hijack execution (and works on Windows too).
    const child = spawn(process.execPath, [trustedCli, ...guardArgs], {
      shell: false,
      cwd: tmpdir(),
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...process.env,
        MASKERA_GUARD_NO_PROXY: "1",
      },
    })
    let stdout = ""
    let stderr = ""
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      child.kill("SIGTERM")
      child.stdout.destroy()
      child.stderr.destroy()
      child.stdin.destroy()
      resolveRun({ status: null, stdout, stderr, timedOut: true })
    }, 10_000)

    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8")
    })
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8")
    })
    child.on("error", (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolveRun({ status: null, stdout, stderr, error })
    })
    child.on("close", (status) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolveRun({ status, stdout, stderr, timedOut: false })
    })
    child.stdin.on("error", () => {})
    child.stdin.end(stdinText)
  })
}

function collectPromptHookCommands(
  clientKind: "claude-code" | "cursor",
  eventEntries: unknown,
  out: string[],
): void {
  if (!Array.isArray(eventEntries)) return
  for (const item of eventEntries) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue
    const obj = item as Record<string, unknown>
    if (clientKind === "cursor") {
      if (typeof obj.command === "string" && obj.command.includes("@maskera/mcp")) {
        out.push(obj.command)
      }
      continue
    }
    // Claude Code strictly requires matcher groups with `hooks: [{ type: "command", command }]`.
    if (Array.isArray(obj.hooks)) {
      for (const nested of obj.hooks) {
        if (
          nested &&
          typeof nested === "object" &&
          !Array.isArray(nested) &&
          (nested as Record<string, unknown>).type === "command" &&
          typeof (nested as Record<string, unknown>).command === "string" &&
          ((nested as Record<string, unknown>).command as string).includes("@maskera/mcp")
        ) {
          out.push((nested as Record<string, unknown>).command as string)
        }
      }
    }
  }
}

async function probeConfiguredGuardHooks(
  cwd: string,
  execHook: HookCommandRunner,
): Promise<DoctorCheck[]> {
  const candidates: Array<{
    clientKind: "claude-code" | "cursor"
    label: string
    path: string
    eventKey: "UserPromptSubmit" | "beforeSubmitPrompt"
  }> = [
    {
      clientKind: "claude-code",
      label: "hook:claude-code",
      path: join(cwd, ".claude", "settings.json"),
      eventKey: "UserPromptSubmit",
    },
    {
      clientKind: "cursor",
      label: "hook:cursor",
      path: join(cwd, ".cursor", "hooks.json"),
      eventKey: "beforeSubmitPrompt",
    },
  ]
  const checks: DoctorCheck[] = []

  for (const candidate of candidates) {
    let raw: string
    try {
      raw = await readFile(candidate.path, "utf8")
    } catch {
      continue
    }
    let parsedJson: unknown
    try {
      parsedJson = JSON.parse(raw.replace(/^\uFEFF/, ""))
    } catch (err) {
      checks.push({
        name: candidate.label,
        status: "fail",
        detail: `Invalid JSON in ${candidate.path}: ${err instanceof Error ? err.message : String(err)}`,
      })
      continue
    }

    const rootObj =
      parsedJson && typeof parsedJson === "object" && !Array.isArray(parsedJson)
        ? (parsedJson as Record<string, unknown>)
        : {}
    const hooksObj = rootObj.hooks
    const eventEntries =
      hooksObj && typeof hooksObj === "object" && !Array.isArray(hooksObj)
        ? (hooksObj as Record<string, unknown>)[candidate.eventKey]
        : undefined
    const commands: string[] = []
    collectPromptHookCommands(candidate.clientKind, eventEntries, commands)
    if (commands.length === 0) continue

    if (candidate.clientKind === "claude-code" && rootObj.disableAllHooks === true) {
      checks.push({
        name: candidate.label,
        status: "fail",
        detail: `Claude Code guard hook is configured in ${candidate.path}, but disableAllHooks is true`,
      })
      continue
    }

    const hookCmd = commands[0] as string
    const parsedCmd = parseMaskeraGuardCommand(hookCmd)
    if (!parsedCmd) {
      checks.push({
        name: candidate.label,
        status: "warn",
        detail: `Skipped non-standard or custom guard hook command in ${candidate.path}; verify manually`,
      })
      continue
    }

    const versionMismatch =
      parsedCmd.packageVersion !== null && parsedCmd.packageVersion !== SERVER_VERSION

    const cleanPayload = JSON.stringify({
      hook_event_name: candidate.eventKey,
      prompt: "Kan du refaktorera funktionen?",
    })
    const cleanRun = await execHook(parsedCmd, cleanPayload, cwd)
    if (cleanRun.timedOut) {
      checks.push({
        name: candidate.label,
        status: "warn",
        detail: `Guard hook check timed out (${candidate.path})`,
      })
      continue
    }
    if (cleanRun.error || cleanRun.status !== 0) {
      checks.push({
        name: candidate.label,
        status: "fail",
        detail: `Guard hook failed clean-prompt check (${candidate.path}): ${cleanRun.error?.message ?? `exit ${String(cleanRun.status)} ${(cleanRun.stderr || cleanRun.stdout).trim().slice(0, 120)}`}`,
      })
      continue
    }

    const piiPayload = JSON.stringify({
      hook_event_name: candidate.eventKey,
      prompt: "Kontrollera personnummer 19900101-2385",
    })
    const piiRun = await execHook(parsedCmd, piiPayload, cwd)
    if (piiRun.timedOut) {
      checks.push({
        name: candidate.label,
        status: "warn",
        detail: `Guard hook PII probe timed out (${candidate.path})`,
      })
    } else if (piiRun.error) {
      checks.push({
        name: candidate.label,
        status: "fail",
        detail: `Guard hook failed to execute (${candidate.path}): ${piiRun.error.message}`,
      })
    } else if (piiRun.status === 2 && /Blocked:\s*detected/i.test(piiRun.stderr)) {
      checks.push({
        name: candidate.label,
        status: versionMismatch ? "warn" : "ok",
        detail: versionMismatch
          ? `Hook flags passed with installed CLI v${SERVER_VERSION}, but ${candidate.path} pins @maskera/mcp@${parsedCmd.packageVersion}`
          : `Hook flags verified with installed CLI v${SERVER_VERSION} (clean exit 0, PII exit 2) via ${candidate.path}`,
      })
    } else if (piiRun.status === 0) {
      checks.push({
        name: candidate.label,
        status: "fail",
        detail: `Guard hook in ${candidate.path} exited 0 and failed to block synthetic PII`,
      })
    } else {
      checks.push({
        name: candidate.label,
        status: "fail",
        detail: `Guard hook in ${candidate.path} exited ${String(piiRun.status)} without detection report: ${(piiRun.stderr || piiRun.stdout).trim().slice(0, 160)}`,
      })
    }
  }

  return checks
}

async function probeLiveHttpMcp(mcpUrl: string): Promise<DoctorCheck> {
  const startedAt = Date.now()
  try {
    const initRes = await fetch(mcpUrl, {
      method: "POST",
      redirect: "error",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-11-25" },
      }),
      signal: AbortSignal.timeout(1_500),
    })
    if (!initRes.ok) {
      return {
        name: "mcp-http",
        status: "fail",
        detail: `${mcpUrl} initialize returned HTTP ${initRes.status}`,
      }
    }
    const sessionId = initRes.headers.get("mcp-session-id")
    const callHeaders: Record<string, string> = { "content-type": "application/json" }
    if (sessionId) callHeaders["mcp-session-id"] = sessionId

    const redactRes = await fetch(mcpUrl, {
      method: "POST",
      redirect: "error",
      headers: callHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "maskera_redact",
          arguments: {
            text: "Test provnamn.maskera@example.com 19900101-2385",
            session_id: "doctor-http-probe",
          },
        },
      }),
      signal: AbortSignal.timeout(5_000),
    })
    const bodyText = await redactRes.text()
    if (sessionId) {
      await fetch(mcpUrl, {
        method: "DELETE",
        redirect: "error",
        headers: { "mcp-session-id": sessionId },
        signal: AbortSignal.timeout(800),
      }).catch(() => {})
    }
    if (!redactRes.ok) {
      return {
        name: "mcp-http",
        status: "fail",
        detail: `${mcpUrl} tools/call returned HTTP ${redactRes.status}`,
      }
    }
    const leaked =
      bodyText.includes("provnamn.maskera@example.com") || bodyText.includes("19900101-2385")
    const hasPlaceholders = bodyText.includes("[EPOST_1]") && bodyText.includes("[PERSONNUMMER_1]")
    if (leaked || !hasPlaceholders) {
      return {
        name: "mcp-http",
        status: "fail",
        detail: `Live /mcp probe failed (leaked=${leaked}, placeholders=${hasPlaceholders})`,
      }
    }
    return {
      name: "mcp-http",
      status: "ok",
      detail: `Live ${mcpUrl} masked synthetic PII (${Date.now() - startedAt}ms)`,
    }
  } catch (err) {
    return {
      name: "mcp-http",
      status: "fail",
      detail: `Live /mcp probe error: ${err instanceof Error ? err.message : String(err)}`,
    }
  }
}

export async function runDoctor(options: {
  engine: MaskeraEngine
  roots: readonly string[]
  mode?: MaskMode
  profile?: RedactionProfile
  customTerms?: readonly string[]
  proxyUrl?: string
  proxySecretDir?: string
  mcpUrl?: string
  client?: string
  transport?: string
  configPath?: string | null
  cwd?: string
  checkHooks?: boolean
  execHook?: HookCommandRunner
}): Promise<DoctorReport> {
  const checks: DoctorCheck[] = []
  const mode = options.mode ?? options.engine.status().defaultMode
  let sampleProof: DoctorSampleProof | null = null

  // 1. Node runtime
  const major = Number(process.versions.node.split(".")[0] ?? 0)
  const nodeCheck: DoctorCheck = {
    name: "node",
    status: major >= 18 ? "ok" : "fail",
    detail:
      major >= 18
        ? `Node ${process.versions.node}`
        : `Node ${process.versions.node} (requires >=18)`,
  }

  // Run independent workspace root checks, synthetic redaction self-test, and
  // live proxy/MCP probe in parallel, then assemble checks in deterministic order.
  const rootsPromise = Promise.all(
    options.roots.map(async (rawRoot): Promise<DoctorCheck> => {
      const abs = resolve(rawRoot)
      try {
        const info = await stat(abs)
        if (!info.isDirectory()) {
          return { name: `root:${abs}`, status: "fail", detail: "Not a directory" }
        }
        await access(abs, fsConstants.R_OK)
        return { name: `root:${abs}`, status: "ok", detail: "Readable directory" }
      } catch (err) {
        return {
          name: `root:${abs}`,
          status: "fail",
          detail: err instanceof Error ? err.message : String(err),
        }
      }
    }),
  )

  const redactionPromise = (async (): Promise<{
    check: DoctorCheck
    proof: DoctorSampleProof | null
  }> => {
    const startedAt = Date.now()
    try {
      const { result, modeUsed } = await options.engine.redact(SYNTHETIC_SAMPLE, {
        mode,
        profile: options.profile,
        customTerms: options.customTerms,
      })
      const vault = new SessionVault()
      const applied = vault.apply(SYNTHETIC_SAMPLE, result, "doctor-check")
      const restored = vault.restore(applied.redacted, { sessionId: applied.sessionId })
      const leaks = SYNTHETIC_SECRETS.filter((s) => applied.redacted.includes(s))
      const roundtripOk = restored.restored === SYNTHETIC_SAMPLE
      const elapsedMs = Date.now() - startedAt
      const proof: DoctorSampleProof = {
        modeUsed,
        maskedCount: applied.totalRedactions,
        countsByLabel: applied.counts,
        redactedPreview: applied.redacted,
        rawPiiLeaked: leaks.length > 0,
        roundtripRestored: roundtripOk,
        elapsedMs,
      }
      if (leaks.length > 0 || !roundtripOk) {
        return {
          proof,
          check: {
            name: "redaction",
            status: "fail",
            detail: `Self-test failed (leaks=${leaks.length}, roundtrip=${roundtripOk})`,
          },
        }
      }
      return {
        proof,
        check: {
          name: "redaction",
          status: "ok",
          detail: `mode=${modeUsed}, masked=${applied.totalRedactions} items, roundtrip=ok (${elapsedMs}ms)`,
        },
      }
    } catch (err) {
      return {
        proof: null,
        check: {
          name: "redaction",
          status: "fail",
          detail: err instanceof Error ? err.message : String(err),
        },
      }
    }
  })()

  const proxyChecksPromise = (async (): Promise<DoctorCheck[]> => {
    const out: DoctorCheck[] = []
    let proxyBase = (options.proxyUrl ?? "http://127.0.0.1:8787").replace(/\/$/, "")
    if (!options.proxyUrl && options.mcpUrl) {
      try {
        const parsed = new URL(options.mcpUrl)
        proxyBase = parsed.origin
      } catch {
        // Keep default proxyBase
      }
    }
    let liveMcpUrl: string | null = null
    const probe = await probeVerifiedMaskeraProxy(proxyBase, {
      timeoutMs: 800,
      proxySecretDir: options.proxySecretDir,
      requireAuth: true,
    })
    if (probe.ok && probe.authenticated) {
      const data = probe.payload as {
        requests_proxied?: number
        total_redactions?: number
      }
      // Bind MCP probe URL strictly to the verified loopback origin AND `/mcp` pathname.
      if (options.mcpUrl) {
        const parsedLoopback = parseLoopbackOrigin(options.mcpUrl)
        let parsedUrl: URL | null = null
        try {
          parsedUrl = new URL(options.mcpUrl)
        } catch {
          parsedUrl = null
        }
        const validPath = parsedUrl?.pathname === "/mcp" || parsedUrl?.pathname === "/mcp/"
        if (!parsedLoopback || parsedLoopback.origin !== probe.origin || !parsedUrl || !validPath) {
          out.push({
            name: "mcp-http",
            status: "fail",
            detail: `Explicit MCP URL "${options.mcpUrl}" must target ${probe.origin}/mcp`,
          })
          return out
        }
        const safeUrl = new URL("/mcp", probe.origin)
        for (const [k, v] of parsedUrl.searchParams.entries()) {
          if (k === "no_raw_restore" || k === "read_only" || k === "approval_mode") {
            safeUrl.searchParams.set(k, v)
          }
        }
        liveMcpUrl = safeUrl.toString()
      } else {
        liveMcpUrl = `${probe.origin}/mcp`
      }
      const versionMismatch = Boolean(probe.version && probe.version !== SERVER_VERSION)
      const versionNote = probe.version
        ? versionMismatch
          ? `version=${probe.version} (CLI is ${SERVER_VERSION})`
          : `version=${probe.version}`
        : "version=unknown"
      out.push({
        name: "proxy",
        status: versionMismatch ? "warn" : "ok",
        detail: `Running at ${probe.origin} (${versionNote}, hmac=ok, mcp=${liveMcpUrl}, requests=${data.requests_proxied ?? 0}, redacted=${data.total_redactions ?? 0})`,
      })
    } else if (!probe.ok && probe.status !== undefined) {
      out.push({
        name: "proxy",
        status: "warn",
        detail: `${proxyBase}/_maskera/status returned HTTP ${probe.status}`,
      })
    } else if (
      !probe.ok &&
      (probe.reason.includes("Non-JSON") ||
        probe.reason.includes("schema") ||
        probe.reason.includes("HMAC") ||
        probe.reason.includes("secret") ||
        probe.reason.includes("redirect"))
    ) {
      out.push({
        name: "proxy",
        status: "warn",
        detail: `Port ${proxyBase} did not verify as a Maskera proxy (${probe.reason})`,
      })
    } else {
      out.push({
        name: "proxy",
        status: "warn",
        detail: `Not running on ${proxyBase} (start with "npx -y @maskera/mcp proxy" if needed)`,
      })
    }

    if (liveMcpUrl) {
      out.push(await probeLiveHttpMcp(liveMcpUrl))
    }
    return out
  })()

  const hookCwd = resolve(options.cwd ?? process.cwd())
  const hookChecksPromise = options.checkHooks
    ? probeConfiguredGuardHooks(hookCwd, options.execHook ?? defaultHookRunner)
    : Promise.resolve<DoctorCheck[]>([])

  const [rootChecks, redactionOutcome, proxyChecks, hookChecks] = await Promise.all([
    rootsPromise,
    redactionPromise,
    proxyChecksPromise,
    hookChecksPromise,
  ])
  sampleProof = redactionOutcome.proof
  checks.push(nodeCheck, ...rootChecks, redactionOutcome.check, ...hookChecks, ...proxyChecks)

  return {
    schema: "maskera-setup-receipt/v1",
    timestamp: new Date().toISOString(),
    version: SERVER_VERSION,
    ok: checks.every((c) => c.status !== "fail"),
    mode,
    ...(options.client ? { client: options.client } : {}),
    ...(options.transport ? { transport: options.transport } : {}),
    ...(options.configPath !== undefined ? { configPath: options.configPath } : {}),
    sampleProof,
    checks,
  }
}

export async function writeDoctorReceipt(filePath: string, report: DoctorReport): Promise<string> {
  const abs = resolve(filePath)
  await mkdir(dirname(abs), { recursive: true })
  await writeFileAtomically(abs, `${JSON.stringify(report, null, 2)}\n`, { defaultMode: 0o600 })
  return abs
}

export function formatDoctorReport(report: DoctorReport, heading?: string): string {
  const title =
    heading ??
    `maskera-mcp doctor (${report.ok ? "OK" : "FAILED"}, v${report.version}, mode=${report.mode})`
  const lines = [title]
  for (const check of report.checks) {
    const tag = check.status === "ok" ? "[ok]  " : check.status === "warn" ? "[warn]" : "[fail]"
    lines.push(`  ${tag} ${check.name}: ${check.detail}`)
  }
  if (report.sampleProof && !report.sampleProof.rawPiiLeaked) {
    lines.push(`  [ok]   proof: "${report.sampleProof.redactedPreview}"`)
  }
  return `${lines.join("\n")}\n`
}
