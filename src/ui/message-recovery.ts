import type { AppState } from '../state/app.ts'
import { byId } from './elements.ts'

export function mountMessageRecovery(app: AppState, draft: HTMLTextAreaElement) {
  const review = byId<HTMLButtonElement>('review-stashed-message')
  const restore = byId<HTMLButtonElement>('restore-stashed-message')
  const dialog = byId<HTMLDialogElement>('restore-message-dialog')
  const form = byId<HTMLFormElement>('restore-message-form')
  const heading = byId('restore-message-heading')
  const body = byId('restore-message-body')
  const attachments = byId('restore-message-attachments')
  const missingImages = byId('restore-message-images')
  const conflict = byId('restore-message-conflict')
  const error = byId('restore-message-error')
  const storageError = 'Could not update the draft in browser storage. Free up space or allow local storage and try again.'
  let operation: string | undefined

  function open(trigger: HTMLButtonElement) {
    const message = app.stashedMessage
    if (!message) return
    if (trigger === restore && !app.hasDraftContent) {
      if (app.recoverMessage(message.operation, 'restore')) {
        draft.focus()
        return
      }
      error.textContent = storageError
      error.hidden = false
    } else error.hidden = true
    operation = message.operation
    heading.textContent = message.failed ? 'Send failed' : 'Send unconfirmed'
    body.textContent = message.body
    body.hidden = !message.body
    attachments.replaceChildren(...message.names.map(name => {
      const item = document.createElement('li')
      item.textContent = name
      return item
    }))
    attachments.hidden = !message.names.length
    missingImages.hidden = !message.missingImages
    const hasDraft = app.hasDraftContent
    conflict.hidden = !hasDraft
    for (const button of form.querySelectorAll<HTMLButtonElement>('button[type="submit"]')) {
      button.hidden = hasDraft ? button.value === 'restore' : ['insert', 'replace'].includes(button.value)
    }
    dialog.showModal()
  }

  review.onclick = () => open(review)
  restore.onclick = () => open(restore)
  byId<HTMLButtonElement>('cancel-restore-message').onclick = () => dialog.close()
  form.onsubmit = event => {
    event.preventDefault()
    const choice = (event.submitter as HTMLButtonElement | null)?.value
    if (!operation || (choice !== 'restore' && choice !== 'discard' && choice !== 'insert' && choice !== 'replace')) return
    if (app.recoverMessage(operation, choice)) {
      dialog.close()
      draft.focus()
    } else {
      error.textContent = storageError
      error.hidden = false
    }
  }

  return (hidden: boolean) => {
    const message = hidden ? undefined : app.stashedMessage
    if (dialog.open && (!message || message.operation !== operation)) dialog.close()
    review.hidden = restore.hidden = !message
    restore.setAttribute('aria-haspopup', app.hasDraftContent ? 'dialog' : 'false')
    return message
  }
}
