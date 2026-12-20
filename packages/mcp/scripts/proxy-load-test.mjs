#!/usr/bin/env node
/**
 * Fixed-arrival-rate (open-loop) HTTP load test for `@maskera/mcp`'s
 * `startMaskeraProxy` production build (`packages/mcp/dist/index.js`).
 *
 * Isolates the proxy server and local mock upstream into dedicated child
 * processes so the proxy's V8 heap, GC, and event loop are measured without
 * load-generator interference. Uses 256 distinct realistic Swedish
 * coding-agent payloads across 64 sessions so caches cannot win by repetition.
 * Never touches production upstreams.
 *
 * Usage:
 *   node packages/mcp/scripts/proxy-load-test.mjs
 *   node packages/mcp/scripts/proxy-load-test.mjs --json
 *   node packages/mcp/scripts/proxy-load-test.mjs --quick
 *   node packages/mcp/scripts/proxy-load-test.mjs --trace
 *   node packages/mcp/scripts/proxy-load-test.mjs --contract-under-load
 */
import { fork } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { Agent, createServer, request as httpRequest } from "node:http"
import { Session as InspectorSession } from "node:inspector"
import { dirname, resolve } from "node:path"
import { performance } from "node:perf_hooks"
import { fileURLToPath } from "node:url"
import {
  CONTRACT_SNAPSHOT_PATH,
  captureProxyContract,
  diffContractRecords,
} from "./proxy-contract-lock.mjs"

const THIS_FILE = fileURLToPath(import.meta.url)
const HERE = dirname(THIS_FILE)
const PKG_ROOT = resolve(HERE, "..")
const DIST_PATH = resolve(PKG_ROOT, "dist/index.js")

const TEST_PNRS = [
  "19000101-9801",
  "19640823-3234",
  "19781101-2397",
  "19850601-2387",
  "19850623-2381",
  "19900101-2385",
  "19991201-2391",
  "20020301-2398",
]

const SYNTHETIC_STREETS = [
  "Påhittsgatan",
  "Provgatan",
  "Maskeravägen",
  "Provstrandsvägen",
  "Exempeldatagatan",
  "Fiktivgränd",
]

function roundMs(ms) {
  return Number(ms.toFixed(3))
}

export function summarizeLatencies(samples) {
  if (samples.length === 0) {
    return { count: 0, p50: 0, p95: 0, p99: 0, max: 0 }
  }
  const sorted = Float64Array.from(samples).sort()
  const at = (q) =>
    sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * q) - 1))]
  return {
    count: sorted.length,
    p50: roundMs(at(0.5)),
    p95: roundMs(at(0.95)),
    p99: roundMs(at(0.99)),
    max: roundMs(sorted[sorted.length - 1]),
  }
}

function buildSseChunks(kind, redactedText) {
  const chunks = []
  const targetParts = 30
  const step = Math.max(1, Math.ceil(redactedText.length / targetParts))
  const pieces = []
  for (let p = 0; p < redactedText.length; p += step) {
    pieces.push(redactedText.slice(p, p + step))
  }

  if (kind === "anthropic") {
    for (const piece of pieces) {
      chunks.push(
        `event: content_block_delta\ndata: ${JSON.stringify({
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: piece },
        })}\n\n`,
      )
    }
    chunks.push(
      `event: content_block_stop\ndata: ${JSON.stringify({
        type: "content_block_stop",
        index: 0,
      })}\n\n`,
    )
    return chunks
  }

  if (kind === "chat") {
    for (const piece of pieces) {
      chunks.push(
        `data: ${JSON.stringify({
          id: "cmpl_load",
          choices: [{ index: 0, delta: { content: piece } }],
        })}\n\n`,
      )
    }
    chunks.push(
      `data: ${JSON.stringify({
        id: "cmpl_load",
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      })}\n\n`,
    )
    chunks.push("data: [DONE]\n\n")
    return chunks
  }

  for (const piece of pieces) {
    chunks.push(
      `event: response.output_text.delta\ndata: ${JSON.stringify({
        type: "response.output_text.delta",
        output_index: 0,
        content_index: 0,
        delta: piece,
      })}\n\n`,
    )
  }
  chunks.push(
    `event: response.output_text.done\ndata: ${JSON.stringify({
      type: "response.output_text.done",
      output_index: 0,
      content_index: 0,
      text: redactedText,
    })}\n\n`,
  )
  return chunks
}

