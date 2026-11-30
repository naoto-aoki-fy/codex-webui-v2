export const imageFileLimit = 2 * 1024 * 1024
export const imageTotalLimit = 4 * 1024 * 1024
export const imageCountLimit = 4
const imagePixelLimit = 12_000_000

export function allowedDimensions(width: number, height: number) {
  return width > 0 && height > 0 && width * height <= imagePixelLimit
}

// Check the format and dimensions before passing untrusted bytes to an image decoder.
export function imageType(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (bytes.length >= 33 && view.getUint32(0) === 0x89504e47 && view.getUint32(4) === 0x0d0a1a0a
    && view.getUint32(8) === 13 && view.getUint32(12) === 0x49484452) {
    if (!allowedDimensions(view.getUint32(16), view.getUint32(20))) return
    for (let offset = 33; offset + 12 <= bytes.length;) {
      const length = view.getUint32(offset)
      const kind = view.getUint32(offset + 4)
      if (offset + length + 12 > bytes.length || kind === 0x6163544c) return // acTL
      if (kind === 0x49454e44 && length === 0) return 'image/png' // IEND
      offset += length + 12
    }
    return
  }
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return
  for (let offset = 2; offset + 3 < bytes.length;) {
    if (bytes[offset++] !== 0xff) return
    while (bytes[offset] === 0xff) offset++
    if (offset + 2 >= bytes.length) return
    const marker = bytes[offset++]
    if (marker === 0xda || marker === 0xd9) return
    const length = view.getUint16(offset)
    if (length < 2 || offset + length > bytes.length) return
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      if (length < 8) return
      return allowedDimensions(view.getUint16(offset + 5), view.getUint16(offset + 3)) ? 'image/jpeg' : undefined
    }
    offset += length
  }
}

let decoding = Promise.resolve()

export function validateRaster(blob: Blob, current: () => boolean = () => true) {
  const decode = decoding.then(async () => {
    if (!current()) return
    const bitmap = await createImageBitmap(blob)
    bitmap.close()
  })
  decoding = decode.catch(() => {})
  return decode
}

export function imageDataUrl(bytes: Uint8Array, mime: string) {
  let binary = ''
  for (let start = 0; start < bytes.length; start += 8192) {
    binary += String.fromCharCode(...bytes.subarray(start, start + 8192))
  }
  return `data:${mime};base64,${btoa(binary)}`
}

export function historicalImageUrl(value: unknown) {
  if (typeof value !== 'string' || value.length > Math.ceil(imageFileLimit / 3) * 4 + 23) return
  const match = /^data:(image\/(?:png|jpeg));base64,([A-Za-z0-9+/]+={0,2})$/.exec(value)
  if (!match) return
  try {
    const decoded = atob(match[2])
    if (decoded.length > imageFileLimit) return
    const bytes = new Uint8Array(decoded.length)
    for (let i = 0; i < decoded.length; i++) bytes[i] = decoded.charCodeAt(i)
    if (imageType(bytes) === match[1]) return value
  } catch {
    // Invalid encoded data is displayed as an unavailable attachment.
  }
}
