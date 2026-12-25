import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const HOOK = fileURLToPath(new URL("../../.githooks/pre-push", import.meta.url))

test("a push from a linked worktree cannot make the checks write to the shared repo", () => {
  const root = mkdtempSync(join(tmpdir(), "maskera-pre-push-"))
  try {
    const repo = join(root, "repo")
    const worktree = join(root, "worktree")
    const bin = join(root, "bin")
    const scratch = join(root, "scratch")
    for (const dir of [repo, bin, scratch]) mkdirSync(dir)
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
    )
    Object.assign(env, { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" })
    const git = (cwd, ...args) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
        cwd,
        env,
        encoding: "utf8",
      }).trim()
    git(root, "init", "-q", "--bare", "remote.git")
    git(repo, "init", "-q", "-b", "main")
    git(repo, "commit", "-q", "--allow-empty", "-m", "a")
    git(repo, "worktree", "add", "-q", worktree, "-b", "side")
    copyFileSync(HOOK, join(repo, ".git", "hooks", "pre-push"))
    // The first check of the real hook, replaced by one that makes its own repo.
    writeFileSync(
      join(bin, "node"),
      `#!/bin/sh\ncd "${scratch}" && git init -q && echo "check ran" >&2\nexit 1\n`,
      { mode: 0o755 },
    )
    const push = spawnSync("git", ["push", "-q", join(root, "remote.git"), "side"], {
      cwd: worktree,
      env: { ...env, PATH: `${bin}:${env.PATH}` },
      encoding: "utf8",
    })
    assert.match(push.stderr, /check ran/)
    assert.equal(git(repo, "config", "--file", ".git/config", "core.bare"), "false")
    assert.equal(git(scratch, "rev-parse", "--show-toplevel").endsWith("/scratch"), true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