async function runUpstreamWorker() {
  let leakedCount = 0
  const server = createServer((req, res) => {
    const chunks = []
    req.on("data", (c) => chunks.push(c))
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8")
      if (
        raw.includes("SE4280000890119146168423") ||
        raw.includes("@example.com") ||
        raw.includes("19900101-2385") ||
        raw.includes("19850601-2387")
      ) {
        leakedCount += 1
      }
      const url = req.url ?? "/"
      const parsed = raw ? JSON.parse(raw) : {}

      if (url.startsWith("/v1/messages")) {
        const msg0 = parsed.messages?.[0]?.content ?? ""
        if (parsed.stream === true) {
          res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" })
          for (const c of buildSseChunks("anthropic", msg0)) res.write(c)
          res.end()
          return
        }
        res.writeHead(200, { "content-type": "application/json" })
        res.end(
          JSON.stringify({
            id: "msg_load",
            type: "message",
            role: "assistant",
            content: [{ type: "text", text: `Svar: ${msg0}` }],
          }),
        )
        return
      }

      if (url.startsWith("/v1/chat/completions")) {
        const msg = parsed.messages?.[1]?.content ?? parsed.messages?.[0]?.content ?? ""
        if (parsed.stream === true) {
          res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" })
          for (const c of buildSseChunks("chat", msg)) res.write(c)
          res.end()
          return
        }
        res.writeHead(200, { "content-type": "application/json" })
        res.end(
          JSON.stringify({
            id: "cmpl_load",
            choices: [{ index: 0, message: { role: "assistant", content: `Chat: ${msg}` } }],
          }),
        )
        return
      }

      if (url.startsWith("/v1/responses")) {
        const input = typeof parsed.input === "string" ? parsed.input : ""
        res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" })
        for (const c of buildSseChunks("responses", input)) res.write(c)
        res.end()
        return
      }

      res.writeHead(200, { "content-type": "application/json" })
      res.end('{"ok":true}')
    })
  })
  server.keepAliveTimeout = 60_000
  server.headersTimeout = 65_000
  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen))
  const addr = server.address()
  const port = typeof addr === "object" && addr ? addr.port : 0
  process.send?.({ type: "ready", url: `http://127.0.0.1:${port}` })

  process.on("message", (msg) => {
    if (msg?.type === "stop") {
      server.close(() => {
        process.send?.({ type: "stopped", leakedCount })
        process.exit(0)
      })
    }
  })
}

