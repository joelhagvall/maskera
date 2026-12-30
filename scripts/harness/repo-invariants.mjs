#!/usr/bin/env node
/**
 * Executable repo invariants converted from unstructured AGENTS.md prose:
 *   1. Direct-on-main workflow (blocks feature/agent branches; detached HEAD & CI allowed).
 *   2. pnpm-only package manager (no npm/bun/yarn lockfiles).
 *   3. docs/layers.svg <-> apps/demo/public/layers.svg byte parity.
 *   4. English-only .changeset/*.md entries (code-quoted identifiers allowed).
 *   5. @huggingface/transformers _get_file_metadata body-cancel patch carryover.
 *   6. Local AGENTS.md size ratchet (only lowers).
 *   7. No dormant Maskera hosted-Gateway copy in public docs/entry points.
 *   8. No em dashes (\u2014) in docs, agent instructions, or mcp/files/demo/harness code & tests.
 *   9. No obsolete benchmark-independent-v<old>.json imports in apps/demo.
 *  10. Mandatory fuzz/state-machine test coverage for every @maskera/files parser,
 *      apps/demo worker handler, and @maskera/mcp registered tool.
 *  11. pnpm-lock.yaml overrides and patchedDependencies parity with root package.json.
 *  12. NOTICE attribution parity with docs/TRANSPARENCY.md teachers and live model revision.
 */
import { execFileSync } from "node:child_process"
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { basename, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import YAML from "yaml"

const ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)))

const FORBIDDEN_LOCKFILES = ["package-lock.json", "bun.lock", "bun.lockb", "yarn.lock"]

const SWEDISH_PROSE_WORDS =
  /\b(?:och|för|med|som|inte|ett|denna|dessa|stöd|lägger|fixar|ändrar|uppdaterar|borttagen|hanterar|använder|svenska)\b/i

const PINNED_TRANSFORMERS_VERSION = "4.2.0"

/** Byte budgets for local agent instructions (ratchet: only lower, never raise). */
export const MAX_AGENTS_MD_BYTES = 500
export const MAX_OUTREACH_AGENTS_MD_BYTES = 300

const PUBLIC_GATEWAY_CHECK_FILES = [
  "README.md",
  "docs/TRANSPARENCY.md",
  "docs/PRODUCTION.md",
  "apps/demo/public/llms.txt",
  "apps/demo/index.html",
]

const DORMANT_GATEWAY_RE =
  /(?:\bmaskera\s+gateway\b|\/api\/v1\/mask\b|(?<!\bno\s)(?<!\ba\s)\bhosted\s+masking(?:\s+api|\s+service|\s+server)?\b)/i

const STALE_BENCH_IMPORT_RE = /benchmark-independent-v\d+\.json/g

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

/**
 * Pure check: pnpm-lock.yaml overrides and patchedDependencies must match root package.json
 * so `pnpm install --frozen-lockfile` never fails in CI or nightly runs.
 */
