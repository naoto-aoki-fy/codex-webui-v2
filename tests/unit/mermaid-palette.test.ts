import { expect, test } from 'vitest'
import { darkBackground, luminance, seriesColor } from '../../src/ui/mermaid-palette.mjs'

test.each([
  [[255, 242, 204], '#1B1913'],
  [[217, 242, 228], '#151916'],
  [[252, 224, 224], '#1A1616'],
  [[229, 236, 255], '#17181B'],
  [[255, 165, 0], '#1B0D00'],
  [[0, 255, 0], '#001B00'],
  [[255, 255, 255], '#1B1B1B'],
  [[118, 118, 118], '#060606'],
  [[117, 117, 117], undefined],
  [[0, 0, 128], undefined],
  [[0, 0, 0], undefined],
])('converts opaque Mermaid background RGB %j to %s', (channels, expected) => {
  expect(darkBackground(channels)).toBe(expected)
})

test('measures luminance in linear sRGB and repeats series with alternating brightness', () => {
  expect(luminance([0, 0, 0])).toBe(0)
  expect(luminance([255, 255, 255])).toBe(1)
  expect(luminance([117, 117, 117])).toBeLessThan(0.18)
  expect(luminance([118, 118, 118])).toBeGreaterThan(0.18)
  expect([0, 7, 8, 16].map(index => seriesColor('default', index))).toEqual([
    '#3973B9', '#AD5181', '#5587C3', '#31639F',
  ])
  expect([0, 7, 8, 16].map(index => seriesColor('dark', index))).toEqual([
    '#78A9E6', '#DA8DB5', '#8BB5EA', '#6791C6',
  ])
})
