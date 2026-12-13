// Local file writes stay on one descriptor and enforce single-owner 0600 files.
// A renamed, symlinked, world-readable, or multiply-linked target cannot silently
// substitute a different file or bypass private permissions.
import { type BigIntStats, constants } from "node:fs"
import { lstat, open, realpath } from "node:fs/promises"
import { dirname } from "node:path"

function unchanged(first: BigIntStats, second: BigIntStats): boolean {
  return (
    first.dev === second.dev &&
    first.ino === second.ino &&
    first.size === second.size &&
    first.uid === second.uid &&
    first.mode === second.mode &&
    first.nlink === second.nlink &&
    first.ctimeNs === second.ctimeNs &&
    first.mtimeNs === second.mtimeNs
  )
}

async function assertSnapshot(path: string, identity: BigIntStats): Promise<void> {
  if (!unchanged(identity, await lstat(path, { bigint: true }))) throw new Error("File changed")
}

function privateDestination(identity: BigIntStats): boolean {
  // Do not truncate before checking existing permissions. open(..., 0600) sets
  // permissions only when a file is created.
  return (
    !!process.geteuid &&
    identity.isFile() &&
    identity.uid === BigInt(process.geteuid()) &&
    identity.nlink === 1n &&
    (identity.mode & 0o7177n) === 0n
  )
}

export async function writeLocalFile(
  path: string,
  data: string | Uint8Array,
  overwrite = false,
): Promise<void> {
  if (
    !process.geteuid ||
    !constants.O_NOFOLLOW ||
    !constants.O_NONBLOCK ||
    (await realpath(dirname(path))) !== dirname(path)
  ) {
    throw new Error("Access denied")
  }
  const file = await open(
    path,
    constants.O_CREAT |
      constants.O_WRONLY |
      constants.O_NONBLOCK |
      constants.O_NOFOLLOW |
      (overwrite ? 0 : constants.O_EXCL),
    0o600,
  )
  try {
    const before = await file.stat({ bigint: true })
    if (!privateDestination(before) || (await realpath(path)) !== path) {
      throw new Error("Access denied")
    }
    await assertSnapshot(path, before)
    if (overwrite) await file.truncate(0)
    await file.writeFile(data)
    const written = await file.stat({ bigint: true })
    if (!privateDestination(written) || written.size !== BigInt(Buffer.byteLength(data))) {
      throw new Error("Unconfirmed local write")
    }
    await assertSnapshot(path, written)
  } finally {
    await file.close()
  }
}