export function checkLockfileConfigParity({
  lockfilePresent = true,
  packageOverrides,
  lockfileOverrides,
  packagePatchedDeps,
  lockfilePatchedDeps,
}) {
  if (!lockfilePresent) {
    return ["missing pnpm-lock.yaml"]
  }
  const errors = []
  const pkgOverrides = packageOverrides ?? {}
  const lockOverrides = lockfileOverrides ?? {}
  const allOverrideKeys = new Set([...Object.keys(pkgOverrides), ...Object.keys(lockOverrides)])
  for (const key of [...allOverrideKeys].sort()) {
    const inPkg = Object.hasOwn(pkgOverrides, key)
    const inLock = Object.hasOwn(lockOverrides, key)
    if (!inPkg) {
      errors.push(
        `pnpm-lock.yaml has stale override "${key}": "${lockOverrides[key]}" missing from package.json; run "pnpm install --no-frozen-lockfile"`,
      )
    } else if (!inLock) {
      errors.push(
        `package.json pnpm.overrides has "${key}": "${pkgOverrides[key]}" missing from pnpm-lock.yaml; run "pnpm install --no-frozen-lockfile"`,
      )
    } else if (String(pkgOverrides[key]) !== String(lockOverrides[key])) {
      errors.push(
        `pnpm.overrides["${key}"] is "${pkgOverrides[key]}" in package.json but "${lockOverrides[key]}" in pnpm-lock.yaml; run "pnpm install --no-frozen-lockfile"`,
      )
    }
  }

  const pkgPatches = packagePatchedDeps ?? {}
  const lockPatches = lockfilePatchedDeps ?? {}
  const allPatchKeys = new Set([...Object.keys(pkgPatches), ...Object.keys(lockPatches)])
  for (const key of [...allPatchKeys].sort()) {
    const inPkg = Object.hasOwn(pkgPatches, key)
    const inLock = Object.hasOwn(lockPatches, key)
    const lockEntry = lockPatches[key]
    const lockPath = typeof lockEntry === "string" ? lockEntry : lockEntry?.path
    if (!inPkg) {
      errors.push(
        `pnpm-lock.yaml has stale patchedDependencies entry "${key}" missing from package.json; run "pnpm install --no-frozen-lockfile"`,
      )
    } else if (!inLock) {
      errors.push(
        `package.json pnpm.patchedDependencies has "${key}" missing from pnpm-lock.yaml; run "pnpm install --no-frozen-lockfile"`,
      )
    } else if (String(pkgPatches[key]) !== String(lockPath ?? "")) {
      errors.push(
        `pnpm.patchedDependencies["${key}"] is "${pkgPatches[key]}" in package.json but "${lockPath ?? ""}" in pnpm-lock.yaml; run "pnpm install --no-frozen-lockfile"`,
      )
    }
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

/** Pure check: any biome-ignore / @ts-expect-error / @ts-expect-error comment must explain why. */
export function checkSuppressionReasons(files) {
  const errors = []
  const tsSuppressionRe = /\/\/\s*(?:@ts-expect-error|@ts-ignore)(.*)$/
  const biomeSuppressionRe = /\/\/\s*biome-ignore(?:-all|-start|-end)?\s+([^:]*?)(?::(.*))?$/
  for (const { path: relPath, content } of files) {
    if (
      relPath === "scripts/harness/repo-invariants.mjs" ||
      relPath === "scripts/harness/repo-invariants.test.mjs"
    ) {
      continue
    }
    const lines = content.split("\n")
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i] ?? ""
      const prevLine = (lines[i - 1] ?? "").trim()
      const prevIsDirective = tsSuppressionRe.test(prevLine) || biomeSuppressionRe.test(prevLine)
      const hasPrevComment = !prevIsDirective && prevLine.startsWith("//") && prevLine.length > 6

      const tsMatch = line.match(tsSuppressionRe)
      if (tsMatch) {
        const trailing = (tsMatch[1] ?? "").replace(/^[\s:,-]+/, "").trim()
        if (trailing.length < 4 && !hasPrevComment) {
          errors.push(
            `${relPath}:${i + 1}: lint/type suppression lacks a reason (append "-- <why>" or add a comment line above)`,
          )
        }
        continue
      }

      const biomeMatch = line.match(biomeSuppressionRe)
      if (biomeMatch) {
        const reason = (biomeMatch[2] ?? "").replace(/^[\s:,-]+/, "").trim()
        if (reason.length < 4 && !hasPrevComment) {
          errors.push(
            `${relPath}:${i + 1}: biome-ignore suppression lacks a reason after ":" (or a comment line above)`,
          )
        }
      }
    }
  }
  return errors
}

