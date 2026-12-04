#!/usr/bin/env node
/**
 * Executable repo invariants converted from unstructured AGENTS.md prose:
 *   1. Direct-on-main workflow (blocks feature/agent branches; detached HEAD & CI allowed).
 *   2. pnpm-only package manager (no npm/bun/yarn lockfiles).
 *   3. docs/layers.svg <-> apps/demo/public/layers.svg byte parity.
 *   4. English-only .changeset/*.md entries (code-quoted identifiers allowed).
 *   5. @huggingface/transformers _get_file_metadata body-cancel patch carryover.
 */
import { execFileSync } from "node:child_process"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)))

const FORBIDDEN_LOCKFILES = ["package-lock.json", "bun.lock", "bun.lockb", "yarn.lock"]

const SWEDISH_PROSE_WORDS =
  /\b(?:och|för|med|som|inte|ett|denna|dessa|stöd|lägger|fixar|ändrar|uppdaterar|borttagen|hanterar|använder|svenska)\b/i

const PINNED_TRANSFORMERS_VERSION = "4.2.0"

/** Pure check: work directly on `main` unless detached, CI, or explicitly overridden. */
export function checkBranchPolicy({ ci, branch, allowBranch }) {
  if (ci || allowBranch || !branch || branch === "main") return []
  return [
    `current git branch is "${branch}"; work directly on "main" (never create task/feature branches; set MASKERA_ALLOW_BRANCH=1 only if explicitly requested)`,
  ]
}

/** Pure check: only pnpm lockfiles are permitted in this monorepo. */
export function checkPackageManagerLockfiles({ packageManager, presentForbiddenLockfiles }) {
  const errors = []
  if (typeof packageManager !== "string" || !packageManager.startsWith("pnpm@")) {
    errors.push(
      `root package.json packageManager is "${packageManager ?? "missing"}", expected "pnpm@..."`,
    )
  }
  for (const file of presentForbiddenLockfiles) {
    errors.push(
      `forbidden lockfile "${file}" found; use pnpm only in maskera (pnpm-lock.yaml is hashed by scripts/benchmark-contract.mjs)`,
    )
  }
  return errors
}

/** Pure check: docs/layers.svg and apps/demo/public/layers.svg must stay byte-identical. */
export function checkLayersSvgParity({ docsBytes, demoBytes }) {
  if (docsBytes === null) return ["missing docs/layers.svg"]
  if (demoBytes === null) return ["missing apps/demo/public/layers.svg"]
  if (!docsBytes.equals(demoBytes)) {
    return [
      "docs/layers.svg and apps/demo/public/layers.svg differ; keep them byte-identical and re-derive apps/demo/public/layers-sv*.svg",
    ]
  }
  return []
}

/** Strip YAML frontmatter and fenced/inline code before language-checking a changeset. */
function stripChangesetCodeAndFrontmatter(markdown) {
  const withoutFrontmatter = markdown.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "")
  const withoutFences = withoutFrontmatter.replace(/```[\s\S]*?```/g, " ")
  return withoutFences.replace(/`[^`\n]+`/g, " ")
}

/** Pure check: .changeset/*.md prose must be English (published verbatim into CHANGELOGs). */
export function checkChangesetsEnglish(files) {
  const errors = []
  for (const { name, content } of files) {
    const prose = stripChangesetCodeAndFrontmatter(content)
    const hasDiacritic = /[åäöÅÄÖ]/.test(prose)
    const swedishWord = prose.match(SWEDISH_PROSE_WORDS)?.[0]
    if (hasDiacritic || swedishWord) {
      const reason = swedishWord ? `Swedish word "${swedishWord}"` : "Swedish diacritics (å/ä/ö)"
      errors.push(
        `.changeset/${name} contains ${reason}; write changesets in English (wrap Swedish detector identifiers like \`postnummer\` in backticks)`,
      )
    }
  }
  return errors
}

/**
 * Pure check: ensure the _get_file_metadata body-cancel patch for @huggingface/transformers
 * is carried forward until fixed upstream and smoke-tested in a fresh Chrome profile.
 */
