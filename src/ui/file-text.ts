import { element, scrollableText } from './text-block.ts'

export function decodeFileText(bytes: Uint8Array, eof: boolean, allowControlCharacters = false) {
  try {
    const value = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes, { stream: !eof })
    if (allowControlCharacters || !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value)) return value
  } catch {
    // Binary files can be downloaded from the server.
  }
}

export function fileSource(value: string, eof: boolean, line?: number) {
  const pre = scrollableText('File contents')
  pre.textContent = value
  if (line === undefined) return pre

  let start = 0
  const breaks = /\r\n?|\n/g
  for (let current = 1; current < line; current++) {
    if (!breaks.exec(value)) return pre
    start = breaks.lastIndex
  }
  if (!eof && start === value.length) return pre
  const end = breaks.exec(value)?.index ?? value.length
  const mark = element('mark')
  mark.dataset.line = String(line)
  mark.textContent = value.slice(start, end)
  pre.replaceChildren(value.slice(0, start), mark, value.slice(end))
  return pre
}