/** Pure check: relative markdown links inside tracked docs must resolve to existing, non-ignored paths. */
export function checkMarkdownRelativeLinks(files, rootDir = ROOT, { nonIgnoredPaths = null } = {}) {
  const errors = []
  const normalizedRoot = resolve(rootDir)
  for (const { path: relPath, content } of files) {
    const stripped = content.replace(/```[\s\S]*?```/g, "")
    const baseDir = resolve(normalizedRoot, relPath, "..")
    for (const match of stripped.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)) {
      const href = match[1].trim().split(/\s+/)[0]
      if (!href || /^(?:https?:|mailto:|tel:|file:|#)/i.test(href)) continue
      const target = href.split("#")[0].split("?")[0]
      if (!target) continue
      const resolvedTarget = resolve(baseDir, target)
      if (!existsSync(resolvedTarget)) {
        errors.push(`${relPath} has broken relative markdown link "${href}"`)
        continue
      }
      if (nonIgnoredPaths !== null) {
        const prefix = `${normalizedRoot}/`
        if (resolvedTarget.startsWith(prefix)) {
          const targetRel = resolvedTarget.slice(prefix.length).replaceAll("\\", "/")
          if (!nonIgnoredPaths.has(targetRel)) {
            errors.push(
              `${relPath} links to gitignored path "${href}" (will break on fresh clones/CI; use a plain code span instead)`,
            )
          }
        }
      }
    }
  }
  return errors
}

/** Pure check: every layers*.svg variant must report the live model's rounded MB size. */
export function checkLayersSvgModelSize({ expectedMb, svgFiles }) {
  const errors = []
  const expectedLabel = `${expectedMb} MB`
  for (const { path, content } of svgFiles) {
    if (content === null) {
      errors.push(`missing ${path}`)
      continue
    }
    const mbMatches = [...content.matchAll(/\b(\d+)\s*MB\b/g)].map((m) => Number(m[1]))
    if (mbMatches.length === 0) {
      errors.push(`${path} does not state model size (expected "${expectedLabel}")`)
      continue
    }
    const wrong = [...new Set(mbMatches.filter((n) => n !== expectedMb))]
    if (wrong.length > 0) {
      errors.push(
        `${path} states stale model size ${wrong.map((n) => `${n} MB`).join(", ")} (expected "${expectedLabel}" from docs/benchmark-release.json)`,
      )
    }
  }
  return errors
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

/** Pure check: local AGENTS.md files must stay within their byte ratchet cap. */
export function checkAgentsMdBudget({
  agentsBytes,
  outreachAgentsBytes,
  maxAgentsBytes = MAX_AGENTS_MD_BYTES,
  maxOutreachBytes = MAX_OUTREACH_AGENTS_MD_BYTES,
}) {
  const errors = []
  if (typeof agentsBytes === "number" && agentsBytes > maxAgentsBytes) {
    errors.push(
      `AGENTS.md is ${agentsBytes} B, exceeding budget ${maxAgentsBytes} B (+${agentsBytes - maxAgentsBytes} B); convert rules into executable checks and prune prose instead of raising the budget`,
    )
  }
  if (typeof outreachAgentsBytes === "number" && outreachAgentsBytes > maxOutreachBytes) {
    errors.push(
      `docs/outreach/AGENTS.md is ${outreachAgentsBytes} B, exceeding budget ${maxOutreachBytes} B (+${outreachAgentsBytes - maxOutreachBytes} B)`,
    )
  }
  return errors
}

/** Pure check: public docs and entry points must not advertise dormant Maskera hosted Gateway. */
export function checkNoDormantGatewayCopy(files) {
  const errors = []
  for (const { path, content } of files) {
    const lines = content.split(/\r?\n/)
    for (let i = 0; i < lines.length; i++) {
      if (DORMANT_GATEWAY_RE.test(lines[i])) {
        errors.push(
          `${path}:${i + 1} references dormant Maskera Gateway or hosted masking; Gateway is dormant behind 404`,
        )
      }
    }
  }
  return errors
}

/** Pure check: no em dashes (U+2014) in repo prose, docs, or agent instructions. */
export function checkNoEmDashes(files) {
  const errors = []
  for (const { path, content } of files) {
    const lines = content.split(/\r?\n/)
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].includes("\u2014")) {
        errors.push(
          `${path}:${i + 1} contains an em dash (U+2014); use punctuation or a hyphen instead`,
        )
      }
    }
  }
  return errors
}