async function runProxyWorker() {
  const upstreamUrl = process.env.LOAD_UPSTREAM_URL
  const enableTrace = process.env.LOAD_TRACE === "1"
  const mod = await import(DIST_PATH)
  const proxy = await mod.startMaskeraProxy({
    port: 0,
    anthropicUpstream: upstreamUrl,
    openaiUpstream: upstreamUrl,
    defaultMode: "rules",
  })

  let inspectorSession = null

  process.on("message", async (msg) => {
    if (msg?.type === "trace-start" && enableTrace && !inspectorSession) {
      inspectorSession = new InspectorSession()
      inspectorSession.connect()
      await new Promise((res, rej) =>
        inspectorSession.post("Profiler.enable", (err) => (err ? rej(err) : res())),
      )
      await new Promise((res, rej) =>
        inspectorSession.post("Profiler.start", (err) => (err ? rej(err) : res())),
      )
      process.send?.({ type: "trace-started" })
      return
    }
    if (msg?.type === "stop") {
      let profileSummary = null
      if (inspectorSession) {
        const { profile } = await new Promise((res, rej) =>
          inspectorSession.post("Profiler.stop", (err, data) => (err ? rej(err) : res(data))),
        )
        inspectorSession.disconnect()
        const nodesById = new Map(profile.nodes.map((n) => [n.id, n]))
        const selfHits = new Map()
        let totalHits = 0
        let nonIdleHits = 0
        for (const node of profile.nodes) {
          const hits = node.hitCount ?? 0
          if (hits <= 0) continue
          totalHits += hits
          const cf = node.callFrame
          const fnName = cf.functionName || "(anonymous)"
          if (fnName !== "(idle)") nonIdleHits += hits
          const key = `${fnName} @ ${cf.url ? cf.url.split("/").slice(-2).join("/") : "native"}:${cf.lineNumber + 1}`
          selfHits.set(key, (selfHits.get(key) ?? 0) + hits)
        }
        const topSelf = [...selfHits.entries()]
          .filter(([k]) => !k.startsWith("(idle)"))
          .sort((a, b) => b[1] - a[1])
          .slice(0, 30)
          .map(([fn, hits]) => ({
            fn,
            hits,
            pctActive: roundMs((hits / Math.max(nonIdleHits, 1)) * 100),
            pctTotal: roundMs((hits / Math.max(totalHits, 1)) * 100),
          }))

        const parentById = new Map()
        for (const node of profile.nodes) {
          if (Array.isArray(node.children)) {
            for (const childId of node.children) parentById.set(childId, node.id)
          }
        }
        const inclHits = new Map()
        const samples = profile.samples ?? []
        let activeSamples = 0
        for (const sampleId of samples) {
          const leaf = nodesById.get(sampleId)
          if (leaf?.callFrame.functionName === "(idle)") continue
          activeSamples += 1
          const seenInStack = new Set()
          let cur = sampleId
          while (cur !== undefined) {
            const node = nodesById.get(cur)
            if (!node) break
            const cf = node.callFrame
            const key = `${cf.functionName || "(anonymous)"} @ ${cf.url ? cf.url.split("/").slice(-2).join("/") : "native"}:${cf.lineNumber + 1}`
            if (!seenInStack.has(key)) {
              seenInStack.add(key)
              inclHits.set(key, (inclHits.get(key) ?? 0) + 1)
            }
            cur = parentById.get(cur)
          }
        }
        const topInclusive = [...inclHits.entries()]
          .filter(([k]) => !k.startsWith("(root)"))
          .sort((a, b) => b[1] - a[1])
          .slice(0, 30)
          .map(([fn, hits]) => ({
            fn,
            hits,
            pctActive: roundMs((hits / Math.max(activeSamples, 1)) * 100),
          }))

        profileSummary = {
          totalHits,
          activeHits: nonIdleHits,
          cpuUtilizationPct: roundMs((nonIdleHits / Math.max(totalHits, 1)) * 100),
          topSelf,
          topInclusive,
        }
      }
      await proxy.close()
      process.send?.({ type: "stopped", profileSummary })
      process.exit(0)
    }
  })

  process.send?.({ type: "ready", port: proxy.port, url: proxy.url })
}

