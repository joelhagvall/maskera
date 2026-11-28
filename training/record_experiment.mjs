#!/usr/bin/env node
/**
 * Automatic durable experiment logger & EXPERIMENT_STATE.md synchronizer.
 *
 * Called automatically by training/colab_watch.sh and bench/independent/run_candidate.sh
 * so every training sweep and benchmark evaluation updates:
 *   - training/experiments/history.jsonl (append/upsert machine-readable ledger)
 *   - training/EXPERIMENT_STATE.md (auto-synced scoreboard & active runs block)
 *
 * Usage:
 *   node training/record_experiment.mjs --event sweep-start --prefix v23c [--preset training/presets/v23c.env] [--session maskera-fast]
 *   node training/record_experiment.mjs --event sweep-done --prefix v23c --report training/.tmp/v23c-sweep-report.json
 *   node training/record_experiment.mjs --event eval-done --tag v23a-s777 --model training/student-v23a-s777-onnx --score tmp/indep/score-v23a-s777.json [--sealed tmp/indep/sealed_score.json]
 *   node training/record_experiment.mjs --sync
 *   node training/record_experiment.mjs --status
 */
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const DEFAULT_REPO = resolve(SCRIPT_DIR, "..")
const START_MARKER = "<!-- AUTO-LEDGER:START -->"
const END_MARKER = "<!-- AUTO-LEDGER:END -->"

