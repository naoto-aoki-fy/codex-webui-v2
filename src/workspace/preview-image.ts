import { allowedDimensions, imageType } from '../codex/image-input.ts'

type Dimensions = readonly [number, number]

const vp8 = 0x56503820
const vp8l = 0x5650384c

function webpFrame(view: DataView, kind: number, start: number, length: number): Dimensions | undefined {
  if (kind === vp8) {
    if (length < 10 || (view.getUint8(start) & 1) || view.getUint8(start + 3) !== 0x9d
      || view.getUint16(start + 4) !== 0x012a) return
    return [view.getUint16(start + 6, true) & 0x3fff, view.getUint16(start + 8, true) & 0x3fff]
  }
  if (length < 5 || view.getUint8(start) !== 0x2f) return
  const packed = view.getUint32(start + 1, true)
  if (packed >>> 29) return
  return [(packed & 0x3fff) + 1, ((packed >>> 14) & 0x3fff) + 1]
}

function animatedWebpFrame(view: DataView, offset: number, end: number): Dimensions | undefined {
  if (offset + 8 > end) return
  if (view.getUint32(offset) === 0x414c5048) { // ALPH
    const length = view.getUint32(offset + 4, true)
    offset += 8 + length + length % 2
  }
  if (offset + 8 > end) return
  const kind = view.getUint32(offset)
  const length = view.getUint32(offset + 4, true)
  if ((kind === vp8 || kind === vp8l) && offset + 8 + length + length % 2 === end) {
    return webpFrame(view, kind, offset + 8, length)
  }
}

function webpDimensions(view: DataView): Dimensions | undefined {
  const size = view.byteLength
  if (size < 20 || view.getUint32(4, true) !== size - 8 || view.getUint32(8) !== 0x57454250) return
  let canvas: Dimensions | undefined
  let frame: Dimensions | undefined
  let animated = false
  let animationHeader = false
  let animationFrame = false
  const uint24 = (offset: number) => view.getUint8(offset) + view.getUint16(offset + 1, true) * 256

  for (let offset = 12; offset < size;) {
    if (offset + 8 > size) return
    const kind = view.getUint32(offset)
    const length = view.getUint32(offset + 4, true)
    const start = offset + 8
    offset = start + length + (length % 2)
    if (offset > size) return
    if (kind === 0x56503858) { // VP8X
      if (start !== 20 || length !== 10) return
      animated = !!(view.getUint8(start) & 2)
      canvas = [uint24(start + 4) + 1, uint24(start + 7) + 1]
    } else if (kind === vp8 || kind === vp8l) {
      if (frame) return
      frame = webpFrame(view, kind, start, length)
      if (!frame) return
    } else if (kind === 0x414e494d) { // ANIM
      if (!animated || animationHeader || length !== 6) return
      animationHeader = true
    } else if (kind === 0x414e4d46) { // ANMF
      if (!canvas || !animationHeader || length < 24) return
      const x = uint24(start) * 2
      const y = uint24(start + 3) * 2
      const width = uint24(start + 6) + 1
      const height = uint24(start + 9) + 1
      if (x + width > canvas[0] || y + height > canvas[1]) return
      const extent = animatedWebpFrame(view, start + 16, start + length)
      if (extent?.[0] !== width || extent[1] !== height) return
      animationFrame = true
    }
  }
  if (animated) return animationFrame && !frame ? canvas : undefined
  if (frame && (!canvas || (canvas[0] === frame[0] && canvas[1] === frame[1]))) return frame
}

function gifDimensions(view: DataView): Dimensions | undefined {
  const length = view.byteLength
  if (length < 14 || ![0x3761, 0x3961].includes(view.getUint16(4))) return
  const width = view.getUint16(6, true)
  const height = view.getUint16(8, true)
  if (!allowedDimensions(width, height)) return
  const paletteSize = (flags: number) => flags & 0x80 ? 3 << ((flags & 7) + 1) : 0
  let offset = 13 + paletteSize(view.getUint8(10))
  let frame = false
  while (offset < length) {
    const kind = view.getUint8(offset++)
    if (kind === 0x3b) return frame && offset === length ? [width, height] : undefined
    if (kind === 0x2c) {
      if (offset + 9 > length) return
      const left = view.getUint16(offset, true)
      const top = view.getUint16(offset + 2, true)
      const frameWidth = view.getUint16(offset + 4, true)
      const frameHeight = view.getUint16(offset + 6, true)
      if (!frameWidth || !frameHeight || left + frameWidth > width || top + frameHeight > height) return
      offset += 10 + paletteSize(view.getUint8(offset + 8)) // Descriptor, palette and LZW code size.
      frame = true
    } else if (kind === 0x21) offset++ // Extension label.
    else return
    while (offset < length) {
      const blockSize = view.getUint8(offset++)
      if (!blockSize) break
      offset += blockSize
    }
  }
}

