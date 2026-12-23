#!/usr/bin/env node
/**
 * Immutable HTTP API contract lock for `@maskera/mcp`'s `startMaskeraProxy`.
 *
 * Verifies status, key headers, normalized response bodies, upstream zero-PII
 * redaction, second-user session isolation, missing-auth / cross-origin 403s,
 * bad-input 4xx responses, and cryptographic Ed25519 C-413/23 receipt chains
 * against the frozen baseline snapshot in
 * `packages/mcp/test/fixtures/proxy-contract-lock.json`.
 *
 * Usage:
 *   node packages/mcp/scripts/proxy-contract-lock.mjs            # verify against dist/
 *   node packages/mcp/scripts/proxy-contract-lock.mjs --record   # record snapshot once
 */
import { createHash, createPublicKey } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { createServer, request as httpRequest } from "node:http"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const HERE = dirname(fileURLToPath(import.meta.url))
const PKG_ROOT = resolve(HERE, "..")
export const CONTRACT_SNAPSHOT_PATH = resolve(PKG_ROOT, "test/fixtures/proxy-contract-lock.json")
const PACKAGE_VERSION = JSON.parse(readFileSync(resolve(PKG_ROOT, "package.json"), "utf8")).version

const KEY_HEADERS = [
  "allow",
  "cache-control",
  "content-disposition",
  "content-type",
  "referrer-policy",
  "x-content-type-options",
  "x-frame-options",
  "x-maskera-redacted",
]

function pickKeyHeaders(headers) {
  const out = {}
  for (const name of KEY_HEADERS) {
    const val = headers.get(name)
    if (val !== null) out[name] = val
  }
  if (headers.get("mcp-session-id")) {
    out["mcp-session-id"] = "<mcp-session-id>"
  }
  return out
}

function sendRawHostRequest(port, path, hostHeader) {
  return new Promise((resolveReq, rejectReq) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        path,
        method: "GET",
        headers: { host: hostHeader },
      },
      (res) => {
        const chunks = []
        res.on("data", (c) => chunks.push(c))
        res.on("end", () => {
          const headers = new Headers()
          for (const [k, v] of Object.entries(res.headers)) {
            if (typeof v === "string") headers.set(k, v)
            else if (Array.isArray(v)) headers.set(k, v.join(", "))
          }
          resolveReq({
            status: res.statusCode ?? 0,
            headers: pickKeyHeaders(headers),
            body: Buffer.concat(chunks).toString("utf8"),
          })
        })
      },
    )
    req.on("error", rejectReq)
    req.end()
  })
}