function nowTimestamp() {
  const d = new Date()
  const pad = (n) => String(n).padStart(2, "0")
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())} local`
}

function todayDate() {
  const d = new Date()
  const pad = (n) => String(n).padStart(2, "0")
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

export function parseEnvPreset(filePath) {
  if (!filePath || !existsSync(filePath)) return {}
  const out = {}
  for (const rawLine of readFileSync(filePath, "utf8").split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith("#")) continue
    const eq = line.indexOf("=")
    if (eq === -1) continue
    const key = line.slice(0, eq).trim()
    let val = line.slice(eq + 1).trim()
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1)
    }
    out[key] = val
  }
  return out
}

export function readLedger(ledgerPath) {
  if (!existsSync(ledgerPath)) return []
  return readFileSync(ledgerPath, "utf8")
    .split(/\r?\n/)
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l))
}

export function writeLedger(ledgerPath, rows) {
  mkdirSync(dirname(ledgerPath), { recursive: true })
  const text = `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`
  writeFileSync(ledgerPath, text, "utf8")
}

export function upsertEntry(rows, id, patch) {
  const idx = rows.findIndex((r) => r.id === id)
  if (idx === -1) {
    rows.push({ id, ...patch })
    return rows[rows.length - 1]
  }
  const prev = rows[idx]
  const merged = {
    ...prev,
    ...patch,
    arch: patch.arch ? { ...(prev.arch ?? {}), ...patch.arch } : prev.arch,
    hyperparams: patch.hyperparams
      ? { ...(prev.hyperparams ?? {}), ...patch.hyperparams }
      : prev.hyperparams,
    primary: patch.primary ? { ...(prev.primary ?? {}), ...patch.primary } : prev.primary,
    sealed: patch.sealed ? { ...(prev.sealed ?? {}), ...patch.sealed } : prev.sealed,
  }
  rows[idx] = merged
  return merged
}

export function extractPrimaryMetrics(scorePath) {
  const d = JSON.parse(readFileSync(scorePath, "utf8"))
  const sm = d.summary?.maskera ?? {}
  const r = d.results ?? {}
  const s3c = r["suc3-test-cased"]?.maskera?.byType ?? {}
  const s3l = r["suc3-test-lower"]?.maskera?.byType ?? {}
  return {
    names: sm.names?.maskedPct ?? null,
    namesLowercase: sm.namesLowercase?.maskedPct ?? null,
    places: sm.places?.maskedPct ?? null,
    addresses: sm.addresses?.maskedPct ?? null,
    overMasking: sm.overMasking?.pct ?? null,
    suc3cPer: s3c.PER?.maskedRecallPct ?? null,
    suc3cLoc: s3c.LOC?.maskedRecallPct ?? null,
    suc3cOrg: s3c.ORG?.maskedRecallPct ?? null,
    suc3lPer: s3l.PER?.maskedRecallPct ?? null,
  }
}

export function extractSealedMetrics(sealedPath, tag) {
  if (!sealedPath || !existsSync(sealedPath)) return null
  const d = JSON.parse(readFileSync(sealedPath, "utf8"))
  const entry = d.summary?.[`maskera-${tag}`] ?? d.summary?.[tag]
  if (!entry) return null
  return {
    perCased: entry.perCased?.pct ?? null,
    perLower: entry.perLower?.pct ?? null,
    locCased: entry.locCased?.pct ?? null,
    orgCased: entry.orgCased?.pct ?? null,
    overMaskProse: entry.overMaskProse?.pct ?? null,
    overMaskMedical1177: entry.overMaskMedical1177?.pct ?? null,
  }
}

export function extractBlindMetrics(blindPath, tag) {
  if (!blindPath || !existsSync(blindPath)) return null
  const d = JSON.parse(readFileSync(blindPath, "utf8"))
  const sysKey = `maskera-${tag}`
  const pickSys = (corpus) => d[corpus]?.[sysKey] ?? d[corpus]?.[tag] ?? null
  const sc = pickSys("swenerc-cased")
  const sl = pickSys("swenerc-lower")
  const lt = pickSys("lakartidningen-2k")
  if (!sc && !sl && !lt) return null
  return {
    ...(sc
      ? {
          swenercCased: {
            PER: sc.PER?.pct ?? null,
            LOC: sc.LOC?.pct ?? null,
            ORG: sc.ORG?.pct ?? null,
            cleanHit: sc.cleanHit?.pct ?? null,
          },
        }
      : {}),
    ...(sl
      ? {
          swenercLower: {
            PER: sl.PER?.pct ?? null,
            LOC: sl.LOC?.pct ?? null,
            ORG: sl.ORG?.pct ?? null,
            cleanHit: sl.cleanHit?.pct ?? null,
          },
        }
      : {}),
    ...(lt ? { lakartidningen2k: { cleanHit: lt.cleanHit?.pct ?? null } } : {}),
  }
}

function fmt(val) {
  return typeof val === "number" ? val.toFixed(1) : "-"
}

function formatPrimaryCell(p) {
  if (!p) return "-"
  return `${fmt(p.names)} / ${fmt(p.namesLowercase)} / ${fmt(p.places)} / ${fmt(p.addresses)} / ${fmt(p.overMasking)}`
}

function formatSuc3Cell(p) {
  if (!p || p.suc3cPer == null) return "-"
  return `${fmt(p.suc3cPer)} / ${fmt(p.suc3cLoc)} / ${fmt(p.suc3cOrg)}`
}

function formatSealedCell(s) {
  if (!s) return "-"
  return `${fmt(s.perCased)} / ${fmt(s.perLower)} / ${fmt(s.locCased)} / ${fmt(s.orgCased)} / ${fmt(s.overMaskProse)} / ${fmt(s.overMaskMedical1177)}`
}

export function renderAutoLedgerBlock(rows) {
  const active = rows.filter((r) => ["training", "evaluating"].includes(r.status))
  const queued = rows.filter((r) => r.status === "queued")
  const lines = [START_MARKER]
  lines.push(
    `_Auto-synced by \`training/record_experiment.mjs\` at ${nowTimestamp()} from \`training/experiments/history.jsonl\` (${rows.length} entries)._`,
  )
  lines.push("")

  if (active.length || queued.length) {
    lines.push("### Live Auto-Tracked Queue & Active Runs")
    lines.push("| Run | Status | Preset / Checkpoint | Gate | Notes |")
    lines.push("|---|---|---|---|---|")
    for (const r of [...active, ...queued]) {
      lines.push(
        `| \`${r.id}\` | **${r.status}** | \`${r.preset ?? r.checkpoint ?? "-"}\` | ${r.releaseGate ?? "-"} | ${r.notes ?? ""} |`,
      )
    }
    lines.push("")
  }

  lines.push("### Full Auto-Synced Scoreboard")
  lines.push(
    "| Run | Status | Gate | q4 MB | Primary: N / Lc / Pl / Ad / OM | SUC3c: PER / LOC / ORG | Sealed: PER / Lc / LOC / ORG / FP / MedFP | Verdict |",
  )
  lines.push("|---|---|---|---:|---|---|---|---|")
  for (const r of rows) {
    const idLabel = r.verdict === "champion" ? `**\`${r.id}\`**` : `\`${r.id}\``
    const mb = typeof r.arch?.q4Mb === "number" ? r.arch.q4Mb.toFixed(2) : "-"
    lines.push(
      `| ${idLabel} | ${r.status ?? "-"} | ${r.releaseGate ?? "-"} | ${mb} | ${formatPrimaryCell(r.primary)} | ${formatSuc3Cell(r.primary)} | ${formatSealedCell(r.sealed)} | ${r.verdict ?? "-"} |`,
    )
  }
  lines.push(END_MARKER)
  return lines.join("\n")
}

