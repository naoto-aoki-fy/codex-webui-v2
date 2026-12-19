import type { MarkedOptions } from 'marked'
import { citationId, type CitationKind } from '../state/turn-citations.ts'
import { mathExtensions } from './markdown-math.ts'
import { notationFilePath, type FileReference } from '../workspace/file-reference.ts'

export type AnswerFile = FileReference & { purpose?: 'output' | 'source' }
export type AnswerToken = { type: 'answerNotation'; raw: string; file?: AnswerFile; citation?: { kind: CitationKind; ids: string[] } }

const start = /[\uE200〖]|\\u[eE]200/
const opening = /^(?:\uE200|\\u[eE]200)/
const separator = /\uE202|\\u[eE]202/
const bracket = /^〖[^〗〖\n]*(?:〗|$)/
const delimited = /^(?:\uE200|\\u[eE]200)(?:(?![\uE200\uE201]|\\u[eE]20[01])[^\n])*(?:\uE201|\\u[eE]201|(?=\uE200|\\u[eE]200|\n|$))/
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

function notation(source: string): AnswerToken | undefined {
  const raw = (source.startsWith('〖') ? bracket : delimited).exec(source)?.[0]
  if (!raw) return
  if (raw.startsWith('〖')) return { type: 'answerNotation', raw, file: repositoryFile(raw) }
  const end = closing.exec(raw)
  if (!end) return { type: 'answerNotation', raw }
  const payload = raw.slice(opening.exec(raw)![0].length, end.index)
  const split = separator.exec(payload)
  if (!split) return { type: 'answerNotation', raw }
  const kind = payload.slice(0, split.index).trim()
  const input = payload.slice(split.index + split[0].length).trim()
  if (kind === 'file') return { type: 'answerNotation', raw, file: fileAttributes(input) }
  if (kind === 'cite' || kind === 'filecite') {
    const ids = input.split(separator).map(id => id.trim())
    if (ids.every(id => citationId.test(id))) return { type: 'answerNotation', raw, citation: { kind, ids } }
  }
  return { type: 'answerNotation', raw }
}

export const answerExtensions: NonNullable<MarkedOptions['extensions']> = {
  ...mathExtensions,
  inline: [function (source) {
    if (!this.lexer.state.inLink) return notation(source)
  }, ...mathExtensions.inline ?? []],
  startInline: [source => {
    const index = source.search(start)
    return index >= 0 ? index : undefined
  }, ...mathExtensions.startInline ?? []],
}
