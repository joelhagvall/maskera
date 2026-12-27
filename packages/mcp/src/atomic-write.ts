import { randomBytes } from "node:crypto"
import { chmod, lstat, mkdir, open, realpath, rename, stat, unlink } from "node:fs/promises"
import { basename, dirname, join } from "node:path"

export interface AtomicWriteOptions {
  /** File mode for newly created files (existing file permissions are preserved). */
  defaultMode?: number
}

/**
 * Crash-safe atomic file writer:
 *  - resolves existing symlinks so writes update the link target without replacing the symlink
 *  - preserves existing file permissions (or uses `defaultMode`, defaulting to `0o600`)
 *  - writes to a same-directory temp file, calls `fsync`, renames atomically, and best-effort fsyncs the parent dir
 */
export async function writeFileAtomically(
  filePath: string,
  content: string | Buffer,
  options: AtomicWriteOptions = {},
): Promise<void> {
  let targetPath = filePath
  let existingMode: number | undefined

  try {
    const lst = await lstat(filePath)
    if (lst.isSymbolicLink()) {
      targetPath = await realpath(filePath)
      const targetStat = await stat(targetPath)
      existingMode = targetStat.mode & 0o777
    } else {
      existingMode = lst.mode & 0o777
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code !== "ENOENT") throw err
  }

  const dir = dirname(targetPath)
  await mkdir(dir, { recursive: true })

  const mode = existingMode ?? options.defaultMode ?? 0o600
  const tmpPath = join(
    dir,
    `.${basename(targetPath)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
  )

  let handle: Awaited<ReturnType<typeof open>> | null = null
  try {
    handle = await open(tmpPath, "wx", mode)
    const buf = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8")
    await handle.writeFile(buf)
    await handle.sync()
    await handle.close()
    handle = null

    // Enforce mode explicitly in case process umask masked bits during open().
    await chmod(tmpPath, mode).catch(() => {})
    await rename(tmpPath, targetPath)

    // Best-effort parent directory sync (some platforms/filesystems return EINVAL/EPERM).
    try {
      const dirHandle = await open(dir, "r")
      try {
        await dirHandle.sync()
      } finally {
        await dirHandle.close()
      }
    } catch {
      // Ignore unsupported directory fsync.
    }
  } catch (err) {
    if (handle) await handle.close().catch(() => {})
    await unlink(tmpPath).catch(() => {})
    throw err
  }
}
