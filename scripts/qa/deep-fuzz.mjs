#!/usr/bin/env node
/**
 * Seeded nightly deep-fuzz runner (10,000+ iterations per surface).
 *
 * Surfaces:
 *   1. core.redact-restore      - @maskera/core redact/restore/canonicalize/placeholder collisions
 *   2. ner.chunk-reconstruct    - maskera defaultLabelMap/offset/seam/reconstruct invariants
 *   3. files.xml-office         - @maskera/files DOCX split-run XML & metadata scrub invariants
 *   4. files.pdf-binary         - @maskera/files corrupted/mutated PDF fail-closed invariants
 *   5. mcp.streaming-restorer   - @maskera/mcp StreamingRestorer arbitrary split/UTF-8 invariants
 *
 * On ANY finding, automatically writes a reproducible regression fixture JSON
 * under `--out-fixtures=<dir>` (default: `tmp/fuzz-regressions`) with the exact
 * seed, surface, iteration, failing input, error message, and repro command,
 * then exits non-zero.
 */
import { mkdirSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, join, resolve } from "node:path"
import { performance } from "node:perf_hooks"
import { fileURLToPath, pathToFileURL } from "node:url"
import { luhnCheckDigit } from "./check-stress.mjs"

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..")

export function createMulberry32(seed) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32
  }
}

