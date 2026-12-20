#!/usr/bin/env node
/**
 * Create and verify Maskera outreach Gmail drafts strictly enforcing every
 * rule in maskera/AGENTS.md and the maskera-outreach skill:
 * - From: hej@maskera.dev (with display name)
 * - Reply-To: hej@maskera.dev
 * - Empty Bcc
 * - Language-matched links and exact Swedish/English signature
 * - Zero em dashes, zero Gateway mentions, zero google.com/url link rewrites
 * - Never sends: creates drafts only and reads every stored draft back from
 *   Gmail to verify headers, links, and signature.
 *
 * Uses Joel's existing Gmail OAuth token (~/.config/resilia-gmail-intake/token.json)
 * and client credentials (~/Documents/GitHub/ruben-prep-portal/.env.local).
 *
 * Usage:
 *   node scripts/maskera-gmail-draft.mjs --batch <drafts.json>
 */
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

export const SENDER_EMAIL = "hej@maskera.dev"

export const SWEDISH_SIGNATURE = [
  "Vänliga hälsningar,",
  "",
  "Joel Hägvall",
  "Grundare & utvecklare, Maskera",
  "https://maskera.dev",
].join("\n")

export const ENGLISH_SIGNATURE = [
  "Best regards,",
  "",
  "Joel Hägvall",
  "Founder & developer, Maskera",
  "https://maskera.dev/en",
].join("\n")

export function validateMaskeraDraft({ to, subject, body, language = "sv", bcc = "" }) {
  const errors = []
  if (!to || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to.trim())) {
    errors.push(`invalid recipient email: ${to}`)
  }
  if (bcc && bcc.trim() !== "") {
    errors.push("Bcc must be empty")
  }
  if (!subject?.trim()) {
    errors.push("subject is required")
  }
  if ((subject ?? "").includes("\u2014") || (body ?? "").includes("\u2014")) {
    errors.push("em dashes are forbidden")
  }
  if (/gateway/i.test(`${subject} ${body}`)) {
    errors.push("dormant Gateway must not be mentioned")
  }
  if (/joelhagvall\.com\/projects/i.test(`${subject} ${body}`)) {
    errors.push(
      "personal portfolio link joelhagvall.com/projects belongs in job outreach, not Maskera customer outreach",
    )
  }
  const normalizedBody = (body ?? "").replace(/\r\n/g, "\n").trimEnd()
  if (language === "sv") {
    if (!normalizedBody.endsWith(SWEDISH_SIGNATURE)) {
      errors.push("Swedish draft must end with exact Swedish Maskera signature")
    }
    if (normalizedBody.includes("https://maskera.dev/en")) {
      errors.push("Swedish draft must not link to /en")
    }
  } else {
    if (!normalizedBody.endsWith(ENGLISH_SIGNATURE)) {
      errors.push("English draft must end with exact English Maskera signature")
    }
    if (/https:\/\/maskera\.dev(?![/\w]*\/en\b|\/en\b)/.test(normalizedBody)) {
      errors.push("English draft must use https://maskera.dev/en links")
    }
  }
  return errors
}

function encodeHeaderWord(value) {
  return /^[\x20-\x7e]*$/.test(value)
    ? value
    : `=?UTF-8?B?${Buffer.from(value, "utf8").toString("base64")}?=`
}

function wrapBase64(text) {
  return Buffer.from(text, "utf8")
    .toString("base64")
    .replace(/.{1,76}/g, "$&\r\n")
    .trimEnd()
}

const URL_LINKIFY_RE = /(https?:\/\/[^\s<>()]+)/g

function escapeHtml(text) {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;")
}

function linkifyLine(line) {
  const parts = line.split(URL_LINKIFY_RE)
  let out = ""
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i]
    if (i % 2 === 1) {
      const url = part.replace(/[.,;:!?]+$/, "")
      const trail = part.slice(url.length)
      const escUrl = escapeHtml(url)
      out += `<a href="${escUrl}">${escUrl}</a>${escapeHtml(trail)}`
    } else {
      out += escapeHtml(part)
    }
  }
  return out
}

/**
 * Render plain text as Gmail-native unstyled <div dir="ltr"> HTML so Gmail
 * never falls back to text/plain-only mode and hard-wraps lines at ~70 chars.
 */
export function textToCleanHtml(cleanBody) {
  const lines = cleanBody.replace(/\r\n/g, "\n").trimEnd().split("\n")
  const divs = lines.map((line) =>
    line.trim() === "" ? "<div><br></div>" : `<div>${linkifyLine(line)}</div>`,
  )
  return `<div dir="ltr">${divs.join("")}</div>\n`
}

