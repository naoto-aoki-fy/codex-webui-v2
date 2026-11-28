import { element, scrollableText } from './text-block.ts'

export function diffParts(diff: string) {
  const parts: { kind: string; text: string }[] = []
  let inHunk = false
  for (const line of diff.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
    const hunk = line.startsWith('@@')
    const file = /^(?:diff --git |Index: )/.test(line)
    if (hunk || file) inHunk = hunk
    const header = file || (!inHunk && /^(?:--- |\+\+\+ |index )/.test(line))
    const kind = hunk ? 'hunk' : header ? 'header'
      : line.startsWith('+') ? 'added' : line.startsWith('-') ? 'removed' : 'context'
    const previous = parts.at(-1)
    if (previous?.kind === kind) previous.text += line
    else parts.push({ kind, text: line })
  }
  return parts
}

export function diffText(diff: string) {
  const node = scrollableText('Diff')
  for (const { kind, text } of diffParts(diff)) {
    const span = element('span', `diff-${kind}`)
    span.textContent = text
    node.append(span)
  }
  return node
}