/** Pure check: apps/demo source and tests must import only the active independent benchmark JSON. */
export function checkNoStaleBenchmarkImports({ activeIndependentFile, files }) {
  const errors = []
  for (const { path, content } of files) {
    const matches = content.match(STALE_BENCH_IMPORT_RE)
    if (!matches) continue
    for (const ref of new Set(matches)) {
      if (ref !== activeIndependentFile) {
        errors.push(
          `${path} references stale "${ref}"; expected active "${activeIndependentFile}" from docs/benchmark-release.json`,
        )
      }
    }
  }
  return errors
}

/**
 * Pure check: every parser in packages/files/src, every Worker handler in apps/demo,
 * and every registered MCP tool in packages/mcp/src/server.ts must have associated
 * fuzz, property, or state-machine test coverage.
 */
export function checkSecuritySurfaceFuzzCoverage({
  filesParserModules,
  filesFuzzCorpus,
  demoWorkerModules,
  demoFuzzCorpus,
  mcpTools,
  mcpFuzzCorpus,
}) {
  const errors = []
  const parserCoverageHints = {
    detect: /detectFileFormat|detect/,
    office: /redactFile|docx|xlsx|office/i,
    pdf: /pdf|PDFDocument/i,
    verify: /verifyRedactedFile|verify/i,
    xml: /escapeXml|unescapeXml|extractXmlTextContainers|applyXmlContainerReplacements|unzipSafely/,
  }
  for (const mod of filesParserModules) {
    const stem = mod.replace(/\.ts$/, "")
    const pattern = parserCoverageHints[stem] ?? new RegExp(`\\b${stem}\\b`)
    if (!pattern.test(filesFuzzCorpus)) {
      errors.push(
        `packages/files/src/${mod} has no fuzz/property test coverage in packages/files/test/ (*fuzz*.test.ts or properties.test.ts)`,
      )
    }
  }

  for (const workerRel of demoWorkerModules) {
    const stem = basename(workerRel, ".ts").replace(/\.worker$/i, "")
    const escapedStem = stem.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    const covered = workerRel.startsWith("apps/demo/worker/")
      ? /worker/i.test(demoFuzzCorpus)
      : new RegExp(`${escapedStem}[.\\s_-]?worker`, "i").test(demoFuzzCorpus)
    if (!covered) {
      errors.push(
        `${workerRel} has no fuzz or state-machine test coverage in apps/demo/test/ (*fuzz*.test.ts* or *stateMachine*.test.ts*)`,
      )
    }
  }

  for (const toolName of mcpTools) {
    if (!mcpFuzzCorpus.includes(toolName)) {
      errors.push(
        `MCP tool "${toolName}" in packages/mcp/src/server.ts has no fuzz/state-machine test coverage in packages/mcp/test/ (*fuzz*.test.ts, properties.test.ts, or state-machines.test.ts)`,
      )
    }
  }
  return errors
}

/** Extract `org/model` ids declared on the `Base model boundary:` line of docs/TRANSPARENCY.md. */
export function extractTransparencyModelIds(transparencyMarkdown) {
  const line = transparencyMarkdown
    .split(/\r?\n/)
    .find((entry) => entry.includes("Base model boundary:"))
  if (!line) return []
  return [...new Set([...line.matchAll(/`([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)`/g)].map((m) => m[1]))]
}

/**
 * Pure check: shipped NOTICE files must list every base/teacher model declared in
 * docs/TRANSPARENCY.md, and packages/ner/NOTICE must state the pinned live model revision.
 */
