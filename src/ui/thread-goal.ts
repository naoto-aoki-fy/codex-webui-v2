import { standby } from './standby.ts'
import type { AppState } from '../state/app.ts'
import { byId } from './elements.ts'
import { setText } from './text-block.ts'
import { validGoalText } from '../goals/goal-texts.ts'
import { mountGoalTexts, normalizeObjective } from './goal-texts.ts'

const statuses = {
  active: 'Active', paused: 'Paused', blocked: 'Blocked', usageLimited: 'Usage limited',
  budgetLimited: 'Budget limited', complete: 'Complete',
}

export function mountThreadGoal(app: AppState, scroll: HTMLElement, preserveBottom: (update: () => void) => void) {
  const summary = byId<HTMLButtonElement>('thread-goal-summary')
  const dialog = byId<HTMLDialogElement>('thread-goal-dialog')
  const form = byId<HTMLFormElement>('thread-goal-form')
  const objective = byId<HTMLTextAreaElement>('goal-objective')
  const budget = byId<HTMLInputElement>('goal-budget')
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
  let baselineObjective = ''
  let baselineBudget = ''
  const hasUnsavedObjective = () => objective.value !== baselineObjective
  const library = mountGoalTexts(app, dialog, objective, hasUnsavedObjective, text => {
    objective.value = text
    objective.setCustomValidity('')
    render()
  }, render)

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
    const preserveInput = !!(state?.mutation || state?.feedback)
    const sameDestination = opening.endpoint === app.connectionEndpoint && opening.directory === app.goalTextDirectory
    if (id !== app.activeId || !sameDestination) {
      dialog.close()
      return
    }
    const goal = state?.value
    const ready = state?.read === 'ready'
    const editable = app.canEditGoal(id)
    const current = JSON.stringify([goal?.createdAt, goal?.objective, goal?.tokenBudget, goal?.status])
    if (current !== signature && (!signature || (ready && !preserveInput))) {
      const nextObjective = normalizeObjective(goal?.objective ?? '')
      const nextBudget = goal?.tokenBudget == null ? '' : String(goal.tokenBudget)
      if (!signature || !hasUnsavedObjective()) {
        if (objective.value !== nextObjective) library.resetChoice()
        objective.value = nextObjective
        objective.setCustomValidity('')
      }
      if (!signature || budget.value === baselineBudget) budget.value = nextBudget
      signature = current
      baselineObjective = nextObjective
      baselineBudget = nextBudget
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
    const activationIssue = app.uncertainSubmission ? 'Review the previous submission before activating a goal.'
      : app.activeProviderIssue
    const message = state?.mutation && !connected
      ? 'Goal change unconfirmed. Reconnect in Manage saved texts and refresh the goal before trying again.'
      : state?.mutation === 'pending' ? 'Saving goal change…'
        : state?.feedback || (editable && goal?.status !== 'complete' ? activationIssue : '')
    feedback.hidden = !message
    setText(feedback, message ?? '')
    refresh.disabled = !connected || state?.read === 'loading' || state?.mutation === 'pending'
    objective.disabled = budget.disabled = !editable || !confirmation.hidden
    close.disabled = library.writing
    const text = objective.value.trim()
    const nextBudget = budget.value === '' ? null : budget.valueAsNumber
    const dirty = !!text && (text !== normalizeObjective(goal?.objective ?? '') || nextBudget !== (goal?.tokenBudget ?? null))
    save.disabled = objective.disabled || !dirty || !budget.validity.valid
      || (nextBudget !== null && !Number.isSafeInteger(nextBudget))
      || (!!activationIssue && (!goal || goal.status === 'active'))
    saveClose.disabled = save.disabled || library.writing
    toggle.hidden = !goal || goal.status === 'complete'
    toggle.textContent = goal?.status === 'active' ? 'Pause goal' : 'Resume goal'
    toggle.disabled = !editable || !confirmation.hidden || (!!activationIssue && goal?.status !== 'active')
    clear.hidden = !goal
    clear.disabled = !editable || !confirmation.hidden
    apply.disabled = !editable || !goal || confirmation.hidden
    library.render()
  }

  objective.oninput = () => {
    objective.setCustomValidity('')
    library.resetChoice()
    render()
  }
  budget.oninput = render
  refresh.onclick = () => {
    if (!opening) return
    confirmation.hidden = true
    library.cancelCopy()
    void app.readGoal(opening.id)
  }
  form.onsubmit = async event => {
    event.preventDefault()
    const submitted = opening
    const closeAfterSave = event.submitter === saveClose
    if (!submitted || save.disabled || (closeAfterSave && saveClose.disabled)) return
    const { id } = submitted
    const goal = app.threadGoal(id)?.value
    const text = objective.value.trim()
    if (!validGoalText(text)) {
      objective.setCustomValidity('Use at most 4,000 characters.')
      objective.reportValidity()
      return
    }
    if (closeAfterSave && !library.checkClose()) return
    management.inert = closeAfterSave
    library.cancelCopy()
    const amount = budget.value === '' ? null : budget.valueAsNumber
    const saved = await app.changeGoal(id, {
      objective: text === normalizeObjective(goal?.objective ?? '') ? undefined : text,
      tokenBudget: amount === (goal?.tokenBudget ?? null) ? undefined : amount,
    })
    if (opening !== submitted || !dialog.open) return
    management.inert = false
    if (saved && closeAfterSave) dialog.close()
    else if (saved) {
      signature = ''
      render()
    }
  }
  toggle.onclick = () => {
    const id = opening?.id
    if (!id || toggle.disabled) return
    library.cancelCopy()
    void app.changeGoal(id, { status: app.threadGoal(id)?.value?.status === 'active' ? 'paused' : 'active' })
  }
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
