import { afterEach, expect, test, vi } from 'vitest'
import { historicalImageUrl, imageDataUrl, imageFileLimit, imageType } from '../../src/codex/image-input.ts'
import { Attachments } from '../../src/state/attachments.ts'

const encoded = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGMQMgkDAAD4AJ3MaiF4AAAAAElFTkSuQmCC'
const makePng = () => Uint8Array.from(atob(encoded), byte => byte.charCodeAt(0))
const goodData = 'data:image/png;base64,' + encoded
afterEach(() => vi.unstubAllGlobals())

test('checks raster bytes, dimensions and encoded payloads before displaying historical images', () => {
  const png = makePng()
  expect(imageType(png)).toBe('image/png')
  expect(imageDataUrl(png, 'image/png')).toBe(goodData)
  expect(historicalImageUrl(goodData)).toBe(goodData)
  const dims = new DataView(png.buffer)
  dims.setUint32(16, 5000)
  dims.setUint32(20, 5000)
  expect(imageType(png)).toBeUndefined()
  for (const value of ['https://host.test/a.png', 'javascript:alert(1)', 'data:image/svg+xml;base64,PHN2Zy8+',
    'data:text/html;base64,PHN2Zy8+', goodData.replace('image/png', 'image/jpeg'), goodData + '\n',
    'data:image/png;base64,' + 'A'.repeat(imageFileLimit * 2)]) {
    expect(historicalImageUrl(value)).toBeUndefined()
  }
})

test('retires removed preparation while preserving a later image in another draft', async () => {
  vi.stubGlobal('createImageBitmap', vi.fn(async () => ({ close: vi.fn() })))
  let release!: (bytes: ArrayBuffer) => void
  const file = new File([makePng()], 'name.png')
  const bytes = file.arrayBuffer()
  file.arrayBuffer = () => new Promise(resolve => { release = resolve })
  const drafts = new Attachments(() => {})
  const adding = drafts.add('a', [file])
  const id = drafts.entries('a')[0].id
  drafts.remove('a', new Set([id]))
  await drafts.add('b', [new File([makePng()], 'other.png')])
  release(await bytes)
  await adding
  expect(drafts.entries('a')).toEqual([])
  expect(drafts.entries('b')).toEqual([expect.objectContaining({ url: goodData })])
})

test('blocks rejected files and reports attachment-count overflow', async () => {
  const attachments = new Attachments(() => {})
  const files = Array.from({ length: 5 }, (_, index) => new File(['<svg/>'], `spoof${index}.png`, { type: 'image/png' }))
  await attachments.add('draft', files)
  expect(attachments.entries('draft')).toHaveLength(4)
  expect(attachments.entries('draft').every(entry => entry.error && !entry.url)).toBe(true)
  expect(attachments.error('draft')).toContain('Only 4 images')
  attachments.dismissError('draft')
  expect(attachments.error('draft')).toBeUndefined()
})
