import { standby } from './standby.ts'
import type { ThreadGoalStatus } from '../protocol/generated/v2/ThreadGoalStatus.ts'
import type { AppState } from '../state/app.ts'
import { byId } from './elements.ts'
import { setText } from './text-block.ts'
import { validGoalText } from '../goals/goal-texts.ts'
import { mountGoalTexts, normalizeObjective } from './goal-texts.ts'

const statuses = {
  active: 'Active', paused: 'Paused', blocked: 'Blocked', usageLimited: 'Usage limited',
  budgetLimited: 'Budget limited', complete: 'Complete',
} satisfies Record<ThreadGoalStatus, string>

export function mountThreadGoal(app: AppState, scroll: HTMLElement, preserveBottom: (update: () => void) => void) {
  const summary = byId<HTMLButtonElement>('thread-goal-summary')
  const dialog = byId<HTMLDialogElement>('thread-goal-dialog')
  const form = byId<HTMLFormElement>('thread-goal-form')
  const objective = byId<HTMLTextAreaElement>('goal-objective')
  const budget = byId<HTMLInputElement>('goal-budget')
  const statusField = byId<HTMLSelectElement>('goal-status')
  const refresh = byId<HTMLButtonElement>('refresh-thread-goal')
  const save = byId<HTMLButtonElement>('save-thread-goal')
  const saveClose = byId<HTMLButtonElement>('save-close-thread-goal')
  const toggle = byId<HTMLButtonElement>('toggle-thread-goal')
  const clear = byId<HTMLButtonElement>('clear-thread-goal')
  const confirmation = byId('confirm-goal-clear')
  const cancel = byId<HTMLButtonElement>('cancel-goal-clear')
  const apply = byId<HTMLButtonElement>('apply-goal-clear')
  const management = byId<HTMLDetailsElement>('manage-goal-texts')
  const close = byId<HTMLButtonElement>('close-thread-goal')
  let opening: { id: string; endpoint: string; directory: string; fromSummary: boolean } | undefined
  let signature = ''
  const fields = { objective, budget, status: statusField }
  type Field = keyof typeof fields
  let baseline = { objective: '', budget: '', status: 'active' }
  const edited = new Set<Field>()
  const selectedStatus = () => statusField.value as ThreadGoalStatus
  const hasUnsavedObjective = () => objective.value !== baseline.objective
  const library = mountGoalTexts(app, dialog, objective, hasUnsavedObjective, text => {
    objective.value = text
    objective.setCustomValidity('')
    edit('objective')
  }, render)

  function edit(field: Field) {
    if (fields[field].value !== baseline[field] || (field === 'budget' && budget.validity.badInput)) edited.add(field)
    else edited.delete(field)
    render()
  }

  function draftChange() {
    const text = hasUnsavedObjective() ? objective.value.trim() : baseline.objective
    const amount = budget.value === '' ? null : budget.valueAsNumber
    const previousAmount = baseline.budget === '' ? null : Number(baseline.budget)
    const status = selectedStatus()
    return {
      objective: text === baseline.objective ? undefined : text,
      tokenBudget: amount === previousAmount ? undefined : amount,
      status: status === baseline.status ? undefined : status,
    }
  }

  function open(threadId: string, fromSummary = false) {
    if (threadId !== app.activeId || app.connection !== 'connected') return
    opening = { id: threadId, endpoint: app.connectionEndpoint, directory: app.goalTextDirectory, fromSummary }
    signature = ''
    confirmation.hidden = true
    management.inert = false
    dialog.showModal()
    library.open()
    render()
  }

  summary.onclick = () => {
    if (!app.activeId || summary.hidden) return
    summary.focus({ preventScroll: true })
    open(app.activeId, true)
  }

  function render() {
    if (standby.active) return
    const currentGoal = app.activeId ? app.threadGoal(app.activeId) : undefined
    const shown = currentGoal?.read === 'ready' ? currentGoal.value : undefined
    const hidden = !shown
    const summaryText = shown ? `Goal · ${statuses[shown.status]} · ${shown.objective.replace(/\s+/g, ' ').trim()}` : ''
    if (summary.hidden !== hidden || summary.textContent !== summaryText) preserveBottom(() => {
      if (hidden && document.activeElement === summary) scroll.focus({ preventScroll: true })
      summary.hidden = hidden
      setText(summary, summaryText)
    })
    if (!dialog.open || !opening) return
    const { id } = opening
    const connected = app.connection === 'connected'
    const state = app.active?.goal
    const sameDestination = opening.endpoint === app.connectionEndpoint && opening.directory === app.goalTextDirectory
    if (id !== app.activeId || !sameDestination) {
      dialog.close()
      return
    }
    const goal = state?.value
    const ready = state?.read === 'ready'
    const editable = app.canEditGoal(id)
    const current = JSON.stringify([goal?.createdAt, goal?.objective, goal?.tokenBudget, goal?.status])
    if (current !== signature && (!signature || ready)) {
      if (!signature) edited.clear()
      baseline = {
        objective: normalizeObjective(goal?.objective ?? ''),
        budget: goal?.tokenBudget == null ? '' : String(goal.tokenBudget),
        status: goal?.status ?? 'active',
      }
      if (!edited.has('objective')) {
        if (objective.value !== baseline.objective) library.resetChoice()
        objective.setCustomValidity('')
      }
      for (const field of ['objective', 'budget', 'status'] as const) {
        if (!edited.has(field)) fields[field].value = baseline[field]
      }
      signature = current
      confirmation.hidden = true
    }
    const status = state?.read === 'loading' ? 'Loading goal…'
      : state?.read === 'unsupported' ? 'This App Server does not support thread goals.'
        : state?.read === 'error' ? 'Could not retrieve the goal.'
          : !ready ? 'Goal not retrieved.'
            : !goal ? 'No goal saved.'
              : `${statuses[goal.status]} · ${goal.tokensUsed.toLocaleString()} tokens used · ${goal.timeUsedSeconds.toLocaleString()} s elapsed`
    setText(byId('thread-goal-status'), status)
    const feedback = byId('thread-goal-feedback')
    const activationIssue = selectedStatus() === 'active' ? app.goalActivationIssue : ''
    const message = state?.mutation && !connected
      ? 'Goal change unconfirmed. Reconnect in Manage saved texts and refresh the goal before trying again.'
      : state?.mutation === 'pending' ? 'Saving goal change…'
        : state?.feedback || (editable ? activationIssue : '')
    feedback.hidden = !message
    setText(feedback, message ?? '')
    refresh.disabled = !connected || state?.read === 'loading' || state?.mutation === 'pending'
    objective.disabled = budget.disabled = statusField.disabled = !editable || !confirmation.hidden
    close.disabled = library.writing
    const change = draftChange()
    const dirty = Object.values(change).some(value => value !== undefined)
    save.disabled = objective.disabled || !dirty || change.objective === '' || (!goal && !change.objective)
      || !budget.validity.valid || (typeof change.tokenBudget === 'number' && !Number.isSafeInteger(change.tokenBudget))
      || !!activationIssue
    saveClose.disabled = save.disabled || library.writing
    toggle.hidden = !goal || goal.status === 'complete'
    toggle.textContent = selectedStatus() === 'active' ? 'Pause goal' : 'Resume goal'
    toggle.disabled = statusField.disabled
    clear.hidden = !goal
    clear.disabled = !editable || !confirmation.hidden
    apply.disabled = !editable || !goal || confirmation.hidden
    library.render()
  }

  objective.oninput = () => {
    objective.setCustomValidity('')
    library.resetChoice()
    edit('objective')
  }
  budget.oninput = () => edit('budget')
  statusField.onchange = () => edit('status')
  toggle.onclick = () => {
    statusField.value = selectedStatus() === 'active' ? 'paused' : 'active'
    edit('status')
  }
  refresh.onclick = () => {
    if (!opening) return
    confirmation.hidden = true
    library.cancelCopy()
    void app.readGoal(opening.id)
  }
  async function saveGoal(closeAfterSave: boolean) {
    const submitted = opening
    if (!submitted || (closeAfterSave ? saveClose.disabled : save.disabled) || !form.reportValidity()) return
    const { id } = submitted
    const change = draftChange()
    if (change.objective !== undefined && !validGoalText(change.objective)) {
      objective.setCustomValidity('Use at most 4,000 characters.')
      objective.reportValidity()
      return
    }
    if (closeAfterSave && !library.checkClose()) return
    management.inert = closeAfterSave
    library.cancelCopy()
    const saved = await app.changeGoal(id, change)
    if (opening !== submitted || !dialog.open) return
    management.inert = false
    if (saved && closeAfterSave) dialog.close()
    else if (saved) {
      signature = ''
      render()
    }
  }
  form.onsubmit = event => {
    event.preventDefault()
    void saveGoal(false)
  }
  saveClose.onclick = () => { void saveGoal(true) }
  clear.onclick = () => {
    library.cancelCopy()
    confirmation.hidden = false
    render()
    cancel.focus()
  }
  cancel.onclick = () => {
    confirmation.hidden = true
    render()
    clear.focus()
  }
  apply.onclick = () => {
    const id = opening?.id
    if (!id || apply.disabled) return
    confirmation.hidden = true
    const submitted = opening
    library.cancelCopy()
    void app.changeGoal(id, 'clear').then(saved => {
      if (!saved || opening !== submitted) return
      signature = ''
      render()
    })
    byId('thread-goal-heading').focus()
  }
  dialog.onclose = () => {
    if (dialog.open) return
    if (opening?.fromSummary && opening.id === app.activeId && summary.hidden && document.activeElement === document.body) {
      scroll.focus({ preventScroll: true })
    }
    opening = undefined
  }
  close.onclick = () => { if (library.checkClose()) dialog.close() }
  dialog.oncancel = event => { if (!library.checkClose()) event.preventDefault() }
  return { open, render }
}