export async function startContractMockUpstream() {
  const seen = []
  const server = createServer((req, res) => {
    const chunks = []
    req.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)))
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8")
      const url = req.url ?? "/"
      seen.push({ url, body: raw })

      let parsed = {}
      try {
        parsed = raw ? JSON.parse(raw) : {}
      } catch {
        parsed = {}
      }

      if (url.startsWith("/v1/messages")) {
        const msg0 =
          Array.isArray(parsed.messages) && typeof parsed.messages[0]?.content === "string"
            ? parsed.messages[0].content
            : ""
        if (parsed.stream === true) {
          res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" })
          const mid = Math.max(1, Math.floor(msg0.length / 2))
          const p1 = msg0.slice(0, mid)
          const p2 = msg0.slice(mid)
          res.write(
            `event: content_block_delta\ndata: ${JSON.stringify({
              type: "content_block_delta",
              index: 0,
              delta: { type: "text_delta", text: `Svar: ${p1}` },
            })}\n\n`,
          )
          res.write(
            `event: content_block_delta\ndata: ${JSON.stringify({
              type: "content_block_delta",
              index: 0,
              delta: { type: "text_delta", text: p2 },
            })}\n\n`,
          )
          res.write(
            `event: content_block_stop\ndata: ${JSON.stringify({
              type: "content_block_stop",
              index: 0,
            })}\n\n`,
          )
          res.end()
          return
        }
        res.writeHead(200, { "content-type": "application/json" })
        res.end(
          JSON.stringify({
            id: "msg_contract_1",
            type: "message",
            role: "assistant",
            content: [
              { type: "text", text: `Mottaget: ${msg0}` },
              {
                type: "tool_use",
                id: "tu_contract_1",
                name: "log_case",
                input: { summary: msg0 },
              },
            ],
          }),
        )
        return
      }

      if (url.startsWith("/v1/chat/completions")) {
        const msg0 =
          Array.isArray(parsed.messages) && typeof parsed.messages[0]?.content === "string"
            ? parsed.messages[0].content
            : ""
        if (parsed.stream === true) {
          res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" })
          const splitAt = Math.max(1, Math.floor(msg0.length / 2))
          res.write(
            `data: ${JSON.stringify({
              id: "cmpl_contract_1",
              choices: [{ index: 0, delta: { content: `Chat: ${msg0.slice(0, splitAt)}` } }],
            })}\n\n`,
          )
          res.write(
            `data: ${JSON.stringify({
              id: "cmpl_contract_1",
              choices: [{ index: 0, delta: { content: msg0.slice(splitAt) } }],
            })}\n\n`,
          )
          res.write(
            `data: ${JSON.stringify({
              id: "cmpl_contract_1",
              choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            })}\n\n`,
          )
          res.write("data: [DONE]\n\n")
          res.end()
          return
        }
        res.writeHead(200, { "content-type": "application/json" })
        res.end(
          JSON.stringify({
            id: "cmpl_contract_1",
            choices: [{ index: 0, message: { role: "assistant", content: `Chat: ${msg0}` } }],
          }),
        )
        return
      }

      if (url.startsWith("/v1/responses")) {
        const input = typeof parsed.input === "string" ? parsed.input : ""
        if (parsed.stream === true) {
          res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" })
          const splitAt = Math.max(1, Math.floor(input.length / 2))
          res.write(
            `event: response.output_text.delta\ndata: ${JSON.stringify({
              type: "response.output_text.delta",
              output_index: 0,
              content_index: 0,
              delta: `Resp: ${input.slice(0, splitAt)}`,
            })}\n\n`,
          )
          res.write(
            `event: response.output_text.delta\ndata: ${JSON.stringify({
              type: "response.output_text.delta",
              output_index: 0,
              content_index: 0,
              delta: input.slice(splitAt),
            })}\n\n`,
          )
          res.write(
            `event: response.output_text.done\ndata: ${JSON.stringify({
              type: "response.output_text.done",
              output_index: 0,
              content_index: 0,
              text: `Resp: ${input}`,
            })}\n\n`,
          )
          res.end()
          return
        }
        res.writeHead(200, { "content-type": "application/json" })
        res.end(
          JSON.stringify({
            id: "resp_contract_1",
            output_text: `Resp: ${input}`,
          }),
        )
        return
      }

      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ ok: true }))
    })
  })
  server.keepAliveTimeout = 60_000
  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen))
  const addr = server.address()
  const port = typeof addr === "object" && addr ? addr.port : 0
  return {
    url: `http://127.0.0.1:${port}`,
    seen,
    close: () =>
      new Promise((resolveClose, rejectClose) =>
        server.close((err) => (err ? rejectClose(err) : resolveClose())),
      ),
  }
}

function normalizeDynamicJson(value, port) {
  if (typeof value === "string") {
    return value.replaceAll(`127.0.0.1:${port}`, "127.0.0.1:<port>")
  }
  if (Array.isArray(value)) return value.map((item) => normalizeDynamicJson(item, port))
  if (value && typeof value === "object") {
    const out = {}
    for (const key of Object.keys(value).sort()) {
      const v = value[key]
      if (key === "createdAt" || key === "updatedAt" || key === "timestamp") {
        out[key] = "<iso-timestamp>"
      } else if (key === "sessionId" && typeof v === "string" && v.startsWith("mcp_")) {
        out[key] = "<mcp-session-id>"
      } else if (key === "serverInfo" && v?.version === PACKAGE_VERSION) {
        // A server reporting any other version keeps it raw and fails the lock.
        out[key] = { ...normalizeDynamicJson(v, port), version: "<package-version>" }
      } else {
        out[key] = normalizeDynamicJson(v, port)
      }
    }
    return out
  }
  return value
}

/**
 * Runs the complete contract capture against `startMaskeraProxy` (in rules mode
 * for 100% deterministic CPU-independent output across runs).
 */