export function buildMaskeraMime({
  to,
  subject,
  body,
  language = "sv",
  inReplyTo = "",
  references = "",
}) {
  const errors = validateMaskeraDraft({ to, subject, body, language, bcc: "" })
  if (errors.length > 0) {
    throw new Error(`maskera-outreach validation failed: ${errors.join("; ")}`)
  }
  const cleanBody = `${body.replace(/\r\n/g, "\n").trimEnd()}\n`
  const htmlBody = textToCleanHtml(cleanBody)
  const boundary = `=_Maskera_${createHash("sha256").update(cleanBody, "utf8").digest("hex").slice(0, 24)}`
  const lines = [
    `From: ${encodeHeaderWord("Joel Hägvall")} <${SENDER_EMAIL}>`,
    `Reply-To: ${SENDER_EMAIL}`,
    `To: ${to.trim()}`,
    `Subject: ${encodeHeaderWord(subject.trim())}`,
  ]
  if (inReplyTo.trim()) {
    lines.push(`In-Reply-To: ${inReplyTo.trim()}`)
  }
  const refs = (references || inReplyTo).trim()
  if (refs) {
    lines.push(`References: ${refs}`)
  }
  lines.push(
    "MIME-Version: 1.0",
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    "",
    `--${boundary}`,
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    wrapBase64(cleanBody),
    `--${boundary}`,
    "Content-Type: text/html; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    wrapBase64(htmlBody),
    `--${boundary}--`,
    "",
  )
  return lines.join("\r\n")
}

function decodePartData(data) {
  return Buffer.from(data ?? "", "base64url")
    .toString("utf8")
    .replace(/\r\n/g, "\n")
    .trimEnd()
}

function extractMimeParts(payload) {
  const result = { plain: "", html: "" }
  function visit(part) {
    if (!part) return
    const mime = (part.mimeType ?? "").toLowerCase()
    if (part.body?.data) {
      if (mime === "text/plain" && !result.plain) {
        result.plain = decodePartData(part.body.data)
      } else if (mime === "text/html" && !result.html) {
        result.html = decodePartData(part.body.data)
      } else if (!mime && !result.plain) {
        result.plain = decodePartData(part.body.data)
      }
    }
    for (const child of part.parts ?? []) {
      visit(child)
    }
  }
  visit(payload)
  return result
}

export function verifyStoredDraft(stored, expected) {
  const headers = Object.fromEntries(
    (stored?.message?.payload?.headers ?? []).map((h) => [h.name.toLowerCase(), h.value]),
  )
  const errors = []
  if (!(headers.from ?? "").toLowerCase().includes(SENDER_EMAIL)) {
    errors.push(`From mismatch: ${headers.from}`)
  }
  if (!(headers["reply-to"] ?? "").toLowerCase().includes(SENDER_EMAIL)) {
    errors.push(`Reply-To mismatch: ${headers["reply-to"]}`)
  }
  if ((headers.bcc ?? "").trim() !== "") {
    errors.push(`Bcc is non-empty: ${headers.bcc}`)
  }
  if (!(headers.to ?? "").toLowerCase().includes(expected.to.trim().toLowerCase())) {
    errors.push(`To mismatch: ${headers.to}`)
  }
  if ((headers.subject ?? "").trim() !== expected.subject.trim()) {
    errors.push(`Subject mismatch: ${headers.subject}`)
  }
  if (expected.threadId && stored?.message?.threadId !== expected.threadId) {
    errors.push(`threadId mismatch: ${stored?.message?.threadId}`)
  }
  const { plain, html } = extractMimeParts(stored?.message?.payload)
  if (!plain) {
    errors.push("stored draft missing text/plain part")
  }
  if (!html) {
    errors.push(
      "stored draft missing text/html part (text/plain-only causes Gmail ~70-char hard wraps)",
    )
  }
  if (plain.includes("google.com/url") || html.includes("google.com/url")) {
    errors.push("stored draft contains google.com/url redirect")
  }
  if (html && !html.includes('<div dir="ltr">')) {
    errors.push('stored draft HTML missing Gmail-native <div dir="ltr"> wrapper')
  }
  if (expected.body && plain !== expected.body.replace(/\r\n/g, "\n").trimEnd()) {
    errors.push("stored draft text/plain body mismatch")
  }
  const expectedSig = expected.language === "sv" ? SWEDISH_SIGNATURE : ENGLISH_SIGNATURE
  if (!plain.endsWith(expectedSig)) {
    errors.push("stored draft body missing exact signature")
  }
  const expectedUrl = expected.language === "sv" ? "https://maskera.dev" : "https://maskera.dev/en"
  if (html && !html.includes(`href="${expectedUrl}"`)) {
    errors.push(`stored draft HTML missing signature link ${expectedUrl}`)
  }
  return errors
}

