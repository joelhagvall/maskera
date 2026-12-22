import { readFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { JSDOM } from "jsdom"
import { describe, expect, it } from "vitest"

const TEST_DIR = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(TEST_DIR, "../../..")

function parseSemver(version: string): [number, number, number] {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(version)
  if (!match) {
    throw new Error(`Unable to parse semver from "${version}"`)
  }
  return [Number(match[1]), Number(match[2]), Number(match[3])]
}

function isVulnerableToGhsaWp8c(version: string): boolean {
  const [major, minor, patch] = parseSemver(version)
  if (major === 7) return true
  if (major === 8 && (minor < 1 || (minor === 1 && patch < 1))) return true
  return false
}

function resolvedParse5VersionsFromLockfile(lockfileSource: string): string[] {
  const versions: string[] = []
  let inPackages = false
  for (const line of lockfileSource.split(/\r?\n/)) {
    if (line === "packages:") {
      inPackages = true
      continue
    }
    if (inPackages && line.length > 0 && !line.startsWith(" ")) {
      break
    }
    if (!inPackages) continue
    const match = /^ {2}['"]?parse5@(\d+\.\d+\.\d+(?:[-+][^'":\s]+)?)['"]?:\s*$/.exec(line)
    if (match) versions.push(match[1])
  }
  return versions
}

describe("parse5 low-surrogate security (GHSA-wp8c-jm64-5g84)", () => {
  it("resolves patched parse5 (>=8.1.1) in pnpm-lock.yaml", () => {
    const lockfile = readFileSync(join(REPO_ROOT, "pnpm-lock.yaml"), "utf8")
    const parse5Versions = resolvedParse5VersionsFromLockfile(lockfile)
    expect(parse5Versions.length).toBeGreaterThan(0)
    for (const version of parse5Versions) {
      expect(
        isVulnerableToGhsaWp8c(version),
        `Resolved parse5@${version} is vulnerable to GHSA-wp8c-jm64-5g84 (>=7.0.0 <8.1.1)`,
      ).toBe(false)
    }
  })

  it("parses HTML with consecutive low surrogates without throwing RangeError", () => {
    const payloads = [
      "<p>\uDC00\uDC00</p>",
      '<a title="\uDC00\uDFFF">link</a>',
      "<!--\uDC01\uDC02-->",
      "<\uDC00\uDC00>body",
    ]

    for (const html of payloads) {
      expect(() => new JSDOM(html)).not.toThrow()
    }

    const validPair = new JSDOM("<p>\uD83D\uDE00</p>")
    expect(validPair.window.document.querySelector("p")?.textContent).toBe("\uD83D\uDE00")
  })
})
