import type { AppState } from '../state/app.ts'
import { byId } from './elements.ts'
import { setText } from './text-block.ts'

const statuses = {
  active: 'Active', paused: 'Paused', blocked: 'Blocked', usageLimited: 'Usage limited',
  budgetLimited: 'Budget limited', complete: 'Complete',
}

export function mountThreadGoal(app: AppState) {
  const trigger = byId<HTMLButtonElement>('open-thread-goal')
  const dialog = byId<HTMLDialogElement>('thread-goal-dialog')
  const form = byId<HTMLFormElement>('thread-goal-form')
  const objective = byId<HTMLTextAreaElement>('goal-objective')
  const budget = byId<HTMLInputElement>('goal-budget')
  const refresh = byId<HTMLButtonElement>('refresh-thread-goal')
  const save = byId<HTMLButtonElement>('save-thread-goal')
  const toggle = byId<HTMLButtonElement>('toggle-thread-goal')
  const clear = byId<HTMLButtonElement>('clear-thread-goal')
  const confirmation = byId('confirm-goal-clear')
  const cancel = byId<HTMLButtonElement>('cancel-goal-clear')
  const apply = byId<HTMLButtonElement>('apply-goal-clear')
  let id: string | undefined
  let owner: AppState['threadLists']
  let signature = ''

  function open(threadId: string) {
    if (threadId !== app.activeId || app.connection !== 'connected') return
    owner = app.threadLists
    id = threadId
    signature = ''
    confirmation.hidden = true
    dialog.showModal()
    void app.readGoal(threadId)
    render()
  }

  function render() {
    if (!dialog.open || !id) return
    if (id !== app.activeId || owner !== app.threadLists || app.connection !== 'connected') {
      dialog.close()
      return
    }
    const state = app.threadGoal(id)
    const goal = state?.value
    const ready = state?.read === 'ready'
    const editable = app.canEditGoal(id)
    const current = JSON.stringify([goal?.createdAt, goal?.objective, goal?.tokenBudget, goal?.status])
    if (current !== signature) {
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
    const message = state?.mutation === 'pending' ? 'Saving goal change…'
      : state?.feedback || (editable && goal?.status !== 'complete' ? activationIssue : '')
    feedback.hidden = !message
    setText(feedback, message ?? '')
    refresh.disabled = state?.read === 'loading' || state?.mutation === 'pending'
    objective.disabled = budget.disabled = !editable || !confirmation.hidden
    const text = objective.value.trim()
    const nextBudget = budget.value === '' ? null : budget.valueAsNumber
    const dirty = !!text && (text !== goal?.objective || nextBudget !== (goal?.tokenBudget ?? null))
    save.disabled = objective.disabled || !dirty || !budget.validity.valid
      || (nextBudget !== null && !Number.isSafeInteger(nextBudget))
      || (!!activationIssue && (!goal || goal.status === 'active'))
    toggle.hidden = !goal || goal.status === 'complete'
    toggle.textContent = goal?.status === 'active' ? 'Pause goal' : 'Resume goal'
    toggle.disabled = !editable || !confirmation.hidden || (!!activationIssue && goal?.status !== 'active')
    clear.hidden = !goal
    clear.disabled = !editable || !confirmation.hidden
    apply.disabled = !editable || !goal || confirmation.hidden
  }

  objective.oninput = budget.oninput = render
  refresh.onclick = () => {
    confirmation.hidden = true
    if (id) void app.readGoal(id)
  }
  form.onsubmit = event => {
    event.preventDefault()
    if (!id || save.disabled) return
    const goal = app.threadGoal(id)?.value
    const text = objective.value.trim()
    if ([...text].length > 4000) {
      objective.setCustomValidity('Use at most 4,000 characters.')
      objective.reportValidity()
      return
    }
    const amount = budget.value === '' ? null : budget.valueAsNumber
    void app.changeGoal(id, {
      objective: text === goal?.objective ? undefined : text,
      tokenBudget: amount === (goal?.tokenBudget ?? null) ? undefined : amount,
    })
  }
  objective.addEventListener('input', () => objective.setCustomValidity(''))
  toggle.onclick = () => {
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
    if (!id || apply.disabled) return
    confirmation.hidden = true
    void app.changeGoal(id, 'clear')
    byId('thread-goal-heading').focus()
  }
  byId('close-thread-goal').onclick = () => dialog.close()
  return { trigger, open, render }
}