export function syncStateMarkdown(statePath, rows) {
  if (!existsSync(statePath)) return false
  let content = readFileSync(statePath, "utf8")
  const block = renderAutoLedgerBlock(rows)
  if (content.includes(START_MARKER) && content.includes(END_MARKER)) {
    const re = new RegExp(`${START_MARKER}[\\s\\S]*?${END_MARKER}`)
    content = content.replace(re, block)
  } else {
    content = `${content.trimEnd()}\n\n${block}\n`
  }
  content = content.replace(/^\*\*Last updated:\*\*.*$/m, `**Last updated:** ${nowTimestamp()}`)
  writeFileSync(statePath, content, "utf8")
  return true
}

export function computeRecipeHash(repo, presetRel) {
  const h = createHash("sha256")
  const genPath = join(repo, "training/generate_data.mjs")
  if (existsSync(genPath)) h.update(readFileSync(genPath))
  if (presetRel) {
    const presetAbs = resolve(repo, presetRel)
    if (existsSync(presetAbs)) {
      const normalized = Object.entries(parseEnvPreset(presetAbs))
        .filter(([k]) => k !== "CANDIDATE_PREFIX")
        .sort(([a], [b]) => a.localeCompare(b))
      h.update(JSON.stringify(normalized))
    }
  }
  return h.digest("hex").slice(0, 16)
}

export function findDuplicateRun(rows, prefix, recipeHash) {
  for (const r of rows) {
    if (r.status === "queued") continue
    if (r.id === prefix && ["completed", "shipped", "training"].includes(r.status)) {
      return { reason: "prefix-exists", existing: r }
    }
    if (
      recipeHash &&
      r.recipeHash &&
      r.recipeHash === recipeHash &&
      ["completed", "shipped", "training"].includes(r.status)
    ) {
      return { reason: "identical-recipe", existing: r }
    }
  }
  return null
}

