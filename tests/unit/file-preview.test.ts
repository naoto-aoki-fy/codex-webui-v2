import { describe, expect, test } from 'vitest'
import { localFileReference, resolveFilePath } from '../../src/workspace/file-reference.ts'
import { previewImageType } from '../../src/workspace/preview-image.ts'
import { animatedWebp } from '../fixtures/preview-images.ts'

describe('conversation file references', () => {
  test.each([
    ['/out/build.log', '/unrelated', '/out/build.log', undefined],
    ['file:///out/my%20build.log:42', '', '/out/my build.log', 42],
    ['app.ts:42', '/repo', '/repo/app.ts', 42],
    ['../src/app.ts:100', '/repo/tools', '/repo/src/app.ts', 100],
    ['./README:4', '/repo', '/repo/README', 4],
    ['./literal%3A42%23.txt', '/repo', '/repo/literal:42#.txt', undefined],
  ] as const)('resolves %s against %s', (href, cwd, path, line) => {
    const reference = localFileReference(href)
    expect(reference?.line).toBe(line)
    expect(resolveFilePath(reference!.path, cwd)).toBe(path)
  })

  test.each([
    'https://example.org/a:42', 'https:42', '//example.org/a', 'mailto:dev@example.org',
    'ftp://example.org/a', 'javascript:42', 'file://localhost/a', 'file://other.example/a',
    'file:/path', 'file:relative', 'file:////host/share', '#section', '?view=compact',
    'file:///a%00.txt', 'file:///a%ZZ', 'app.ts:0', 'app.ts:9007199254740992',
  ])('does not read %s as a file', href => {
    expect(localFileReference(href)).toBeUndefined()
  })

  test('requires an absolute server working directory for relative paths', () => {
    for (const cwd of ['', 'relative', 'C:\\work']) expect(resolveFilePath('app.ts', cwd)).toBeUndefined()
    expect(resolveFilePath('/out/image:42#.png', '')).toBe('/out/image:42#.png')
  })

  test('keeps directory-only destinations from resolving to regular files', () => {
    for (const path of ['image.png/', '/out/image.png/.', '/out/image.png/child/..', '../', '.']) {
      expect(resolveFilePath(path, '/out')).toBeUndefined()
    }
  })
})

const lossy = 'UklGRjwAAABXRUJQVlA4IDAAAADQAQCdASoDAAIAAUAmJaACdLoB+AADsAD+8ut//NgVzXPv9//S4P0uD9Lg/9KQAAA='
const lossless = 'UklGRhwAAABXRUJQVlA4TA8AAAAvAkAAAAcQ/Y/+ByKi/wEA'
const bytes = (base64: string) => Uint8Array.from(Buffer.from(base64, 'base64'))

describe('WebP file previews', () => {
  test.each([lossy, lossless])('detects static WebP dimensions from the bitstream', sample => {
    expect(previewImageType(bytes(sample))).toEqual({ mime: 'image/webp', dimensions: [3, 2] })
  })

  test('accepts a WebP animation and detects its canvas dimensions', () => {
    expect(previewImageType(bytes(animatedWebp))).toEqual({ mime: 'image/webp', dimensions: [3, 2] })
  })

  test('rejects corrupt and out-of-bounds WebP headers', () => {
    const wrongSize = bytes(lossless)
    wrongSize[4]++
    const wrongSignature = bytes(lossy)
    wrongSignature[23] = 0
    const invalidFrame = bytes(animatedWebp)
    invalidFrame[60] = 255 // ANMF's declared width exceeds the VP8X canvas.
    const invalidFrameData = bytes(animatedWebp)
    invalidFrameData[76] = 0 // Invalid VP8L start code.
    for (const corrupt of [wrongSize, wrongSignature, invalidFrame, invalidFrameData, bytes(animatedWebp).slice(0, -2)]) {
      expect(previewImageType(corrupt)).toBeUndefined()
    }
  })
})
