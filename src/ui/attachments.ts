import type { AppState } from '../state/app.ts'
import { byId } from './elements.ts'
import { workspaceScope } from './file-search.ts'
import { element } from './text-block.ts'

export function mountAttachments(app: AppState, composer: HTMLFormElement, draft: HTMLTextAreaElement, newThread: () => boolean) {
  const pick = byId<HTMLButtonElement>('attach-images')
  const pickFiles = byId<HTMLButtonElement>('attach-files')
  const attachFilesTitle = pickFiles.title
  const fileInput = byId<HTMLInputElement>('general-attachment-input')
  const input = byId<HTMLInputElement>('attachment-input')
  const region = byId('composer-attachments')
  const list = byId('attachment-list')
  const status = byId('attachment-status')
  const tools = byId<HTMLDetailsElement>('composer-tools')
  const menuTrigger = tools.querySelector('summary')!
  const dismiss = byId<HTMLButtonElement>('dismiss-attachment-error')
  let signature = ''
  let depth = 0
  let picker: { scope: string; session: AppState['projects'] } | undefined
  const filesInDrag = (event: DragEvent) => event.dataTransfer?.types.includes('Files')
  const stopDrag = () => { depth = 0; delete composer.dataset.fileDrag }

  function mountPicker(trigger: HTMLButtonElement, field: HTMLInputElement, add: (files: FileList) => void) {
    trigger.onclick = () => {
      if (newThread()) return
      picker = { scope: workspaceScope(app), session: app.projects }
      field.click()
    }
    field.onchange = () => {
      if (tools.contains(document.activeElement)) menuTrigger.focus({ preventScroll: true })
      tools.open = false
      if (!newThread() && field.files && (!picker || (picker.session === app.projects && picker.scope === workspaceScope(app)))) add(field.files)
      picker = undefined
      field.value = ''
    }
  }
  mountPicker(pick, input, files => { void app.addAttachments(files) })
  mountPicker(pickFiles, fileInput, files => app.addGeneralAttachments(Array.from(files)))
  dismiss.onclick = () => { app.dismissAttachmentError(); menuTrigger.focus() }
  composer.addEventListener('dragenter', event => {
    if (!filesInDrag(event)) return
    event.preventDefault()
    if (!newThread() && app.canAttach) {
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
    event.dataTransfer.dropEffect = !newThread() && app.canAttach ? 'copy' : 'none'
  })
  composer.addEventListener('drop', event => {
    stopDrag()
    if (!filesInDrag(event) && !event.dataTransfer?.files.length) return
    event.preventDefault()
    if (!newThread() && event.dataTransfer) app.dropAttachments(event.dataTransfer.files)
  })
  draft.addEventListener('paste', event => {
    if (!event.clipboardData) return
    if (newThread()) {
      if (event.clipboardData.files.length && !event.clipboardData.types.includes('text/plain')) event.preventDefault()
      return
    }
    if (!app.canAttach) return
    const images = Array.from(event.clipboardData.files).filter(file => file.type.startsWith('image/'))
    if (!images.length) return
    if (!event.clipboardData.types.includes('text/plain')) event.preventDefault()
    void app.addAttachments(images)
  })

  return () => {
    if (newThread()) {
      pick.disabled = pickFiles.disabled = region.hidden = true
      pickFiles.title = attachFilesTitle
      signature = ''
      stopDrag()
      return
    }
    const capabilities = app.workspaceFilesystem?.capabilities
    const destination = app.attachmentUploadDestination
    pick.disabled = !app.canAttach
    pickFiles.disabled = !app.canAttach || capabilities?.upload === false
    pickFiles.title = capabilities?.upload === false
      ? `${attachFilesTitle}\nRecheck Python in Workspace files.`
      : attachFilesTitle
    if (pick.disabled) stopDrag()
    const entries = app.attachments
    const warning = [app.attachmentError, app.attachmentLimitError].filter(Boolean).join(' ')
    const next = JSON.stringify([warning, !!app.attachmentError, app.canAttach, destination.source, destination.error, capabilities,
      entries.map(entry => [entry.id, app.attachmentReady(entry), entry.error, entry.progress])])
    if (next === signature) return
    signature = next
    region.hidden = !entries.length && !warning
    list.hidden = !entries.length
    status.textContent = warning
    dismiss.hidden = !app.attachmentError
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
      const ready = app.attachmentReady(entry)
      state.textContent = entry.error ?? (entry.kind === 'image' ? (entry.url ? '' : 'Validating image…')
        : entry.transfer ? (entry.reference ? 'Checking file…' : `${entry.progress ?? 0} of ${entry.size} bytes sent`)
          : ready ? 'Server path ready'
            : !entry.reference && destination.error ? destination.error
            : capabilities && (entry.reference ? !capabilities.read : !capabilities.upload)
              ? 'File operations unavailable. Recheck Python in Workspace files.'
            : entry.reference ? 'Verify availability before sending'
              : destination.source === 'cwd' ? 'Ready to upload to the current thread’s working directory'
                : 'Ready to upload to the configured attachment directory')
      const action = element('button')
      action.type = 'button'
      action.dataset.attachment = `${entry.id}-action`
      action.hidden = entry.kind === 'image' || ready || (!entry.transfer && !entry.file && !entry.reference)
      action.textContent = entry.transfer ? 'Cancel' : entry.reference ? 'Verify file' : 'Upload'
      action.setAttribute('aria-label', `${action.textContent} ${entry.name}`)
      action.disabled = !entry.transfer && (!app.canAttach || (entry.reference
        ? capabilities?.read === false : capabilities?.upload === false || !!destination.error))
      action.onclick = () => { if (entry.transfer) app.cancelAttachment(entry.id); else void app.prepareAttachment(entry.id) }
      const remove = element('button')
      remove.type = 'button'
      remove.textContent = 'Remove'
      remove.setAttribute('aria-label', `Remove ${entry.name || 'clipboard image'}`)
      remove.dataset.attachment = String(entry.id)
      remove.onclick = () => app.removeAttachment(entry.id)
      chip.append(name, action, remove, state)
      if (entry.transfer && !entry.reference) {
        const progress = element('progress')
        progress.max = entry.size || 1
        progress.value = entry.progress ?? 0
        progress.setAttribute('aria-label', `Upload progress for ${entry.name}`)
        chip.append(progress)
      }
      return chip
    }))
    if (focused) {
      const buttons = Array.from(list.querySelectorAll<HTMLButtonElement>('button:not([hidden]):not(:disabled)'))
      const target = buttons.find(button => button.dataset.attachment === focused) ?? buttons[0] ?? pick
      target.focus()
    }
  }
}
