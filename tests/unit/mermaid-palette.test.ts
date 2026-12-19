import { expect, test } from 'vitest'
import { contrastRatio, darkPaint, gamutMappedRgb, toOklch } from '../../src/ui/mermaid-color.mjs'

test.each([
  [[236, 236, 255], [32, 32, 45]],
  [[255, 255, 222], [28, 27, 2]],
  [[255, 236, 254], [39, 25, 38]],
  [[236, 255, 254], [15, 30, 29]],
  [[51, 51, 51], [164, 164, 164]],
  [[255, 255, 255], [24, 24, 24]],
  [[0, 0, 0], [242, 242, 242]],
])('maps Mermaid default sRGB %j through OKLCH to %j', (source, expected) => {
  expect(darkPaint(source)).toEqual(expected)
})

test('reduces only the chroma of out-of-gamut Mermaid paints', () => {
  const [lightness, chroma, hue] = toOklch([255, 0, 0])
  expect(lightness).toBeCloseTo(0.627955, 6)
  expect(chroma).toBeCloseTo(0.257683, 6)
  expect(hue).toBeCloseTo(0.510228, 6)
  expect(gamutMappedRgb(lightness, chroma, hue)).toEqual([255, 0, 0])
  const target = 0.21 + 0.75 * (1 - lightness)
  const dark = darkPaint([255, 0, 0])
  expect(dark).toEqual([183, 0, 0])
  const [newLightness, newChroma, newHue] = toOklch(dark)
  expect(newLightness).toBeCloseTo(target, 2)
  expect(newChroma).toBeLessThan(chroma)
  expect(newHue).toBeCloseTo(hue, 6)
  const pastel = toOklch([255, 236, 254])
  expect(toOklch(darkPaint([255, 236, 254]))[1]).toBeCloseTo(pastel[1], 2)
})

test('corrects Mermaid contrast against adjacent 8-bit colors without rounding the ratio', () => {
  const black = [0, 0, 0]
  const white = [255, 255, 255]
  const fill = darkPaint([236, 236, 255])
  const original = [147, 112, 219]
  const stroke = darkPaint(original, [black, fill], 3)
  expect(contrastRatio(darkPaint(original), fill)).toBeLessThan(3)
  expect(stroke).toEqual([122, 87, 191])
  expect(contrastRatio(stroke, fill)).toBeGreaterThanOrEqual(3)
  expect(contrastRatio([122, 86, 191], fill)).toBeLessThan(3)
  expect(darkPaint([51, 51, 51], [fill], 4.5)).toEqual([164, 164, 164])
  expect(darkPaint([51, 51, 51], [white], 4.5)).toEqual([118, 118, 118])
  expect(contrastRatio([118, 118, 118], white)).toBeGreaterThan(4.5)
  expect(contrastRatio([119, 119, 119], white)).toBeLessThan(4.5)
})