export function checkNoticeAttributionParity({
  expectedModelIds,
  expectedModelRevision,
  noticeFiles,
}) {
  const errors = []
  if (!Array.isArray(expectedModelIds) || expectedModelIds.length === 0) {
    return ["docs/TRANSPARENCY.md is missing Base model boundary model ids"]
  }
  for (const { path, content, requireModelRevision = false } of noticeFiles) {
    if (content === null) {
      errors.push(`missing ${path}`)
      continue
    }
    for (const modelId of expectedModelIds) {
      if (!content.includes(modelId)) {
        errors.push(
          `${path} is missing base/teacher attribution "${modelId}" from docs/TRANSPARENCY.md`,
        )
      }
    }
    if (requireModelRevision && expectedModelRevision && !content.includes(expectedModelRevision)) {
      errors.push(
        `${path} is missing pinned model revision "${expectedModelRevision}" from docs/benchmark-release.json`,
      )
    }
  }
  return errors
}

function collectFilesRecursive(dir, root, filterFn, out = []) {
  if (!existsSync(dir)) return out
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist" || entry.name === "dist-ssr")
      continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      collectFilesRecursive(full, root, filterFn, out)
    } else if (filterFn(entry.name)) {
      const rel = full.slice(root.length + 1).replaceAll("\\", "/")
      out.push({ path: rel, content: readFileSync(full, "utf8") })
    }
  }
  return out
}

const EM_DASH_SURFACE_FILE_RE =
  /^(?:[^/]+\.md|apps\/demo\/public\/llms\.txt|packages\/(?:mcp|files)\/(?:src|test)\/[^/]+\.ts|apps\/demo\/(?:src|test)\/.+\.tsx?|scripts\/harness\/[^/]+\.mjs)$/

export function parseLockfileHeader(raw) {
  const cut = raw.search(/^(?:importers|packages|snapshots):/m)
  if (cut > 0) {
    const tail = raw.slice(cut)
    if (!/^(?:overrides|patchedDependencies):/m.test(tail)) {
      return YAML.parse(raw.slice(0, cut))
    }
  }
  return YAML.parse(raw)
}

function collectProseFilesForEmDashCheck(root, allRepoFiles = null) {
  const files = []
  const seen = new Set()
  const add = (rel) => {
    if (seen.has(rel)) return
    const full = join(root, rel)
    if (!existsSync(full) || statSync(full).isDirectory()) return
    seen.add(rel)
    files.push({ path: rel, content: readFileSync(full, "utf8") })
  }
  for (const localAgentFile of ["AGENTS.md", "docs/outreach/AGENTS.md"]) add(localAgentFile)
  let tracked = []
  if (allRepoFiles !== null) {
    for (const rel of allRepoFiles) {
      if (rel.endsWith(".md") || EM_DASH_SURFACE_FILE_RE.test(rel)) tracked.push(rel)
    }
  } else {
    try {
      tracked = execFileSync(
        "git",
        [
          "ls-files",
          "-co",
          "--exclude-standard",
          "--",
          "*.md",
          "apps/demo/public/llms.txt",
          "packages/mcp/src/*.ts",
          "packages/mcp/test/*.ts",
          "packages/files/src/*.ts",
          "packages/files/test/*.ts",
          "apps/demo/src/*.ts",
          "apps/demo/src/*.tsx",
          "apps/demo/src/**/*.ts",
          "apps/demo/src/**/*.tsx",
          "apps/demo/test/*.ts",
          "apps/demo/test/*.tsx",
          "scripts/harness/*.mjs",
        ],
        {
          cwd: root,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
        },
      )
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean)
    } catch {
      tracked = [
        "README.md",
        "CONTRIBUTING.md",
        "SECURITY.md",
        "skills/maskera/SKILL.md",
        "apps/demo/public/llms.txt",
      ]
    }
  }
  for (const rel of tracked) {
    if (rel.endsWith("CHANGELOG.md")) continue
    add(rel)
  }
  return files
}