function avifDimensions(view: DataView): Dimensions | undefined {
  const length = view.byteLength
  const ftypSize = view.getUint32(0)
  if (ftypSize < 16 || ftypSize > length || ftypSize % 4) return
  let avif = false
  for (let offset = 8; offset < ftypSize; offset += 4) {
    if (offset === 12) continue // Minor version.
    const brand = view.getUint32(offset)
    avif ||= brand === 0x61766966 || brand === 0x61766973 // avif / avis
  }
  if (!avif) return

  let dimensions: Dimensions | undefined
  // Bound all declared image extents, including auxiliary images. The decoder
  // verifies the actual primary image and any sequence decoder configuration.
  const inspect = (start: number, end: number, depth: number): boolean => {
    for (let offset = start; offset < end;) {
      if (offset + 8 > end) return false
      let size = view.getUint32(offset)
      const kind = view.getUint32(offset + 4)
      let body = offset + 8
      if (size === 1) {
        if (body + 8 > end || view.getUint32(body) !== 0) return false
        size = view.getUint32(body + 4)
        body += 8
      } else if (size === 0) size = end - offset
      const next = offset + size
      if (next < body || next > end) return false
      if (depth === 0 && kind === 0x6d657461) { // meta is a FullBox
        if (body + 4 > next || !inspect(body + 4, next, 1)) return false
      } else if ((depth === 1 && kind === 0x69707270) || (depth === 2 && kind === 0x6970636f)) { // iprp / ipco
        if (!inspect(body, next, depth + 1)) return false
      } else if (depth === 3 && kind === 0x69737065) { // ispe
        if (body + 12 !== next) return false
        const extent: Dimensions = [view.getUint32(body + 4), view.getUint32(body + 8)]
        if (!allowedDimensions(...extent)) return false
        dimensions ??= extent
      }
      offset = next
    }
    return true
  }
  if (inspect(ftypSize, length, 0)) return dimensions
}

export function previewImageType(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const { byteLength: length } = view
  if (length < 8) return
  const signature = view.getUint32(0)
  if (signature === 0x52494646) {
    const dimensions = webpDimensions(view)
    if (dimensions && allowedDimensions(...dimensions)) return { mime: 'image/webp', dimensions }
  } else if (signature === 0x47494638) {
    const dimensions = gifDimensions(view)
    if (dimensions) return { mime: 'image/gif', dimensions }
  } else if (view.getUint32(4) === 0x66747970) {
    const dimensions = avifDimensions(view)
    if (dimensions) return { mime: 'image/avif', dimensions }
  } else if (signature === 0x89504e47) {
    if (length < 45 || view.getUint32(4) !== 0x0d0a1a0a || view.getUint32(8) !== 13
      || view.getUint32(12) !== 0x49484452) return
    const dimensions = [view.getUint32(16), view.getUint32(20)] as const
    if (!allowedDimensions(...dimensions)) return
    for (let offset = 33; offset + 12 <= length;) {
      const size = view.getUint32(offset)
      const kind = view.getUint32(offset + 4)
      const body = offset + 8
      offset += size + 12
      if (offset > length) return
      if (kind === 0x6663544c) { // fcTL
        if (size !== 26) return
        const width = view.getUint32(body + 4)
        const height = view.getUint32(body + 8)
        if (!width || !height || view.getUint32(body + 12) + width > dimensions[0]
          || view.getUint32(body + 16) + height > dimensions[1]) return
      }
      if (kind === 0x49454e44 && size === 0 && offset === length) return { mime: 'image/png', dimensions }
    }
  } else if (imageType(bytes) === 'image/jpeg') {
    return { mime: 'image/jpeg' }
  }
}
