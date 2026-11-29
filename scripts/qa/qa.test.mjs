import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { scanTextForSecrets } from "./check-secrets.mjs"

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..")

test("secret scanner flags live keys and private key blocks while ignoring clean code", () => {
  const clean = scanTextForSecrets('const greeting = "Hej världen"\nexport const x = 42\n')
  assert.equal(clean.length, 0)

  const liveStripe = scanTextForSecrets(
    `const k = "${["sk", "live", "99aBcDeFgHiJkLmNoPqRsTuVw"].join("_")}"`,
  )
  assert.equal(liveStripe.length, 1)
  assert.equal(liveStripe[0].rule, "Stripe live secret key")

  const begin = ["-----BEGIN ", "PRIVATE KEY-----"].join("")
  const end = ["-----END ", "PRIVATE KEY-----"].join("")
  const privKey = scanTextForSecrets(`${begin}\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcw\n${end}`)
  assert.equal(privKey.length, 1)
  assert.equal(privKey[0].rule, "Private key block")

  const ghToken = scanTextForSecrets(
    `token="${["ghp", "AbCdEfGhIjKlMnOpQrStUvWxYz9876543219"].join("_")}"`,
  )
  assert.equal(ghToken.length, 1)
  assert.equal(ghToken[0].rule, "GitHub PAT")
})

test("qa-baselines.json stays aligned with benchmark-release.json model artifact bytes", () => {
  const qa = JSON.parse(readFileSync(join(ROOT, "docs/qa-baselines.json"), "utf8"))
  const bench = JSON.parse(readFileSync(join(ROOT, "docs/benchmark-release.json"), "utf8"))
  assert.equal(qa.modelQuality.release, bench.release)
  assert.equal(qa.modelQuality.model, bench.artifact.model)
  assert.equal(qa.modelQuality.onnxBytes, bench.artifact.bytes)
})

test("package.json exposes every required standard QA release-gate command", () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"))
  for (const script of [
    "test:quick",
    "test:full",
    "test:e2e",
    "test:security",
    "test:performance",
    "test:compatibility",
    "audit:production",
    "release:verify",
  ]) {
    assert.equal(typeof pkg.scripts[script], "string", `Missing root script ${script}`)
  }
})