const GMAIL_CTL_OAUTH_PATH = path.join(os.homedir(), ".config/gmail-ctl/oauth.json")
const GMAIL_CTL_TOKEN_CACHE = path.join(os.homedir(), ".cache/gmail-ctl/token-cache.json")

function loadOAuthCredentials() {
  if (existsSync(GMAIL_CTL_OAUTH_PATH)) {
    const data = JSON.parse(readFileSync(GMAIL_CTL_OAUTH_PATH, "utf8"))
    if (data.client_id && data.client_secret && data.refresh_token) {
      return {
        clientId: data.client_id,
        clientSecret: data.client_secret,
        refreshToken: data.refresh_token,
      }
    }
  }
  const envPath = path.join(os.homedir(), "Documents/GitHub/ruben-prep-portal/.env.local")
  const envText = readFileSync(envPath, "utf8")
  const env = Object.fromEntries(
    envText
      .split("\n")
      .filter((line) => line.includes("=") && !line.trim().startsWith("#"))
      .map((line) => {
        const idx = line.indexOf("=")
        return [
          line.slice(0, idx).trim(),
          line
            .slice(idx + 1)
            .trim()
            .replace(/^["']|["']$/g, ""),
        ]
      }),
  )
  const tokenPath = path.join(os.homedir(), ".config/resilia-gmail-intake/token.json")
  const tok = JSON.parse(readFileSync(tokenPath, "utf8"))
  return {
    clientId: env.GMAIL_INTAKE_CLIENT_ID,
    clientSecret: env.GMAIL_INTAKE_CLIENT_SECRET,
    refreshToken: tok.refresh_token,
  }
}

async function getAccessToken(forceRefresh = false) {
  const creds = loadOAuthCredentials()
  const fp = createHash("sha256")
    .update(`${creds.clientId}|${creds.refreshToken}`, "utf8")
    .digest("hex")
    .slice(0, 16)
  if (!forceRefresh && existsSync(GMAIL_CTL_TOKEN_CACHE)) {
    try {
      const cache = JSON.parse(readFileSync(GMAIL_CTL_TOKEN_CACHE, "utf8"))
      const entry = cache?.[fp]
      if (entry?.access_token && Date.now() / 1000 < Number(entry.expires_at ?? 0) - 120) {
        return entry.access_token
      }
    } catch {
      // Ignore corrupt cache and refresh cleanly.
    }
  }
  const resp = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: creds.clientId,
      client_secret: creds.clientSecret,
      refresh_token: creds.refreshToken,
      grant_type: "refresh_token",
    }),
  })
  const data = await resp.json()
  if (!resp.ok || !data.access_token) {
    throw new Error(`Gmail OAuth token refresh failed (${resp.status}): ${data.error ?? "unknown"}`)
  }
  try {
    mkdirSync(path.dirname(GMAIL_CTL_TOKEN_CACHE), { recursive: true, mode: 0o700 })
    const existing = existsSync(GMAIL_CTL_TOKEN_CACHE)
      ? JSON.parse(readFileSync(GMAIL_CTL_TOKEN_CACHE, "utf8"))
      : {}
    existing[fp] = {
      access_token: data.access_token,
      expires_at: Date.now() / 1000 + Number(data.expires_in ?? 3600),
    }
    writeFileSync(GMAIL_CTL_TOKEN_CACHE, JSON.stringify(existing, null, 2), { mode: 0o600 })
  } catch {
    // Cache write is best-effort.
  }
  return data.access_token
}

async function mapConcurrent(items, limit, fn) {
  const out = new Array(items.length)
  let cursor = 0
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (cursor < items.length) {
        const idx = cursor++
        out[idx] = await fn(items[idx])
      }
    }),
  )
  return out
}

