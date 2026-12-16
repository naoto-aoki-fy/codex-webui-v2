import type { MarkedOptions } from 'marked'

export const maxTexLength = 5120
export const mathDelimiters = { inline: ['\uFDD0', '\uFDD1'], display: ['\uFDD2', '\uFDD3'] } as const

export type MathToken = {
  type: 'math'
  raw: string
  // Marked can append a following newline to the block token's raw text.
  source: string
  tex?: string
  display: boolean
}

export function formulaInput(token: MathToken) {
  const { tex, display } = token
  // Prevent changes to other expressions and direct insertion of MathML attributes.
  if (tex === undefined || tex.length > maxTexLength || !tex.trim() || /[\uFDD0-\uFDD3]/.test(tex)
    || /\\(?:def|let|newcommand|renewcommand|newenvironment|renewenvironment|DeclareMathOperator|mmlToken|label|tag|ref|eqref)(?![a-zA-Z])/.test(tex)) return
  const [open, close] = display ? mathDelimiters.display : mathDelimiters.inline
  return open + tex + '\n' + close
}

const inlineStart = /\$+|\\[([]/
const displayLine = /\n(?= {0,3}(?:\$\$(?!\$)|\\\[))/
const fenceLine = /\n {0,3}(?:`{3,}|~{3,})/y
const blankLine = /\n[ \t]*\n/

function formula(input: string, block = false): MathToken | undefined {
  const offset = block ? /^ {0,3}/.exec(input)![0].length : 0
  const opening = /^(?:\$\$(?!\$)|\$(?!\$)|\\[([])/.exec(input.slice(offset))?.[0]
  if (!opening) return
  const display = opening === '$$' || opening === '\\['
  if (block && !display) return
  const begin = offset + opening.length
  const singleDollar = opening === '$'
  if (singleDollar && /\s/.test(input[begin] ?? '')) return
  const closing = opening === '\\[' ? '\\]' : opening === '\\(' ? '\\)' : opening

  let index = begin
  for (; index < input.length; index++) {
    const character = input[index]
    if (!block && character === '`') break
    if (character === '\n') {
      if (singleDollar) break
      fenceLine.lastIndex = index
      if (fenceLine.test(input)) break
    }
    if (input.startsWith(closing, index)) {
      const after = index + closing.length
      if (opening[0] !== '$' || (input[index - 1] !== '$' && input[after] !== '$')) {
        if (singleDollar && (index === begin || /\s/.test(input[index - 1]) || /\d/.test(input[after] ?? ''))) return
        if (block && !/^[ \t]*(?:\n|$)/.test(input.slice(after))) return
        const source = input.slice(0, after)
        return { type: 'math', raw: source, source, tex: input.slice(begin, index), display }
      }
    }
    if (character === '\\' && input[index + 1] !== '\n') index++
  }

  // A bare numeric dollar amount stays in the surrounding Markdown. A partial
  // expression keeps its LaTeX escapes until the closing delimiter arrives.
  if (singleDollar && /\d/.test(input[begin] ?? '')) return
  let source = input.slice(0, index)
  if (display) source = source.split(blankLine, 1)[0]
  return { type: 'math', raw: source, source, display }
}

export const mathExtensions: NonNullable<MarkedOptions['extensions']> = {
  renderers: {},
  childTokens: {},
  inline: [source => formula(source)],
  block: [source => formula(source, true)],
  startInline: [source => {
    const index = source.search(inlineStart)
    return index >= 0 ? index : undefined
  }],
  startBlock: [source => {
    const index = source.search(displayLine)
    return index >= 0 ? index + 1 : undefined
  }],
}