function collectGitFileIndex(root) {
  try {
    const out = execFileSync("git", ["ls-files", "-co", "--exclude-standard"], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    })
    const files = []
    const paths = new Set()
    for (const raw of out.split("\n")) {
      const rel = raw.trim().replaceAll("\\", "/")
      if (!rel) continue
      files.push(rel)
      paths.add(rel)
      let dir = rel
      while (dir.includes("/")) {
        dir = dir.slice(0, dir.lastIndexOf("/"))
        paths.add(dir)
      }
    }
    return { files, paths }
  } catch {
    return null
  }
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
  const lockfilePath = join(root, "pnpm-lock.yaml")
  const lockfilePresent = existsSync(lockfilePath)
  const lockfile = lockfilePresent ? parseLockfileHeader(readFileSync(lockfilePath, "utf8")) : null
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

  const agentsPath = join(root, "AGENTS.md")
  const outreachAgentsPath = join(root, "docs", "outreach", "AGENTS.md")
  const gatewayFiles = PUBLIC_GATEWAY_CHECK_FILES.filter((rel) => existsSync(join(root, rel))).map(
    (rel) => ({ path: rel, content: readFileSync(join(root, rel), "utf8") }),
  )
  const releaseBenchPath = join(root, "docs", "benchmark-release.json")
  const releaseBench = existsSync(releaseBenchPath)
    ? JSON.parse(readFileSync(releaseBenchPath, "utf8"))
    : null
  const activeIndependentFile = releaseBench?.independentComparison?.resultFile
    ? basename(releaseBench.independentComparison.resultFile)
    : null
  const staleBenchmarkErrors = !activeIndependentFile
    ? ["docs/benchmark-release.json is missing independentComparison.resultFile"]
    : checkNoStaleBenchmarkImports({
        activeIndependentFile,
        files: [
          ...collectFilesRecursive(join(root, "apps", "demo", "src"), root, (n) =>
            /\.(?:ts|tsx|mjs|js)$/.test(n),
          ),
          ...collectFilesRecursive(join(root, "apps", "demo", "test"), root, (n) =>
            /\.(?:ts|tsx|mjs|js)$/.test(n),
          ),
        ],
      })

  const filesSrcDir = join(root, "packages", "files", "src")
  const filesParserModules = existsSync(filesSrcDir)
    ? readdirSync(filesSrcDir)
        .filter((n) => n.endsWith(".ts") && n !== "index.ts" && n !== "types.ts")
        .sort()
    : []
  const filesFuzzCorpus = collectFilesRecursive(
    join(root, "packages", "files", "test"),
    root,
    (n) => /(?:fuzz|properties)\.test\.ts$/.test(n),
  )
    .map((f) => f.content)
    .join("\n")

  const demoWorkerModules = [
    ...collectFilesRecursive(join(root, "apps", "demo", "src"), root, (n) =>
      /worker.*\.ts$/i.test(n),
    ).map((f) => f.path),
    ...collectFilesRecursive(join(root, "apps", "demo", "worker"), root, (n) =>
      n.endsWith(".ts"),
    ).map((f) => f.path),
  ].sort()
  const demoFuzzCorpus = collectFilesRecursive(join(root, "apps", "demo", "test"), root, (n) =>
    /(?:fuzz|stateMachine)/i.test(n),
  )
    .map((f) => f.content)
    .join("\n")

  const mcpServerPath = join(root, "packages", "mcp", "src", "server.ts")
  const mcpServerSrc = existsSync(mcpServerPath) ? readFileSync(mcpServerPath, "utf8") : ""
  const mcpTools = [
    ...new Set([...mcpServerSrc.matchAll(/name:\s*"(maskera_[a-z0-9_]+)"/g)].map((m) => m[1])),
  ].sort()
  const mcpFuzzCorpus = collectFilesRecursive(join(root, "packages", "mcp", "test"), root, (n) =>
    /(?:fuzz|properties|state-machines)\.test\.ts$/.test(n),
  )
    .map((f) => f.content)
    .join("\n")

  const expectedModelMb = releaseBench?.artifact?.bytes
    ? Math.round(releaseBench.artifact.bytes / 1_000_000)
    : null
  const layerSvgPaths = [
    "docs/layers.svg",
    "apps/demo/public/layers.svg",
    "apps/demo/public/layers-dark.svg",
    "apps/demo/public/layers-sv.svg",
    "apps/demo/public/layers-sv-dark.svg",
  ]
  const layerSvgFiles = layerSvgPaths.map((rel) => {
    const full = join(root, rel)
    return { path: rel, content: existsSync(full) ? readFileSync(full, "utf8") : null }
  })

  const transparencyPath = join(root, "docs", "TRANSPARENCY.md")
  const transparencyMd = existsSync(transparencyPath) ? readFileSync(transparencyPath, "utf8") : ""
  const noticeFiles = [
    { path: "packages/ner/NOTICE", requireModelRevision: true },
    { path: "packages/mcp/NOTICE", requireModelRevision: false },
    { path: "training/maskera-sv-ner-card/NOTICE", requireModelRevision: false },
  ].map(({ path: rel, requireModelRevision }) => {
    const full = join(root, rel)
    return {
      path: rel,
      requireModelRevision,
      content: existsSync(full) ? readFileSync(full, "utf8") : null,
    }
  })

  const gitIndex = collectGitFileIndex(root)
  const nonIgnoredPaths = gitIndex?.paths ?? null
  const mdLinkFiles = [
    ...["README.md", "SECURITY.md", "CONTRIBUTING.md", "apps/demo/README.md"]
      .filter((rel) => existsSync(join(root, rel)))
      .map((rel) => ({ path: rel, content: readFileSync(join(root, rel), "utf8") })),
    ...collectFilesRecursive(join(root, "docs"), root, (n) => n.endsWith(".md")).filter(
      (f) => !f.path.startsWith("docs/outreach/"),
    ),
    ...collectFilesRecursive(join(root, "skills"), root, (n) => n.endsWith(".md")),
  ].filter((f) => nonIgnoredPaths === null || nonIgnoredPaths.has(f.path))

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
    ...checkLockfileConfigParity({
      lockfilePresent,
      packageOverrides: pkg.pnpm?.overrides,
      lockfileOverrides: lockfile?.overrides,
      packagePatchedDeps: patchedDeps,
      lockfilePatchedDeps: lockfile?.patchedDependencies,
    }),
    ...checkLayersSvgParity({
      docsBytes: existsSync(docsLayersPath) ? readFileSync(docsLayersPath) : null,
      demoBytes: existsSync(demoLayersPath) ? readFileSync(demoLayersPath) : null,
    }),
    ...(expectedModelMb !== null
      ? checkLayersSvgModelSize({ expectedMb: expectedModelMb, svgFiles: layerSvgFiles })
      : []),
    ...checkMarkdownRelativeLinks(mdLinkFiles, root, { nonIgnoredPaths }),
    ...checkChangesetsEnglish(changesetFiles),
    ...checkTransformersPatch({
      patchedDependencies: patchedDeps,
      patchContent,
    }),
    ...checkAgentsMdBudget({
      agentsBytes: existsSync(agentsPath) ? statSync(agentsPath).size : null,
      outreachAgentsBytes: existsSync(outreachAgentsPath)
        ? statSync(outreachAgentsPath).size
        : null,
    }),
    ...checkNoDormantGatewayCopy(gatewayFiles),
    ...checkNoEmDashes(collectProseFilesForEmDashCheck(root, gitIndex?.files ?? null)),
    ...checkSuppressionReasons([
      ...collectFilesRecursive(join(root, "packages"), root, (n) => /\.[cm]?[jt]sx?$/.test(n)),
      ...collectFilesRecursive(join(root, "apps/demo/src"), root, (n) => /\.[cm]?[jt]sx?$/.test(n)),
    ]),
    ...staleBenchmarkErrors,
    ...checkSecuritySurfaceFuzzCoverage({
      filesParserModules,
      filesFuzzCorpus,
      demoWorkerModules,
      demoFuzzCorpus,
      mcpTools,
      mcpFuzzCorpus,
    }),
    ...checkNoticeAttributionParity({
      expectedModelIds: extractTransparencyModelIds(transparencyMd),
      expectedModelRevision: releaseBench?.artifact?.revision ?? null,
      noticeFiles,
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
