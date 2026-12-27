import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const INSTALLER = fileURLToPath(new URL("./install-local-guards.mjs", import.meta.url))
const CHAINING = (hook) =>
  `#!/bin/sh\nlocal_hook="$(git rev-parse --git-common-dir)/hooks/${hook}"\n[ ! -x "$local_hook" ] || "$local_hook" "$@"\n`

/** A repo whose guards refuse a commit or push while the file `block` exists. */
function withRepo(run) {
  const root = mkdtempSync(join(tmpdir(), "maskera-guards-"))
  try {
    const repo = join(root, "repo")
    const shared = join(root, "shared")
    for (const dir of [join(repo, ".githooks"), shared]) mkdirSync(dir, { recursive: true })
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !/^(?:GIT_|CI$|VERCEL$)/.test(key)),
    )
    Object.assign(env, { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" })
    const git = (...args) =>
      spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
        cwd: repo,
        env,
        encoding: "utf8",
      })
    git("init", "-q", "-b", "main")
    execFileSync("git", ["init", "-q", "--bare", join(root, "remote.git")], { env })
    for (const hook of ["pre-commit", "pre-push"]) {
      writeFileSync(
        join(repo, ".githooks", hook),
        `#!/bin/sh\n[ ! -e block ] || { echo "guard ${hook}" >&2; exit 1; }\n`,
      )
    }
    const install = (...args) =>
      spawnSync("node", [INSTALLER, ...args], { cwd: repo, env, encoding: "utf8" })
    run({ repo, shared, remote: join(root, "remote.git"), git, install })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

function assertGuarded({ repo, remote, git }) {
  git("add", ".githooks")
  assert.equal(git("commit", "-qm", "ok").status, 0)
  writeFileSync(join(repo, "block"), "")
  assert.match(git("commit", "--allow-empty", "-qm", "no").stderr, /guard pre-commit/)
  assert.match(git("push", remote, "main").stderr, /guard pre-push/)
  rmSync(join(repo, "block"))
  assert.equal(git("push", "-q", remote, "main").status, 0)
}

test("the guards run without another hooksPath", () => {
  withRepo((repo) => {
    assert.equal(repo.install().status, 0)
    assertGuarded(repo)
  })
})

test("the guards run behind a shared hooksPath, which stays in charge", () => {
  withRepo((repo) => {
    for (const hook of ["pre-commit", "pre-push"])
      writeFileSync(join(repo.shared, hook), CHAINING(hook), { mode: 0o755 })
    repo.git("config", "core.hooksPath", repo.shared)
    assert.equal(repo.install("--if-possible").status, 0)
    assert.equal(repo.install().status, 0, "installing twice works")
    assert.equal(repo.git("config", "core.hooksPath").stdout.trim(), repo.shared)
    assertGuarded(repo)
  })
})

test("a shared hook that does not chain, or a foreign local hook, is reported and left alone", () => {
  withRepo((repo) => {
    for (const hook of ["pre-commit", "pre-push"])
      writeFileSync(join(repo.shared, hook), "#!/bin/sh\n", { mode: 0o755 })
    repo.git("config", "core.hooksPath", repo.shared)
    assert.match(repo.install().stderr, /does not chain/)
    for (const hook of ["pre-commit", "pre-push"])
      writeFileSync(join(repo.shared, hook), CHAINING(hook), { mode: 0o755 })
    const foreign = join(repo.repo, ".git/hooks/pre-commit")
    mkdirSync(join(repo.repo, ".git/hooks"), { recursive: true })
    writeFileSync(foreign, "#!/bin/sh\n# mine\n")
    assert.match(repo.install().stderr, /belongs to something else/)
    assert.match(readFileSync(foreign, "utf8"), /# mine/)
  })
})

test("a shared hook that already chains directly to .githooks does not create duplicate .git/hooks stubs", () => {
  withRepo((repo) => {
    for (const hook of ["pre-commit", "pre-push"]) {
      writeFileSync(
        join(repo.shared, hook),
        `#!/bin/sh\nhook="$(git rev-parse --show-toplevel)/.githooks/${hook}"\n[ ! -x "$hook" ] || "$hook" "$@"\n`,
        { mode: 0o755 },
      )
    }
    repo.git("config", "core.hooksPath", repo.shared)
    assert.equal(repo.install().status, 0)
    assertGuarded(repo)
    assert.equal(
      spawnSync("test", ["-e", join(repo.repo, ".git/hooks/pre-commit")]).status,
      1,
      "should not create duplicate .git/hooks/pre-commit stub",
    )
  })
})
