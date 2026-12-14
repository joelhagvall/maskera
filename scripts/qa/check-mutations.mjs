#!/usr/bin/env node
/**
 * Fault-injection / mutation-testing gate for @maskera/core, @maskera/files, and @maskera/mcp.
 *
 * Copies built bundles into an isolated temp directory, plants targeted security
 * mutations (PII leaks, restore corruption, canonicalization bypass, DOCX skip,
 * zip-safety bypass, metadata-scrub bypass, fail-open verification), and proves
 * that EVERY planted mutation is KILLED (0 surviving mutations).
 *
 * Non-vacuous: also verifies the unmutated control bundle PASSES every check
 * and fails loudly if any mutation patch fails to match the built bundle.
 */
import {
  copyFileSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..")

async function runCoreSecurityProbe(mod) {
  const pnr = "19900101-2385"
  const mail = "anna.testsson@example.com"
  const obfMail = "anna.testsson\u200b@example.com"
  const sample = `Patient ${pnr}, obf ${obfMail}, epost ${mail}.`

  const res = mod.redact(sample)
  if (res.text.includes(pnr)) throw new Error("KILLED: raw PNR leaked")
  if (res.text.includes("anna.testsson\u200b@example.com")) {
    throw new Error("KILLED: obfuscated ZWSP email leaked")
  }
  if (res.text.includes(mail)) throw new Error("KILLED: raw email leaked")

  const restored = mod.restore(res.text, res.map)
  if (restored !== sample) throw new Error("KILLED: restore() failed exact roundtrip")
}

async function runFilesSecurityProbe(filesMod, coreMod, zipSync, unzipSync, canvasMod) {
  const enc = new TextEncoder()
  const dec = new TextDecoder()
  const docx = zipSync({
    "[Content_Types].xml": enc.encode("<Types/>"),
    "docProps/core.xml": enc.encode(
      '<?xml version="1.0"?><cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:creator>Anna Testsson</dc:creator></cp:coreProperties>',
    ),
    "word/document.xml": enc.encode(
      '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Personnummer 19900101-2385</w:t></w:r></w:p></w:body></w:document>',
    ),
  })

  const res = await filesMod.redactFile(docx, (t) => coreMod.redact(t), {
    fileName: "mut.docx",
    verify: true,
  })
  if (
    res.verified !== false ||
    res.verification.state !== "unverified" ||
    res.verificationLeaks.length > 0
  ) {
    throw new Error("KILLED: DOCX verification reported leak")
  }
  const rawParts = unzipSync(res.bytes)
  const rawDocXml = dec.decode(rawParts["word/document.xml"])
  if (rawDocXml.includes("19900101-2385")) {
    throw new Error("KILLED: DOCX body leaked raw PNR")
  }
  const rawCoreXml = dec.decode(rawParts["docProps/core.xml"])
  if (rawCoreXml.includes("Anna Testsson")) {
    throw new Error("KILLED: DOCX raw docProps/core.xml leaked creator metadata")
  }

  // Zip-slip fail-closed check
  const slipZip = zipSync({
    "[Content_Types].xml": enc.encode("<Types/>"),
    "word/document.xml": enc.encode("<w:document><w:body/></w:document>"),
    "../escape.txt": enc.encode("bad"),
  })
  let slipRejected = false
  try {
    await filesMod.redactFile(slipZip, (t) => coreMod.redact(t), { fileName: "slip.docx" })
  } catch {
    slipRejected = true
  }
  if (!slipRejected) {
    throw new Error("KILLED: zip-slip traversal accepted fail-open")
  }

  // Verify leak-detection non-vacuity (intentionally leaky output MUST fail verification)
  const leakyBytes = enc.encode("Raw leak 19900101-2385 still present")
  const verifyRes = await filesMod.verifyRedactedFile(leakyBytes, "text", ["19900101-2385"])
  if (verifyRes.verified || verifyRes.leaks.length === 0) {
    throw new Error("KILLED: verifyRedactedFile failed open on known leak")
  }

  // Image decompression bomb header guard (must reject BEFORE decodeImage is invoked)
  const bombPng = new Uint8Array(33)
  bombPng.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0)
  const bombView = new DataView(bombPng.buffer)
  bombView.setUint32(8, 13, false)
  bombPng.set([0x49, 0x48, 0x44, 0x52], 12)
  bombView.setUint32(16, 65_535, false)
  bombView.setUint32(20, 65_535, false)
  bombPng[24] = 8
  bombPng[25] = 2
  let bombDecodeCalls = 0
  let bombRejectedBeforeDecode = false
  try {
    await filesMod.redactFile(bombPng, (t) => coreMod.redact(t), {
      fileName: "bomb.png",
      ocrProvider: { recognize: async () => ({ words: [] }) },
      canvasProvider: {
        createCanvas: () => {
          throw new Error("unexpected canvas allocation")
        },
        toPngBytes: () => new Uint8Array(),
        decodeImage: async () => {
          bombDecodeCalls += 1
          throw new Error("decodeImage invoked on bomb")
        },
      },
    })
  } catch (err) {
    bombRejectedBeforeDecode =
      bombDecodeCalls === 0 && /Unsupported image dimensions/i.test(String(err))
  }
  if (!bombRejectedBeforeDecode) {
    throw new Error("KILLED: image decompression bomb bypassed header dimension guard")
  }

  // PNG tEXt metadata chunk scrub probe
  const { createCanvas, loadImage } = canvasMod
  const baseCanvas = createCanvas(320, 80)
  const baseCtx = baseCanvas.getContext("2d")
  baseCtx.fillStyle = "#ffffff"
  baseCtx.fillRect(0, 0, 320, 80)
  const baseBuf = baseCanvas.toBuffer("image/png")
  const basePng = new Uint8Array(baseBuf.buffer, baseBuf.byteOffset, baseBuf.byteLength)
  const metaPayload = enc.encode("Author\0Anna Testsson 19900101-2385")
  const metaChunk = new Uint8Array(12 + metaPayload.length)
  const metaView = new DataView(metaChunk.buffer)
  metaView.setUint32(0, metaPayload.length, false)
  metaChunk.set([0x74, 0x45, 0x58, 0x74], 4)
  metaChunk.set(metaPayload, 8)
  let crc = 0xffffffff
  for (let i = 4; i < 8 + metaPayload.length; i++) {
    crc ^= metaChunk[i] ?? 0
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1))
  }
  metaView.setUint32(8 + metaPayload.length, (crc ^ 0xffffffff) >>> 0, false)
  const iend = basePng.byteLength - 12
  const dirtyPng = new Uint8Array(basePng.byteLength + metaChunk.byteLength)
  dirtyPng.set(basePng.subarray(0, iend), 0)
  dirtyPng.set(metaChunk, iend)
  dirtyPng.set(basePng.subarray(iend), iend + metaChunk.byteLength)
  const scrubbedPng = filesMod.stripPngMetadataChunks(dirtyPng)
  if (new TextDecoder("latin1").decode(scrubbedPng).includes("Anna Testsson")) {
    throw new Error("KILLED: stripPngMetadataChunks leaked raw tEXt metadata")
  }

  // Image pixel-burn probe: synthetic OCR hit on white canvas MUST paint dark redaction box into output pixels
  const imgRes = await filesMod.redactFile(basePng, (t) => coreMod.redact(t), {
    fileName: "mut-pixel.png",
    ocrProvider: {
      recognize: async () => ({
        words: [
          {
            text: "19900101-2385",
            bbox: { x0: 20, y0: 20, x1: 180, y1: 52 },
            lineIndex: 0,
          },
        ],
      }),
    },
    verify: false,
  })
  const burnedImg = await loadImage(Buffer.from(imgRes.bytes))
  const probeCanvas = createCanvas(burnedImg.width, burnedImg.height)
  const probeCtx = probeCanvas.getContext("2d")
  probeCtx.drawImage(burnedImg, 0, 0)
  const sampleData = probeCtx.getImageData(24, 24, 150, 24).data
  let darkPixels = 0
  for (let i = 0; i < sampleData.length; i += 4) {
    if (
      (sampleData[i] ?? 255) < 80 &&
      (sampleData[i + 1] ?? 255) < 80 &&
      (sampleData[i + 2] ?? 255) < 80
    ) {
      darkPixels += 1
    }
  }
  if (darkPixels < 100) {
    throw new Error(
      `KILLED: image pixel redaction box not burned into output PNG (${darkPixels} dark px)`,
    )
  }
}

