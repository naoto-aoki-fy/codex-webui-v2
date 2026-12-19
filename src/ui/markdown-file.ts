import { transferLimit, type WorkspaceFilesystem } from '../workspace/filesystem.ts'
import { decodeFileText, fileSource, lineRangeNotice } from './file-text.ts'
import type { MarkdownView } from './markdown.ts'
import { previewButton, type PreviewOwner } from './preview-controls.ts'
import { copyableBlock, copyText, element } from './text-block.ts'

export function isMarkdownFile(path: string) {
  return /\.(?:md|markdown)$/i.test(path)
}

export function mountMarkdownFile(root: HTMLElement, markdown: MarkdownView, owner: PreviewOwner, filesystem: WorkspaceFilesystem,
  path: string, value: string, range: Awaited<ReturnType<WorkspaceFilesystem['read']>>, signal: AbortSignal,
  run: (message: string, perform: (signal: AbortSignal) => Promise<string | void>) => void, line?: number, endLine = line,
) {
  const name = path.split('/').at(-1) ?? path
  const cwd = path.slice(0, path.lastIndexOf('/')) || '/'
  const identity = [...owner, path, line]
  const pre = fileSource(value, range.eof, line, endLine)
  const body = element('div', 'markdown')
  const copyLabel = range.eof ? 'Copy complete file' : 'Copy visible preview'
  const node = copyableBlock(name, pre, () => value, signal, { actionLabel: copyLabel, copyInHeading: true })
  node.classList.add('markdown-file')
  const renderBody = markdown.renderBody(body, signal, () => ({ filesystem, cwd, signal }), identity)
  const copyComplete = !range.eof && range.meta.size <= transferLimit ? () => {
    const dialog = document.activeElement?.closest<HTMLElement>('dialog[open]') ?? undefined
    run('Loading complete text…', async transfer => {
      const { bytes } = await filesystem.readComplete(path, transferLimit, transfer)
      transfer.throwIfAborted()
      const text = decodeFileText(bytes, true)
      if (text === undefined) throw new Error('The file no longer contains valid UTF-8 text.')
      if (!await copyText(text, dialog)) throw new Error('Could not copy. Open or download the complete source to copy it.')
      return 'Copied'
    })
  } : undefined
  const focusLine = markdown.previews.create(node, pre, body, 'file', value, identity, '', signal, {
    name, initiallySource: line !== undefined, copyLabel, copyComplete, render: () => renderBody(value),
  })
  if (!range.eof) {
    const truncation = element('p', 'file-preview-limit')
    truncation.textContent = `Truncated preview · ${range.bytes.length.toLocaleString()} of ${range.meta.size.toLocaleString()} bytes`
    node.querySelector('.markdown-file-presentation')?.prepend(truncation)
  }
  if (copyComplete) {
    const copy = previewButton('Copy complete file')
    copy.onclick = copyComplete
    node.append(copy)
  }
  const notice = lineRangeNotice(pre, range.eof, endLine)
  if (notice) node.append(notice)
  root.append(node)
  focusLine()
}
