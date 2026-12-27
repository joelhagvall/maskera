import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { AUDIT_FILES } from "../../packages/mcp/audit/summary.mjs"
import {
  assertCleanReleaseTree,
  assertInteractiveReleaseTty,
  assertNpmLogin,
  bumpClaudeDesktopMcpPin,
  bumpCoreRange,
  bumpExtensionZipVersion,
  bumpHagvallVersion,
  bumpMaskeraRange,
  extractChangelogSection,
  findAuditEvidenceProblems,
  findUnbumpedReadmeChanges,
  formatGitHubReleaseNotes,
  isPackumentVersionReady,
  parseModelRevision,
  parsePorcelain,
  parseSyncModelResult,
  planGitHubReleases,
  releaseTags,
  siblingAction,
} from "./release.mjs"

test("bumpMaskeraRange moves every maskera range and leaves other packages alone", () => {
  const before =
    '{\n  "dependencies": {\n    "maskera": "^0.11.1",\n    "maskera-extra": "^1.0.0",\n    "@maskera/core": "^0.8.4"\n  }\n}\n'
  const after = bumpMaskeraRange(before, "0.11.2")
  assert.match(after, /"maskera": "\^0\.11\.2"/)
  assert.match(after, /"maskera-extra": "\^1\.0\.0"/)
  assert.match(after, /"@maskera\/core": "\^0\.8\.4"/)

  const afterCore = bumpCoreRange(after, "0.8.6")
  assert.match(afterCore, /"@maskera\/core": "\^0\.8\.6"/)
  assert.match(afterCore, /"maskera": "\^0\.11\.2"/)
})

test("bumpHagvallVersion keeps the quote style", () => {
  assert.equal(
    bumpHagvallVersion("export const maskeraVersion = '0.11.1'\n", "0.11.2"),
    "export const maskeraVersion = '0.11.2'\n",
  )
})

test("releaseTags names the tags changesets creates", () => {
  assert.deepEqual(
    releaseTags({ core: "0.8.5", maskera: "0.11.2", mcp: "0.4.1" }).map(({ tag }) => tag),
    ["@maskera/core@0.8.5", "maskera@0.11.2", "@maskera/mcp@0.4.1"],
  )
})

test("pnpm release runs the release script, not a bare changeset publish", () => {
  const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"))
  assert.equal(pkg.scripts.release, "node scripts/harness/release.mjs")
})

test("parsePorcelain keeps the path of a first line that starts with a space", () => {
  assert.deepEqual(parsePorcelain(" M src/seo.ts\n?? docs/\nM  bun.lock\n"), [
    "src/seo.ts",
    "docs/",
    "bun.lock",
  ])
})

test("bumpExtensionZipVersion updates EXTENSION_ZIP_VERSION and keeps quotes", () => {
  assert.equal(
    bumpExtensionZipVersion('export const EXTENSION_ZIP_VERSION = "0.2.3"\n', "0.2.4"),
    'export const EXTENSION_ZIP_VERSION = "0.2.4"\n',
  )
})

test("bumpClaudeDesktopMcpPin updates pinned @maskera/mcp versions and ignores unpinned configs", () => {
  const pinned = JSON.stringify(
    {
      mcpServers: {
        maskera: {
          command: "npx",
          args: ["-y", "@maskera/mcp@0.4.4", "--root", "/tmp/demo", "--no-raw-restore"],
        },
      },
    },
    null,
    2,
  )
  const bumped = bumpClaudeDesktopMcpPin(pinned, "0.4.5")
  assert.equal(bumped.changed, true)
  assert.match(bumped.text, /"@maskera\/mcp@0\.4\.5"/)

  const same = bumpClaudeDesktopMcpPin(bumped.text, "0.4.5")
  assert.equal(same.changed, false)

  const unpinned = pinned.replace("@maskera/mcp@0.4.4", "@maskera/mcp")
  assert.equal(bumpClaudeDesktopMcpPin(unpinned, "0.4.5").changed, false)
})

test("parseSyncModelResult extracts trailing JSON even with bun banner lines", () => {
  const out =
    '$ bun run scripts/sync-model.ts --json\n{"changed":true,"version":"0.2.4","changedFiles":["package.json"]}\n'
  assert.deepEqual(parseSyncModelResult(out), {
    changed: true,
    version: "0.2.4",
    changedFiles: ["package.json"],
  })
})

test("findUnbumpedReadmeChanges blocks releasing when a tagged package README drifted", () => {
  const tags = releaseTags({ core: "0.8.5", maskera: "0.12.0", mcp: "0.4.3" })
  const problems = findUnbumpedReadmeChanges(tags, {
    tagExists: (tag) => tag === "@maskera/core@0.8.5",
    readTagFile: () => "old v20 readme",
    readHeadFile: () => "new v21 readme",
  })
  assert.equal(problems.length, 1)
  assert.match(problems[0], /packages\/core\/README\.md changed since @maskera\/core@0\.8\.5/)

  const clean = findUnbumpedReadmeChanges(tags, {
    tagExists: (tag) => tag === "@maskera/core@0.8.5",
    readTagFile: () => "same readme",
    readHeadFile: () => "same readme",
  })
  assert.deepEqual(clean, [])
})

