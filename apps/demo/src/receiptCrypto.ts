/** Published v28 ONNX artifact SHA-256 (matching docs/benchmark-release.json). */
export const C413_MODEL_SHA256 = "d26cd5eb2bce5e0386c78f4c1dff222380778dab9fd1c4a084683ac9b1443634"

/**
 * Compute SHA-256 hex digest of redacted text locally via Web Crypto (zero network).
 * Returns `null` when SubtleCrypto is unavailable instead of substituting a weak hash.
 */
export async function sha256HexLocal(text: string): Promise<string | null> {
  if (typeof crypto === "undefined" || !crypto.subtle) {
    return null
  }
  const bytes = new TextEncoder().encode(text)
  const digest = await crypto.subtle.digest("SHA-256", bytes)
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("")
}