export function checkTransformersPatch({ patchedDependencies, patchContent }) {
  const key = Object.keys(patchedDependencies ?? {}).find((k) =>
    k.startsWith("@huggingface/transformers@"),
  )
  if (!key) {
    return [
      `@huggingface/transformers patch entry missing from pnpm.patchedDependencies (expected body-cancel fix in _get_file_metadata; if fixed upstream, smoke-test in a fresh/incognito Chrome profile against maskera.dev before updating checkTransformersPatch)`,
    ]
  }
  const version = key.slice("@huggingface/transformers@".length)
  if (version !== PINNED_TRANSFORMERS_VERSION) {
    return [
      `@huggingface/transformers bumped to ${version} (guard expects ${PINNED_TRANSFORMERS_VERSION}); carry forward the _get_file_metadata response.body?.cancel() fix (PR #1664 can drop after 4.2.0), smoke-test fresh Chrome against deployed site, then update PINNED_TRANSFORMERS_VERSION in scripts/harness/repo-invariants.mjs`,
    ]
  }
  if (!patchContent?.includes("await response.body?.cancel()")) {
    return [
      `patch "${patchedDependencies[key]}" is missing the _get_file_metadata \`await response.body?.cancel()\` fix required for fresh Chrome profiles (net::ERR_CACHE_WRITE_FAILURE)`,
    ]
  }
  return []
}

function currentGitBranch(root) {
  try {
    return execFileSync("git", ["symbolic-ref", "--quiet", "--short", "HEAD"], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim()
  } catch {
    return null
  }
}

function findForbiddenLockfiles(root) {
  const found = []
  const searchDirs = [root]
  for (const group of ["packages", "apps", "examples"]) {
    const groupDir = join(root, group)
    if (!existsSync(groupDir)) continue
    for (const entry of readdirSync(groupDir, { withFileTypes: true })) {
      if (entry.isDirectory()) searchDirs.push(join(groupDir, entry.name))
    }
  }
  for (const dir of searchDirs) {
    for (const name of FORBIDDEN_LOCKFILES) {
      const full = join(dir, name)
      if (existsSync(full)) {
        found.push(full.slice(root.length + 1))
      }
    }
  }
  return found.sort()
}

export function auditRepoInvariants(root = ROOT, env = process.env) {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"))
  const docsLayersPath = join(root, "docs", "layers.svg")
  const demoLayersPath = join(root, "apps", "demo", "public", "layers.svg")
  const changesetDir = join(root, ".changeset")
  const changesetFiles = existsSync(changesetDir)
    ? readdirSync(changesetDir)
        .filter((name) => name.endsWith(".md") && name.toLowerCase() !== "readme.md")
        .sort()
        .map((name) => ({ name, content: readFileSync(join(changesetDir, name), "utf8") }))
    : []

  const patchedDeps = pkg.pnpm?.patchedDependencies ?? {}
  const transformersKey = Object.keys(patchedDeps).find((k) =>
    k.startsWith("@huggingface/transformers@"),
  )
  const patchFile = transformersKey ? join(root, patchedDeps[transformersKey]) : null
  const patchContent = patchFile && existsSync(patchFile) ? readFileSync(patchFile, "utf8") : null

  return [
    ...checkBranchPolicy({
      ci: Boolean(env.CI || env.VERCEL),
      branch: currentGitBranch(root),
      allowBranch: env.MASKERA_ALLOW_BRANCH === "1",
    }),
    ...checkPackageManagerLockfiles({
      packageManager: pkg.packageManager,
      presentForbiddenLockfiles: findForbiddenLockfiles(root),
    }),
    ...checkLayersSvgParity({
      docsBytes: existsSync(docsLayersPath) ? readFileSync(docsLayersPath) : null,
      demoBytes: existsSync(demoLayersPath) ? readFileSync(demoLayersPath) : null,
    }),
    ...checkChangesetsEnglish(changesetFiles),
    ...checkTransformersPatch({
      patchedDependencies: patchedDeps,
      patchContent,
    }),
  ]
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const errors = auditRepoInvariants(ROOT, process.env)
  if (errors.length > 0) {
    for (const err of errors) console.error(`repo-invariants: ${err}`)
    process.exit(1)
  }
}
