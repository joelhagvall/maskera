import { spawn } from "node:child_process"
import { performance } from "node:perf_hooks"

function round(n) {
  return Math.round(n * 100) / 100
}

function summarize(values) {
  if (values.length === 0) return { medianMs: null, p95Ms: null, samples: [] }
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  const median = sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
  const p95Idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(0.95 * sorted.length) - 1))
  return {
    medianMs: round(median),
    p95Ms: round(sorted[p95Idx]),
    samples: values.map(round),
  }
}

/**
 * Spawns the real built MCP stdio CLI and measures true readiness milestones:
 *   1. `initialize` response (valid JSON-RPC `result.serverInfo`)
 *   2. `tools/list` response (non-empty `result.tools`)
 *   3. First `tools/call` (`maskera_redact`) validating placeholders and zero raw PII
 * Detects early process exit instead of silently reporting bogus durations.
 */
export function runSingleMcpReadinessProbe({
  cliPath,
  mode = "rules",
  env = {},
  timeoutMs = 15_000,
}) {
  return new Promise((resolveProbe, rejectProbe) => {
    const args = [cliPath]
    if (mode === "rules") args.push("--rules-only")

    const t0 = performance.now()
    const child = spawn(process.execPath, args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, ...env },
    })

    let stderr = ""
    let buffer = ""
    let settled = false
    let initializeMs = null
    let toolsListMs = null
    let firstRedactMs = null
    let modeUsed = null

    const finish = (err, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        child.stdin.end()
      } catch {
        // ignore
      }
      if (!child.killed) child.kill("SIGTERM")
      if (err) rejectProbe(err)
      else resolveProbe(value)
    }

    const timer = setTimeout(() => {
      finish(new Error(`MCP readiness probe timed out after ${timeoutMs}ms. stderr: ${stderr}`))
    }, timeoutMs)

    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8")
    })
    child.on("error", (err) => finish(err))
    child.on("exit", (code, signal) => {
      if (!settled) {
        finish(
          new Error(
            `MCP server exited prematurely (code=${code}, signal=${signal}) before completing readiness probe. stderr: ${stderr}`,
          ),
        )
      }
    })

    const send = (msg) => {
      child.stdin.write(`${JSON.stringify(msg)}\n`)
    }

    child.stdout.on("data", (chunk) => {
      buffer += chunk.toString("utf8")
      let nl = buffer.indexOf("\n")
      while (nl >= 0) {
        const line = buffer.slice(0, nl).trim()
        buffer = buffer.slice(nl + 1)
        nl = buffer.indexOf("\n")
        if (!line) continue

        let msg
        try {
          msg = JSON.parse(line)
        } catch {
          finish(new Error(`Non-JSON line on MCP stdout: ${line.slice(0, 120)}`))
          return
        }

        if (msg.id === 1) {
          if (!msg.result?.serverInfo?.name) {
            finish(new Error(`Invalid initialize response: ${line.slice(0, 200)}`))
            return
          }
          initializeMs = performance.now() - t0
          send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })
        } else if (msg.id === 2) {
          if (!Array.isArray(msg.result?.tools) || msg.result.tools.length === 0) {
            finish(new Error(`Invalid tools/list response: ${line.slice(0, 200)}`))
            return
          }
          toolsListMs = performance.now() - t0
          send({
            jsonrpc: "2.0",
            id: 3,
            method: "tools/call",
            params: {
              name: "maskera_redact",
              arguments: {
                text: "Kontakta Anna Lindqvist (19900101-2385) på anna@example.com.",
                session_id: "readiness-probe",
              },
            },
          })
        } else if (msg.id === 3) {
          const sc = msg.result?.structuredContent
          if (
            !sc ||
            typeof sc.redacted !== "string" ||
            sc.redacted.includes("19900101-2385") ||
            sc.redacted.includes("anna@example.com") ||
            !sc.redacted.includes("[PERSONNUMMER_1]") ||
            !sc.redacted.includes("[EPOST_1]")
          ) {
            finish(new Error(`Invalid maskera_redact readiness result: ${line.slice(0, 240)}`))
            return
          }
          const actualMode = typeof sc.mode === "string" ? sc.mode : null
          const expectedMode = mode === "rules" ? "rules" : "hybrid"
          if (actualMode !== expectedMode) {
            finish(
              new Error(
                `MCP readiness probe expected mode="${expectedMode}" but server returned mode="${String(actualMode)}"`,
              ),
            )
            return
          }
          firstRedactMs = performance.now() - t0
          modeUsed = actualMode
          finish(null, {
            initializeMs: round(initializeMs),
            toolsListMs: round(toolsListMs),
            firstRedactMs: round(firstRedactMs),
            modeUsed,
          })
          return
        }
      }
    })

    send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-11-25" },
    })
  })
}

export async function measureMcpReadiness({
  cliPath,
  mode = "rules",
  runs = 3,
  env = {},
  timeoutMs = 15_000,
}) {
  const initSamples = []
  const toolsSamples = []
  const redactSamples = []
  let modeUsed = mode

  for (let i = 0; i < runs; i += 1) {
    const sample = await runSingleMcpReadinessProbe({ cliPath, mode, env, timeoutMs })
    initSamples.push(sample.initializeMs)
    toolsSamples.push(sample.toolsListMs)
    redactSamples.push(sample.firstRedactMs)
    modeUsed = sample.modeUsed
  }

  return {
    mode,
    modeUsed,
    runs,
    initialize: summarize(initSamples),
    toolsList: summarize(toolsSamples),
    firstRedact: summarize(redactSamples),
  }
}
