#!/usr/bin/env node
/**
 * Installs the versioned Git hooks under `.githooks/`.
 * With a `core.hooksPath` of another owner (Joel's Mac points it at ~/agent-memory/hooks), that folder stays in charge
 * and chains to the repo's `.git/hooks/`, so the guards are installed there. Until 2026-12-25 the installer skipped
 * this case without an error, no gate ran on a push from the Mac, and main was red for days at a time.
 * Runs automatically from `prepare` on `pnpm install` (`--if-possible`),
 * skipping CI, Vercel, and non-git directories.
 */
import { execFileSync, spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

const ifPossible = process.argv.includes("--if-possible")

function skip(reason) {
  if (ifPossible) {
    console.log(`Git hooks not installed: ${reason}.`)
    process.exit(0)
  }
  throw new Error(reason)
}

if (ifPossible && (process.env.CI || process.env.VERCEL)) {
  skip("CI or deployment build")
}
const inside = spawnSync("git", ["rev-parse", "--is-inside-work-tree"], { encoding: "utf8" })
if (inside.status !== 0 || inside.stdout.trim() !== "true") skip("not inside a Git work tree")

const current = spawnSync("git", ["config", "--get", "core.hooksPath"], { encoding: "utf8" })
if (current.status !== 0 && current.status !== 1) skip("could not inspect Git hook configuration")
const hookPath = current.stdout.trim()
const HOOKS = ["pre-commit", "pre-push"]
for (const hook of HOOKS) chmodSync(`.githooks/${hook}`, 0o755)

if (hookPath && hookPath !== ".githooks") {
  const git = (...args) => execFileSync("git", ["rev-parse", ...args], { encoding: "utf8" }).trim()
  const owner = git("--path-format=absolute", "--git-path", "hooks")
  const local = join(git("--path-format=absolute", "--git-common-dir"), "hooks")
  const marker = "# Installed by maskera scripts/harness/install-local-guards.mjs"
  let chainedDirectly = true
  for (const hook of HOOKS) {
    const parent = join(owner, hook)
    if (!existsSync(parent)) {
      skip(`${parent} does not exist, so the guard cannot run`)
    }
    const parentBody = readFileSync(parent, "utf8")
    const chainsGithooks = parentBody.includes(`.githooks/${hook}`)
    const chainsLocalHooks = parentBody.includes(`hooks/${hook}`)
    const target = join(local, hook)
    if (chainsGithooks) {
      // Avoid running `.githooks/<hook>` twice when the global hook already invokes it directly.
      if (existsSync(target) && readFileSync(target, "utf8").includes(marker)) {
        rmSync(target, { force: true })
      }
      continue
    }
    chainedDirectly = false
    if (!chainsLocalHooks) {
      skip(`${parent} does not chain to .git/hooks/${hook}, so the guard cannot run`)
    }
    if (existsSync(target) && !readFileSync(target, "utf8").includes(marker)) {
      skip(`${target} belongs to something else; call .githooks/${hook} from it`)
    }
    mkdirSync(local, { recursive: true })
    // The worktree's own version runs; a commit from before the guards existed has none.
    writeFileSync(
      target,
      `#!/bin/sh\n${marker}\nhook="$(git rev-parse --show-toplevel)/.githooks/${hook}"\n[ ! -x "$hook" ] || exec "$hook" "$@"\n`,
    )
    chmodSync(target, 0o755)
  }
  console.log(
    chainedDirectly
      ? `maskera Git hooks active (.githooks, chained directly from ${hookPath}).`
      : `maskera Git hooks installed (${local}, chained from ${hookPath}).`,
  )
} else {
  execFileSync("git", ["config", "--local", "core.hooksPath", ".githooks"])
  console.log("maskera Git hooks installed (.githooks).")
}
