/** Create a machine-readable attestation for the exact audited train/dev files. */
import { createHash } from "node:crypto"
import { closeSync, openSync, readFileSync, readSync, writeFileSync } from "node:fs"
import { pathToFileURL } from "node:url"

import { assertSyntheticAddressSpans, assertTrainingRowPrivacy } from "./privacy_guard.mjs"

function inspect(path) {
  const fd = openSync(path, "r")
  const buf = Buffer.allocUnsafe(65_536)
  const hash = createHash("sha256")
  const decoder = new TextDecoder("utf-8")
  let rows = 0
  let lineNumber = 0
  let carry = ""
  const processLine = (line) => {
    lineNumber += 1
    if (!line.trim()) return
    const row = JSON.parse(line)
    assertTrainingRowPrivacy(row.tokens, `${path}:${lineNumber}`)
    assertSyntheticAddressSpans(row.tokens, row.tags, `${path}:${lineNumber}`)
    rows += 1
  }
  try {
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null)
      if (n === 0) break
      const slice = buf.subarray(0, n)
      hash.update(slice)
      const combined = carry + decoder.decode(slice, { stream: true })
      let pos = 0
      for (;;) {
        const nl = combined.indexOf("\n", pos)
        if (nl < 0) break
        processLine(combined.slice(pos, nl))
        pos = nl + 1
      }
      carry = combined.slice(pos)
    }
    const tail = carry + decoder.decode()
    if (tail) processLine(tail)
  } finally {
    closeSync(fd)
  }
  return { rows, sha256: hash.digest("hex") }
}

function sha256(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex")
}

export function assertSourceManifest(manifest, generatorSha256, splits) {
  if (
    manifest.schemaVersion !== 1 ||
    manifest.dataPolicy !== "synthetic-task-data-only" ||
    manifest.addressPolicy !== "explicit-synthetic-marker" ||
    manifest.generatedBy !== "training/generate_data.mjs" ||
    manifest.generatorSha256 !== generatorSha256
  ) {
    throw new Error(
      "Training source manifest does not match the current synthetic generator; regenerate the data",
    )
  }
  for (const [name, actual] of Object.entries(splits)) {
    const expected = manifest[name]
    if (!expected || expected.rows !== actual.rows || expected.sha256 !== actual.sha256) {
      throw new Error(
        `${name} data no longer matches the generator source manifest; refusing to attest it`,
      )
    }
  }
}

function main() {
  const train = inspect("data/train.jsonl")
  const validation = inspect("data/val.jsonl")
  const manifestBytes = readFileSync("data/source-manifest.json")
  const manifest = JSON.parse(manifestBytes.toString("utf8"))
  const manifestSha256 = createHash("sha256").update(manifestBytes).digest("hex")
  assertSourceManifest(manifest, sha256("generate_data.mjs"), { train, validation })

  const attestation = {
    schemaVersion: 2,
    dataPolicy: "synthetic-task-data-only",
    addressPolicy: "explicit-synthetic-marker",
    taskSpecificTrainingSources: ["training/generate_data.mjs"],
    excludedSources: [
      "Flashback",
      "Familjeliv",
      "SIC2",
      "SUCX 3.0 NER",
      "Swedish NER Corpus",
      "MASSIVE",
      "MultiCoNER v2",
    ],
    baseModel: {
      id: "KBLab/bert-base-swedish-cased",
      revision: "ce7c3424687f042f1320e0528293d492c82918c4",
      license: "cc0-1.0",
    },
    generator: {
      sha256: manifest.generatorSha256,
      seed: manifest.seed,
      configuration: manifest.configuration,
    },
    sourceManifestSha256: manifestSha256,
    auditCode: {
      privacyGuardSha256: sha256("privacy_guard.mjs"),
      dataAuditSha256: sha256("audit_data.mjs"),
      attestationBuilderSha256: sha256("privacy_attestation.mjs"),
      attestationVerifierSha256: sha256("verify_attestation.mjs"),
    },
    train,
    validation,
  }

  const output = process.argv[2] ?? "data/privacy-attestation.json"
  writeFileSync(output, `${JSON.stringify(attestation, null, 2)}\n`)
  console.log(
    `privacy attestation: synthetic-only, ${attestation.train.rows} train + ${attestation.validation.rows} validation rows`,
  )
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main()