function buildPayloadPool(poolSize = 256) {
  const sysBase =
    "You are a careful software engineering assistant operating in a local Swedish repository. Follow workspace safety rules and keep outputs structured. ".repeat(
      75,
    )
  const tools = Array.from({ length: 24 }, (_, i) => ({
    name: `workspace_tool_${i}`,
    description: `Runs local repository check ${i} with strict schema validation and zero external writes.`,
  }))

  const pool = []
  for (let i = 0; i < poolSize; i++) {
    const pnr = TEST_PNRS[i % TEST_PNRS.length]
    const phoneSuffix = String(5 + (i % 90)).padStart(2, "0")
    const phone = `070-174 ${"06"} ${phoneSuffix}`
    const email = `case${i}@example.com`
    const street = `${SYNTHETIC_STREETS[i % SYNTHETIC_STREETS.length]} ${(i % 40) + 1}`
    const sessionId = `load-sess-${i % 64}`
    const caseCode = `Ärende-${1000 + i}`

    const userContent =
      `${caseCode}: Kontakta handläggare via ${email} eller ${phone}. ` +
      `Personnummer ${pnr}, org.nr 202100-4748, IBAN SE4280000890119146168423, ` +
      `bankgiro 991-2346, adress ${street}, 123 45 Staden.`

    const multiTurnMessages = [
      { role: "user", content: userContent },
      {
        role: "assistant",
        content: `Uppfattat ${caseCode}. Granskar underlaget och förbereder sammanfattning av post ${i}.`,
      },
      {
        role: "user",
        content: `Komplettering ${i}: kontrollera även kontaktuppgift ${phone} och postadress ${street} för ${caseCode}.`,
      },
      {
        role: "assistant",
        content: `Noterat komplettering ${i}. Alla fält är sammanställda för slutkontroll.`,
      },
      {
        role: "user",
        content: `Uppföljning ${i}: verifiera org.nr 202100-4748 och bankgiro 991-2346 i underlaget.`,
      },
      {
        role: "assistant",
        content: `Verifierat ${caseCode} steg 2 utan avvikelser.`,
      },
      {
        role: "user",
        content: `Slutfråga ${i}: skicka kvittens för ${pnr} till ${email} angående ${caseCode}.`,
      },
    ]

    const messagesJsonBody = Buffer.from(
      JSON.stringify({
        model: "claude-sonnet-4-6",
        system: `${sysBase} Session tag ${i}.`,
        tools,
        messages: multiTurnMessages,
      }),
      "utf8",
    )

    const messagesSseBody = Buffer.from(
      JSON.stringify({
        model: "claude-sonnet-4-6",
        stream: true,
        system: `${sysBase} SSE tag ${i}.`,
        messages: [
          { role: "user", content: userContent },
          { role: "assistant", content: `Svarar på ${caseCode} steg 1.` },
          { role: "user", content: `Strömma kvittens för ${pnr}, ${phone}, ${email}.` },
        ],
      }),
      "utf8",
    )

    const chatJsonBody = Buffer.from(
      JSON.stringify({
        model: "gpt-4.1",
        messages: [{ role: "system", content: `${sysBase} Chat tag ${i}.` }, ...multiTurnMessages],
      }),
      "utf8",
    )

    const chatSseBody = Buffer.from(
      JSON.stringify({
        model: "gpt-4.1",
        stream: true,
        messages: [
          { role: "system", content: `${sysBase} Chat SSE tag ${i}.` },
          { role: "user", content: userContent },
        ],
      }),
      "utf8",
    )

    const responsesSseBody = Buffer.from(
      JSON.stringify({
        model: "gpt-5",
        stream: true,
        instructions: `${sysBase} Responses tag ${i}.`,
        input: userContent,
      }),
      "utf8",
    )

    const guardJsonBody = Buffer.from(
      JSON.stringify({
        raw: JSON.stringify({
          hook_event_name: "PreToolUse",
          tool_name: "Bash",
          session_id: sessionId,
          tool_input: {
            command: `echo "${caseCode}"`,
            prompt: userContent,
            extra: `Kontroll ${i}: ${pnr} / ${email} / ${phone}`,
          },
        }),
        mode: "rules",
        preserveJsonStructure: true,
      }),
      "utf8",
    )

    const mcpMaskTextBody = Buffer.from(
      JSON.stringify({
        jsonrpc: "2.0",
        id: i + 1,
        method: "tools/call",
        params: {
          name: "maskera_redact",
          arguments: {
            text: userContent,
            session_id: `mcp-s-${i % 16}`,
            mode: "rules",
          },
        },
      }),
      "utf8",
    )

    pool.push({
      index: i,
      pnr,
      phone,
      email,
      sessionId,
      messagesJsonBody,
      messagesSseBody,
      chatJsonBody,
      chatSseBody,
      responsesSseBody,
      guardJsonBody,
      mcpMaskTextBody,
    })
  }
  return pool
}