export async function captureProxyContract(mod) {
  const { startMaskeraProxy, verifyC413Ledger } = mod
  const upstream = await startContractMockUpstream()
  const proxy = await startMaskeraProxy({
    port: 0,
    anthropicUpstream: upstream.url,
    openaiUpstream: upstream.url,
    defaultMode: "rules",
    customTerms: ["Projekt Orion"],
  })

  const records = {}
  const leakedSecrets = []
  const ALL_SECRETS = [
    "19900101-2385",
    "19850601-2387",
    "070-174 06 58",
    "070-174 06 59",
    "alpha@example.com",
    "beta@example.com",
    "202100-4748",
    "SE4280000890119146168423",
    "Projekt Orion",
  ]

  async function callCase(name, path, init = {}, opts = {}) {
    const seenBefore = upstream.seen.length
    const res = await fetch(`${proxy.url}${path}`, init)
    const rawText = await res.text()
    const upstreamEntry = upstream.seen.length > seenBefore ? upstream.seen[seenBefore] : null
    if (upstreamEntry) {
      for (const secret of ALL_SECRETS) {
        if (upstreamEntry.body.includes(secret)) {
          leakedSecrets.push(`${name}: upstream leaked "${secret}"`)
        }
      }
    }
    let body = rawText
    if (opts.normalizeJson) {
      body = normalizeDynamicJson(JSON.parse(rawText), proxy.port)
    } else if (opts.htmlHash) {
      const normalizedHtml = rawText.replaceAll(`127.0.0.1:${proxy.port}`, "127.0.0.1:<port>")
      body = {
        sha256: createHash("sha256").update(normalizedHtml, "utf8").digest("hex"),
        length: normalizedHtml.length,
        hasInspectorTitle: normalizedHtml.includes("Maskera"),
        hasEventsPath: normalizedHtml.includes("/_maskera/events"),
      }
    } else if (opts.customBody) {
      body = opts.customBody(rawText)
    }
    records[name] = {
      status: res.status,
      headers: pickKeyHeaders(res.headers),
      body,
      ...(upstreamEntry ? { upstreamBody: upstreamEntry.body } : {}),
    }
    return { res, rawText }
  }

  try {
    // 1. Primary user/session (session-alpha) across every hot endpoint
    await callCase("healthz", "/healthz", {}, { normalizeJson: true })
    await callCase("inspector_html", "/_maskera", {}, { htmlHash: true })

    await callCase(
      "anthropic_messages_json_alpha",
      "/v1/messages",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "anthropic-version": "2023-06-01",
          "x-maskera-session": "session-alpha",
        },
        body: JSON.stringify({
          model: "claude-sonnet-4-6",
          messages: [
            {
              role: "user",
              content:
                "Ärende alpha: pnr 19900101-2385, tel 070-174 06 58, epost alpha@example.com, Projekt Orion.",
            },
          ],
        }),
      },
      { normalizeJson: true },
    )

    await callCase("anthropic_messages_sse_alpha", "/v1/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "anthropic-version": "2023-06-01",
        "x-maskera-session": "session-alpha",
      },
      body: JSON.stringify({
        model: "claude-sonnet-4-6",
        stream: true,
        messages: [
          {
            role: "user",
            content: "Strömma pnr 19900101-2385 och tel 070-174 06 58.",
          },
        ],
      }),
    })

    await callCase(
      "openai_chat_json_alpha",
      "/v1/chat/completions",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-maskera-session": "session-alpha",
        },
        body: JSON.stringify({
          model: "gpt-4.1",
          messages: [
            {
              role: "user",
              content: "IBAN SE4280000890119146168423 och org.nr 202100-4748.",
            },
          ],
        }),
      },
      { normalizeJson: true },
    )

    await callCase("openai_chat_sse_alpha", "/v1/chat/completions", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-maskera-session": "session-alpha",
      },
      body: JSON.stringify({
        model: "gpt-4.1",
        stream: true,
        messages: [
          {
            role: "user",
            content: "Ring 070-174 06 58 eller mejla alpha@example.com.",
          },
        ],
      }),
    })

    await callCase(
      "openai_responses_json_alpha",
      "/v1/responses",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-maskera-session": "session-alpha",
        },
        body: JSON.stringify({
          model: "gpt-5",
          input: "Kund org.nr 202100-4748 och pnr 19900101-2385.",
        }),
      },
      { normalizeJson: true },
    )

    await callCase("openai_responses_sse_alpha", "/v1/responses", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-maskera-session": "session-alpha",
      },
      body: JSON.stringify({
        model: "gpt-5",
        stream: true,
        input: "Strömma org.nr 202100-4748.",
      }),
    })

    // 2. Second user/session (session-beta) on the exact same endpoints (proves session isolation)
    await callCase(
      "anthropic_messages_json_beta",
      "/v1/messages",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "anthropic-version": "2023-06-01",
          "x-maskera-session": "session-beta",
        },
        body: JSON.stringify({
          model: "claude-sonnet-4-6",
          messages: [
            {
              role: "user",
              content: "Ärende beta: pnr 19850601-2387, tel 070-174 06 59, epost beta@example.com.",
            },
          ],
        }),
      },
      { normalizeJson: true },
    )

    await callCase(
      "openai_chat_json_beta",
      "/v1/chat/completions",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-maskera-session": "session-beta",
        },
        body: JSON.stringify({
          model: "gpt-4.1",
          messages: [
            {
              role: "user",
              content: "Beta pnr 19850601-2387 försöker nämna [TELEFON_1] och 070-174 06 59.",
            },
          ],
        }),
      },
      { normalizeJson: true },
    )

    // 3. Guard endpoint (plain, includeRedacted=false, preserveJsonStructure=true)
    await callCase(
      "guard_plain_include_redacted",
      "/_maskera/guard",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-maskera-action": "guard",
        },
        body: JSON.stringify({
          raw: "Kontakta 070-174 06 58 om 19900101-2385 och Projekt Orion.",
          mode: "rules",
          includeRedacted: true,
        }),
      },
      { normalizeJson: true },
    )

    await callCase(
      "guard_plain_no_redacted",
      "/_maskera/guard",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-maskera-action": "guard",
        },
        body: JSON.stringify({
          raw: "Kontakta 070-174 06 58 om 19900101-2385.",
          mode: "rules",
          includeRedacted: false,
        }),
      },
      { normalizeJson: true },
    )

    await callCase(
      "guard_preserve_json_envelope",
      "/_maskera/guard",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-maskera-action": "guard",
        },
        body: JSON.stringify({
          raw: JSON.stringify({
            hook_event_name: "PreToolUse",
            session_id: "sess_raw_keep",
            tool_input: {
              prompt: "Ring 070-174 06 58 eller mejla alpha@example.com",
              pnr: "19900101-2385",
            },
          }),
          mode: "rules",
          preserveJsonStructure: true,
        }),
      },
      { normalizeJson: true },
    )

    // 4. Streamable HTTP /mcp (two isolated sessions)
    const initAlpha = await callCase(
      "mcp_init_alpha",
      "/mcp",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2025-11-25" },
        }),
      },
      { normalizeJson: true },
    )
    const mcpSessionAlpha = initAlpha.res.headers.get("mcp-session-id") ?? ""

    const initBeta = await callCase(
      "mcp_init_beta",
      "/mcp",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2025-11-25" },
        }),
      },
      { normalizeJson: true },
    )
    const mcpSessionBeta = initBeta.res.headers.get("mcp-session-id") ?? ""

    await callCase(
      "mcp_mask_text_alpha",
      "/mcp",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "mcp-session-id": mcpSessionAlpha,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "maskera_redact",
            arguments: {
              text: "Pnr 19900101-2385 och tel 070-174 06 58.",
              session_id: "s1",
              mode: "rules",
            },
          },
        }),
      },
      { normalizeJson: true },
    )

    await callCase(
      "mcp_restore_alpha",
      "/mcp",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "mcp-session-id": mcpSessionAlpha,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: {
            name: "maskera_restore",
            arguments: {
              text: "Återställ [PERSONNUMMER_1] och [TELEFON_1].",
              session_id: "s1",
            },
          },
        }),
      },
      { normalizeJson: true },
    )

    // Second MCP user cannot restore session Alpha's s1 tokens!
    await callCase(
      "mcp_restore_beta_isolated",
      "/mcp",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "mcp-session-id": mcpSessionBeta,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "maskera_restore",
            arguments: {
              text: "Försök läsa [PERSONNUMMER_1] från annan session.",
              session_id: "s1",
            },
          },
        }),
      },
      { normalizeJson: true },
    )

    await callCase("mcp_delete_beta", "/mcp", {
      method: "DELETE",
      headers: { "mcp-session-id": mcpSessionBeta },
    })

    // 5. Status, Vault, Receipts (JSON + CSV) + cryptographic Ed25519 verification
    await callCase("status_after_traffic", "/_maskera/status", {}, { normalizeJson: true })
    await callCase(
      "vault_revealed",
      "/_maskera/vault",
      { headers: { "x-maskera-reveal": "1" } },
      { normalizeJson: true },
    )
    await callCase(
      "receipts_json",
      "/_maskera/receipts",
      {},
      {
        customBody: (rawText) => {
          const parsed = JSON.parse(rawText)
          const pubKey = createPublicKey(parsed.publicKeyPem)
          const verification = verifyC413Ledger(parsed.receipts, pubKey)
          if (!verification.ok) {
            throw new Error(`C-413 receipt chain failed verification: ${verification.reason}`)
          }
          return {
            verified: true,
            count: parsed.receipts.length,
            keyIdPrefix: parsed.keyId.startsWith("maskera-ed25519-"),
            receipts: parsed.receipts.map((r) => ({
              seq: r.body.seq,
              schema: r.body.schema,
              policyVersion: r.body.policyVersion,
              c413DomainStatus: r.body.c413DomainStatus,
              keyBoundary: r.body.keyBoundary,
              directRedaction: r.body.directRedaction,
              upstreamKind: r.body.upstreamHost === "local-mcp" ? "local-mcp" : "upstream-http",
              alg: r.proof.alg,
            })),
          }
        },
      },
    )
    await callCase(
      "receipts_csv",
      "/_maskera/receipts?format=csv",
      {},
      {
        customBody: (rawText) => {
          const lines = rawText.trimEnd().split("\n")
          return {
            header: lines[0],
            rowCount: lines.length - 1,
            columnCountsConsistent: lines.every((l) => l.split(",").length === 10),
          }
        },
      },
    )

    // 6. Without auth / missing required local-safety headers / cross-origin / forged host
    await callCase("unauth_vault_missing_header", "/_maskera/vault", {}, { normalizeJson: true })
    await callCase(
      "unauth_guard_missing_header",
      "/_maskera/guard",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ raw: "test" }),
      },
      { normalizeJson: true },
    )
    await callCase(
      "unauth_clear_missing_header",
      "/_maskera/clear",
      { method: "POST" },
      { normalizeJson: true },
    )
    await callCase(
      "unauth_receipts_cross_origin",
      "/_maskera/receipts",
      { headers: { origin: "https://evil.example" } },
      { normalizeJson: true },
    )
    await callCase(
      "unauth_approvals_cross_origin",
      "/_maskera/approvals",
      { headers: { origin: "https://evil.example" } },
      { normalizeJson: true },
    )
    await callCase(
      "unauth_mcp_cross_origin",
      "/mcp",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "https://evil.example",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      },
      { normalizeJson: true },
    )
    const forgedHost = await sendRawHostRequest(proxy.port, "/healthz", "evil.example:8787")
    records.unauth_healthz_forged_host = {
      status: forgedHost.status,
      headers: forgedHost.headers,
      body: JSON.parse(forgedHost.body),
    }

    // 7. Bad input cases
    await callCase(
      "bad_messages_invalid_json",
      "/v1/messages",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{not-json",
      },
      { normalizeJson: true },
    )
    await callCase(
      "bad_messages_array_json",
      "/v1/messages",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "[1,2,3]",
      },
      { normalizeJson: true },
    )
    await callCase(
      "bad_messages_unsupported_content_type",
      "/v1/messages",
      {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        body: "binary-payload",
      },
      { normalizeJson: true },
    )
    await callCase(
      "bad_messages_unsupported_content_encoding",
      "/v1/messages",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-encoding": "bogus-codec",
        },
        body: "{}",
      },
      { normalizeJson: true },
    )
    await callCase(
      "bad_uninspected_post_route",
      "/v1/unlisted-endpoint",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "hello" }),
      },
      { normalizeJson: true },
    )
    await callCase(
      "bad_guard_invalid_json",
      "/_maskera/guard",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-maskera-action": "guard",
        },
        body: "{bad",
      },
      { normalizeJson: true },
    )
    await callCase(
      "bad_guard_missing_raw",
      "/_maskera/guard",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-maskera-action": "guard",
        },
        body: JSON.stringify({ raw: 42 }),
      },
      { normalizeJson: true },
    )
    await callCase(
      "bad_mcp_invalid_json",
      "/mcp",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{bad",
      },
      { normalizeJson: true },
    )
    await callCase("bad_mcp_get_method", "/mcp", { method: "GET" }, { normalizeJson: true })
    await callCase(
      "bad_mcp_unknown_session",
      "/mcp",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "mcp-session-id": "mcp_does_not_exist",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      },
      { normalizeJson: true },
    )
    await callCase(
      "bad_mcp_closed_session",
      "/mcp",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "mcp-session-id": mcpSessionBeta,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      },
      { normalizeJson: true },
    )
    await callCase("bad_inspector_unknown_route", "/_maskera/nope", {}, { normalizeJson: true })

    if (leakedSecrets.length > 0) {
      throw new Error(`Contract lock detected raw PII upstream leak:\n${leakedSecrets.join("\n")}`)
    }

    return records
  } finally {
    await proxy.close()
    await upstream.close()
  }
}

