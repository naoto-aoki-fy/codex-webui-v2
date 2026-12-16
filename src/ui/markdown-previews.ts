import type { ConversationDiagrams } from './conversation-diagrams.ts'
import { previewButton, previewDialog, PreviewSelections } from './preview-controls.ts'
import { copyAction, element } from './text-block.ts'

export class MarkdownPreviews {
  readonly selections = new PreviewSelections()
  private modal?: { scroll: HTMLElement; close: () => void }

  constructor(
    private readonly diagrams: ConversationDiagrams,
    private readonly update: (render: () => void) => void,
  ) {}

  get expanded() { return this.modal?.scroll }

  close() { this.modal?.close() }

  create(node: HTMLElement, code: HTMLElement, body: HTMLElement, language: string, input: string, owner: string,
    position: string, signal: AbortSignal) {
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

    function select(showSource: boolean) {
      preview.setAttribute('aria-pressed', String(!showSource))
      source.setAttribute('aria-pressed', String(showSource))
      expand.disabled = showSource
      inline.hidden = showSource
      code.hidden = !showSource
    }

    select(selected)
    preview.onclick = () => this.update(() => {
      change(false)
      select(false)
    })
    source.onclick = () => this.update(() => {
      change(true)
      select(true)
    })
    expand.onclick = () => {
      if (this.modal || inline.hidden || signal.aborted) return
      const { dialog, close, scroll } = previewDialog(
        'Expanded Markdown preview', 'Markdown preview', 'Close Markdown preview', 'Markdown document',
      )
      close.before(copyAction(`Copy code (${language})`, () => input, signal))
      const dialogLifetime = new AbortController()
      const modal = {
        scroll,
        close: () => {
          if (this.modal !== modal) return
          this.modal = undefined
          dialogLifetime.abort()
          inline.append(body)
          inline.style.minBlockSize = ''
          this.diagrams.setExpanded()
          if (dialog.open) dialog.close()
          dialog.remove()
        },
      }
      this.modal = modal
      dialog.addEventListener('close', () => {
        if (this.modal !== modal) return
        this.update(modal.close)
        if (expand.isConnected) expand.focus({ preventScroll: true })
      })
      signal.addEventListener('abort', modal.close, { once: true, signal: dialogLifetime.signal })
      // Reserve the inline space while the same document is in the dialog.
      inline.style.minBlockSize = `${inline.getBoundingClientRect().height}px`
      scroll.append(body)
      document.body.append(dialog)
      dialog.showModal()
      this.diagrams.setExpanded(scroll)
    }
  }
}
