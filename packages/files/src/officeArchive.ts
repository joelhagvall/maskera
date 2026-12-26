// Import diagnostics only. Reject ambiguous package layouts before selecting
// XML parts.
import { deflateSync, inflateSync, type Unzipped } from "fflate"
import { crc32, deflateRawNative, inflateRawNative } from "./zipChecksum"

const MAX_ENTRIES = 2_000
const MAX_EXPANDED = 100 * 1024 * 1024
const MAX_RATIO = 200
const RATIO_THRESHOLD = 1024 * 1024
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
const utf8Enc = new TextEncoder()
const PRECOMPRESSED_EXT_RE = /\.(?:png|jpe?g|gif|webp|zip|mp4|woff2)$/i

type Part = {
  name: string
  offset: number
  start: number
  end: number
  next: number
  stored: boolean
  expanded: number
  crc: number
}

function requireZip(valid: boolean): asserts valid {
  if (!valid) throw new Error("Ambiguous or unsupported ZIP record.")
}

function checkRatio(size: number, compressed: number) {
  if (size > RATIO_THRESHOLD && size > Math.max(1, compressed) * MAX_RATIO) {
    throw new Error(`Archive exceeds max compression ratio (${MAX_RATIO}:1).`)
  }
}

function nameKey(name: string) {
  const key = name.normalize("NFKC").toLowerCase().replace(/\/$/u, "")
  if (
    !key ||
    /[\p{Cc}\p{Cf}\\:%]/u.test(key) ||
    key
      .split("/")
      .some((part) => !part || part.endsWith(".") || part.endsWith(" ") || part === "__proto__")
  ) {
    throw new Error("Archive contains unsafe entry path.")
  }
  return key
}

export type OfficeArchive = {
  format: "docx" | "xlsx" | null
  read: (filter?: (name: string) => boolean) => Unzipped
  repack: (modified: Readonly<Record<string, Uint8Array>>) => Uint8Array<ArrayBuffer>
}

/** Single-disk ZIP32. Read the central index once, reconcile every local
 * record and prove non-overlapping, complete coverage before inflation.
 * ZIP64, encryption and alternate Unicode path records are outside profile.
 * Some writers reserve room for ZIP64 sizes in the local record and leave it zero.
 * It has no meaning while the 32-bit sizes are set, so exactly that form is allowed.
 * Not together with a descriptor, whose sizes some readers then expect to be 64-bit.
 * PKWARE APPNOTE sections 4.3.7-4.3.16, 4.4.4, 4.6.9. */
