import { lexer, type Tokens } from 'marked'
import { expect, test } from 'vitest'
import { formulaInput, maxTexLength, type MathToken } from '../../src/ui/markdown-math.ts'
import { parseMarkdown } from '../../src/ui/markdown.ts'

const parse = (source: string) => parseMarkdown(source, lexer)

function formulas(source: string) {
  const found: MathToken[] = []
  function visit(value: unknown) {
    if (Array.isArray(value)) value.forEach(visit)
    else if (value && typeof value === 'object') {
      if ('type' in value && value.type === 'math') found.push(value as MathToken)
      else Object.values(value).forEach(visit)
    }
  }
  visit(parse(source))
  return found
}

test('recognizes the four formula delimiters and preserves their TeX', () => {
  const inline = [String.raw`\(\frac{1}{2}\)`, String.raw`$\int_0^1 t\,dt$`]
  const display = [String.raw`\[\sum_{i=1}^n i\]`, '$$\n' + String.raw`\begin{pmatrix} 1 & 2 \\ 3 & 4 \end{pmatrix}` + '\n$$']
  const source = `Inline ${inline.join(' and ')}.\n${display.join('\n\n')}\nAfter.`
  expect(formulas(source).map(({ raw: _raw, ...formula }) => formula)).toEqual([...inline, ...display].map((source, index) => ({
    type: 'math', source, tex: index === 1 ? source.slice(1, -1) : source.slice(2, -2), display: index >= 2,
  })))
  expect(parse(source).filter(token => token.type !== 'space').map(token => token.type))
    .toEqual(['paragraph', 'math', 'math', 'paragraph'])
})

test('preserves surrounding Markdown and recognizes formulas in quotes, links, and tables', () => {
  const source = [String.raw`**Bold** and [\(x_1\)](https://example.org)`, '', '> $y^2$', '',
    '| Formula | Code |', '| --- | --- |', '| $a*b$ | `$literal$` |'].join('\n')
  expect(formulas(source).map(formula => formula.tex)).toEqual(['x_1', 'y^2', 'a*b'])
  expect((parse(source)[0] as Tokens.Paragraph).tokens.map(token => token.type)).toEqual(['strong', 'text', 'link'])
  expect(formulas('**Compute $a*b$ and $a_b$**.').map(formula => formula.tex)).toEqual(['a*b', 'a_b'])
})

test('leaves escaped delimiters, amounts, and code alone', () => {
  const source = [String.raw`\$x and $20`, String.raw`\\(literal\) and \$5`, '$5 and $8 or $12',
    '$x $ and $y$2', '$ 4 $', '$a\nb$', '`$code$` and `\(code\)`', '```tex\n$$x$$\n```',
    '    $indented$'].join('\n\n')
  expect(formulas(source).filter(formula => formula.tex !== undefined)).toEqual([])
  expect(formulas(String.raw`$\$5 + x$`).map(formula => formula.tex)).toEqual([String.raw`\$5 + x`])
  expect(formulas('$5 and $x$').map(formula => formula.tex)).toEqual(['x'])
  expect(formulas('\n\\(a +\nb\\)').map(formula => formula.tex)).toEqual(['a +\nb'])
})

test('keeps partial LaTeX and finds each formula as its final delimiter arrives', () => {
  for (const [open, close] of [['\\(', '\\)'], ['$', '$'], ['\\[', '\\]'], ['$$', '$$']]) {
    const tex = String.raw`\frac{\{x\}}{2}`
    const partial = open + tex
    expect(formulas(partial)[0]).toMatchObject({ raw: partial })
    expect(formulas(partial)[0].tex).toBeUndefined()
    expect(formulas(partial + close)[0]).toMatchObject({ raw: partial + close, tex })
  }
  expect(formulas('$$\npartial\n\n```\n$$\n```')).toMatchObject([{ type: 'math', source: '$$\npartial\n', display: true }])
  expect(formulas('$x$2').some(formula => formula.tex !== undefined)).toBe(false)
  const invalid = String.raw`$\frac{1}$`
  expect(formulas(invalid)).toMatchObject([{ source: invalid, tex: String.raw`\frac{1}` }])
})

test('rejects oversized TeX, internal separators, and commands that modify shared TeX state', () => {
  const input = (tex: string) => formulaInput({ type: 'math', raw: '', source: '', tex, display: false })
  expect(input('x'.repeat(maxTexLength))).toBeDefined()
  expect(input('x'.repeat(maxTexLength + 1))).toBeUndefined()
  for (const tex of ['', ' \n ', '\uFDD1', String.raw`\def\fn{x}`, String.raw`\label{example}`,
    String.raw`\DeclareMathOperator{\Op}{foo}`, String.raw`\mmlToken{mi}{x}`]) {
    expect(input(tex)).toBeUndefined()
  }
  expect(input(String.raw`\operatorname{tag}(x)`)).toBeDefined()
})
