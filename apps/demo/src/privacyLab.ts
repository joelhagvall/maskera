export {
  applySurrogates,
  type SurrogateOptions,
  type SurrogateReplacement,
  type SurrogateResult,
} from "../../../packages/mcp/src/surrogates.ts"

/** Published v28 ONNX artifact SHA-256 (matching docs/benchmark-release.json). */
export const C413_MODEL_SHA256 = "d26cd5eb2bce5e0386c78f4c1dff222380778dab9fd1c4a084683ac9b1443634"

/** Compute SHA-256 hex digest of redacted text locally via Web Crypto (zero network). */
export async function sha256HexLocal(text: string): Promise<string> {
  if (typeof crypto !== "undefined" && crypto.subtle) {
    const bytes = new TextEncoder().encode(text)
    const digest = await crypto.subtle.digest("SHA-256", bytes)
    return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("")
  }
  // Synchronous fallback for non-SubtleCrypto test environments.
  let h1 = 0xdeadbeef ^ text.length
  let h2 = 0x41c6ce57 ^ text.length
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i)
    h1 = Math.imul(h1 ^ ch, 0x9e3779b1)
    h2 = Math.imul(h2 ^ ch, 0x5f356495)
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 0x85ebca6b) ^ Math.imul(h2 ^ (h2 >>> 13), 0xc2b2ae35)
  h2 = Math.imul(h2 ^ (h2 >>> 16), 0x85ebca6b) ^ Math.imul(h1 ^ (h1 >>> 13), 0xc2b2ae35)
  return `${(h2 >>> 0).toString(16).padStart(8, "0")}${(h1 >>> 0).toString(16).padStart(8, "0")}`
}
