const checksums = Uint32Array.from({ length: 256 }, (_, value) => {
  let state = value
  for (let n = 0; n < 8; n++) state = (state >>> 1) ^ (state & 1 ? 0xedb88320 : 0)
  return state
})

export function crc32(data: Uint8Array): number {
  let state = 0xffffffff
  for (const byte of data) state = (state >>> 8) ^ (checksums[(state ^ byte) & 0xff] ?? 0)
  return (state ^ 0xffffffff) >>> 0
}
