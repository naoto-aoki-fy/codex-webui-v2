import type { AppState } from '../state/app.ts'
import { byId } from './elements.ts'
import { setText } from './text-block.ts'
import { validGoalText } from '../goals/goal-texts.ts'
import { mountGoalTexts } from './goal-texts.ts'

const statuses = {
  active: 'Active', paused: 'Paused', blocked: 'Blocked', usageLimited: 'Usage limited',
  budgetLimited: 'Budget limited', complete: 'Complete',
}

export function mountThreadGoal(app: AppState) {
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
  const openTexts = byId<HTMLButtonElement>('open-goal-texts')
  let opening: { id: string; owner: AppState['threadLists']; endpoint: string; directory: string } | undefined
  let signature = ''
  let preserveLibraryDraft = false
  let refreshAfterReconnect = false
  const library = mountGoalTexts(app, objective, () => !objective.disabled,
    () => objective.value !== (app.active?.goal.value?.objective ?? ''),
    text => {
      preserveLibraryDraft = true
      objective.value = text
      objective.setCustomValidity('')
      render()
    })

  function open(threadId: string) {
    if (threadId !== app.activeId || app.connection !== 'connected') return
    opening = { id: threadId, owner: app.threadLists, endpoint: app.connectionEndpoint, directory: app.goalTextDirectory }
    signature = ''
    preserveLibraryDraft = refreshAfterReconnect = false
    confirmation.hidden = true
    dialog.showModal()
    void app.readGoal(threadId)
    render()
  }

  function render() {
    if (!dialog.open || !opening) return
    const { id, owner } = opening
    const connected = app.connection === 'connected'
    const state = app.active?.goal
    const preserveInput = !!(state?.mutation || state?.feedback)
    const sameDestination = opening.endpoint === app.connectionEndpoint && opening.directory === app.goalTextDirectory
    if (id !== app.activeId || !sameDestination
      || (!library.opened && (owner !== app.threadLists || (!connected && !preserveInput)))) {
      if (library.opened) library.close()
      dialog.close()
      return
    }
    if (owner !== app.threadLists) {
      opening.owner = app.threadLists
      refreshAfterReconnect = true
    }
    if (connected && refreshAfterReconnect) {
      refreshAfterReconnect = false
      void app.readGoal(id)
      return
    }
    const goal = state?.value
    const ready = state?.read === 'ready'
    const editable = app.canEditGoal(id)
    const current = JSON.stringify([goal?.createdAt, goal?.objective, goal?.tokenBudget, goal?.status])
    if (current !== signature && (!signature || (!preserveInput && !preserveLibraryDraft && !library.opened))) {
      signature = current
      objective.value = goal?.objective ?? ''
      objective.setCustomValidity('')
      budget.value = goal?.tokenBudget == null ? '' : String(goal.tokenBudget)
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
    const pendingMessage = connected ? 'Saving goal change…'
      : 'Goal change unconfirmed. Close this dialog to reconnect, then refresh the goal before trying again.'
    const message = state?.mutation === 'pending' ? pendingMessage
      : state?.feedback || (editable && goal?.status !== 'complete' ? activationIssue : '')
    feedback.hidden = !message
    setText(feedback, message ?? '')
    refresh.disabled = !connected || state?.read === 'loading' || state?.mutation === 'pending'
    objective.disabled = budget.disabled = !editable || !confirmation.hidden
    openTexts.disabled = !connected || !confirmation.hidden || state?.read === 'loading' || state?.mutation === 'pending'
    const text = objective.value.trim()
    const nextBudget = budget.value === '' ? null : budget.valueAsNumber
    const dirty = !!text && (text !== goal?.objective || nextBudget !== (goal?.tokenBudget ?? null))
    save.disabled = saveClose.disabled = objective.disabled || !dirty || !budget.validity.valid
      || (nextBudget !== null && !Number.isSafeInteger(nextBudget))
      || (!!activationIssue && (!goal || goal.status === 'active'))
    toggle.hidden = !goal || goal.status === 'complete'
    toggle.textContent = goal?.status === 'active' ? 'Pause goal' : 'Resume goal'
    toggle.disabled = !editable || !confirmation.hidden || (!!activationIssue && goal?.status !== 'active')
    clear.hidden = !goal
    clear.disabled = !editable || !confirmation.hidden
    apply.disabled = !editable || !goal || confirmation.hidden
    library.render()
  }

  objective.oninput = budget.oninput = render
  refresh.onclick = () => {
    confirmation.hidden = true
    preserveLibraryDraft = false
    if (opening) void app.readGoal(opening.id)
  }
  form.onsubmit = async event => {
    event.preventDefault()
    const submitted = opening
    if (!submitted || save.disabled) return
    const { id } = submitted
    const goal = app.threadGoal(id)?.value
    const text = objective.value.trim()
    if (!validGoalText(text)) {
      objective.setCustomValidity('Use at most 4,000 characters.')
      objective.reportValidity()
      return
    }
    const amount = budget.value === '' ? null : budget.valueAsNumber
    const saved = await app.changeGoal(id, {
      objective: text === goal?.objective ? undefined : text,
      tokenBudget: amount === (goal?.tokenBudget ?? null) ? undefined : amount,
    })
    if (saved && opening === submitted) {
      preserveLibraryDraft = false
      render()
    }
    if (saved && event.submitter === saveClose && opening === submitted && dialog.open) dialog.close()
  }
  objective.addEventListener('input', () => objective.setCustomValidity(''))
  toggle.onclick = () => {
    const id = opening?.id
    if (id && !toggle.disabled) void app.changeGoal(id, {
      status: app.threadGoal(id)?.value?.status === 'active' ? 'paused' : 'active',
    })
  }
  clear.onclick = () => {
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
    preserveLibraryDraft = false
    void app.changeGoal(id, 'clear')
    byId('thread-goal-heading').focus()
  }
  dialog.onclose = () => { if (!dialog.open) opening = undefined }
  byId('close-thread-goal').onclick = () => dialog.close()
  openTexts.onclick = () => {
    const goal = app.active?.goal.value
    preserveLibraryDraft = objective.value !== (goal?.objective ?? '')
      || budget.value !== (goal?.tokenBudget == null ? '' : String(goal.tokenBudget))
    library.open()
  }
  return { open, render }
}
