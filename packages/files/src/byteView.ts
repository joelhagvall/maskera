// Validate the built-in view, even when a worker, iframe or DOM text
// encoder allocated it in another realm. Reject shared storage and avoid
// caller-supplied byteLength, buffer and Symbol.toStringTag properties.
const typed = Object.getPrototypeOf(Uint8Array.prototype)
const kind = Object.getOwnPropertyDescriptor(typed, Symbol.toStringTag)?.get
const storage = Object.getOwnPropertyDescriptor(typed, "buffer")?.get
const length = Object.getOwnPropertyDescriptor(typed, "byteLength")?.get
const arrayBufferSize = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, "byteLength")?.get

/** Returns zero for empty, detached, shared or non-Uint8Array inputs. */
export function byteViewSize(value: unknown): number {
  if (!ArrayBuffer.isView(value) || kind?.call(value) !== "Uint8Array") return 0
  try {
    // The intrinsic throws on SharedArrayBuffer.
    if (!arrayBufferSize?.call(storage?.call(value))) return 0
    return length?.call(value) ?? 0
  } catch {
    return 0
  }
}

/** Validate and copy an actual, bounded, non-shared file view before any
 * callback or asynchronous work. Callers must inspect this copy, not the
 * supplied view, and must keep it private. */
export function snapshotFileBytes(input: Uint8Array, maxBytes: number, label = "File") {
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) throw new Error("Invalid file size limit.")
  const size = byteViewSize(input)
  if (size === 0) throw new Error("Empty or invalid file.")
  if (size > maxBytes) throw new Error(`${label} is ${size} bytes (max ${maxBytes} bytes).`)
  const bytes = new Uint8Array(input)
  if (bytes.length !== size) throw new Error("File size changed.")
  return bytes
}