export function inspectArchive(bytes: Uint8Array): OfficeArchive {
  const size = bytes.byteLength
  requireZip(size >= 22)
  const data = new DataView(bytes.buffer, bytes.byteOffset, size)
  const u16 = (at: number) => data.getUint16(at, true)
  const u32 = (at: number) => data.getUint32(at, true)
  const parts: Part[] = []
  const seen = new Set<string>()
  let footer = -1
  for (let at = size - 22; at >= Math.max(0, size - 22 - 65535); at--) {
    if (u32(at) === 0x06054b50) {
      // One end record only. Some readers use the last one even when its length is wrong,
      // and a ZIP64 locator before it, so either could show them another document.
      requireZip((footer === -1) === (at + 22 + u16(at + 20) === size))
      if (footer === -1) footer = at
    }
  }
  requireZip(footer >= 0 && u32(footer + 4) === 0)
  requireZip(footer < 20 || u32(footer - 20) !== 0x07064b50)
  const count = u16(footer + 10)
  requireZip(u16(footer + 8) === count)
  if (count > MAX_ENTRIES)
    throw new Error(`Archive exceeds max allowed entry count (${MAX_ENTRIES}).`)
  const directory = u32(footer + 16)
  requireZip(directory + u32(footer + 12) === footer)

  const reservedZip64 = (at: number) =>
    u16(at + 2) === 16 && bytes.subarray(at + 4, at + 20).every((b) => b === 0)

  function extras(start: number, end: number, reservable = false) {
    let at = start
    while (at < end) {
      requireZip(at + 4 <= end)
      const id = u16(at)
      requireZip(id !== 0x7075 && id !== 0x9901)
      requireZip(id !== 0x0001 || (reservable && reservedZip64(at)))
      at += 4 + u16(at + 2)
    }
    requireZip(at === end)
  }
  let cursor = directory
  let total = 0
  for (let i = 0; i < count; i++) {
    requireZip(cursor + 46 <= footer && u32(cursor) === 0x02014b50 && u16(cursor + 34) === 0)
    const flags = u16(cursor + 8)
    const method = u16(cursor + 10)
    const stored = method === 0
    const crc = u32(cursor + 16)
    const compressed = u32(cursor + 20)
    const expanded = u32(cursor + 24)
    const length = u16(cursor + 28)
    const offset = u32(cursor + 42)
    requireZip(
      (flags & ~0x080e) === 0 &&
        (stored ? compressed === expanded : method === 8 && compressed > 0),
    )
    total += expanded
    if (total > MAX_EXPANDED)
      throw new Error(`Archive exceeds max allowed uncompressed size (${MAX_EXPANDED} bytes).`)
    checkRatio(expanded, compressed)
    const nameStart = cursor + 46
    const nameEnd = nameStart + length
    const extraEnd = nameEnd + u16(cursor + 30)
    cursor = extraEnd + u16(cursor + 32)
    requireZip(cursor <= footer && length > 0 && length <= 1024)
    extras(nameEnd, extraEnd)
    const name = utf8.decode(bytes.subarray(nameStart, nameEnd))
    requireZip((flags & 0x0800) !== 0 || name.length === length)
    const key = nameKey(name)
    requireZip(!seen.has(key) && (!name.endsWith("/") || expanded === 0))
    seen.add(key)
    requireZip(offset + 30 <= directory && u32(offset) === 0x04034b50)
    requireZip(
      u16(offset + 6) === flags && u16(offset + 8) === method && u16(offset + 26) === length,
    )
    const localName = offset + 30
    const start = localName + length + u16(offset + 28)
    const end = start + compressed
    requireZip(end <= directory)
    for (let k = 0; k < length; k++) requireZip(bytes[nameStart + k] === bytes[localName + k])
    const descriptor = (flags & 8) !== 0
    extras(localName + length, start, !descriptor)
    const sizesMatch = (p: number) =>
      u32(p) === crc && u32(p + 4) === compressed && u32(p + 8) === expanded
    requireZip(
      sizesMatch(offset + 14) ||
        (descriptor && u32(offset + 14) === 0 && u32(offset + 18) === 0 && u32(offset + 22) === 0),
    )
    let next = end
    if (descriptor) {
      requireZip(end + 12 <= directory)
      const plain = sizesMatch(end)
      const signed = end + 16 <= directory && u32(end) === 0x08074b50 && sizesMatch(end + 4)
      requireZip(plain !== signed)
      next += signed ? 16 : 12
    }
    parts.push({ name, offset, start, end, next, stored, expanded, crc })
  }
  requireZip(cursor === footer)
  checkRatio(total, size)
  let last = 0
  for (const entry of [...parts].sort((a, b) => a.offset - b.offset)) {
    requireZip(entry.offset === last)
    last = entry.next
  }
  requireZip(last === directory)
  const has = (path: string) => parts.some((p) => p.name.toLowerCase() === path)
  const doc = has("word/document.xml")
  const book = has("xl/workbook.xml")
  requireZip(!(doc && book))
  return {
    format: doc ? "docx" : book ? "xlsx" : null,
    read(filter) {
      const out: Unzipped = Object.create(null)
      for (const part of parts) {
        if (filter && !filter(part.name)) continue
        const packed = bytes.subarray(part.start, part.end)
        // One sentinel byte detects expansion beyond a dishonest declared
        // length even when the inflater truncates to its provided capacity.
        let raw: Uint8Array<ArrayBuffer>
        if (part.stored) {
          raw = new Uint8Array(packed)
        } else {
          const inflated = inflateRawNative(packed, part.expanded + 1)
          raw =
            inflated ??
            (inflateSync(packed, {
              out: new Uint8Array(part.expanded + 1),
            }) as Uint8Array<ArrayBuffer>)
        }
        requireZip(raw.length === part.expanded && crc32(raw) === part.crc)
        out[part.name] = raw
      }
      return out
    },
    repack(modified) {
      const count = parts.length
      const records: Array<{
        nameBytes: Uint8Array
        payload: Uint8Array
        crc: number
        expanded: number
        method: number
        offset: number
      }> = new Array(count)
      let localTotal = 0
      let cdTotal = 0
      for (let i = 0; i < count; i++) {
        const part = parts[i] as Part
        const nameBytes = utf8Enc.encode(part.name)
        const nextData = Object.hasOwn(modified, part.name) ? modified[part.name] : undefined
        let payload: Uint8Array
        let crc: number
        let expanded: number
        let method: number
        if (nextData !== undefined) {
          expanded = nextData.byteLength
          crc = crc32(nextData)
          method = 0
          payload = nextData
          if (expanded >= 64 && !PRECOMPRESSED_EXT_RE.test(part.name)) {
            const deflated = deflateRawNative(nextData, 1) ?? deflateSync(nextData, { level: 1 })
            if (deflated.byteLength > 0 && deflated.byteLength < expanded) {
              method = 8
              payload = deflated
            }
          }
        } else {
          // Copy already-validated unmodified entries verbatim (zero inflate/deflate/CRC32).
          payload = bytes.subarray(part.start, part.end)
          crc = part.crc
          expanded = part.expanded
          method = part.stored ? 0 : 8
        }
        records[i] = { nameBytes, payload, crc, expanded, method, offset: localTotal }
        localTotal += 30 + nameBytes.byteLength + payload.byteLength
        cdTotal += 46 + nameBytes.byteLength
      }

      const out = new Uint8Array(localTotal + cdTotal + 22)
      const view = new DataView(out.buffer)
      let pos = 0
      for (let i = 0; i < count; i++) {
        const r = records[i] as (typeof records)[number]
        const nl = r.nameBytes.byteLength
        const cl = r.payload.byteLength
        view.setUint32(pos, 0x04034b50, true)
        view.setUint16(pos + 4, 20, true)
        view.setUint16(pos + 6, 0x0800, true)
        view.setUint16(pos + 8, r.method, true)
        view.setUint16(pos + 10, 0, true)
        view.setUint16(pos + 12, 0x0021, true)
        view.setUint32(pos + 14, r.crc, true)
        view.setUint32(pos + 18, cl, true)
        view.setUint32(pos + 22, r.expanded, true)
        view.setUint16(pos + 26, nl, true)
        view.setUint16(pos + 28, 0, true)
        pos += 30
        out.set(r.nameBytes, pos)
        pos += nl
        out.set(r.payload, pos)
        pos += cl
      }
      const cdOffset = pos
      for (let i = 0; i < count; i++) {
        const r = records[i] as (typeof records)[number]
        const nl = r.nameBytes.byteLength
        view.setUint32(pos, 0x02014b50, true)
        view.setUint16(pos + 4, 20, true)
        view.setUint16(pos + 6, 20, true)
        view.setUint16(pos + 8, 0x0800, true)
        view.setUint16(pos + 10, r.method, true)
        view.setUint16(pos + 12, 0, true)
        view.setUint16(pos + 14, 0x0021, true)
        view.setUint32(pos + 16, r.crc, true)
        view.setUint32(pos + 20, r.payload.byteLength, true)
        view.setUint32(pos + 24, r.expanded, true)
        view.setUint16(pos + 28, nl, true)
        view.setUint16(pos + 30, 0, true)
        view.setUint16(pos + 32, 0, true)
        view.setUint16(pos + 34, 0, true)
        view.setUint16(pos + 36, 0, true)
        view.setUint32(pos + 38, 0, true)
        view.setUint32(pos + 42, r.offset, true)
        pos += 46
        out.set(r.nameBytes, pos)
        pos += nl
      }
      view.setUint32(pos, 0x06054b50, true)
      view.setUint16(pos + 4, 0, true)
      view.setUint16(pos + 6, 0, true)
      view.setUint16(pos + 8, count, true)
      view.setUint16(pos + 10, count, true)
      view.setUint32(pos + 12, cdTotal, true)
      view.setUint32(pos + 16, cdOffset, true)
      view.setUint16(pos + 20, 0, true)
      return out
    },
  }
}
