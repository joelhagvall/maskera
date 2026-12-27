#!/usr/bin/env node
/**
 * `pnpm release`: the whole npm release, from the version-bump commit to every
 * sibling that pins Maskera's versions, so nothing after the 2FA prompt is a
 * manual step.
 *
 *   1. Refuse an uncommitted version bump (a tag must point at the bump).
 *   2. Sync the sibling product contracts and hagvall-labs' maskeraVersion into
 *      their working trees, so `check:product` passes before anything exists
 *      on npm (it reads the working trees).
 *   3. `pnpm build` (benchmark and product checks included).
 *   4. `pnpm audit:full -- --release`: the @maskera/mcp release gates, where
 *      every gate must PASS on this machine with the real CLI agents, and the
 *      committed audit evidence (`pnpm audit:evidence`) must name the
 *      @maskera/mcp version and model revision being released.
 *   5. `changeset publish` (interactive npm 2FA).
 *   5. Verify that every release tag points at a package.json with its version,
 *      then push those tags.
 *   6. Wait until the registry serves each new version.
 *   7. Deliver each sibling through its own git hooks: maskera-extension's
 *      contract; maskera-cloud's dependency ranges, bun.lock and vendored
 *      contracts; hagvall-labs' maskeraVersion, then its Deploy workflow once
 *      CI passed on that commit.
 *
 * `--after-publish` resumes at step 6 when the publish itself already ran.
 * `--github-releases [--dry-run] [--json]` publishes (or previews) GitHub
 * Releases from each package's CHANGELOG.md for the current tagged versions.
 * A sibling whose release files already hold someone else's uncommitted
 * changes, or whose branch holds unpushed commits, is skipped with a message:
 * this script never sweeps them up.
 */
import { spawnSync } from "node:child_process"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import {
  AUDIT_FILES,
  auditSummaryIsCurrent,
  contractMatchesReport,
} from "../../packages/mcp/audit/summary.mjs"

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..")
const PARENT = resolve(ROOT, "..")
const PACKAGES = [
  { name: "@maskera/core", dir: "packages/core", key: "core" },
  { name: "maskera", dir: "packages/ner", key: "maskera" },
  { name: "@maskera/mcp", dir: "packages/mcp", key: "mcp" },
]
const CLOUD_DEPENDENCY_FILES = ["apps/gateway/package.json", "packages/runtime/package.json"]
const CLOUD_MODEL_FILES = [
  "apps/gateway/model-manifest.json",
  "apps/gateway/Dockerfile",
  "docs/gateway/benchmark.md",
]
const EXTENSION_SYNC_FILES = [
  "package.json",
  "bun.lock",
  "src/manifest.json",
  "src/shared/model-config.ts",
  "scripts/prepare-store-model.ts",
  "docs/maskera-product-contract.json",
]
const REGISTRY_WAIT_MS = 30 * 60 * 1000
const CI_WAIT_MS = 60 * 60 * 1000

export function assertInteractiveReleaseTty(isTTY = Boolean(process.stdin.isTTY)) {
  if (!isTTY) {
    throw new Error(
      "pnpm release requires an interactive TTY for npm 2FA (otherwise npm fails with EOTP). From an agent, run scripts/harness/release-from-agent.sh.",
    )
  }
}

/** npm answers an expired login with E404 on publish, so check it before the long gates. */
export function assertNpmLogin(whoami) {
  if (whoami.status !== 0 || !whoami.stdout?.trim()) {
    throw new Error("npm is not logged in (npm whoami failed): run `npm login`, then release again")
  }
}

/**
 * Prevents publishing uncommitted source/config/lockfile changes or a moved HEAD
 * so every published npm tarball matches its git tag byte-for-byte.
 */
export function assertCleanReleaseTree({
  dirtyOutput,
  headBefore,
  headAfter = headBefore,
  stage = "release",
}) {
  const dirty = (dirtyOutput ?? "").trim()
  if (dirty) {
    throw new Error(
      `uncommitted release inputs before ${stage}; commit or revert before publishing:\n${dirty}`,
    )
  }
  if (headBefore && headAfter && headBefore.trim() !== headAfter.trim()) {
    throw new Error(
      `HEAD moved during release (${headBefore.trim()} -> ${headAfter.trim()}); aborting before ${stage}`,
    )
  }
}