export function handleEvent(opts) {
  const repo = opts.repo ?? DEFAULT_REPO
  const ledgerPath = opts.ledger ?? join(repo, "training/experiments/history.jsonl")
  const statePath = opts.state ?? join(repo, "training/EXPERIMENT_STATE.md")
  const rows = readLedger(ledgerPath)

  if (opts.event === "check-duplicate") {
    const recipeHash = computeRecipeHash(repo, opts.preset || null)
    const dup = findDuplicateRun(rows, opts.prefix, recipeHash)
    if (dup) {
      throw new Error(
        `Duplicate experiment blocked (${dup.reason}): '${opts.prefix}' matches existing run '${dup.existing.id}' (status=${dup.existing.status}). Pass --force to override.`,
      )
    }
    return rows
  }

  if (opts.event === "sweep-start") {
    const presetRel = opts.preset || null
    const presetAbs = presetRel ? resolve(repo, presetRel) : null
    const envMap = parseEnvPreset(presetAbs)
    const recipeHash = computeRecipeHash(repo, presetRel)
    upsertEntry(rows, opts.prefix, {
      status: "training",
      date: todayDate(),
      preset: presetRel,
      session: opts.session || null,
      recipeHash,
      arch: {
        layers: Number(envMap.STUDENT_LAYERS ?? 8),
        embedRank: Number(envMap.EMBED_RANK ?? 256),
        vocabSize: Number(envMap.VOCAB_SIZE ?? 24000),
      },
      hyperparams: Object.keys(envMap).length ? envMap : undefined,
      verdict: "pending",
      notes: `Auto-started on ${opts.session || "GPU"} (${nowTimestamp()}).`,
    })
  } else if (opts.event === "sweep-done") {
    const reportPath = resolve(repo, opts.report)
    const report = JSON.parse(readFileSync(reportPath, "utf8"))
    const prefix = opts.prefix
    const matched = (report.results ?? []).filter((r) => {
      const m = String(r.model ?? "")
      return m.startsWith(`student-${prefix}-s`) || m === `student-${prefix}-soup-onnx`
    })
    const passSeeds = []
    const failSeeds = []
    for (const item of matched) {
      const m = String(item.model).match(/^student-(.+)-onnx$/)
      const seedId = m ? m[1] : item.model
      const passed = Boolean(item.releaseGatesPass)
      if (passed) passSeeds.push(seedId)
      else failSeeds.push(seedId)
      upsertEntry(rows, seedId, {
        status: passed ? "trained" : "completed",
        date: todayDate(),
        preset: `training/presets/${prefix}.env`,
        checkpoint: `training/${item.model}`,
        arch: { q4Mb: item.mb ?? null },
        releaseGate: passed ? "PASS" : "FAIL",
        verdict: passed ? "pending-eval" : "rejected",
        notes: passed
          ? `Gate PASS (ADR ${item.adr?.spanF1 ?? "?"}%, curated ${item.curated?.spanF1 ?? "?"}%, clinical ${item.clinical?.cleanTexts ?? "?"}/${item.clinical?.totalTexts ?? "?"}). Ready for independent eval.`
          : `Gate FAIL (ADR ${item.adr?.spanF1 ?? "?"}%, curated ${item.curated?.spanF1 ?? "?"}%, gold ${item.gold?.typeF1 ?? "?"}%).`,
      })
    }
    upsertEntry(rows, prefix, {
      status: "completed",
      date: todayDate(),
      releaseGate: passSeeds.length ? `PASS(${passSeeds.length}/${matched.length})` : "FAIL",
      verdict: passSeeds.length ? "seeds-ready" : "rejected",
      notes: `Sweep complete: PASS=[${passSeeds.join(", ")}] FAIL=[${failSeeds.join(", ")}].`,
    })
  } else if (opts.event === "eval-done") {
    const primary = extractPrimaryMetrics(resolve(repo, opts.score))
    const sealed = opts.sealed ? extractSealedMetrics(resolve(repo, opts.sealed), opts.tag) : null
    const existing = rows.find((r) => r.id === opts.tag)
    const champion = rows.find((r) => r.verdict === "champion")
    let verdict = existing?.verdict === "champion" ? "champion" : "evaluated"
    if (verdict !== "champion" && champion?.primary && primary) {
      const beatsPrimary =
        (primary.places ?? 0) >= (champion.primary.places ?? 0) &&
        (primary.overMasking ?? 99) <= (champion.primary.overMasking ?? 99) &&
        (primary.names ?? 0) >= (champion.primary.names ?? 0) - 0.2
      const beatsSealed =
        !sealed ||
        !champion.sealed ||
        ((sealed.locCased ?? 0) >= (champion.sealed.locCased ?? 0) &&
          (sealed.orgCased ?? 0) >= (champion.sealed.orgCased ?? 0) &&
          (sealed.overMaskProse ?? 99) <= (champion.sealed.overMaskProse ?? 99))
      if (beatsPrimary && beatsSealed) verdict = "strong-candidate"
    }
    upsertEntry(rows, opts.tag, {
      status: "completed",
      date: todayDate(),
      checkpoint: opts.model || existing?.checkpoint || null,
      primary,
      ...(sealed ? { sealed } : {}),
      verdict,
      notes:
        existing?.verdict === "champion"
          ? existing.notes
          : `Auto-evaluated (${nowTimestamp()}): Pl=${fmt(primary.places)}%, OM=${fmt(primary.overMasking)}%${sealed ? `, sealed LOC=${fmt(sealed.locCased)}% ORG=${fmt(sealed.orgCased)}% FP=${fmt(sealed.overMaskProse)}%` : ""}.`,
    })
  } else if (opts.event === "blind-done") {
    const blind = extractBlindMetrics(resolve(repo, opts.blind), opts.tag)
    if (!blind) throw new Error(`No blind metrics found for ${opts.tag} in ${opts.blind}`)
    const existing = rows.find((r) => r.id === opts.tag)
    upsertEntry(rows, opts.tag, {
      status: existing?.status ?? "completed",
      date: todayDate(),
      blind,
      notes: `${existing?.notes ? `${existing.notes} ` : ""}Tier-4 blind: SweNERC cased PER=${fmt(blind.swenercCased?.PER)}% LOC=${fmt(blind.swenercCased?.LOC)}% ORG=${fmt(blind.swenercCased?.ORG)}% FP=${fmt(blind.swenercCased?.cleanHit)}%, LT-2k FP=${fmt(blind.lakartidningen2k?.cleanHit)}%.`,
    })
  } else if (opts.event !== "sync" && opts.event !== "status") {
    throw new Error(`Unknown event: ${opts.event}`)
  }

  if (opts.event !== "status" && opts.event !== "check-duplicate") {
    writeLedger(ledgerPath, rows)
    syncStateMarkdown(statePath, rows)
  }
  return rows
}

