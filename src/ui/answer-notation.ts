import type { MarkedOptions } from 'marked'
import { isRecord } from '../rpc/client.ts'
import { citationId, type CitationKind } from '../state/turn-citations.ts'
import { mathExtensions } from './markdown-math.ts'
import { notationFilePath, type FileReference } from '../workspace/file-reference.ts'

export type AnswerFile = FileReference & { purpose?: 'output' | 'source' }
export type Visualization = { path: string; title: string; mode: 'normal' | 'wide' }
export type AnswerToken = {
  type: 'answerNotation'
  raw: string
  file?: AnswerFile
  citation?: { kind: CitationKind; ids: string[] }
  visualization?: Visualization
}

const start = /[\uE200〖]|\\u[eE]200/
const opening = /^(?:\uE200|\\u[eE]200)/
const separator = /\uE202|\\u[eE]202/
const bracket = /^〖[^〗〖\n]*(?:〗|$)/
const delimited = /^(?:\uE200|\\u[eE]200)(?:(?![\uE200\uE201]|\\u[eE]20[01]|\n[ \t]*\n)[\s\S])*(?:\uE201|\\u[eE]201)/
const partial = /^(?:\uE200|\\u[eE]200)(?:(?!\uE200|\\u[eE]200)[^\n])*/
const closing = /(?:\uE201|\\u[eE]201)$/
const attribute = /([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>\x60]+))(?=\s|$)/y

function fileAttributes(input: string): AnswerFile | undefined {
  const attributes = new Map<string, string>()
  let position = 0
  while (position < input.length) {
    attribute.lastIndex = position
    const match = attribute.exec(input)
    if (!match || attributes.has(match[1])) return
    attributes.set(match[1], match[2] ?? match[3] ?? match[4])
    position = attribute.lastIndex
    while (position < input.length && /\s/.test(input[position])) position++
  }
  const path = notationFilePath(attributes.get('path'))
  const purpose = attributes.get('purpose')
  if (path && (purpose === undefined || purpose === 'output' || purpose === 'source')) return { path, purpose }
}

function repositoryFile(raw: string): AnswerFile | undefined {
  const match = /^〖F:(.+)†L(\d+)(?:-L?(\d+))?〗$/.exec(raw)
  if (!match) return
  const path = notationFilePath(match[1])
  const line = Number(match[2])
  const endLine = match[3] === undefined ? undefined : Number(match[3])
  if (path && !path.startsWith('/') && line > 0 && Number.isSafeInteger(line)
    && (endLine === undefined || (Number.isSafeInteger(endLine) && endLine >= line))) {
    return { path, line, endLine, repositoryRelative: true }
  }
}

function visualization(input: string): Visualization | undefined {
  try {
    const value: unknown = JSON.parse(input)
    if (!isRecord(value)) return
    const path = notationFilePath(value.path)
    if (!path || (value.title !== undefined && typeof value.title !== 'string')
      || (value.mode !== undefined && value.mode !== 'normal' && value.mode !== 'wide')) return
    return { path, title: value.title?.trim() || path.split('/').at(-1)!, mode: value.mode ?? 'normal' }
  } catch {
    // An invalid or partial JSON payload remains literal.
  }
}

function notation(source: string): AnswerToken | undefined {
  const raw = source.startsWith('〖') ? bracket.exec(source)?.[0] : delimited.exec(source)?.[0] ?? partial.exec(source)?.[0]
  if (!raw) return
  if (raw.startsWith('〖')) return { type: 'answerNotation', raw, file: repositoryFile(raw) }
  const end = closing.exec(raw)
  if (!end) return { type: 'answerNotation', raw }
  const payload = raw.slice(opening.exec(raw)![0].length, end.index)
  const split = separator.exec(payload)
  if (!split) return { type: 'answerNotation', raw }
  const kind = payload.slice(0, split.index).trim()
  const input = payload.slice(split.index + split[0].length).trim()
  if (kind === 'visualize') return { type: 'answerNotation', raw, visualization: visualization(input) }
  if (kind === 'file') return { type: 'answerNotation', raw, file: fileAttributes(input) }
  if (kind === 'cite' || kind === 'filecite') {
    const ids = input.split(separator).map(id => id.trim())
    if (ids.every(id => citationId.test(id))) return { type: 'answerNotation', raw, citation: { kind, ids } }
  }
  return { type: 'answerNotation', raw }
}

function visualizationBlock(source: string) {
  const indent = /^ {0,3}/.exec(source)![0]
  const token = notation(source.slice(indent.length))
  if (!token?.visualization) return
  const trailing = /^[ \t]*(?:\n|$)/.exec(source.slice(indent.length + token.raw.length))
  if (trailing) return { ...token, raw: indent + token.raw + trailing[0] }
}

const visualizationLine = /\n(?= {0,3}(?:\uE200|\\u[eE]200)\s*visualize\s*(?:\uE202|\\u[eE]202))/g

export const answerExtensions: NonNullable<MarkedOptions['extensions']> = {
  ...mathExtensions,
  block: [visualizationBlock, ...mathExtensions.block ?? []],
  startBlock: [source => {
    for (const match of source.matchAll(visualizationLine)) {
      const begin = match.index + 1
      if (visualizationBlock(source.slice(begin))) return begin
    }
  }, ...mathExtensions.startBlock ?? []],
  inline: [function (source) {
    if (!this.lexer.state.inLink) return notation(source)
  }, ...mathExtensions.inline ?? []],
  startInline: [source => {
    const index = source.search(start)
    return index >= 0 ? index : undefined
  }, ...mathExtensions.startInline ?? []],
}