test("parseModelRevision reads the pinned Hub sha from the ner source", () => {
  const source = readFileSync(new URL("../../packages/ner/src/index.ts", import.meta.url), "utf8")
  assert.match(parseModelRevision(source), /^[0-9a-f]{40}$/)
  assert.throws(() => parseModelRevision("export const x = 1\n"), /MASKERA_SV_NER_REVISION/)
})

test("findAuditEvidenceProblems accepts only a passing --release run of what is released", () => {
  const read = (path) => readFileSync(path, "utf8")
  const report = JSON.parse(read(AUDIT_FILES.report))
  const auditMd = read(AUDIT_FILES.summary)
  const contract = JSON.parse(read(AUDIT_FILES.contract))
  const target = { mcpVersion: report.packageVersion, modelRevision: report.model.revision }
  assert.deepEqual(findAuditEvidenceProblems(report, auditMd, contract, target), [])

  const stale = {
    ...report,
    lane: "quick",
    releaseGates: { ...report.releaseGates, release: false },
  }
  const problems = findAuditEvidenceProblems(stale, auditMd, contract, {
    mcpVersion: "99.0.0",
    modelRevision: "b".repeat(40),
  })
  assert.equal(problems.length, 5)
  assert.match(problems.join("\n"), /quick lane/)
  assert.match(problems.join("\n"), /not a passing --release run/)
  assert.match(problems.join("\n"), /releasing 99\.0\.0/)
  assert.match(problems.join("\n"), /AUDIT\.md's generated block does not match/)
})

test("the release runs the strict @maskera/mcp audit before changeset publish", () => {
  const source = readFileSync(new URL("./release.mjs", import.meta.url), "utf8")
  const audit = source.indexOf('run("pnpm", ["audit:full", "--", "--release"')
  const publish = source.indexOf('run("pnpm", ["exec", "changeset", "publish"])')
  assert.ok(audit > 0 && publish > audit, "audit:full --release must run before publish")
})

test("pushTags runs after sibling model sync so pre-push check-ecosystem passes on model releases", () => {
  const source = readFileSync(new URL("./release.mjs", import.meta.url), "utf8")
  const cloudDeliver = source.indexOf('deliver("maskera-cloud"')
  const extDeliver = source.indexOf('deliver("maskera-extension"')
  const push = source.lastIndexOf("pushTags(tags)")
  assert.ok(
    cloudDeliver > 0 && extDeliver > 0 && push > cloudDeliver && push > extDeliver,
    "pushTags(tags) must run after maskera-extension and maskera-cloud sync",
  )
})

test("extractChangelogSection isolates a single version block and rejects missing entries", () => {
  const md = [
    "# maskera",
    "",
    "## 0.15.0",
    "",
    "### Minor Changes",
    "",
    "- Upgrade model to v24.",
    "",
    "## 0.14.1",
    "",
    "### Patch Changes",
    "",
    "- Faster chunking.",
  ].join("\n")

  assert.equal(
    extractChangelogSection(md, "0.15.0"),
    "### Minor Changes\n\n- Upgrade model to v24.",
  )
  assert.equal(extractChangelogSection(md, "0.14.1"), "### Patch Changes\n\n- Faster chunking.")
  assert.throws(() => extractChangelogSection(md, "9.9.9"), /9\.9\.9 not found/)
})

test("planGitHubReleases puts flagship maskera last as Latest and skips already published tags", () => {
  const tags = releaseTags({ core: "0.9.3", maskera: "0.15.0", mcp: "0.5.2" })
  const changelogs = {
    "packages/core": "# @maskera/core\n\n## 0.9.3\n\n- Core note.\n",
    "packages/ner": "# maskera\n\n## 0.15.0\n\n- NER note.\n",
    "packages/mcp": "# @maskera/mcp\n\n## 0.5.2\n\n- MCP note.\n",
  }
  const plan = planGitHubReleases(tags, {
    readChangelog: (dir) => changelogs[dir],
    releaseExists: (tag) => tag === "@maskera/core@0.9.3",
  })

  assert.deepEqual(
    plan.map((item) => ({ tag: item.tag, action: item.action, latest: item.latest })),
    [
      { tag: "@maskera/core@0.9.3", action: "skip", latest: false },
      { tag: "@maskera/mcp@0.5.2", action: "create", latest: false },
      { tag: "maskera@0.15.0", action: "create", latest: true },
    ],
  )
  assert.match(plan[1].notes, /MCP note\./)
  assert.match(plan[1].notes, /https:\/\/www\.npmjs\.com\/package\/@maskera\/mcp\/v\/0\.5\.2/)
  assert.match(plan[2].notes, /NER note\./)
  assert.match(plan[2].notes, /https:\/\/www\.npmjs\.com\/package\/maskera\/v\/0\.15\.0/)
})

test("formatGitHubReleaseNotes produces npm link without em dashes", () => {
  const notes = formatGitHubReleaseNotes({
    name: "maskera",
    version: "0.15.0",
    changelogSection: "### Minor Changes\n\n- Upgrade model.",
  })
  assert.ok(!notes.includes("\u2014"))
  assert.match(
    notes,
    /Published to npm: \[maskera@0\.15\.0\]\(https:\/\/www\.npmjs\.com\/package\/maskera\/v\/0\.15\.0\)/,
  )
})

test("publishGitHubReleases runs after pushTags in release.mjs", () => {
  const source = readFileSync(new URL("./release.mjs", import.meta.url), "utf8")
  const push = source.lastIndexOf("pushTags(tags)")
  const gh = source.lastIndexOf("publishGitHubReleases(tags)")
  assert.ok(push > 0 && gh > push, "publishGitHubReleases(tags) must run after pushTags(tags)")
})

test("maskera-cloud is delivered before maskera-extension in release.mjs", () => {
  const source = readFileSync(new URL("./release.mjs", import.meta.url), "utf8")
  const cloud = source.indexOf('step("maskera-cloud")')
  const ext = source.indexOf('step("maskera-extension")')
  assert.ok(
    cloud > 0 && ext > cloud,
    "maskera-cloud must sync benchmark-release.json before maskera-extension pre-push runs check-ecosystem",
  )
})

test("assertInteractiveReleaseTty rejects non-TTY shells and points to release-from-agent.sh", () => {
  assert.doesNotThrow(() => assertInteractiveReleaseTty(true))
  assert.throws(() => assertInteractiveReleaseTty(false), /release-from-agent\.sh/)
})

test("isPackumentVersionReady queries the abbreviated install packument for exact version visibility", async () => {
  const seen = []
  const fakeFetch = async (url, init) => {
    seen.push({ url, accept: init?.headers?.accept })
    return {
      status: 200,
      async json() {
        return { versions: { "0.17.0": {} } }
      },
    }
  }
  assert.equal(await isPackumentVersionReady("@maskera/mcp", "0.17.0", fakeFetch), true)
  assert.equal(await isPackumentVersionReady("@maskera/mcp", "0.18.0", fakeFetch), false)
  assert.deepEqual(seen[0], {
    url: "https://registry.npmjs.org/@maskera%2fmcp",
    accept: "application/vnd.npm.install-v1+json",
  })
})

test("siblingAction never publishes a sibling's unpushed commits", () => {
  assert.equal(siblingAction("0\t0\n"), "deliver")
  assert.equal(siblingAction("8\t0"), "fast-forward")
  assert.equal(siblingAction("0\t1"), "skip")
  assert.equal(siblingAction("8\t1"), "skip")
  assert.throws(() => siblingAction(""))
})

test("assertNpmLogin stops an expired npm login before the build and names the fix", () => {
  assert.doesNotThrow(() => assertNpmLogin({ status: 0, stdout: "someone\n" }))
  assert.throws(() => assertNpmLogin({ status: 1, stdout: "" }), /npm login/)
  const source = readFileSync(new URL("./release.mjs", import.meta.url), "utf8")
  assert.ok(source.indexOf("    assertNpmLogin(spawnSync") < source.indexOf('step("build")'))
})

test("assertCleanReleaseTree blocks uncommitted release inputs and moved HEAD before build and publish", () => {
  const head = "a".repeat(40)
  assert.doesNotThrow(() =>
    assertCleanReleaseTree({
      dirtyOutput: "",
      headBefore: head,
      headAfter: head,
      stage: "publish",
    }),
  )
  assert.throws(
    () =>
      assertCleanReleaseTree({
        dirtyOutput: " M packages/core/src/index.ts\n",
        headBefore: head,
        headAfter: head,
        stage: "build",
      }),
    /uncommitted release inputs before build/,
  )
  assert.throws(
    () =>
      assertCleanReleaseTree({
        dirtyOutput: "",
        headBefore: head,
        headAfter: "b".repeat(40),
        stage: "publish",
      }),
    /HEAD moved during release/,
  )
  const source = readFileSync(new URL("./release.mjs", import.meta.url), "utf8")
  const beforeBuild = source.indexOf('stage: "build"')
  const beforePublish = source.indexOf('stage: "publish"')
  const publishStep = source.indexOf('step("publish (npm 2FA)")')
  assert.ok(beforeBuild > 0 && beforePublish > beforeBuild && publishStep > beforePublish)
})
