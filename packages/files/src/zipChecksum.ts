type NativeCrc32 = (data: Uint8Array) => number
type NativeInflateRawSync = (data: Uint8Array, options?: { maxOutputLength?: number }) => Uint8Array
type NativeDeflateRawSync = (data: Uint8Array, options?: { level?: number }) => Uint8Array

interface NativeZlib {
  crc32?: NativeCrc32
  inflateRawSync?: NativeInflateRawSync
  deflateRawSync?: NativeDeflateRawSync
}

const nativeZlib: NativeZlib | null = (() => {
  try {
    const proc = (
      globalThis as typeof globalThis & {
        process?: { getBuiltinModule?: (id: string) => NativeZlib | undefined }
      }
    ).process
    return proc?.getBuiltinModule?.("node:zlib") ?? null
  } catch {
    return null
  }
})()

const nativeCrc32: NativeCrc32 | null =
  typeof nativeZlib?.crc32 === "function" ? nativeZlib.crc32 : null
const nativeInflateRawFn: NativeInflateRawSync | null =
  typeof nativeZlib?.inflateRawSync === "function" ? nativeZlib.inflateRawSync : null
const nativeDeflateRawFn: NativeDeflateRawSync | null =
  typeof nativeZlib?.deflateRawSync === "function" ? nativeZlib.deflateRawSync : null

export function inflateRawNative(
  packed: Uint8Array,
  maxOutputLength: number,
): Uint8Array<ArrayBuffer> | null {
  if (nativeInflateRawFn === null) return null
  const buf = nativeInflateRawFn(packed, { maxOutputLength })
  // Zero-copy plain Uint8Array view so callers/tests never observe Buffer prototype quirks.
  return new Uint8Array(buf.buffer as ArrayBuffer, buf.byteOffset, buf.byteLength)
}

export function deflateRawNative(data: Uint8Array, level = 1): Uint8Array<ArrayBuffer> | null {
  if (nativeDeflateRawFn === null) return null
  const buf = nativeDeflateRawFn(data, { level })
  return new Uint8Array(buf.buffer as ArrayBuffer, buf.byteOffset, buf.byteLength)
}

let tables: [Uint32Array, Uint32Array, Uint32Array, Uint32Array] | null = null

function getTables(): [Uint32Array, Uint32Array, Uint32Array, Uint32Array] {
  if (tables) return tables
  const t0 = new Uint32Array(256)
  const t1 = new Uint32Array(256)
  const t2 = new Uint32Array(256)
  const t3 = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let n = 0; n < 8; n++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0)
    t0[i] = c
  }
  for (let i = 0; i < 256; i++) {
    let c = t0[i] as number
    c = (c >>> 8) ^ (t0[c & 0xff] as number)
    t1[i] = c
    c = (c >>> 8) ^ (t0[c & 0xff] as number)
    t2[i] = c
    c = (c >>> 8) ^ (t0[c & 0xff] as number)
    t3[i] = c
  }
  tables = [t0, t1, t2, t3]
  return tables
}

export function crc32Fallback(data: Uint8Array): number {
  const [t0, t1, t2, t3] = getTables()
  let state = 0xffffffff
  let i = 0
  const end4 = data.byteLength - 3
  while (i < end4) {
    state ^=
      (data[i] as number) |
      ((data[i + 1] as number) << 8) |
      ((data[i + 2] as number) << 16) |
      ((data[i + 3] as number) << 24)
    state =
      (t3[state & 0xff] as number) ^
      (t2[(state >>> 8) & 0xff] as number) ^
      (t1[(state >>> 16) & 0xff] as number) ^
      (t0[state >>> 24] as number)
    i += 4
  }
  while (i < data.byteLength) {
    state = (state >>> 8) ^ (t0[(state ^ (data[i] as number)) & 0xff] as number)
    i++
  }
  return (state ^ 0xffffffff) >>> 0
}

export function crc32(data: Uint8Array): number {
  if (nativeCrc32 !== null) return nativeCrc32(data) >>> 0
  return crc32Fallback(data)
}