function sendHttp(agent, port, { method, path, headers, body }) {
  return new Promise((resolveReq, rejectReq) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        method,
        path,
        agent,
        headers: body ? { ...headers, "content-length": String(body.byteLength) } : headers,
      },
      (res) => {
        const chunks = []
        res.on("data", (c) => chunks.push(c))
        res.on("end", () => {
          resolveReq({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          })
        })
        res.on("error", rejectReq)
      },
    )
    req.on("error", rejectReq)
    if (body) req.end(body)
    else req.end()
  })
}

async function runFixedArrivalRate({ name, rps, durationSec, maxInFlight = 256, makeRequest }) {
  const totalScheduled = Math.max(20, Math.round(rps * durationSec))
  const intervalMs = 1000 / rps
  const latencies = []
  let errors = 0
  let contractErrors = 0
  let inFlight = 0
  const pending = new Set()

  const startMs = performance.now()
  for (let seq = 0; seq < totalScheduled; seq++) {
    const targetMs = startMs + seq * intervalMs
    let waitMs = targetMs - performance.now()
    while (waitMs > 0.05) {
      if (waitMs > 2.5) {
        await new Promise((r) => setTimeout(r, waitMs - 1.5))
      } else {
        await new Promise((r) => setImmediate(r))
      }
      waitMs = targetMs - performance.now()
    }

    if (inFlight >= maxInFlight) {
      errors += 1
      continue
    }

    inFlight += 1
    const reqStart = performance.now()
    const p = makeRequest(seq)
      .then((ok) => {
        latencies.push(performance.now() - reqStart)
        if (!ok) contractErrors += 1
      })
      .catch(() => {
        errors += 1
      })
      .finally(() => {
        inFlight -= 1
        pending.delete(p)
      })
    pending.add(p)
  }

  await Promise.all(pending)
  const actualDurationSec = (performance.now() - startMs) / 1000
  const summary = summarizeLatencies(latencies)
  return {
    name,
    targetRps: rps,
    achievedRps: roundMs(latencies.length / Math.max(actualDurationSec, 0.001)),
    scheduled: totalScheduled,
    errors: errors + contractErrors,
    transportErrors: errors,
    contractErrors,
    ...summary,
  }
}

function spawnWorker(role, extraEnv = {}) {
  return new Promise((resolveSpawn, rejectSpawn) => {
    const child = fork(THIS_FILE, [`--worker=${role}`], {
      env: { ...process.env, ...extraEnv },
      stdio: ["ignore", "inherit", "inherit", "ipc"],
    })
    child.once("error", rejectSpawn)
    child.once("message", (msg) => {
      if (msg?.type === "ready") resolveSpawn({ child, ...msg })
      else rejectSpawn(new Error(`Unexpected worker ${role} message: ${JSON.stringify(msg)}`))
    })
  })
}

function stopWorker(child) {
  return new Promise((resolveStop, rejectStop) => {
    child.once("message", (msg) => {
      if (msg?.type === "stopped") resolveStop(msg)
    })
    child.once("error", rejectStop)
    child.send({ type: "stop" })
  })
}

