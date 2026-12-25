import { stat, writeFile } from "node:fs/promises"

const MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000
const NOTICE = "Maskera has not checked for updates in 14 days. Run: npx -y @maskera/mcp doctor"

/**
 * The prompt hook runs with `--prefer-offline`, so it never learns about new versions.
 * Every other npx start has just asked the registry and records that in npm's npx folder.
 * Returns a notice when the last one is too old. Local only: no network and no processes.
 */
export async function updateNotice(): Promise<string | undefined> {
  const npxFolder = /^.*\/_npx\/[^/]+\//.exec(import.meta.url)?.[0]
  if (!npxFolder) return undefined
  const stamp = new URL(".maskera-update-check", npxFolder)
  // No stamp means npm just installed the package, which also asked the registry.
  const checkedAt =
    process.env.npm_config_prefer_offline === "true"
      ? await stat(stamp).then(
          (s) => s.mtimeMs,
          () => undefined,
        )
      : undefined
  if (checkedAt === undefined) {
    // An unwritable npm cache only costs the notice, never the verdict.
    await writeFile(stamp, "").catch(() => {})
    return undefined
  }
  return Date.now() - checkedAt > MAX_AGE_MS ? NOTICE : undefined
}
