#!/usr/bin/env node
/**
 * Zero-dependency repository secret scanner.
 *
 * Scans git-tracked and non-ignored files for high-confidence credential patterns
 * (private key blocks, live Stripe keys, GitHub/GitLab PATs, AWS access keys,
 * Resend/OpenAI/Anthropic API keys, Slack tokens) so secrets never land in commits
 * or public repos. Test fixtures that generate ephemeral keys at runtime pass cleanly.
 */
import { execFileSync } from "node:child_process"
import { readFileSync, statSync } from "node:fs"
import { resolve } from "node:path"

const SECRET_RULES = [
  { name: "Private key block", re: /-----BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----/ },
  { name: "Stripe live secret key", re: /\bsk_live_[A-Za-z0-9]{16,}\b/ },
  { name: "Stripe restricted live key", re: /\brk_live_[A-Za-z0-9]{16,}\b/ },
  { name: "Stripe webhook secret", re: /\bwhsec_[A-Za-z0-9]{24,}\b/ },
  { name: "GitHub PAT", re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}\b/ },
  { name: "GitHub fine-grained PAT", re: /\bgithub_pat_[A-Za-z0-9_]{40,}\b/ },
  { name: "AWS access key ID", re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { name: "Anthropic API key", re: /\bsk-ant-api[0-9]{2}-[A-Za-z0-9_-]{30,}\b/ },
  { name: "OpenAI API key", re: /\bsk-proj-[A-Za-z0-9_-]{30,}\b/ },
  { name: "Resend API key", re: /\bre_[A-Za-z0-9]{24,}\b/ },
  { name: "Slack token", re: /\bxox[baprs]-[A-Za-z0-9-]{20,}\b/ },
  { name: "Hugging Face token", re: /\bhf_[A-Za-z0-9]{24,}\b/ },
]

const SKIP_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".gif",
  ".ico",
  ".pdf",
  ".onnx",
  ".wasm",
  ".woff",
  ".woff2",
  ".zip",
  ".tgz",
  ".gz",
  ".bin",
  ".mp4",
  ".mov",
])

// Single combined pre-check skips line splitting and per-rule scanning on clean files.
const ANY_SECRET_RE = new RegExp(SECRET_RULES.map((r) => r.re.source).join("|"))

// Intentional dummy/test placeholder allowlist (never real credentials)
const DUMMY_VALUE_RE = /(?:test|dummy|example|placeholder|fake|mock|0{10,}|x{10,}|1234567890)/i

export function scanTextForSecrets(text, filePath = "<memory>") {
  if (!ANY_SECRET_RE.test(text)) return []
  const findings = []
  const lines = text.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? ""
    if (!ANY_SECRET_RE.test(line)) continue
    for (const rule of SECRET_RULES) {
      const m = line.match(rule.re)
      if (!m) continue
      const matched = m[0]
      // Skip obvious synthetic test placeholders unless it is a live Stripe key or real private key
      if (
        rule.name !== "Stripe live secret key" &&
        rule.name !== "Stripe restricted live key" &&
        DUMMY_VALUE_RE.test(matched)
      ) {
        continue
      }
      // Allow PEM header references inside documentation/code comments or regex literals
      if (
        rule.name === "Private key block" &&
        (line.includes("PRIVATE KEY-----/") ||
          (line.includes("BEGIN PRIVATE KEY") && !text.includes("END PRIVATE KEY")))
      ) {
        continue
      }
      findings.push({
        file: filePath,
        line: i + 1,
        rule: rule.name,
      })
    }
  }
  return findings
}

export function scanRepository(repoDir) {
  const files = execFileSync(
    "git",
    ["ls-files", "--cached", "--others", "--exclude-standard", "-z"],
    { cwd: repoDir, encoding: "utf8" },
  )
    .split("\0")
    .filter(Boolean)

  const findings = []
  let scannedFiles = 0

  for (const rel of files) {
    if (rel === "scripts/qa/check-secrets.mjs") continue
    const dot = rel.lastIndexOf(".")
    if (dot !== -1 && SKIP_EXTENSIONS.has(rel.slice(dot).toLowerCase())) continue
    const abs = resolve(repoDir, rel)
    let st
    try {
      st = statSync(abs)
    } catch {
      continue
    }
    if (!st.isFile() || st.size > 2 * 1024 * 1024) continue
    const buf = readFileSync(abs)
    if (buf.includes(0)) continue
    scannedFiles += 1
    findings.push(...scanTextForSecrets(buf.toString("utf8"), rel))
  }

  return { repoDir, scannedFiles, findings }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const dirs = process.argv.slice(2).length > 0 ? process.argv.slice(2) : [process.cwd()]
  let totalFiles = 0
  let totalFindings = 0
  for (const dir of dirs) {
    const abs = resolve(dir)
    const res = scanRepository(abs)
    totalFiles += res.scannedFiles
    totalFindings += res.findings.length
    for (const f of res.findings) {
      console.error(`SECRET LEAK [${f.rule}]: ${abs}/${f.file}:${f.line}`)
    }
  }
  if (totalFindings > 0) {
    console.error(`\nsecret scan: FAIL (${totalFindings} finding(s) across ${totalFiles} files)`)
    process.exit(1)
  }
  console.log(`secret scan: PASS (0 findings across ${totalFiles} files)`)
}
