import { createHmac, randomBytes, timingSafeEqual } from "node:crypto"
import { mkdir, open, readFile, rename, unlink } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

export const PROXY_NONCE_HEADER = "x-maskera-nonce"
export const PROXY_PROOF_HEADER = "x-maskera-proof"
export const PROXY_VERSION_HEADER = "x-maskera-version"

const NONCE_RE = /^[A-Za-z0-9_-]{16,128}$/
const HEX_SECRET_RE = /^[0-9a-f]{32,128}$/i

export function isValidProxySecret(value: string | undefined): value is string {
  return typeof value === "string" && HEX_SECRET_RE.test(value.trim())
}

export function isValidNonce(value: string | string[] | undefined): value is string {
  return typeof value === "string" && NONCE_RE.test(value)
}

export function generateProxyNonce(): string {
  return randomBytes(16).toString("hex")
}

export function generateProxySecret(): string {
  return randomBytes(32).toString("hex")
}

export function getProxySecretDir(overrideDir?: string): string {
  return (
    overrideDir ??
    process.env.MASKERA_PROXY_SECRET_DIR ??
    join(homedir(), ".cache", "maskera", "proxy-secrets")
  )
}

export function getProxySecretPath(port: number, overrideDir?: string): string {
  return join(getProxySecretDir(overrideDir), `port-${port}.key`)
}

export async function writeProxySecret(
  port: number,
  secret: string,
  overrideDir?: string,
): Promise<string> {
  const filePath = getProxySecretPath(port, overrideDir)
  const dir = dirname(filePath)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const tmpPath = join(dir, `.port-${port}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`)
  let handle: Awaited<ReturnType<typeof open>> | null = null
  try {
    handle = await open(tmpPath, "wx", 0o600)
    await handle.writeFile(`${secret}\n`, "utf8")
    await handle.sync()
    await handle.close()
    handle = null
    await rename(tmpPath, filePath)
    return filePath
  } catch (err) {
    if (handle) await handle.close().catch(() => {})
    await unlink(tmpPath).catch(() => {})
    throw err
  }
}

export async function readProxySecret(port: number, overrideDir?: string): Promise<string | null> {
  const envSecret = process.env.MASKERA_PROXY_SECRET?.trim()
  if (envSecret && HEX_SECRET_RE.test(envSecret)) return envSecret
  try {
    const raw = (await readFile(getProxySecretPath(port, overrideDir), "utf8")).trim()
    return HEX_SECRET_RE.test(raw) ? raw : null
  } catch {
    return null
  }
}

export async function removeProxySecret(
  port: number,
  expectedSecret: string,
  overrideDir?: string,
): Promise<void> {
  const filePath = getProxySecretPath(port, overrideDir)
  try {
    const current = (await readFile(filePath, "utf8")).trim()
    if (current === expectedSecret) {
      await unlink(filePath)
    }
  } catch {
    // Already removed or inaccessible.
  }
}

export function computeProxyProof(secret: string, nonce: string, route: string): string {
  return createHmac("sha256", secret).update(`maskera-proxy-v1:${route}:${nonce}`).digest("hex")
}

export function verifyProxyProof(
  secret: string,
  nonce: string,
  route: string,
  proofHeader: string | null | undefined,
): boolean {
  if (!proofHeader || !isValidNonce(nonce)) return false
  const expected = computeProxyProof(secret, nonce, route)
  const expectedBuf = Buffer.from(expected, "utf8")
  const actualBuf = Buffer.from(proofHeader.trim().toLowerCase(), "utf8")
  if (expectedBuf.length !== actualBuf.length) return false
  return timingSafeEqual(expectedBuf, actualBuf)
}
