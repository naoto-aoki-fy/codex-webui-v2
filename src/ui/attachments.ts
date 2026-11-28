import type { AppState } from '../state/app.ts'
import { byId } from './elements.ts'
import { workspaceScope } from './file-search.ts'
import { element } from './text-block.ts'

export function mountAttachments(app: AppState, composer: HTMLFormElement, draft: HTMLTextAreaElement) {
  const pick = byId<HTMLButtonElement>('attach-images')
  const input = byId<HTMLInputElement>('attachment-input')
  const region = byId('composer-attachments')
  const list = byId('attachment-list')
  const status = byId('attachment-status')
  const memory = byId('attachment-memory')
  const dismiss = byId<HTMLButtonElement>('dismiss-attachment-error')
  let signature = ''
  let depth = 0
  let picker: { scope: string; session: AppState['projects'] } | undefined
  const filesInDrag = (event: DragEvent) => event.dataTransfer?.types.includes('Files')
  const stopDrag = () => { depth = 0; delete composer.dataset.fileDrag }

  pick.onclick = () => {
    picker = { scope: workspaceScope(app), session: app.projects }
    input.click()
  }
  input.onchange = () => {
    if (input.files && (!picker || (picker.session === app.projects && picker.scope === workspaceScope(app)))) {
      void app.addAttachments(input.files)
    }
    picker = undefined
    input.value = ''
  }
  dismiss.onclick = () => { app.dismissAttachmentError(); pick.focus() }
  composer.addEventListener('dragenter', event => {
    if (!filesInDrag(event)) return
    event.preventDefault()
    if (app.canAttach) {
      depth++
      composer.dataset.fileDrag = 'true'
    }
  })
  composer.addEventListener('dragleave', event => {
    if (!filesInDrag(event)) return
    if (--depth <= 0) stopDrag()
  })
  composer.addEventListener('dragover', event => {
    if (!filesInDrag(event) || !event.dataTransfer) return
    event.preventDefault()
    event.dataTransfer.dropEffect = app.canAttach ? 'copy' : 'none'
  })
  composer.addEventListener('drop', event => {
    stopDrag()
    if (!filesInDrag(event) && !event.dataTransfer?.files.length) return
    event.preventDefault()
    if (event.dataTransfer) void app.addAttachments(event.dataTransfer.files)
  })
  draft.addEventListener('paste', event => {
    if (!app.canAttach || !event.clipboardData) return
    const images = Array.from(event.clipboardData.files).filter(file => file.type.startsWith('image/'))
    if (!images.length) return
    if (!event.clipboardData.types.includes('text/plain')) event.preventDefault()
    void app.addAttachments(images)
  })

  return () => {
    pick.disabled = !app.canAttach
    if (pick.disabled) stopDrag()
    const entries = app.attachments
    const warning = app.attachmentError ?? ''
    const next = JSON.stringify([warning, entries.map(entry => [entry.id, !!entry.url, entry.error])])
    if (next === signature) return
    signature = next
    region.hidden = !entries.length && !warning
    list.hidden = memory.hidden = !entries.length
    status.textContent = warning
    dismiss.hidden = !warning
    const focused = list.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.attachment : undefined
    list.replaceChildren(...entries.map(entry => {
      const chip = element('li', 'attachment-chip')
      const name = element('span')
      name.textContent = `${entry.name || 'Clipboard image'} · ${(entry.size / 1024).toLocaleString(undefined, { maximumFractionDigits: 1 })} KiB`
      if (entry.url) {
        const preview = element('img')
        preview.alt = 'Attachment preview'
        preview.src = entry.url
        chip.append(preview)
      }
      const state = element('span', 'attachment-state')
      state.textContent = entry.error ?? (entry.url ? '' : 'Validating image…')
      const remove = element('button')
      remove.type = 'button'
      remove.textContent = 'Remove'
      remove.setAttribute('aria-label', `Remove ${entry.name || 'clipboard image'}`)
      remove.dataset.attachment = String(entry.id)
      remove.onclick = () => app.removeAttachment(entry.id)
      chip.append(name, remove, state)
      return chip
    }))
    if (focused) {
      const buttons = Array.from(list.querySelectorAll('button'))
      const target = buttons.find(button => button.dataset.attachment === focused) ?? buttons[0] ?? pick
      target.focus()
    }
  }
}
