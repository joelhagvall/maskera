import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { resolve } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const REPO_ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)))

/**
 * Only public verification artifacts, release eval sets, benchmark runners,
 * and the Hugging Face model card may be tracked under training/ in the public
 * maskera repository. All R&D training scripts, synthetic data generators,
 * presets, and experiment logs belong in the private sibling repo
 * ../maskera-training.
 */
const ALLOWED_PUBLIC_TRAINING_PATHS = new Set([
  "training/.gitignore",
  "training/README.md",
  "training/benchmark-requirements.txt",
  "training/benchmark_bardsai_v20.py",
  "training/benchmark_competitors.py",
  "training/benchmark_privacy_filter_v20.py",
  "training/benchmark_suc3_external_v20.py",
  "training/check_address_eval_leak.mjs",
  "training/check_address_eval_leak.test.mjs",
  "training/eval/gold.txt",
  "training/eval/homograph-names.txt",
  "training/eval/rare-surnames-legacy.txt",
  "training/eval/rare-surnames.txt",
  "training/lexicon/homograph-first-names.txt",
  "training/maskera-sv-ner-card/NOTICE",
  "training/maskera-sv-ner-card/README.md",
  "training/privacy_attestation.mjs",
  "training/privacy_attestation.test.mjs",
  "training/privacy_guard.mjs",
  "training/privacy_guard.test.mjs",
  "training/verify_attestation.mjs",
])

test("public maskera tracks only allowlisted verification and benchmark files under training/", () => {
  const tracked = execFileSync("git", ["ls-files", "training/"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  })
    .split(/\r?\n/)
    .filter(Boolean)

  const forbidden = tracked.filter((path) => !ALLOWED_PUBLIC_TRAINING_PATHS.has(path))
  assert.deepEqual(
    forbidden,
    [],
    `Private R&D training files must live in sibling private repo ../maskera-training, not in public maskera:\n${forbidden.join("\n")}`,
  )
})
