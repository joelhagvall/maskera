import assert from "node:assert/strict"
import { globSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import vm from "node:vm"
import ts from "typescript"

/**
 * Attacks every regex literal in shipped source with short repeated strings.
 * 60 characters is microseconds for a linear or quadratic regex and minutes for an
 * exponential one, so the timeout separates them without depending on CPU speed.
 */
const ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)))
const CHARS = 60
const TIMEOUT_MS = 250
const COMMON_UNITS = ["a", "A", "1", " ", "\n", "-", ".", "_", "/", "a-", "a.", "a ", "--", "1 "]

function regexLiterals(fileName, source) {
  const found = []
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true)
  const visit = (node) => {
    if (ts.isRegularExpressionLiteral(node)) {
      const line = file.getLineAndCharacterOfPosition(node.getStart()).line + 1
      found.push({ literal: node.text, where: `${fileName}:${line}` })
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  return found
}

const context = vm.createContext({})

/** Returns the attack string that makes `literal` exceed the timeout, or null. */
function findExponentialAttack(literal) {
  context.re = vm.runInContext(literal, context)
  const words = literal.replace(/\\[a-zA-Z]/g, " ").match(/[\p{L}<>/:@!\-_.`'"=#%]+/gu) ?? []
  const own = [...new Set(words)].slice(0, 12)
  const units = new Set([...COMMON_UNITS, ...own, ...own.map((word) => `${word} `)])
  for (const prefix of ["", ...own.slice(0, 6)]) {
    for (const unit of units) {
      context.input = `${prefix}${unit.repeat(Math.ceil(CHARS / unit.length))}\u0001`
      try {
        vm.runInContext("re.lastIndex = 0; re.exec(input)", context, { timeout: TIMEOUT_MS })
      } catch (error) {
        if (error?.code !== "ERR_SCRIPT_EXECUTION_TIMEOUT") throw error
        return context.input
      }
    }
  }
  return null
}

test("detects the overlapping hyphen group that once froze the proxy", () => {
  assert.notEqual(findExponentialAttack(String.raw`/^[a-z0-9_.-]+(?:-[a-z0-9_.-]+)+\s/`), null)
  assert.equal(findExponentialAttack(String.raw`/^[a-z0-9_.-][a-z0-9_.]*-[a-z0-9_.-]+\s/`), null)
})

test("no shipped regex literal backtracks exponentially", () => {
  const files = globSync("{packages/*/src,apps/demo/src,apps/demo/worker}/**/*.{ts,tsx}", {
    cwd: ROOT,
  })
  const literals = new Map()
  for (const file of files) {
    for (const { literal, where } of regexLiterals(file, readFileSync(resolve(ROOT, file), "utf8")))
      if (!literals.has(literal)) literals.set(literal, where)
  }
  assert.ok(literals.size > 100, `only found ${literals.size} regex literals`)

  const unsafe = []
  for (const [literal, where] of literals) {
    const attack = findExponentialAttack(literal)
    if (attack) unsafe.push(`${where} ${literal}\n    hangs on ${JSON.stringify(attack)}`)
  }
  assert.deepEqual(
    unsafe,
    [],
    "Rewrite so a repeated group cannot match its own separator, e.g. [a-z.]*-[a-z.-]+",
  )
})
