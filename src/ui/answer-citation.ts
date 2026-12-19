import type { CitationKind, TurnCitations } from '../state/turn-citations.ts'
import { conversationFile, type ConversationFiles } from './conversation-file.ts'
import type { MarkdownView } from './markdown.ts'
import { previewButton, type PreviewOwner } from './preview-controls.ts'
import { element } from './text-block.ts'

export function answerCitation(kind: CitationKind, id: string, number: number, references: TurnCitations,
  signal: AbortSignal, files: ConversationFiles, markdown: MarkdownView, owner: PreviewOwner,
) {
  const inline = element('span', 'answer-citation')
  const panel = element('div', 'answer-citation-panel')
  let rendering: AbortController | undefined
  const label = (name: string) => `${number} · ${name}`

  references.watch(kind, id, signal, entry => {
    const focused = inline.contains(document.activeElement) || panel.contains(document.activeElement)
    const reopen = panel.firstElementChild instanceof HTMLElement && !panel.firstElementChild.hidden &&
      panel.firstElementChild.classList.contains('citation-details')
    rendering?.abort()
    rendering = new AbortController()
    const lifetime = AbortSignal.any([signal, rendering.signal])
    panel.replaceChildren()
    if (entry.type === 'web') {
      const link = element('a', 'citation-badge')
      link.href = entry.url
      link.target = '_blank'
      link.rel = 'noopener noreferrer'
      link.title = entry.title
      link.textContent = label(new URL(entry.url).hostname)
      inline.replaceChildren(link)
    } else if (entry.type === 'file') {
      const name = entry.path.split('/').at(-1)!
      const preview = conversationFile(label(name), () => ({ path: entry.path }), files, lifetime,
        { markdown, owner, notation: true })
      preview.trigger.classList.add('citation-badge')
      inline.replaceChildren(preview.trigger)
      panel.append(preview.panel)
    } else {
      const name = entry.type === 'material' ? entry.name : kind === 'cite' ? 'Web' : 'File'
      const button = previewButton(label(name))
      button.classList.add('citation-badge')
      const details = element('div', 'citation-details')
      const information = element('p')
      information.textContent = entry.type === 'material' ? 'The result includes a material name only.' : entry.reason
      const original = element('code')
      original.textContent = id
      details.append(original, information)
      details.hidden = !reopen
      button.setAttribute('aria-expanded', String(reopen))
      button.addEventListener('click', () => {
        details.hidden = !details.hidden
        button.setAttribute('aria-expanded', String(!details.hidden))
      }, { signal: lifetime })
      inline.replaceChildren(button)
      panel.append(details)
    }
    if (focused) inline.querySelector<HTMLElement>('a, button')?.focus({ preventScroll: true })
  })
  return { inline, panel }
}