/** Rewrites `"maskera": "^x.y.z"` dependency ranges to the released version. */
export function bumpMaskeraRange(packageJsonText, version) {
  return packageJsonText.replace(/("maskera":\s*")\^?[0-9][^"]*(")/g, `$1^${version}$2`)
}

/** Rewrites `"@maskera/core": "^x.y.z"` dependency ranges to the released version. */
export function bumpCoreRange(packageJsonText, version) {
  return packageJsonText.replace(/("@maskera\/core":\s*")\^?[0-9][^"]*(")/g, `$1^${version}$2`)
}

/** Rewrites hagvall-labs' `export const maskeraVersion = '…'`. */
export function bumpHagvallVersion(seoText, version) {
  return seoText.replace(
    /(export const maskeraVersion = ['"])[^'"]+(['"])/,
    (_match, open, close) => `${open}${version}${close}`,
  )
}

/** Rewrites `export const EXTENSION_ZIP_VERSION = "…"` in apps/demo/src/extensionBrowsers.ts. */
export function bumpExtensionZipVersion(browsersText, version) {
  return browsersText.replace(
    /(export const EXTENSION_ZIP_VERSION = ["'])[^"']+(["'])/,
    (_match, open, close) => `${open}${version}${close}`,
  )
}

/**
 * Rewrites a pinned `"@maskera/mcp@x.y.z"` entry inside Claude Desktop's
 * `claude_desktop_config.json` while leaving unpinned `"@maskera/mcp"` entries
 * and surrounding formatting untouched.
 */
export function bumpClaudeDesktopMcpPin(configText, mcpVersion) {
  if (!configText.includes('"mcpServers"')) return { changed: false, text: configText }
  const updated = configText.replace(
    /("@maskera\/mcp@)\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(")/g,
    `$1${mcpVersion}$2`,
  )
  return { changed: updated !== configText, text: updated }
}

/**
 * Checks whether any package whose current version already has a published git
 * tag modified its README.md without bumping package.json. Catching this before
 * `changeset publish` prevents Vercel's `check-benchmark-live` from failing on
 * stale npm READMEs.
 */
export function findUnbumpedReadmeChanges(tags, { tagExists, readTagFile, readHeadFile }) {
  const problems = []
  for (const { name, dir, tag } of tags) {
    if (!tagExists(tag)) continue
    const readmePath = `${dir}/README.md`
    const taggedReadme = readTagFile(tag, readmePath)
    const currentReadme = readHeadFile(readmePath)
    if (taggedReadme !== currentReadme) {
      problems.push(
        `${readmePath} changed since ${tag}; bump ${name} before releasing so npm README stays synchronized`,
      )
    }
  }
  return problems
}

/** Parses the trailing JSON object emitted by `maskera-extension`'s `bun run sync:model --json`. */
export function parseSyncModelResult(stdout) {
  const lines = stdout
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].startsWith("{") && lines[i].endsWith("}")) {
      return JSON.parse(lines[i])
    }
  }
  throw new Error(`sync:model --json produced no JSON payload:\n${stdout}`)
}

const RELEASE_AUDIT_REPORT = "tmp/mcp-release-audit.json"

/** `MASKERA_SV_NER_REVISION` in `packages/ner/src/index.ts`: the Hub sha npm users get. */
export function parseModelRevision(nerIndexText) {
  const match = nerIndexText.match(/MASKERA_SV_NER_REVISION\s*=\s*"([0-9a-f]{40})"/)
  if (!match) throw new Error("MASKERA_SV_NER_REVISION not found in packages/ner/src/index.ts")
  return match[1]
}

/**
 * Problems with the committed audit evidence for a release: audit-results.json
 * must come from a passing `--release` run of the full lane on the
 * @maskera/mcp version and model revision being published, and AUDIT.md's
 * generated block must match it.
 */
export function findAuditEvidenceProblems(
  report,
  auditMd,
  contract,
  { mcpVersion, modelRevision },
) {
  const problems = []
  const where = "packages/mcp/audit-results.json"
  if (report.lane !== "full") problems.push(`${where} is from the ${report.lane} lane, not full`)
  if (report.releaseGates?.release !== true || report.releaseGates?.passed !== true) {
    problems.push(`${where} is not a passing --release run`)
  }
  if (report.packageVersion !== mcpVersion) {
    problems.push(`${where} audited @maskera/mcp@${report.packageVersion}, releasing ${mcpVersion}`)
  }
  if (report.model?.revision !== modelRevision) {
    problems.push(`${where} audited model ${report.model?.revision}, releasing ${modelRevision}`)
  }
  if (!contractMatchesReport(report, contract)) {
    problems.push(
      `docs/benchmark-release.json pins model ${contract.artifact?.revision}, ${where} audited ${report.model?.revision}`,
    )
  }
  if (!auditSummaryIsCurrent(auditMd, report, contract)) {
    problems.push("packages/mcp/AUDIT.md's generated block does not match audit-results.json")
  }
  return problems
}

/** The release tags changesets creates for the given package versions. */
export function releaseTags(versions) {
  return PACKAGES.map((pkg) => ({ ...pkg, tag: `${pkg.name}@${versions[pkg.key]}` }))
}

/** Extracts the markdown body of `## <version>` from a changesets CHANGELOG.md. */
export function extractChangelogSection(changelogText, version) {
  const escaped = version.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const heading = new RegExp(`^##\\s+${escaped}\\s*$`, "m")
  const startMatch = heading.exec(changelogText)
  if (!startMatch) {
    throw new Error(`version ${version} not found in CHANGELOG.md`)
  }
  const rest = changelogText.slice(startMatch.index + startMatch[0].length)
  const nextHeading = /^##\s+/m.exec(rest)
  const section = (nextHeading ? rest.slice(0, nextHeading.index) : rest).trim()
  if (!section) {
    throw new Error(`version ${version} has an empty CHANGELOG.md section`)
  }
  return section
}

/** Formats a GitHub Release body from a package changelog section. */
export function formatGitHubReleaseNotes({ name, version, changelogSection }) {
  const pkgUrl = `https://www.npmjs.com/package/${name}/v/${version}`
  return `${changelogSection.trim()}\n\nPublished to npm: [${name}@${version}](${pkgUrl})`
}

/**
 * Plans GitHub Releases for a set of package tags. Companion packages run first
 * with `latest: false`, followed by flagship `maskera` with `latest: true`, so
 * GitHub's Releases sidebar highlights `maskera@<version>` as Latest.
 */
export function planGitHubReleases(tags, { readChangelog, releaseExists }) {
  const ordered = [
    ...tags.filter((entry) => entry.key !== "maskera"),
    ...tags.filter((entry) => entry.key === "maskera"),
  ]
  return ordered.map((entry) => {
    const version = entry.tag.slice(entry.tag.lastIndexOf("@") + 1)
    const latest = entry.key === "maskera"
    if (releaseExists(entry.tag)) {
      return {
        ...entry,
        version,
        title: entry.tag,
        latest,
        action: "skip",
        notes: "",
      }
    }
    const changelogSection = extractChangelogSection(readChangelog(entry.dir), version)
    return {
      ...entry,
      version,
      title: entry.tag,
      latest,
      action: "create",
      notes: formatGitHubReleaseNotes({
        name: entry.name,
        version,
        changelogSection,
      }),
    }
  })
}

function run(command, args, cwd = ROOT, { capture = false, allowFail = false } = {}) {
  const result = spawnSync(command, args, {
    cwd,
    encoding: "utf8",
    stdio: capture ? ["ignore", "pipe", "pipe"] : "inherit",
  })
  if (result.error) throw result.error
  if (result.status !== 0 && !allowFail) {
    const detail = capture ? `\n${result.stderr || result.stdout}` : ""
    throw new Error(
      `${command} ${args.join(" ")} failed in ${cwd} (status ${result.status})${detail}`,
    )
  }
  return capture ? result.stdout.trimEnd() : result.status
}

const git = (cwd, ...args) => run("git", args, cwd, { capture: true })
const step = (title) => console.log(`\n=== release: ${title} ===`)
const sleep = (ms) => new Promise((done) => setTimeout(done, ms))

function versions() {
  return Object.fromEntries(
    PACKAGES.map((pkg) => [
      pkg.key,
      JSON.parse(readFileSync(join(ROOT, pkg.dir, "package.json"), "utf8")).version,
    ]),
  )
}

/**
 * Paths in `git status --porcelain` output. The two status columns can start
 * with a space (" M path"), so the text must not be trimmed before parsing.
 */
export function parsePorcelain(text) {
  return text
    .split("\n")
    .filter((line) => line.length > 3)
    .map((line) => line.slice(3))
}

/** Paths with uncommitted changes in a sibling, relative to its root. */
function dirtyPaths(cwd) {
  return parsePorcelain(git(cwd, "status", "--porcelain"))
}

function syncSiblingWorkingTrees(version) {
  for (const sibling of ["maskera-cloud", "maskera-extension"]) {
    const cwd = join(PARENT, sibling)
    if (existsSync(cwd)) run("bun", ["run", "sync:product"], cwd)
  }
  const seo = join(PARENT, "hagvall-labs", "src", "seo.ts")
  if (existsSync(seo)) writeFileSync(seo, bumpHagvallVersion(readFileSync(seo, "utf8"), version))
}

function verifyTags(tags) {
  for (const { tag, dir } of tags) {
    const pkg = JSON.parse(git(ROOT, "show", `${tag}:${dir}/package.json`))
    const expected = tag.slice(tag.lastIndexOf("@") + 1)
    if (pkg.version !== expected) throw new Error(`${tag} points at version ${pkg.version}`)
    // An ancestor, not HEAD itself: --after-publish may run after later commits.
    if (run("git", ["merge-base", "--is-ancestor", tag, "HEAD"], ROOT, { allowFail: true }) !== 0) {
      throw new Error(`${tag} is not in the history of HEAD`)
    }
  }
}

function pushTags(tags) {
  run("git", ["push", "origin", ...tags.map(({ tag }) => tag)])
}

function ghReleaseExists(tag) {
  const result = spawnSync("gh", ["release", "view", tag], {
    cwd: ROOT,
    stdio: "ignore",
  })
  if (result.error) throw result.error
  return result.status === 0
}

function publishGitHubReleases(tags, { dryRun = false, json = false } = {}) {
  const plan = planGitHubReleases(tags, {
    readChangelog: (dir) => readFileSync(join(ROOT, dir, "CHANGELOG.md"), "utf8"),
    releaseExists: (tag) => ghReleaseExists(tag),
  })
  if (dryRun) {
    if (json) {
      console.log(JSON.stringify(plan, null, 2))
    } else {
      for (const item of plan) {
        console.log(
          `\n[${item.action.toUpperCase()}] ${item.title}${item.latest ? " (Latest)" : ""}`,
        )
        if (item.notes) console.log(item.notes)
      }
    }
    return plan
  }
  for (const item of plan) {
    if (item.action === "skip") {
      console.log(`GitHub release ${item.tag}: already exists, skipping`)
      continue
    }
    run("gh", [
      "release",
      "create",
      item.tag,
      "--verify-tag",
      "--title",
      item.title,
      "--notes",
      item.notes,
      item.latest ? "--latest" : "--latest=false",
    ])
  }
  return plan
}

/**
 * Checks whether npm's abbreviated install packument (the same endpoint `bun`
 * and `npm` query for semver resolution) already lists `version`.
 */
export async function isPackumentVersionReady(name, version, fetchImpl = fetch) {
  const url = `https://registry.npmjs.org/${name.replace("/", "%2f")}`
  const response = await fetchImpl(url, {
    headers: { accept: "application/vnd.npm.install-v1+json" },
  })
  if (response.status !== 200) return false
  const body = await response.json()
  return Boolean(body?.versions && Object.hasOwn(body.versions, version))
}

async function waitForRegistry(tags) {
  const deadline = Date.now() + REGISTRY_WAIT_MS
  for (const { tag } of tags) {
    const at = tag.lastIndexOf("@")
    const name = tag.slice(0, at)
    const version = tag.slice(at + 1)
    while (!(await isPackumentVersionReady(name, version))) {
      if (Date.now() > deadline) throw new Error(`${tag} is still not on npm after 30 minutes`)
      await sleep(20_000)
    }
    console.log(`${tag} is on npm`)
  }
}

/**
 * What to do with a sibling given `git rev-list --left-right --count
 * @{upstream}...HEAD`: "skip" when it holds unpushed commits a release would
 * publish, "fast-forward" when it is only behind, otherwise "deliver".
 */
export function siblingAction(leftRightCount) {
  const [behind, ahead] = leftRightCount.trim().split(/\s+/).map(Number)
  if (!Number.isInteger(behind) || !Number.isInteger(ahead)) {
    throw new Error(`unexpected rev-list count: ${leftRightCount}`)
  }
  if (ahead > 0) return "skip"
  return behind > 0 ? "fast-forward" : "deliver"
}

/** Fast-forwards a sibling that is only behind; false when it has unpushed commits. */
function prepareSibling(name) {
  const cwd = join(PARENT, name)
  run("git", ["fetch", "--quiet"], cwd)
  const action = siblingAction(
    git(cwd, "rev-list", "--left-right", "--count", "@{upstream}...HEAD"),
  )
  if (action === "skip") {
    console.log(`${name}: skipped, it has unpushed commits that this release must not publish`)
    return false
  }
  if (action === "fast-forward") run("git", ["merge", "--ff-only", "--quiet", "@{upstream}"], cwd)
  return true
}

/** Commits exactly `paths` in a sibling, refusing paths that were dirty before. */
function deliver(sibling, paths, message, dirtyBefore) {
  const cwd = join(PARENT, sibling)
  const foreign = paths.filter((path) => dirtyBefore.includes(path))
  if (foreign.length > 0) {
    console.log(`${sibling}: skipped, uncommitted changes from elsewhere in ${foreign.join(", ")}`)
    return false
  }
  const changed = paths.filter((path) => dirtyPaths(cwd).includes(path))
  if (changed.length === 0) {
    console.log(`${sibling}: already in sync`)
    return true
  }
  run("git", ["add", "--", ...changed], cwd)
  run("git", ["commit", "-m", message, "--", ...changed], cwd)
  run("git", ["push", "origin", "HEAD"], cwd)
  return true
}

async function deployHagvallLabs() {
  const cwd = join(PARENT, "hagvall-labs")
  const sha = git(cwd, "rev-parse", "HEAD")
  const repo = "joelhagvall/hagvall-labs"
  const deadline = Date.now() + CI_WAIT_MS
  for (;;) {
    const runs = JSON.parse(
      run(
        "gh",
        [
          "run",
          "list",
          "-R",
          repo,
          "--workflow",
          "ci.yml",
          "--commit",
          sha,
          "--json",
          "status,conclusion",
        ],
        cwd,
        {
          capture: true,
        },
      ) || "[]",
    )
    const done = runs.find((entry) => entry.status === "completed")
    if (done?.conclusion === "success") break
    if (done) throw new Error(`hagvall-labs CI ${done.conclusion} on ${sha}; not deploying`)
    if (Date.now() > deadline)
      throw new Error(`hagvall-labs CI did not finish on ${sha} within an hour`)
    await sleep(30_000)
  }
  run(
    "gh",
    ["workflow", "run", "deploy.yml", "-R", repo, "--ref", "master", "-f", `release_sha=${sha}`],
    cwd,
  )
  console.log(`hagvall-labs: Deploy dispatched for ${sha}`)
}

async function main() {
  const afterPublish = process.argv.includes("--after-publish")
  const githubReleasesOnly = process.argv.includes("--github-releases")
  const dryRun = process.argv.includes("--dry-run")
  const json = process.argv.includes("--json")
  const released = versions()
  const tags = releaseTags(released)
  const label = tags.map(({ tag }) => tag).join(", ")

  if (githubReleasesOnly) {
    verifyTags(tags)
    publishGitHubReleases(tags, { dryRun, json })
    return
  }

  const headBefore = git(ROOT, "rev-parse", "HEAD").trim()
  if (!afterPublish) {
    assertCleanReleaseTree({
      dirtyOutput: git(ROOT, "status", "--porcelain"),
      headBefore,
      stage: "build",
    })
  }
  if (
    git(ROOT, "status", "--porcelain", "--", ...PACKAGES.map((pkg) => `${pkg.dir}/package.json`))
  ) {
    throw new Error("commit the version bump before releasing: a tag must point at it")
  }
  if (git(ROOT, "status", "--porcelain", "--", AUDIT_FILES.report, AUDIT_FILES.summary)) {
    throw new Error(
      "commit packages/mcp/audit-results.json and AUDIT.md before releasing: the audit evidence must be in the released commit",
    )
  }

  if (!afterPublish) {
    const readmeDrift = findUnbumpedReadmeChanges(tags, {
      tagExists: (tag) =>
        run("git", ["rev-parse", "--verify", "--quiet", `refs/tags/${tag}`], ROOT, {
          allowFail: true,
        }) === 0,
      readTagFile: (tag, filePath) => git(ROOT, "show", `${tag}:${filePath}`),
      readHeadFile: (filePath) => readFileSync(join(ROOT, filePath), "utf8").trimEnd(),
    })
    if (readmeDrift.length > 0) {
      throw new Error(`unbumped README drift:\n- ${readmeDrift.join("\n- ")}`)
    }

    const auditProblems = findAuditEvidenceProblems(
      JSON.parse(readFileSync(AUDIT_FILES.report, "utf8")),
      readFileSync(AUDIT_FILES.summary, "utf8"),
      JSON.parse(readFileSync(AUDIT_FILES.contract, "utf8")),
      {
        mcpVersion: released.mcp,
        modelRevision: parseModelRevision(
          readFileSync(join(ROOT, "packages/ner/src/index.ts"), "utf8"),
        ),
      },
    )
    if (auditProblems.length > 0) {
      throw new Error(
        `stale @maskera/mcp audit evidence:\n- ${auditProblems.join("\n- ")}\n` +
          "run `pnpm build && pnpm audit:evidence` and commit packages/mcp/audit-results.json " +
          "and packages/mcp/AUDIT.md before releasing",
      )
    }
  }

  const siblings = ["maskera-cloud", "maskera-extension", "hagvall-labs"].filter(
    (name) => existsSync(join(PARENT, name)) && prepareSibling(name),
  )
  const dirtyBefore = Object.fromEntries(
    siblings.map((name) => [name, dirtyPaths(join(PARENT, name))]),
  )

  if (!afterPublish) {
    assertInteractiveReleaseTty()
    assertNpmLogin(spawnSync("npm", ["whoami"], { cwd: tmpdir(), encoding: "utf8" }))
    step("sync sibling working trees")
    syncSiblingWorkingTrees(released.maskera)
    step("build")
    run("pnpm", ["build"])
    step("secret scan and performance baselines")
    run("pnpm", ["check:secrets"])
    run("pnpm", ["test:performance"])
    step("@maskera/mcp release gates")
    run("pnpm", ["audit:full", "--", "--release", "--out", RELEASE_AUDIT_REPORT])
    assertCleanReleaseTree({
      dirtyOutput: git(ROOT, "status", "--porcelain"),
      headBefore,
      headAfter: git(ROOT, "rev-parse", "HEAD").trim(),
      stage: "publish",
    })
    step("publish (npm 2FA)")
    run("pnpm", ["exec", "changeset", "publish"])
  } else {
    syncSiblingWorkingTrees(released.maskera)
  }

  step(`verify tags ${label}`)
  verifyTags(tags)
  step("wait for npm")
  await waitForRegistry(tags)

  const claudeDesktopConfig =
    process.env.CLAUDE_DESKTOP_CONFIG_PATH ||
    join(homedir(), "Library", "Application Support", "Claude", "claude_desktop_config.json")
  if (existsSync(claudeDesktopConfig)) {
    const before = readFileSync(claudeDesktopConfig, "utf8")
    const bumped = bumpClaudeDesktopMcpPin(before, released.mcp)
    if (bumped.changed) {
      step(`claude desktop pin -> @maskera/mcp@${released.mcp}`)
      writeFileSync(claudeDesktopConfig, bumped.text)
      // Warm npx's cache outside the monorepo so Claude Desktop starts cleanly.
      run("npx", ["--prefer-online", "-y", `@maskera/mcp@${released.mcp}`, "--version"], tmpdir(), {
        allowFail: true,
      })
      console.log(
        `Claude Desktop: updated ${claudeDesktopConfig} to @maskera/mcp@${released.mcp} (restart Claude Desktop to pick it up)`,
      )
    }
  }

  const message = `Follow Maskera ${label}`
  // Deliver maskera-cloud before maskera-extension: maskera-extension's
  // pre-push runs check-ecosystem, which verifies that maskera-cloud's
  // vendored benchmark-release.json matches maskera before allowing the push.
  if (siblings.includes("maskera-cloud")) {
    step("maskera-cloud")
    const cwd = join(PARENT, "maskera-cloud")
    const paths = [
      ...CLOUD_DEPENDENCY_FILES,
      ...CLOUD_MODEL_FILES,
      "bun.lock",
      "docs/maskera-product-contract.json",
      "docs/maskera-benchmark-release.json",
      "apps/web/public/maskera-benchmark-release.json",
    ]
    const foreign = paths.filter((path) => dirtyBefore["maskera-cloud"].includes(path))
    const ownContract = foreign.length === 1 && foreign[0] === "docs/maskera-product-contract.json"
    if (foreign.length === 0 || ownContract) {
      for (const file of CLOUD_DEPENDENCY_FILES) {
        const path = join(cwd, file)
        const updated = bumpCoreRange(
          bumpMaskeraRange(readFileSync(path, "utf8"), released.maskera),
          released.core,
        )
        writeFileSync(path, updated)
      }
      run("bun", ["install"], cwd)
      run("bun", ["run", "sync:benchmarks"], cwd)
      run("bun", ["run", "sync:model"], cwd)
      run("bun", ["run", "check:benchmarks"], cwd)
      run("bun", ["run", "check:product"], cwd)
    }
    // The contract this script synced in step 2 is its own change, not foreign.
    const before = dirtyBefore["maskera-cloud"].filter(
      (path) => path !== "docs/maskera-product-contract.json",
    )
    deliver("maskera-cloud", paths, message, before)
  }
  if (siblings.includes("maskera-extension")) {
    step("maskera-extension")
    const cwd = join(PARENT, "maskera-extension")
    const foreign = EXTENSION_SYNC_FILES.filter((path) =>
      dirtyBefore["maskera-extension"].includes(path),
    )
    const ownContract = foreign.length === 1 && foreign[0] === "docs/maskera-product-contract.json"
    let syncResult = { changed: false, version: null, changedFiles: [] }
    if (foreign.length === 0 || ownContract) {
      const syncOut = run(
        "bun",
        [
          "run",
          "sync:model",
          "--json",
          "--core-version",
          released.core,
          "--maskera-version",
          released.maskera,
        ],
        cwd,
        { capture: true },
      )
      syncResult = parseSyncModelResult(syncOut)
      if (syncResult.changed) {
        run("bun", ["install"], cwd)
        run("bun", ["run", "check"], cwd)
      }
    }
    const before = dirtyBefore["maskera-extension"].filter(
      (path) => path !== "docs/maskera-product-contract.json",
    )
    const delivered = deliver("maskera-extension", EXTENSION_SYNC_FILES, message, before)
    if (delivered && syncResult.changed && syncResult.version) {
      step(`maskera-extension release --upload (${syncResult.version})`)
      run("bun", ["run", "release", "--upload"], cwd)
      const browsersFile = join(ROOT, "apps/demo/src/extensionBrowsers.ts")
      const beforeBrowsers = readFileSync(browsersFile, "utf8")
      const afterBrowsers = bumpExtensionZipVersion(beforeBrowsers, syncResult.version)
      if (afterBrowsers !== beforeBrowsers) {
        writeFileSync(browsersFile, afterBrowsers)
        console.log(
          `maskera: updated apps/demo/src/extensionBrowsers.ts to EXTENSION_ZIP_VERSION = "${syncResult.version}" (run \`pnpm run prova\` then commit & push)`,
        )
      }
    }
  }
  if (siblings.includes("hagvall-labs")) {
    step("hagvall-labs")
    const before = dirtyBefore["hagvall-labs"].filter((path) => path !== "src/seo.ts")
    if (deliver("hagvall-labs", ["src/seo.ts"], message, before)) await deployHagvallLabs()
  }
  step(`push tags ${label}`)
  pushTags(tags)
  step(`github releases ${label}`)
  publishGitHubReleases(tags)
  step(`done: ${label}`)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`release FAILED: ${error.message}`)
    process.exit(1)
  })
}