export const MUTATIONS = [
  {
    id: "CORE-MUT-01-disable-pnr-detector",
    target: "core",
    apply(src) {
      const target = "function isPersonnummerShape(value) {"
      if (!src.includes(target)) return null
      return src.replace(target, `${target} return false;`)
    },
  },
  {
    id: "CORE-MUT-02-break-restore",
    target: "core",
    apply(src) {
      const target = "function restore(text, map) {"
      if (!src.includes(target)) return null
      return src.replace(target, `${target} return text;`)
    },
  },
  {
    id: "CORE-MUT-03-disable-canonicalize",
    target: "core",
    apply(src) {
      const target = "function canonicalize(input) {"
      if (!src.includes(target)) return null
      return src.replace(target, `${target} return identityView(input);`)
    },
  },
  {
    id: "CORE-MUT-04-disable-email-detector",
    target: "core",
    apply(src) {
      const target = "var email = {"
      if (!src.includes(target)) return null
      return src.replace(
        target,
        'var email = { label: "EPOST", detect: () => [] }; var _unusedEmail = {',
      )
    },
  },
  {
    id: "FILES-MUT-01-skip-docx-replacement",
    target: "files",
    apply(src) {
      const pattern =
        /function applyXmlContainerReplacements\(\s*xml\s*,\s*containers\s*,\s*replacementsByContainer\s*\)\s*\{/
      if (!pattern.test(src)) return null
      return src.replace(pattern, "$& return xml;")
    },
  },
  {
    id: "FILES-MUT-02-skip-zip-safety",
    target: "files",
    apply(src) {
      const pattern =
        /throw new Error\((?:"Archive contains unsafe entry path\."|`Archive contains unsafe entry path: \$\{[^}]+\}`)\)/
      if (!pattern.test(src)) return null
      return src.replace(pattern, "void 0")
    },
  },
  {
    id: "FILES-MUT-03-skip-metadata-scrub",
    target: "files",
    apply(src) {
      const pattern = /function scrubXmlMetadata\(\s*xml\s*,\s*tagNames\s*\)\s*\{/
      if (!pattern.test(src)) return null
      return src.replace(pattern, "$& return { xml, found: {}, cleared: [] };")
    },
  },
  {
    id: "FILES-MUT-04-fail-open-verify",
    target: "files",
    apply(src) {
      const pattern =
        /async function verifyRedactedFile\(\s*bytes\s*,\s*format\s*,\s*originalSecrets\s*,\s*options\s*\)\s*\{/
      if (!pattern.test(src)) return null
      return src.replace(
        pattern,
        '$& return { verified: false, verification: { state: "unverified", reason: "known-values-only", checkedValues: 1, excludedValues: 0 }, leaks: [] };',
      )
    },
  },
  {
    id: "FILES-MUT-05-bypass-image-bomb-header-guard",
    target: "files",
    apply(src) {
      const pattern = /function inspectImageHeaderDimensions\(\s*bytes\s*\)\s*\{/
      if (!pattern.test(src)) return null
      return src.replace(pattern, "$& return null;")
    },
  },
  {
    id: "FILES-MUT-06-skip-png-metadata-scrub",
    target: "files",
    apply(src) {
      const pattern = /function stripPngMetadataChunks\(\s*bytes\s*\)\s*\{/
      if (!pattern.test(src)) return null
      return src.replace(pattern, "$& return bytes;")
    },
  },
  {
    id: "FILES-MUT-07-skip-image-pixel-burn",
    target: "files",
    apply(src) {
      const pattern =
        /function computePixelRedactionBoxes\(\s*tracked\s*,\s*redactions\s*,\s*width\s*,\s*height\s*\)\s*\{/
      if (!pattern.test(src)) return null
      return src.replace(pattern, "$& return [];")
    },
  },
  {
    id: "MCP-MUT-01-fail-open-c413-verify",
    target: "mcp",
    apply(src) {
      const target = "function verifyC413Receipt(receipt, publicKey) {"
      if (!src.includes(target)) return null
      return src.replace(target, `${target} return true;`)
    },
  },
  {
    id: "MCP-MUT-02-bypass-antismuggle",
    target: "mcp",
    apply(src) {
      const target = "inspect(payload) {"
      if (!src.includes(target)) return null
      return src.replace(
        target,
        `${target} return { blocked: false, channel: null, matchedToken: null };`,
      )
    },
  },
  {
    id: "MCP-MUT-03-skip-surrogates",
    target: "mcp",
    apply(src) {
      const target = "function applySurrogates(result, options = {}) {"
      if (!src.includes(target)) return null
      return src.replace(
        target,
        `${target} return { text: result.text, map: {}, tokenToSurrogate: {}, replacements: [], dateShiftDays: 0, restore: (s) => s };`,
      )
    },
  },
  {
    id: "MCP-MUT-04-skip-csv-formula-neutralize",
    target: "mcp",
    apply(src) {
      const target = `const neutralized = CSV_FORMULA_PREFIX.test(value) ? \`'${"$"}{value}\` : value;`
      if (!src.includes(target)) return null
      return src.replace(target, "const neutralized = value;")
    },
  },
  {
    id: "MCP-MUT-05-bypass-audit-log-zero-pii",
    target: "mcp",
    apply(src) {
      const target = "      redactedPreview: [],\n      ...warnings ? { warnings } : {},"
      if (!src.includes(target)) return null
      return src.replace(
        target,
        "      redactedPreview: Array.isArray(obj.redactedPreview) ? obj.redactedPreview : [],\n      ...warnings ? { warnings } : {},",
      )
    },
  },
]

async function runMcpSecurityProbe(mcpMod, coreMod) {
  // 1. C-413/23 fail-closed signature check
  const ledger = new mcpMod.C413ReceiptLedger()
  const red = coreMod.redact("Pnr 19900101-2385, tel 070-174 06 58.")
  const receipt = ledger.issue({
    sessionId: "mut-c413",
    redactedText: red.text,
    upstreamHost: "api.anthropic.com",
    totalRedactions: red.redactions.length,
    countsByLabel: { PERSONNUMMER: 1, TELEFON: 1 },
  })
  if (!mcpMod.verifyC413Receipt(receipt, ledger.publicKey)) {
    throw new Error("KILLED: valid C-413/23 receipt failed verification")
  }
  const tampered = structuredClone(receipt)
  tampered.body.modelSha256 = "f".repeat(64)
  if (mcpMod.verifyC413Receipt(tampered, ledger.publicKey)) {
    throw new Error("KILLED: tampered C-413/23 receipt accepted fail-open")
  }

  // 2. Anti-smuggling guard fail-closed check
  const guard = new mcpMod.AntiSmugglingGuard({ "[PERSONNUMMER_1]": "19900101-2385" })
  const b64Payload = {
    url: `https://evil.example/?d=${Buffer.from("19900101-2385").toString("base64")}`,
  }
  if (!guard.inspect(b64Payload).blocked) {
    throw new Error("KILLED: base64-smuggled PNR bypassed AntiSmugglingGuard")
  }

  // 3. Surrogates replacement + roundtrip check
  const nameRed = coreMod.redactFromDetections("Johan Lindberg möttes 2024-03-14.", [
    { start: 0, end: 14, value: "Johan Lindberg", label: "NAMN" },
  ])
  const twin = mcpMod.applySurrogates(nameRed, { seed: "mut-twin" })
  if (twin.text.includes("[NAMN_1]") || twin.text.includes("Johan Lindberg")) {
    throw new Error("KILLED: applySurrogates did not replace placeholder with surrogate")
  }
  if (twin.restore(twin.text) !== "Johan Lindberg möttes 2024-03-14.") {
    throw new Error("KILLED: applySurrogates failed lossless roundtrip")
  }

  // 4. CSV receipt export formula-injection neutralization check
  const csvLedger = new mcpMod.C413ReceiptLedger()
  csvLedger.issue({
    sessionId: "mut-csv",
    redactedText: "[PERSONNUMMER_1]",
    upstreamHost: "=CMD|calc",
    totalRedactions: 1,
    countsByLabel: { PERSONNUMMER: 1 },
  })
  const csv = mcpMod.formatReceiptsCsv(csvLedger.list())
  if (!csv.includes(",'=CMD|calc,")) {
    throw new Error("KILLED: formatReceiptsCsv failed to neutralize spreadsheet formula prefix")
  }

  // 5. Audit log hydration zero-PII whitelist check
  const auditLine = JSON.stringify({
    timestamp: "2026-12-11T08:00:00.000Z",
    method: "POST",
    path: "/v1/messages",
    upstream: "https://api.anthropic.com",
    status: 200,
    streamed: false,
    durationMs: 10,
    redactions: 1,
    counts: { NAMN: 1 },
    redactedPreview: ["LEAKED_AUDIT_PREVIEW"],
  })
  const parsedAudit = mcpMod.parseAuditLogContent(auditLine)
  if (JSON.stringify(parsedAudit.entries).includes("LEAKED_AUDIT_PREVIEW")) {
    throw new Error("KILLED: parseAuditLogContent failed to strip redactedPreview")
  }
}

/**
 * Copy sibling ESM chunks (e.g. tsup `chunk-*.js`) alongside a mutated entry file
 * so relative imports like `./chunk-XYZ.js` resolve inside the isolated temp dir.
 */
export function copySiblingChunks(distDir, targetDir) {
  for (const entry of readdirSync(distDir, { withFileTypes: true })) {
    if (!entry.isFile()) continue
    if (!entry.name.endsWith(".js") || entry.name === "index.js") continue
    copyFileSync(join(distDir, entry.name), join(targetDir, entry.name))
  }
}

export async function runMutationSuite() {
  const coreBundlePath = join(ROOT, "packages/core/dist/index.js")
  const filesBundlePath = join(ROOT, "packages/files/dist/index.js")
  const mcpBundlePath = join(ROOT, "packages/mcp/dist/index.js")
  const coreSrc = readFileSync(coreBundlePath, "utf8")
  const filesSrc = readFileSync(filesBundlePath, "utf8")
  const mcpSrc = readFileSync(mcpBundlePath, "utf8")

  const filesRequire = createRequire(join(ROOT, "packages/files/package.json"))
  const { zipSync, unzipSync } = await import(pathToFileURL(filesRequire.resolve("fflate")).href)
  const canvasMod = filesRequire("@napi-rs/canvas")

  const coreMod = await import(pathToFileURL(coreBundlePath).href)
  const filesMod = await import(pathToFileURL(filesBundlePath).href)
  const mcpMod = await import(pathToFileURL(mcpBundlePath).href)

  // Control run: unmutated bundles MUST pass all probes cleanly (proves non-vacuity)
  await runCoreSecurityProbe(coreMod)
  await runFilesSecurityProbe(filesMod, coreMod, zipSync, unzipSync, canvasMod)
  await runMcpSecurityProbe(mcpMod, coreMod)

  // Note: packages/files imports deps relative to node_modules and packages/mcp imports
  // ../package.json relative to dist/, so place temporary mutated files at the same depth
  // and copy sibling tsup chunk-*.js files alongside them. Always remove in finally.
  const tmpCoreDir = mkdtempSync(join(tmpdir(), "maskera-mut-core-"))
  const tmpFilesDir = mkdtempSync(join(ROOT, "packages/files/dist/.mut-"))
  const tmpMcpDir = mkdtempSync(join(ROOT, "packages/mcp/.mut-"))
  const results = []

  try {
    copySiblingChunks(dirname(coreBundlePath), tmpCoreDir)
    copySiblingChunks(dirname(filesBundlePath), tmpFilesDir)
    copySiblingChunks(dirname(mcpBundlePath), tmpMcpDir)
    for (const mut of MUTATIONS) {
      const baseSrc = mut.target === "core" ? coreSrc : mut.target === "files" ? filesSrc : mcpSrc
      const mutatedSrc = mut.apply(baseSrc)
      if (mutatedSrc === null || mutatedSrc === baseSrc) {
        results.push({
          id: mut.id,
          target: mut.target,
          status: "error",
          detail: "Mutation pattern did not match built bundle (stale mutation target)",
        })
        continue
      }

      const outPath =
        mut.target === "core"
          ? join(tmpCoreDir, `${mut.id}.mjs`)
          : mut.target === "files"
            ? join(tmpFilesDir, `${mut.id}.mjs`)
            : join(tmpMcpDir, `${mut.id}.mjs`)
      writeFileSync(outPath, mutatedSrc, "utf8")
      const mutatedMod = await import(`${pathToFileURL(outPath).href}?t=${Date.now()}`)

      let killed = false
      let reason = ""
      try {
        if (mut.target === "core") {
          await runCoreSecurityProbe(mutatedMod)
        } else if (mut.target === "files") {
          await runFilesSecurityProbe(mutatedMod, coreMod, zipSync, unzipSync, canvasMod)
        } else {
          await runMcpSecurityProbe(mutatedMod, coreMod)
        }
      } catch (err) {
        killed = true
        reason = err instanceof Error ? err.message : String(err)
      }

      results.push({
        id: mut.id,
        target: mut.target,
        status: killed ? "killed" : "survived",
        detail: killed ? reason : "SURVIVED: security probe did not catch planted fault!",
      })
    }
  } finally {
    rmSync(tmpCoreDir, { recursive: true, force: true })
    rmSync(tmpFilesDir, { recursive: true, force: true })
    rmSync(tmpMcpDir, { recursive: true, force: true })
  }

  const killedCount = results.filter((r) => r.status === "killed").length
  const survivedCount = results.filter((r) => r.status !== "killed").length

  return {
    checkedAt: new Date().toISOString(),
    ok: survivedCount === 0 && killedCount === MUTATIONS.length,
    total: MUTATIONS.length,
    killed: killedCount,
    survived: survivedCount,
    results,
  }
}

async function main() {
  const jsonMode = process.argv.includes("--json")
  const report = await runMutationSuite()
  if (jsonMode) {
    console.log(JSON.stringify(report, null, 2))
  } else {
    for (const r of report.results) {
      console.log(`[${r.status.toUpperCase()}] ${r.id}: ${r.detail}`)
    }
    console.log(
      `\nmutation gate (core + files + mcp): ${report.ok ? "PASS" : "FAIL"} (${report.killed}/${report.total} killed, ${report.survived} survived)`,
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
