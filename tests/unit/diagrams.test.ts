import { expect, test } from 'vitest'
import { svgMaxSource, validateDiagramSvg } from '../../src/ui/diagram-svg.ts'
import { mermaidInput, mermaidMaxSource } from '../../src/ui/mermaid-config.ts'

test('bounds Mermaid source and disallows renderer configuration in the diagram', () => {
  expect(mermaidInput('flowchart TD\n  A[開始] --> B[終了]\n')).toBe(true)
  expect(mermaidInput('a'.repeat(mermaidMaxSource))).toBe(true)
  expect(mermaidInput('a'.repeat(mermaidMaxSource + 1))).toBe(false)
  expect(mermaidInput('  \n---\nconfig:\n  htmlLabels: true\n---\nflowchart LR')).toBe(false)
  expect(mermaidInput('flowchart LR\n%% {init: {"securityLevel":"loose"}}%%\nA-->B')).toBe(false)
})

test('rejects oversized and unsafe SVG declarations before handing input to XML parsing', () => {
  expect(validateDiagramSvg(' '.repeat(svgMaxSource + 1))).toBeUndefined()
  expect(validateDiagramSvg('<!DOCTYPE svg SYSTEM "https://fixture.invalid/external"><svg/>')).toBeUndefined()
  expect(validateDiagramSvg('<?xml-stylesheet href="https://fixture.invalid/external"?><svg/>')).toBeUndefined()
})
