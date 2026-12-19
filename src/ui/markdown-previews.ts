import type { ConversationDiagrams } from './conversation-diagrams.ts'
import { previewButton, previewDialog, PreviewSelections, type PreviewOwner } from './preview-controls.ts'
import { copyAction, element } from './text-block.ts'

export class MarkdownPreviews {
  readonly selections = new PreviewSelections()
  private readonly modals = new Set<{ scroll: HTMLElement; close: () => void }>()

  constructor(
    private readonly diagrams: ConversationDiagrams,
    private readonly update: (render: () => void) => void,
  ) {}

  contains(node: HTMLElement) {
    for (const { scroll } of this.modals) if (scroll.contains(node)) return true
    return false
  }

  close() {
    for (const modal of [...this.modals].reverse()) modal.close()
  }

  create(node: HTMLElement, code: HTMLElement, body: HTMLElement, language: string, input: string, owner: PreviewOwner,
    position: string, signal: AbortSignal, file?: {
      name: string; initiallySource: boolean; copyLabel: string; copyComplete?: () => void; render: () => void;
    }) {
    const { selected, change } = this.selections.source(owner, position, language, input)
    const controls = element('div', 'preview-controls')
    const preview = previewButton('Preview')
    const source = previewButton('Source')
    const expand = previewButton('Expand Markdown preview', 'expand')
    const inline = element('div', 'markdown-preview')
    node.classList.add('markdown-preview-block')
    controls.append(preview, source, expand)
    const heading = node.firstElementChild!
    heading.insertBefore(controls, heading.lastElementChild)
    inline.append(body)
    node.append(inline)
    const presentation = file ? element('div', 'markdown-file-presentation') : inline
    if (file) {
      presentation.append(code, inline)
      node.append(presentation)
    }

    function focusLine() {
      const line = code.querySelector<HTMLElement>('mark')
      if (code.hidden || !line) return
      code.scrollTop = line.offsetTop
      const scroll = code.closest<HTMLElement>('.preview-dialog-scroll')
      if (scroll) scroll.scrollTop += line.getBoundingClientRect().top - scroll.getBoundingClientRect().top
    }

    function select(showSource: boolean) {
      preview.setAttribute('aria-pressed', String(!showSource))
      source.setAttribute('aria-pressed', String(showSource))
      expand.disabled = !file && showSource
      inline.hidden = showSource
      code.hidden = !showSource
      if (!showSource) file?.render()
      focusLine()
    }

    select(file?.initiallySource ?? selected)
    preview.onclick = () => this.update(() => {
      if (!file) change(false)
      select(false)
    })
    source.onclick = () => this.update(() => {
      if (!file) change(true)
      select(true)
    })
    let expanded = false
    expand.onclick = () => {
      if (expanded || (!file && inline.hidden) || signal.aborted) return
      const { dialog, close, scroll } = previewDialog(
        'Expanded Markdown preview', file?.name ?? 'Markdown preview', 'Close Markdown preview', 'Markdown document',
      )
      close.before(copyAction(file?.copyLabel ?? `Copy code (${language})`, () => input, signal))
      const placeholder = file ? element('div') : inline
      const movable = file ? presentation : body
      const copyComplete = file?.copyComplete && previewButton('Copy complete file')
      if (copyComplete && file?.copyComplete) {
        copyComplete.onclick = file.copyComplete
        close.before(copyComplete)
      }
      const dialogLifetime = new AbortController()
      const modal = {
        scroll,
        close: () => {
          if (!this.modals.delete(modal)) return
          expanded = false
          if (file) {
            heading.insertBefore(controls, heading.lastElementChild)
            expand.hidden = false
            placeholder.replaceWith(presentation)
          } else inline.append(body)
          placeholder.style.minBlockSize = ''
          dialogLifetime.abort()
          if (dialog.open) dialog.close()
          dialog.remove()
        },
      }
      expanded = true
      this.modals.add(modal)
      dialog.addEventListener('close', () => {
        if (!this.modals.has(modal)) return
        this.update(modal.close)
        if (expand.isConnected) expand.focus({ preventScroll: true })
      })
      signal.addEventListener('abort', modal.close, { once: true, signal: dialogLifetime.signal })
      // Reserve the inline space while the same document is in the dialog.
      placeholder.style.minBlockSize = `${(file ? presentation : inline).getBoundingClientRect().height}px`
      if (file) {
        presentation.before(placeholder)
        expand.hidden = true
        close.before(controls)
      }
      scroll.append(movable)
      document.body.append(dialog)
      dialog.showModal()
      this.diagrams.useScroll(scroll, dialogLifetime.signal)
      focusLine()
    }
    return focusLine
  }
}
