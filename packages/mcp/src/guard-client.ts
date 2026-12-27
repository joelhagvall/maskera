import type { RedactionProfile } from "maskera"
import type { MaskMode } from "./engine"
import type { GuardResult } from "./guard"
import {
  generateProxyNonce,
  PROXY_NONCE_HEADER,
  PROXY_PROOF_HEADER,
  PROXY_VERSION_HEADER,
  readProxySecret,
  verifyProxyProof,
} from "./proxy-proof"

export interface LoopbackTarget {
  origin: string
  port: number
}

/**
 * Accepts only explicit `http://` loopback origins (127.0.0.1, localhost, [::1])
 * so guard checks and health probes never leak to non-loopback hosts.
 */
export function parseLoopbackOrigin(rawUrl: string): LoopbackTarget | null {
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol !== "http:") return null
    const host = parsed.hostname.toLowerCase()
    if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1" && host !== "[::1]") {
      return null
    }
    const port = parsed.port ? Number(parsed.port) : 80
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null
    return { origin: parsed.origin, port }
  } catch {
    return null
  }
}

export type ProxyProbeResult =
  | {
      ok: true
      origin: string
      port: number
      version: string | null
      authenticated: boolean
      payload: Record<string, unknown>
    }
  | {
      ok: false
      reason: string
      status?: number
    }

/**
 * Probes `GET /_maskera/status` with `redirect: "error"` and a fresh HMAC
 * challenge nonce. Foreign services returning HTTP 200 HTML/JSON, redirects, or
 * invalid HMAC proofs when a local per-port secret exists are rejected cleanly.
 */
export async function probeVerifiedMaskeraProxy(
  proxyUrl: string,
  options: {
    timeoutMs?: number
    proxySecret?: string
    proxySecretDir?: string
    requireAuth?: boolean
  } = {},
): Promise<ProxyProbeResult> {
  const target = parseLoopbackOrigin(proxyUrl)
  if (!target) {
    return { ok: false, reason: "Non-loopback or invalid proxy URL" }
  }

  const requireAuth = options.requireAuth ?? true
  const secret = options.proxySecret ?? (await readProxySecret(target.port, options.proxySecretDir))
  if (requireAuth && !secret) {
    return { ok: false, reason: "No local Maskera proxy secret found for port" }
  }

  const nonce = generateProxyNonce()
  let res: Response
  try {
    res = await fetch(`${target.origin}/_maskera/status`, {
      method: "GET",
      redirect: "error",
      headers: {
        [PROXY_NONCE_HEADER]: nonce,
        accept: "application/json",
      },
      signal: AbortSignal.timeout(options.timeoutMs ?? 800),
    })
  } catch (err) {
    return {
      ok: false,
      reason: err instanceof Error ? err.message : String(err),
    }
  }

  if (!res.ok) {
    return {
      ok: false,
      reason: `HTTP ${res.status}`,
      status: res.status,
    }
  }

  let parsed: unknown
  try {
    parsed = await res.json()
  } catch {
    return { ok: false, reason: "Non-JSON response from /_maskera/status" }
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, reason: "Unexpected JSON shape from /_maskera/status" }
  }
  const payload = parsed as Record<string, unknown>
  if (payload.status !== "ok" || typeof payload.mcp_url !== "string") {
    return { ok: false, reason: "Response does not match Maskera proxy status schema" }
  }

  const version =
    typeof payload.version === "string" ? payload.version : res.headers.get(PROXY_VERSION_HEADER)

  const proofHeader = res.headers.get(PROXY_PROOF_HEADER)
  const authenticated = Boolean(
    secret && verifyProxyProof(secret, nonce, "/_maskera/status", proofHeader),
  )

  if (secret && !authenticated) {
    return { ok: false, reason: "Maskera proxy HMAC proof verification failed" }
  }
  if (requireAuth && (!authenticated || !version)) {
    return { ok: false, reason: "Maskera proxy HMAC proof and version required" }
  }

  return {
    ok: true,
    origin: target.origin,
    port: target.port,
    version,
    authenticated,
    payload,
  }
}

/**
 * Zero-dependency client for `POST /_maskera/guard` on an authenticated local
 * loopback Maskera proxy.
 *
 * Verifies the proxy via HMAC challenge-response on `/_maskera/status` with
 * `redirect: "error"` BEFORE transmitting raw prompt text, so a foreign service
 * listening on the same port or issuing a 307 redirect never receives user PII.
 * Returns `null` when no verified local proxy is available so callers can fall
 * back to in-process redaction.
 */
export async function runGuardViaWarmProxy(
  rawInput: string,
  options: {
    proxyUrl?: string
    proxySecret?: string
    proxySecretDir?: string
    mode?: MaskMode
    profile?: RedactionProfile
    customTerms?: readonly string[]
    preserveJsonStructure?: boolean
    includeRedacted?: boolean
    timeoutMs?: number
  } = {},
): Promise<GuardResult | null> {
  const proxyUrl = options.proxyUrl ?? "http://127.0.0.1:8787"
  const target = parseLoopbackOrigin(proxyUrl)
  if (!target) return null

  const secret = options.proxySecret ?? (await readProxySecret(target.port, options.proxySecretDir))
  if (!secret) {
    // No local secret file for this port: do not transmit raw input over HTTP.
    return null
  }

  const timeoutMs = options.timeoutMs ?? 4_000
  const probe = await probeVerifiedMaskeraProxy(target.origin, {
    timeoutMs: Math.min(timeoutMs, 1_000),
    proxySecret: secret,
    requireAuth: true,
  })
  if (!probe.ok || !probe.authenticated) {
    return null
  }

  const nonce = generateProxyNonce()
  let res: Response
  try {
    res = await fetch(`${target.origin}/_maskera/guard`, {
      method: "POST",
      redirect: "error",
      headers: {
        "content-type": "application/json",
        "x-maskera-action": "guard",
        [PROXY_NONCE_HEADER]: nonce,
      },
      body: JSON.stringify({
        raw: rawInput,
        mode: options.mode,
        profile: options.profile,
        customTerms: options.customTerms,
        preserveJsonStructure: options.preserveJsonStructure,
        includeRedacted: options.includeRedacted,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch {
    return null
  }

  const proofValid = verifyProxyProof(
    secret,
    nonce,
    "/_maskera/guard",
    res.headers.get(PROXY_PROOF_HEADER),
  )

  if (!res.ok) {
    // Only propagate explicit fail-closed errors from an authenticated Maskera proxy.
    if (proofValid && res.status >= 500) {
      let message = `Warm proxy guard returned HTTP ${res.status}`
      try {
        const errBody = (await res.json()) as { error?: { message?: string } | string }
        if (typeof errBody.error === "string") message = errBody.error
        else if (errBody.error?.message) message = errBody.error.message
      } catch {
        // Keep status message
      }
      throw new Error(message)
    }
    return null
  }

  if (!proofValid) {
    return null
  }

  let data: Partial<GuardResult>
  try {
    data = (await res.json()) as Partial<GuardResult>
  } catch {
    return null
  }

  if (
    typeof data.blocked !== "boolean" ||
    typeof data.totalRedactions !== "number" ||
    !data.counts ||
    typeof data.counts !== "object" ||
    Array.isArray(data.counts)
  ) {
    return null
  }

  return {
    blocked: data.blocked,
    totalRedactions: data.totalRedactions,
    counts: data.counts,
    redacted: typeof data.redacted === "string" ? data.redacted : "",
    modeUsed: data.modeUsed === "rules" ? "rules" : "hybrid",
  }
}