async function main() {
  const workerArg = process.argv.find((a) => a.startsWith("--worker="))
  if (workerArg === "--worker=upstream") {
    await runUpstreamWorker()
    return
  }
  if (workerArg === "--worker=proxy") {
    await runProxyWorker()
    return
  }

  const jsonOut = process.argv.includes("--json")
  const quick = process.argv.includes("--quick")
  const gate = process.argv.includes("--gate")
  const trace = process.argv.includes("--trace")
  const contractUnderLoad = process.argv.includes("--contract-under-load")
  const onlyArg = process.argv.find((a) => a.startsWith("--only="))
  const onlySet = onlyArg
    ? new Set(
        onlyArg
          .slice("--only=".length)
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
      )
    : gate
      ? new Set(["messages_json", "messages_sse", "receipts_csv", "combined"])
      : null

  if (!existsSync(DIST_PATH)) {
    throw new Error(
      `Built @maskera/mcp not found at ${DIST_PATH}. Run pnpm --filter @maskera/mcp... build first.`,
    )
  }

  const pool = buildPayloadPool(256)
  const upstreamWorker = await spawnWorker("upstream")
  const proxyWorker = await spawnWorker("proxy", {
    LOAD_UPSTREAM_URL: upstreamWorker.url,
    LOAD_TRACE: trace ? "1" : "0",
  })

  const agent = new Agent({ keepAlive: true, maxSockets: 128, keepAliveMsecs: 30_000 })

  // Pre-open 32 distinct MCP sessions
  const mcpSessions = []
  for (let i = 0; i < 32; i++) {
    const initRes = await sendHttp(agent, proxyWorker.port, {
      method: "POST",
      path: "/mcp",
      headers: { "content-type": "application/json" },
      body: Buffer.from(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2025-11-25" },
        }),
        "utf8",
      ),
    })
    const sid = initRes.headers["mcp-session-id"]
    if (typeof sid !== "string" || !sid) {
      throw new Error(`Failed to open MCP session ${i}: status=${initRes.status}`)
    }
    mcpSessions.push(sid)
  }

  // Warm up JIT & prefill the 500-receipt C-413 ring buffer so read endpoints
  // run at realistic full-ledger capacity (500 receipts + 64 active sessions).
  for (let i = 0; i < 500; i++) {
    const item = pool[i % pool.length]
    const res = await sendHttp(agent, proxyWorker.port, {
      method: "POST",
      path: "/v1/chat/completions",
      headers: {
        "content-type": "application/json",
        "x-maskera-session": item.sessionId,
      },
      body: item.chatJsonBody,
    })
    if (res.status !== 200) throw new Error(`Warmup failed with status ${res.status}`)
  }

  // Start V8 CPU profiling inside the isolated proxy process AFTER warmup
  if (trace) {
    await new Promise((resolveTrace) => {
      proxyWorker.child.once("message", (msg) => {
        if (msg?.type === "trace-started") resolveTrace()
      })
      proxyWorker.child.send({ type: "trace-start" })
    })
  }

  const dur = gate ? 0.8 : quick ? 1.0 : 2.5
  const combinedDur = gate ? 1.0 : quick ? 1.5 : 4.0
  const rpsScale = gate ? 0.35 : 1.0

  const allScenarios = [
    {
      name: "messages_json",
      rps: Math.round(750 * rpsScale),
      durationSec: dur,
      makeRequest: async (seq) => {
        const item = pool[seq % pool.length]
        const res = await sendHttp(agent, proxyWorker.port, {
          method: "POST",
          path: "/v1/messages",
          headers: {
            "content-type": "application/json",
            "anthropic-version": "2023-06-01",
            "x-maskera-session": item.sessionId,
          },
          body: item.messagesJsonBody,
        })
        return res.status === 200 && res.body.includes(item.pnr) && res.body.includes(item.phone)
      },
    },
    {
      name: "messages_sse",
      rps: Math.round(750 * rpsScale),
      durationSec: dur,
      makeRequest: async (seq) => {
        const item = pool[seq % pool.length]
        const res = await sendHttp(agent, proxyWorker.port, {
          method: "POST",
          path: "/v1/messages",
          headers: {
            "content-type": "application/json",
            "anthropic-version": "2023-06-01",
            "x-maskera-session": item.sessionId,
          },
          body: item.messagesSseBody,
        })
        return res.status === 200 && res.body.includes(item.pnr) && res.body.includes(item.phone)
      },
    },
    {
      name: "chat_json",
      rps: 850,
      durationSec: dur,
      makeRequest: async (seq) => {
        const item = pool[seq % pool.length]
        const res = await sendHttp(agent, proxyWorker.port, {
          method: "POST",
          path: "/v1/chat/completions",
          headers: {
            "content-type": "application/json",
            "x-maskera-session": item.sessionId,
          },
          body: item.chatJsonBody,
        })
        return res.status === 200 && res.body.includes(item.pnr) && res.body.includes(item.email)
      },
    },
    {
      name: "chat_sse",
      rps: 850,
      durationSec: dur,
      makeRequest: async (seq) => {
        const item = pool[seq % pool.length]
        const res = await sendHttp(agent, proxyWorker.port, {
          method: "POST",
          path: "/v1/chat/completions",
          headers: {
            "content-type": "application/json",
            "x-maskera-session": item.sessionId,
          },
          body: item.chatSseBody,
        })
        return res.status === 200 && res.body.includes(item.pnr) && res.body.includes(item.email)
      },
    },
    {
      name: "responses_sse",
      rps: 850,
      durationSec: dur,
      makeRequest: async (seq) => {
        const item = pool[seq % pool.length]
        const res = await sendHttp(agent, proxyWorker.port, {
          method: "POST",
          path: "/v1/responses",
          headers: {
            "content-type": "application/json",
            "x-maskera-session": item.sessionId,
          },
          body: item.responsesSseBody,
        })
        return res.status === 200 && res.body.includes(item.pnr) && res.body.includes(item.phone)
      },
    },
    {
      name: "guard_json",
      rps: 1800,
      durationSec: dur,
      makeRequest: async (seq) => {
        const item = pool[seq % pool.length]
        const res = await sendHttp(agent, proxyWorker.port, {
          method: "POST",
          path: "/_maskera/guard",
          headers: {
            "content-type": "application/json",
            "x-maskera-action": "guard",
          },
          body: item.guardJsonBody,
        })
        return res.status === 200 && res.body.includes('"blocked":true')
      },
    },
    {
      name: "mcp_tools",
      rps: 1800,
      durationSec: dur,
      makeRequest: async (seq) => {
        const item = pool[seq % pool.length]
        const sid = mcpSessions[seq % mcpSessions.length]
        const res = await sendHttp(agent, proxyWorker.port, {
          method: "POST",
          path: "/mcp",
          headers: {
            "content-type": "application/json",
            "mcp-session-id": sid,
          },
          body: item.mcpMaskTextBody,
        })
        return res.status === 200 && res.body.includes("[PERSONNUMMER_")
      },
    },
    {
      name: "receipts_json",
      rps: 500,
      durationSec: dur,
      makeRequest: async () => {
        const res = await sendHttp(agent, proxyWorker.port, {
          method: "GET",
          path: "/_maskera/receipts",
          headers: {},
        })
        return res.status === 200 && res.body.includes('"receipts"')
      },
    },
    {
      name: "receipts_csv",
      rps: Math.round(500 * rpsScale),
      durationSec: dur,
      makeRequest: async () => {
        const res = await sendHttp(agent, proxyWorker.port, {
          method: "GET",
          path: "/_maskera/receipts?format=csv",
          headers: {},
        })
        return res.status === 200 && res.body.startsWith("seq,timestamp,")
      },
    },
    {
      name: "status",
      rps: 2000,
      durationSec: dur,
      makeRequest: async () => {
        const res = await sendHttp(agent, proxyWorker.port, {
          method: "GET",
          path: "/_maskera/status",
          headers: {},
        })
        return res.status === 200 && res.body.includes('"status": "ok"')
      },
    },
  ]

  const scenarios = onlySet ? allScenarios.filter((s) => onlySet.has(s.name)) : allScenarios
  const endpoints = {}
  for (const sc of scenarios) {
    endpoints[sc.name] = await runFixedArrivalRate(sc)
  }

  let combinedContractLockDiffs = null
  if (!onlySet || onlySet.has("combined")) {
    const combinedPerEndpoint = Object.fromEntries(allScenarios.map((s) => [s.name, []]))
    const combinedTask = runFixedArrivalRate({
      name: "combined",
      rps: Math.round(1000 * rpsScale),
      durationSec: combinedDur,
      makeRequest: async (seq) => {
        const sc = allScenarios[seq % allScenarios.length]
        const t0 = performance.now()
        const ok = await sc.makeRequest(seq)
        combinedPerEndpoint[sc.name].push(performance.now() - t0)
        return ok
      },
    })

    if (contractUnderLoad) {
      const mod = await import(DIST_PATH)
      const expected = JSON.parse(readFileSync(CONTRACT_SNAPSHOT_PATH, "utf8"))
      const [combinedRes, actualContract] = await Promise.all([
        combinedTask,
        captureProxyContract(mod),
      ])
      combinedContractLockDiffs = diffContractRecords(expected, actualContract)
      endpoints.combined = {
        ...combinedRes,
        perEndpoint: Object.fromEntries(
          Object.entries(combinedPerEndpoint).map(([k, v]) => [k, summarizeLatencies(v)]),
        ),
      }
    } else {
      const combinedRes = await combinedTask
      endpoints.combined = {
        ...combinedRes,
        perEndpoint: Object.fromEntries(
          Object.entries(combinedPerEndpoint).map(([k, v]) => [k, summarizeLatencies(v)]),
        ),
      }
    }
  }

  agent.destroy()
  const proxyStop = await stopWorker(proxyWorker.child)
  const upstreamStop = await stopWorker(upstreamWorker.child)

  const upstreamLeaks = upstreamStop.leakedCount ?? 0
  const totalErrors =
    upstreamLeaks +
    Object.values(endpoints).reduce((sum, e) => sum + e.errors, 0) +
    (combinedContractLockDiffs ? combinedContractLockDiffs.length : 0)

  const report = {
    measuredAt: new Date().toISOString(),
    node: process.version,
    mode: quick ? "quick" : "full",
    isolatedProcesses: true,
    upstreamLeaks,
    totalErrors,
    ...(combinedContractLockDiffs !== null
      ? { contractUnderLoadDiffs: combinedContractLockDiffs }
      : {}),
    endpoints,
    ...(proxyStop.profileSummary ? { profile: proxyStop.profileSummary } : {}),
  }

  if (jsonOut) {
    console.log(JSON.stringify(report, null, 2))
  } else {
    console.log(
      `Maskera HTTP Proxy Load Test (isolated server process, Node ${report.node}, mode=${report.mode}, upstreamLeaks=${upstreamLeaks}):`,
    )
    console.log(
      `${"Endpoint".padEnd(18)} ${"RPS".padStart(7)} ${"N".padStart(5)} ${"p50".padStart(8)} ${"p95".padStart(8)} ${"p99".padStart(8)} ${"max".padStart(8)} ${"err".padStart(5)}`,
    )
    for (const [name, row] of Object.entries(endpoints)) {
      console.log(
        `${name.padEnd(18)} ${String(row.achievedRps).padStart(7)} ${String(row.count).padStart(5)} ${`${row.p50}ms`.padStart(8)} ${`${row.p95}ms`.padStart(8)} ${`${row.p99}ms`.padStart(8)} ${`${row.max}ms`.padStart(8)} ${String(row.errors).padStart(5)}`,
      )
    }
    if (proxyStop.profileSummary) {
      console.log(`\nProxy server CPU utilization: ${proxyStop.profileSummary.cpuUtilizationPct}%`)
      console.log("\nTop active self-time CPU hotspots (proxy process only):")
      for (const h of proxyStop.profileSummary.topSelf.slice(0, 20)) {
        console.log(
          `  ${String(h.pctActive).padStart(5)}% active (${String(h.hits).padStart(4)})  ${h.fn}`,
        )
      }
      console.log("\nTop active inclusive-time CPU hotspots (proxy process only):")
      for (const h of proxyStop.profileSummary.topInclusive.slice(0, 20)) {
        console.log(
          `  ${String(h.pctActive).padStart(5)}% active (${String(h.hits).padStart(4)})  ${h.fn}`,
        )
      }
    }
  }

  if (totalErrors > 0) {
    if (combinedContractLockDiffs && combinedContractLockDiffs.length > 0) {
      console.error(`Contract lock under load failed:\n${combinedContractLockDiffs.join("\n")}`)
    }
    process.exit(1)
  }
}

if (process.argv[1] && resolve(process.argv[1]) === THIS_FILE) {
  main().catch((err) => {
    console.error(err)
    process.exit(1)
  })
}
