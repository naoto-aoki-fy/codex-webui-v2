import type { ReviewTarget } from '../protocol/generated/v2/ReviewTarget.ts'
import type { AppState } from '../state/app.ts'
import { byId } from './elements.ts'
import { setText } from './text-block.ts'

const feedback = {
  submitting: 'Starting review…',
  unsupported: 'This App Server does not support code review.',
  rejected: 'App Server rejected the review request.',
  unconfirmed: 'Review start was unconfirmed. Reconnect and review the conversation before retrying.',
}

export function mountCodeReview(app: AppState, closeActions: () => void) {
  const trigger = byId<HTMLButtonElement>('open-code-review')
  const dialog = byId<HTMLDialogElement>('code-review-dialog')
  const form = byId<HTMLFormElement>('code-review-form')
  const kind = byId<HTMLSelectElement>('review-target')
  const branch = byId<HTMLInputElement>('review-branch')
  const sha = byId<HTMLInputElement>('review-sha')
  const instructions = byId<HTMLTextAreaElement>('review-instructions')
  const start = byId<HTMLButtonElement>('start-code-review')
  const notice = byId('review-feedback')
  const fields = { baseBranch: branch, commit: sha, custom: instructions }
  let intent: { id: string; owner: AppState['threadLists'] } | undefined

  function target(): ReviewTarget {
    switch (kind.value) {
      case 'baseBranch': return { type: 'baseBranch', branch: branch.value.trim() }
      case 'commit': return { type: 'commit', sha: sha.value.trim(), title: null }
      case 'custom': return { type: 'custom', instructions: instructions.value.trim() }
      default: return { type: 'uncommittedChanges' }
    }
  }

  function open(id: string) {
    if (id !== app.activeId || app.connection !== 'connected') return
    intent = { id, owner: app.threadLists }
    form.reset()
    dialog.showModal()
    render()
  }

  function render() {
    if (!dialog.open || !intent) return
    if (intent.id !== app.activeId || intent.owner !== app.threadLists || app.connection !== 'connected') {
      dialog.close()
      return
    }
    const status = app.active?.reviewStatus
    const allowed = app.canReview(intent.id)
    kind.disabled = !allowed
    let valid = true
    for (const [type, field] of Object.entries(fields)) {
      field.hidden = type !== kind.value
      field.disabled = field.hidden || !allowed
      for (const label of field.labels ?? []) label.hidden = field.hidden
      if (!field.hidden) valid = !!field.value.trim()
    }
    start.disabled = !allowed || !valid
    setText(notice, status ? feedback[status] : !allowed ? 'Review requires an idle, writable conversation.' : '')
    notice.hidden = !notice.textContent
  }

  kind.onchange = render
  for (const field of Object.values(fields)) field.oninput = render
  form.onsubmit = async event => {
    event.preventDefault()
    const submitted = intent
    if (!submitted || start.disabled) return
    if (await app.review(submitted.id, target()) && intent === submitted && dialog.open) {
      dialog.close()
      closeActions()
    }
  }
  dialog.onclose = () => { if (!dialog.open) intent = undefined }
  byId('close-code-review').onclick = () => dialog.close()
  return { trigger, open, render }
}