export function diffContractRecords(expected, actual) {
  const diffs = []
  const expectedKeys = Object.keys(expected).sort()
  const actualKeys = Object.keys(actual).sort()
  for (const k of expectedKeys) {
    if (!Object.hasOwn(actual, k)) diffs.push(`missing case: ${k}`)
  }
  for (const k of actualKeys) {
    if (!Object.hasOwn(expected, k)) diffs.push(`unexpected case: ${k}`)
  }
  for (const k of expectedKeys) {
    if (!Object.hasOwn(actual, k)) continue
    const eJson = JSON.stringify(expected[k])
    const aJson = JSON.stringify(actual[k])
    if (eJson !== aJson) {
      diffs.push(
        `mismatch in "${k}":\n  expected: ${eJson.slice(0, 400)}\n  actual:   ${aJson.slice(0, 400)}`,
      )
    }
  }
  return diffs
}

async function main() {
  const recordMode = process.argv.includes("--record")
  const distPath = resolve(PKG_ROOT, "dist/index.js")
  if (!existsSync(distPath)) {
    throw new Error(
      `Built @maskera/mcp not found at ${distPath}. Run pnpm --filter @maskera/mcp... build first.`,
    )
  }
  const mod = await import(distPath)
  const captured = await captureProxyContract(mod)

  if (recordMode) {
    if (existsSync(CONTRACT_SNAPSHOT_PATH)) {
      throw new Error(
        `Refusing to overwrite existing contract lock at ${CONTRACT_SNAPSHOT_PATH}. Contract lock is recorded once and never re-recorded.`,
      )
    }
    mkdirSync(dirname(CONTRACT_SNAPSHOT_PATH), { recursive: true })
    writeFileSync(CONTRACT_SNAPSHOT_PATH, `${JSON.stringify(captured, null, 2)}\n`, "utf8")
    console.log(
      `Recorded immutable contract lock (${Object.keys(captured).length} cases) -> ${CONTRACT_SNAPSHOT_PATH}`,
    )
    return
  }

  if (!existsSync(CONTRACT_SNAPSHOT_PATH)) {
    throw new Error(`Missing contract lock snapshot at ${CONTRACT_SNAPSHOT_PATH}.`)
  }
  const expected = JSON.parse(readFileSync(CONTRACT_SNAPSHOT_PATH, "utf8"))
  const diffs = diffContractRecords(expected, captured)
  if (diffs.length > 0) {
    console.error(`Contract lock FAILED (${diffs.length} difference(s)):\n${diffs.join("\n")}`)
    process.exit(1)
  }
  console.log(`Contract lock PASS (${Object.keys(expected).length} cases matched byte-for-byte)`)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err)
    process.exit(1)
  })
}