function parseCli(argv) {
  const opts = { event: "sync" }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === "--event") opts.event = argv[++i]
    else if (a === "--prefix") opts.prefix = argv[++i]
    else if (a === "--preset") opts.preset = argv[++i]
    else if (a === "--session") opts.session = argv[++i]
    else if (a === "--report") opts.report = argv[++i]
    else if (a === "--tag") opts.tag = argv[++i]
    else if (a === "--model") opts.model = argv[++i]
    else if (a === "--score") opts.score = argv[++i]
    else if (a === "--sealed") opts.sealed = argv[++i]
    else if (a === "--blind") opts.blind = argv[++i]
    else if (a === "--ledger") opts.ledger = argv[++i]
    else if (a === "--state") opts.state = argv[++i]
    else if (a === "--sync") opts.event = "sync"
    else if (a === "--status") opts.event = "status"
    else throw new Error(`Unknown arg: ${a}`)
  }
  return opts
}

function main() {
  const opts = parseCli(process.argv.slice(2))
  const rows = handleEvent(opts)
  if (opts.event === "status") {
    const champ = rows.find((r) => r.verdict === "champion")
    const active = rows.filter((r) => ["training", "evaluating"].includes(r.status))
    const queued = rows.filter((r) => r.status === "queued")
    console.log(`Champion: ${champ ? `${champ.id} (${formatPrimaryCell(champ.primary)})` : "none"}`)
    console.log(`Active: ${active.map((r) => `${r.id}[${r.status}]`).join(", ") || "none"}`)
    console.log(`Queued: ${queued.map((r) => r.id).join(", ") || "none"}`)
    return
  }
  console.log(`experiment ledger synced (${opts.event}): ${rows.length} entries`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main()
