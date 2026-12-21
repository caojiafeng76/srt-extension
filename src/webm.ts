// YouTube's WebM/Opus streams use a 1 ms timecode scale. The EBML length
// can span multiple bytes. Reject unknown sizes and oversized clusters.
export function clusterInfo(bytes: Uint8Array) {
  if (bytes.length < 9 || bytes[0] !== 31 || bytes[1] !== 67 || bytes[2] !== 182 || bytes[3] !== 117)
    return
  const width = Math.clz32(bytes[4]) - 23
  if (width < 1 || width > 8) return
  let size = bytes[4] & (255 >> width)
  for (let i = 1; i < width; i++) size = size * 256 + bytes[4 + i]
  const pos = 4 + width
  if (size < 4 || size > 786432 || bytes[pos] !== 231) return
  const n = bytes[pos + 1] - 128
  if (n < 1 || n > 6 || bytes.length < pos + 2 + n) return
  let ms = 0
  for (let i = 0; i < n; i++) ms = ms * 256 + bytes[pos + 2 + i]
  return { length: pos + size, start: ms / 1000 }
}