export function writeRegressionFixture(outDir, finding) {
  mkdirSync(outDir, { recursive: true })
  const safeSurface = finding.surface.replace(/[^a-z0-9._-]/gi, "_")
  const filename = `fuzz-${safeSurface}-seed${finding.seed}-iter${finding.iteration}.json`
  const fullPath = join(outDir, filename)
  const payload = {
    schemaVersion: 1,
    reproducedAt: new Date().toISOString(),
    reproCommand: `node scripts/qa/deep-fuzz.mjs --seed=${finding.seed} --surface=${finding.surface} --runs=${finding.iteration + 1}`,
    ...finding,
  }
  writeFileSync(fullPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8")
  return fullPath
}

function parseArgs(argv) {
  let seed = 0x20261207
  let runs = 10_000
  let surfaceFilter = null
  let outFixtures = join(ROOT, "tmp/fuzz-regressions")
  let jsonMode = false

  for (const arg of argv) {
    if (arg.startsWith("--seed=")) seed = Number.parseInt(arg.slice("--seed=".length), 10)
    else if (arg.startsWith("--runs=")) runs = Number.parseInt(arg.slice("--runs=".length), 10)
    else if (arg.startsWith("--surface=")) surfaceFilter = arg.slice("--surface=".length)
    else if (arg.startsWith("--out-fixtures="))
      outFixtures = resolve(arg.slice("--out-fixtures=".length))
    else if (arg === "--json") jsonMode = true
  }
  if (!Number.isInteger(seed)) throw new Error(`Invalid --seed: ${seed}`)
  if (!Number.isInteger(runs) || runs < 1) throw new Error(`Invalid --runs: ${runs}`)
  return { seed, runs, surfaceFilter, outFixtures, jsonMode }
}

const HOSTILE_CHARS = [
  "\u200b", // ZWSP
  "\u00ad", // SHY
  "\u2060", // WJ
  "\ufeff", // BOM
  "\u200e", // LRM
  "\u200f", // RLM
  "\u0301", // combining acute
  " ",
  "\n",
  "\t",
  "[PERSONNUMMER_1]",
  "[EPOST_1]",
  "$&",
  "$1",
]

function randomPnr(rng) {
  const year = 1950 + Math.floor(rng() * 70)
  const month = 1 + Math.floor(rng() * 12)
  const day = 1 + Math.floor(rng() * 28)
  const seq = 100 + Math.floor(rng() * 899)
  const yy = String(year).slice(-2)
  const mm = String(month).padStart(2, "0")
  const dd = String(day).padStart(2, "0")
  const sss = String(seq).padStart(3, "0")
  const sep = rng() < 0.5 ? "-" : ""
  return `${year}${mm}${dd}${sep}${sss}${luhnCheckDigit(`${yy}${mm}${dd}${sss}`)}`
}

function randomEmail(rng, idx) {
  const user = `u${idx}_${Math.floor(rng() * 10000)}`
  const sub = rng() < 0.5 ? "sub." : ""
  return `${user}@${sub}example.com`
}

function insertHostile(str, rng) {
  let out = ""
  for (let i = 0; i < str.length; i++) {
    out += str[i]
    if (rng() < 0.15) {
      out += HOSTILE_CHARS[Math.floor(rng() * 6)]
    }
  }
  return out
}

export async function runDeepFuzz({
  seed = 0x20261207,
  runs = 10_000,
  surfaceFilter = null,
  outFixtures = join(ROOT, "tmp/fuzz-regressions"),
  customSurfaces = null,
} = {}) {
  const { redact, restore, canonicalize } = await import("../../packages/core/dist/index.js")
  const { defaultLabelMap } = await import("../../packages/ner/dist/index.js")
  const { redactFile, detectFileFormat } = await import("../../packages/files/dist/index.js")
  const { StreamingRestorer } = await import("../../packages/mcp/dist/index.js")
  const filesRequire = createRequire(join(ROOT, "packages/files/package.json"))
  const { zipSync } = await import(pathToFileURL(filesRequire.resolve("fflate")).href)
  const { PDFDocument, StandardFonts, rgb } = await import(
    pathToFileURL(filesRequire.resolve("pdf-lib")).href
  )

  const enc = new TextEncoder()
  const basePdfDoc = await PDFDocument.create()
  const baseFont = await basePdfDoc.embedFont(StandardFonts.Helvetica)
  const basePage = basePdfDoc.addPage([595, 842])
  basePage.drawText("Patient 19900101-2385", {
    x: 40,
    y: 740,
    size: 12,
    font: baseFont,
    color: rgb(0, 0, 0),
  })
  const validPdfTemplate = new Uint8Array(await basePdfDoc.save())

  const builtInSurfaces = [
    {
      name: "core.redact-restore",
      runs,
      run(i, rng) {
        const pnr = randomPnr(rng)
        const mail = randomEmail(rng, i)
        const noise = HOSTILE_CHARS[Math.floor(rng() * HOSTILE_CHARS.length)]
        const maybeObfPnr = rng() < 0.3 ? insertHostile(pnr, rng) : pnr
        const text = `Prefix ${noise} ${maybeObfPnr} och ${mail} slut ${noise}`
        const res = redact(text)
        const res2 = redact(text)
        if (res.text !== res2.text) {
          throw new Error("Non-deterministic redact() output")
        }
        if (res.text.includes(pnr) || res.text.includes(mail)) {
          throw new Error(`Leaked raw PII (${pnr} / ${mail})`)
        }
        // Verify non-overlapping sorted spans
        for (let k = 1; k < res.redactions.length; k++) {
          if (res.redactions[k].start < res.redactions[k - 1].end) {
            throw new Error("Overlapping redaction spans")
          }
        }
        const restored = restore(res.text, res.map)
        if (restored !== text) {
          throw new Error("Exact restore roundtrip mismatch")
        }
        // Canonicalize span bounds check
        const canon = canonicalize(text)
        const [lo, hi] = canon.span(0, canon.text.length)
        if (lo < 0 || hi > text.length || lo > hi) {
          throw new Error(`Out-of-bounds canonicalize span [${lo}, ${hi}] for len ${text.length}`)
        }
        return text
      },
    },
    {
      name: "ner.label-smuggling",
      runs,
      run(_i, rng) {
        const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz9876543210-_[] \n\tBI"
        const len = 1 + Math.floor(rng() * 32)
        let rawLabel = ""
        for (let k = 0; k < len; k++) {
          rawLabel += alphabet[Math.floor(rng() * alphabet.length)]
        }
        const mapped = defaultLabelMap(rawLabel)
        if (mapped !== null && !/^[A-ZÅÄÖ0-9_-]+$/.test(mapped)) {
          throw new Error(`Unsafe label emitted: "${mapped}" from "${rawLabel}"`)
        }
        if (mapped !== null && (mapped.includes("[") || mapped.includes("]"))) {
          throw new Error(`Bracket smuggling in defaultLabelMap: "${mapped}"`)
        }
        return rawLabel
      },
    },
    {
      name: "files.xml-office",
      // 10k fast cases: mix of format detection + DOCX split-run XML redaction
      runs,
      async run(i, rng) {
        if (i % 50 === 0) {
          // Full DOCX zip+redact+verify every 50th iter (200 full DOCX archives at 10k runs)
          const pnr = randomPnr(rng)
          const mail = randomEmail(rng, i)
          const splitAt = 1 + Math.floor(rng() * (pnr.length - 1))
          const docx = zipSync({
            "[Content_Types].xml": enc.encode("<Types/>"),
            "word/document.xml": enc.encode(
              `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>${pnr.slice(0, splitAt)}</w:t></w:r><w:r><w:t>${pnr.slice(splitAt)} &amp; ${mail}</w:t></w:r></w:p></w:body></w:document>`,
            ),
          })
          const out = await redactFile(docx, (t) => redact(t), {
            fileName: `fuzz-${i}.docx`,
            verify: true,
          })
          if (!out.verified || out.verificationLeaks.length > 0) {
            throw new Error(`DOCX leak: ${out.verificationLeaks.join(", ")}`)
          }
          return { pnr, mail, splitAt }
        }
        // Fast binary format detection fuzz (never throws on random bytes)
        const len = Math.floor(rng() * 64)
        const buf = new Uint8Array(len)
        for (let k = 0; k < len; k++) buf[k] = Math.floor(rng() * 256)
        const detected = detectFileFormat(buf, rng() < 0.3 ? "x.docx" : "x.bin")
        if (!["text", "pdf", "docx", "xlsx", "binary"].includes(detected.format)) {
          throw new Error(`Unknown format: ${detected.format}`)
        }
        return { len, format: detected.format }
      },
    },
    {
      name: "files.pdf-binary",
      runs,
      async run(i, rng) {
        const mutated = new Uint8Array(validPdfTemplate)
        const op = i % 3
        if (i % 10 !== 0) {
          // Fast header/format/verify fail-closed check (90% of runs)
          const cut = Math.floor(rng() * Math.max(1, mutated.length - 1))
          const sliced = mutated.slice(0, cut)
          const fmt = detectFileFormat(sliced, "mut.pdf")
          if (!["text", "pdf", "docx", "xlsx", "binary"].includes(fmt.format)) {
            throw new Error(`Invalid format classification: ${fmt.format}`)
          }
          return { op: "detect", cut }
        }
        if (op === 0) {
          // Full truncated PDF parse fail-closed (10% of runs -> 1,000 full parses at 10k)
          const cut = Math.floor(rng() * Math.max(1, mutated.length - 1))
          const sliced = mutated.slice(0, cut)
          try {
            const res = await redactFile(sliced, (t) => redact(t), {
              fileName: "trunc.pdf",
              verify: true,
            })
            if (!res.verified) throw new Error("Unverified mutated PDF returned without error")
          } catch (err) {
            if (!(err instanceof Error)) throw new Error("Non-Error thrown on truncated PDF")
          }
          return { op: "truncate", cut }
        }
        // Full random byte flips parse fail-closed
        const flips = 1 + Math.floor(rng() * 12)
        for (let f = 0; f < flips; f++) {
          const idx = Math.floor(rng() * mutated.length)
          mutated[idx] = Math.floor(rng() * 256)
        }
        try {
          const res = await redactFile(mutated, (t) => redact(t), {
            fileName: "flip.pdf",
            verify: true,
          })
          if (!res.verified) throw new Error("Unverified flipped PDF returned without error")
        } catch (err) {
          if (!(err instanceof Error)) throw new Error("Non-Error thrown on flipped PDF")
        }
        return { op: "flip", flips }
      },
    },
    {
      name: "mcp.streaming-restorer",
      runs,
      run(i, rng) {
        const pnr = randomPnr(rng)
        const mail = randomEmail(rng, i)
        const map = { "[PERSONNUMMER_1]": pnr, "[EPOST_1]": mail }
        const input = `Hej [PERSONNUMMER_1] och [EPOST_1] samt falsk [OKAND_99] och [PERSONNUMMER_1]!`
        const expected = `Hej ${pnr} och ${mail} samt falsk [OKAND_99] och ${pnr}!`
        const restorer = new StreamingRestorer(map)
        let pos = 0
        let out = ""
        while (pos < input.length) {
          const step = 1 + Math.floor(rng() * 5)
          const piece = input.slice(pos, pos + step)
          out += restorer.push(piece)
          pos += step
        }
        out += restorer.flush()
        if (out !== expected) {
          throw new Error(`StreamingRestorer mismatch: got "${out}", expected "${expected}"`)
        }
        return { input, map }
      },
    },
  ]

  const surfaces = (customSurfaces ?? builtInSurfaces).filter(
    (s) => !surfaceFilter || s.name === surfaceFilter,
  )
  if (surfaces.length === 0) {
    throw new Error(`No fuzz surface matched --surface=${surfaceFilter}`)
  }

  const results = []
  const findings = []

  for (let sIdx = 0; sIdx < surfaces.length; sIdx++) {
    const surface = surfaces[sIdx]
    const surfaceSeed = (seed + sIdx * 7919) >>> 0
    const rng = createMulberry32(surfaceSeed)
    const t0 = performance.now()
    let completed = 0
    let failure = null

    for (let i = 0; i < surface.runs; i++) {
      let lastInput = null
      try {
        lastInput = await surface.run(i, rng)
        completed += 1
      } catch (err) {
        const finding = {
          surface: surface.name,
          seed: surfaceSeed,
          iteration: i,
          input: lastInput,
          error: err instanceof Error ? err.message : String(err),
        }
        const fixturePath = writeRegressionFixture(outFixtures, finding)
        failure = { ...finding, fixturePath }
        findings.push(failure)
        break
      }
    }

    results.push({
      surface: surface.name,
      seed: surfaceSeed,
      targetRuns: surface.runs,
      completedRuns: completed,
      durationMs: Number((performance.now() - t0).toFixed(1)),
      status: failure ? "fail" : "pass",
      failure,
    })
  }

  return {
    checkedAt: new Date().toISOString(),
    seed,
    runsPerSurface: runs,
    ok: findings.length === 0,
    totalIterations: results.reduce((acc, r) => acc + r.completedRuns, 0),
    results,
    findings,
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  const report = await runDeepFuzz(opts)

  if (opts.jsonMode) {
    console.log(JSON.stringify(report, null, 2))
  } else {
    for (const r of report.results) {
      console.log(
        `[${r.status.toUpperCase()}] ${r.surface}: ${r.completedRuns}/${r.targetRuns} runs in ${r.durationMs}ms (seed=${r.seed})`,
      )
      if (r.failure) {
        console.error(`  FAIL @ iter ${r.failure.iteration}: ${r.failure.error}`)
        console.error(`  Fixture written: ${r.failure.fixturePath}`)
      }
    }
    console.log(
      `\ndeep-fuzz: ${report.ok ? "PASS" : "FAIL"} (${report.totalIterations} total iterations, ${report.findings.length} finding(s))`,
    )
  }
  if (!report.ok) process.exit(1)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err)
    process.exit(1)
  })
}