async function upsertAndVerifyDraft(accessToken, spec) {
  const mime = buildMaskeraMime(spec)
  const raw = Buffer.from(mime, "utf8").toString("base64url")
  const isUpdate = Boolean(spec.draftId)
  const url = isUpdate
    ? `https://gmail.googleapis.com/gmail/v1/users/me/drafts/${encodeURIComponent(spec.draftId)}`
    : "https://gmail.googleapis.com/gmail/v1/users/me/drafts"
  const message = spec.threadId ? { raw, threadId: spec.threadId } : { raw }
  const createResp = await fetch(url, {
    method: isUpdate ? "PUT" : "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(isUpdate ? { id: spec.draftId, message } : { message }),
  })
  const created = await createResp.json()
  if (!createResp.ok || !created.id) {
    throw new Error(
      `draft ${isUpdate ? "update" : "create"} failed (${createResp.status}): ${JSON.stringify(created)}`,
    )
  }
  const getResp = await fetch(
    `https://gmail.googleapis.com/gmail/v1/users/me/drafts/${encodeURIComponent(created.id)}?format=full`,
    { headers: { Authorization: `Bearer ${accessToken}` } },
  )
  const stored = await getResp.json()
  if (!getResp.ok) {
    throw new Error(`draft readback failed (${getResp.status}): ${JSON.stringify(stored)}`)
  }
  const problems = verifyStoredDraft(stored, { language: "sv", ...spec })
  if (problems.length > 0) {
    throw new Error(`draft ${created.id} failed readback verification: ${problems.join("; ")}`)
  }
  return {
    id: created.id,
    action: isUpdate ? "UPDATED" : "CREATED",
    to: spec.to,
    subject: spec.subject,
    verified: true,
  }
}

async function sendAndVerifyDraft(accessToken, draftId, expected) {
  const getResp = await fetch(
    `https://gmail.googleapis.com/gmail/v1/users/me/drafts/${encodeURIComponent(draftId)}?format=full`,
    { headers: { Authorization: `Bearer ${accessToken}` } },
  )
  const stored = await getResp.json()
  if (!getResp.ok) {
    throw new Error(`draft pre-send readback failed (${getResp.status}): ${JSON.stringify(stored)}`)
  }
  const problems = verifyStoredDraft(stored, { language: "sv", ...expected })
  if (problems.length > 0) {
    throw new Error(`refusing to send draft ${draftId}: ${problems.join("; ")}`)
  }
  const sendResp = await fetch("https://gmail.googleapis.com/gmail/v1/users/me/drafts/send", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ id: draftId }),
  })
  const sent = await sendResp.json()
  if (!sendResp.ok || !sent.id) {
    throw new Error(`draft send failed (${sendResp.status}): ${JSON.stringify(sent)}`)
  }
  const sentResp = await fetch(
    `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(sent.id)}?format=full`,
    { headers: { Authorization: `Bearer ${accessToken}` } },
  )
  const verifiedMsg = await sentResp.json()
  if (!sentResp.ok || !(verifiedMsg.labelIds ?? []).includes("SENT")) {
    throw new Error(`sent verification failed for message ${sent.id}`)
  }
  const postProblems = verifyStoredDraft({ message: verifiedMsg }, { language: "sv", ...expected })
  if (postProblems.length > 0) {
    throw new Error(`sent message ${sent.id} failed post-send check: ${postProblems.join("; ")}`)
  }
  return { messageId: sent.id, to: expected.to, subject: expected.subject, sent: true }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const sendIdx = process.argv.indexOf("--send-batch")
  const batchIdx = process.argv.indexOf("--batch")
  if (sendIdx >= 0 && process.argv[sendIdx + 1]) {
    const specs = JSON.parse(readFileSync(process.argv[sendIdx + 1], "utf8"))
    const token = await getAccessToken()
    const results = []
    for (const spec of specs) {
      if (!spec.draftId) throw new Error(`--send-batch requires draftId for ${spec.to}`)
      const res = await sendAndVerifyDraft(token, spec.draftId, spec)
      results.push(res)
      console.log(`SENT & VERIFIED msg ${res.messageId} -> ${res.to} | ${res.subject}`)
    }
    console.log(`Sent and verified ${results.length} Maskera email(s) in Gmail Sent.`)
    process.exit(0)
  }
  if (batchIdx < 0 || !process.argv[batchIdx + 1]) {
    console.error(
      "Usage: node scripts/maskera-gmail-draft.mjs --batch <drafts.json> | --send-batch <drafts.json>",
    )
    process.exit(1)
  }
  const batchInput = process.argv[batchIdx + 1]
  const rawJson = batchInput === "-" ? readFileSync(0, "utf8") : readFileSync(batchInput, "utf8")
  const specs = JSON.parse(rawJson)
  const token = await getAccessToken()
  const results = await mapConcurrent(specs, 4, async (spec) => {
    const res = await upsertAndVerifyDraft(token, spec)
    console.log(`${res.action} & VERIFIED draft ${res.id} -> ${res.to} | ${res.subject}`)
    return res
  })
  console.log(`Processed and verified ${results.length} Maskera Gmail draft(s).`)
}
