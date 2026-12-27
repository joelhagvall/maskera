/**
 * Guards the commands the git hooks and the root `test` script run, so a gate
 * cannot be switched off silently (2026-11-27: shuffle was never on).
 */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const ROOT = fileURLToPath(new URL("../..", import.meta.url))
const read = (path) => readFileSync(join(ROOT, path), "utf8")
const scripts = JSON.parse(read("package.json")).scripts
const preCommit = read(".githooks/pre-commit")
const prePush = read(".githooks/pre-push")

/** Lines that hand flags to a pnpm script through a literal `--`. */
function pnpmDoubleDashLines(text) {
  return text.split("\n").filter((line) => /\bpnpm\b[^&|;\n]*\s--\s+--?\w/.test(line))
}

test("pnpmDoubleDashLines finds `pnpm ... -- --flag` and nothing else", () => {
  assert.equal(pnpmDoubleDashLines("pnpm -r test -- --sequence.shuffle").length, 1)
  assert.equal(pnpmDoubleDashLines("pnpm -r test --sequence.shuffle").length, 0)
  assert.equal(pnpmDoubleDashLines("git diff -- file && pnpm lint").length, 0)
})

test("no pnpm command passes flags through a literal --", () => {
  const offenders = [
    ...Object.entries(scripts).flatMap(([name, cmd]) =>
      pnpmDoubleDashLines(cmd).map((line) => `package.json "${name}": ${line}`),
    ),
    ...pnpmDoubleDashLines(preCommit).map((line) => `.githooks/pre-commit: ${line}`),
    ...pnpmDoubleDashLines(prePush).map((line) => `.githooks/pre-push: ${line}`),
  ]
  assert.deepEqual(
    offenders,
    [],
    "pnpm 10 forwards `--` to the script, so vitest ignores every flag after it. " +
      "Write `pnpm -r test --sequence.shuffle` without the `--`.",
  )
})

test("the root test script and pre-push run vitest in random order", () => {
  assert.match(scripts.test, /pnpm -r test --sequence\.shuffle/)
  assert.match(prePush, /pnpm -r test --sequence\.shuffle/)
})

test("pre-commit runs the identifier and training privacy guards", () => {
  assert.match(preCommit, /scripts\/check-fixture-identifiers\.mjs/)
  assert.match(preCommit, /training\/privacy_guard\.test\.mjs/)
  assert.match(preCommit, /training\/privacy_attestation\.test\.mjs/)
})

test("the prova receipt hint suggests commands that run", () => {
  const hint = read("scripts/harness/prova-receipt.mjs")
  const commands = [...hint.matchAll(/`(pnpm run prova[^`]*)`/g)].map((m) => m[1])
  assert.ok(commands.length > 0)
  for (const command of commands) {
    assert.doesNotMatch(command, /\s--\s/, `${command}: pnpm forwards a literal --`)
    const lang = command.match(/--lang=(\w+)/)?.[1] ?? "sv"
    for (const path of command.match(/--only=(\S+)/)?.[1].split(",") ?? []) {
      const english = path === "/en" || path.startsWith("/en/")
      assert.ok(
        lang === "all" || (lang === "en") === english,
        `${command}: ${path} needs --lang=${english ? "en" : "sv"}`,
      )
    }
  }
})

test("demo audits fail instead of testing another server on a busy preview port", () => {
  const demo = JSON.parse(read("apps/demo/package.json")).scripts
  assert.match(demo.preview, /--port 4173 --strictPort/)
  for (const [name, script] of Object.entries(demo)) {
    if (script.includes("start-server-and-test preview")) {
      assert.match(script, /http:\/\/127\.0\.0\.1:4173 /, `${name} waits on the preview port`)
    }
  }
})

test("pre-push runs prova over every sitemap page when apps/demo changes", () => {
  assert.match(prePush, /scripts\/harness\/prova\.mjs --no-build --lang=all --only=(\s|$)/m)
})

test("pre-push builds and runs @maskera/mcp E2E, harnesses, and pack when MCP or core packages change", () => {
  assert.match(prePush, /scripts\/harness\/affected\.mjs/)
  assert.match(prePush, /pnpm --filter @maskera\/mcp\.\.\. build/)
  assert.match(prePush, /pnpm run test:mcp:e2e/)
  assert.match(prePush, /pnpm run test:mcp:harnesses/)
  assert.match(prePush, /pnpm run test:mcp:pack/)
  assert.doesNotMatch(prePush, /test:mcp:harnesses[^\n]*--live/)
})

test("hooks and release script enforce secret scan, demo privacy E2E and performance baselines", () => {
  const releaseScript = read("scripts/harness/release.mjs")
  assert.match(preCommit, /scripts\/qa\/check-secrets\.mjs/)
  assert.match(prePush, /scripts\/qa\/check-secrets\.mjs/)
  assert.match(prePush, /pnpm --filter @maskera\/demo test:e2e/)
  assert.match(prePush, /pnpm run test:performance/)
  assert.match(releaseScript, /"check:secrets"/)
  assert.match(releaseScript, /"test:performance"/)
})

test("pre-commit, pre-push, test, and lint run repo-invariants", () => {
  assert.match(preCommit, /scripts\/harness\/repo-invariants\.mjs/)
  assert.match(prePush, /scripts\/harness\/repo-invariants\.mjs/)
  assert.match(scripts.test, /pnpm check:invariants/)
  assert.match(scripts.lint, /pnpm check:invariants/)
})

test("pre-push falls back to system Chrome on macOS when PUPPETEER_EXECUTABLE_PATH is unset", () => {
  assert.match(prePush, /PUPPETEER_EXECUTABLE_PATH/)
  assert.match(prePush, /Google Chrome\.app\/Contents\/MacOS\/Google Chrome/)
})
