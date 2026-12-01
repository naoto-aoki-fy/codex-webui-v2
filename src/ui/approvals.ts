import type { Approval, ApprovalDecision } from '../codex/client.ts'
import type { RequestId } from '../protocol/generated/mvp.ts'
import type { AppState } from '../state/app.ts'
import { byId } from './elements.ts'
import { element, setText } from './text-block.ts'

const decisions: [ApprovalDecision, string][] = [
  ['accept', 'Approve once'], ['decline', 'Decline'], ['cancel', 'Cancel turn'],
]

function approvalTitle(approval: Approval) {
  if (approval.method === 'item/fileChange/requestApproval') return 'File change approval'
  return approval.params.kind === 'writeStdin' ? 'Command input approval' : 'Command approval'
}

function allowedDecisions(app: AppState, approval: Approval) {
  return decisions.filter(([decision]) => app.allowsDecision(approval, decision))
}

function approvalDetails(app: AppState, approval: Approval, includeReason = true) {
  const reason = includeReason ? approval.params.reason : undefined
  const item = app.approvalItem(approval)
  let parts
  if (approval.method === 'item/commandExecution/requestApproval') {
    const { cwd, networkApprovalContext, additionalPermissions } = approval.params
    const directory = cwd ?? (item?.item?.type === 'commandExecution' ? item.item.cwd : undefined)
    parts = [
      reason,
      app.approvalCommand(approval),
      directory && `Working directory: ${directory}`,
      networkApprovalContext && `${networkApprovalContext.protocol} · ${networkApprovalContext.host}`,
      additionalPermissions && JSON.stringify(additionalPermissions, null, 2),
    ]
  } else {
    const changes = item?.changes ?? (item?.item?.type === 'fileChange' ? item.item.changes : [])
    parts = [reason, approval.params.grantRoot,
      ...changes.map(change => [change.path, change.diff].filter(Boolean).join('\n')),
    ]
  }
  if (!allowedDecisions(app, approval).length) parts.push('This request requires a decision from another Codex client.')
  return parts.filter(Boolean).join('\n')
}

export function mountApprovals(
  app: AppState, mobile: MediaQueryList, conversationHeading: HTMLElement, selectThread: (id: string) => void,
  displayed: (request: Approval) => void,
) {
  const approvals = byId('approvals')
  const summary = byId<HTMLButtonElement>('approval-summary')
  const sidebar = byId<HTMLButtonElement>('sidebar-approvals')
  const summaryRequest = byId('approval-summary-request')
  const summaryThread = byId('approval-summary-thread')
  const dialog = byId<HTMLDialogElement>('approval-dialog')
  const heading = byId('approval-heading')
  const thread = byId('approval-thread')
  const reason = byId('approval-reason')
  const details = byId('approval-details')
  const expired = byId('approval-expired')
  const actions = byId('approval-decisions')
  const confirm = byId<HTMLButtonElement>('confirm-approval')
  const cancelTurn = byId<HTMLButtonElement>('cancel-approval-turn')
  const navigation = byId('approval-navigation')
  const position = byId('approval-index')
  let opener: HTMLButtonElement | undefined
  let automatic = false
  let selected: Approval | undefined
  let decision: ApprovalDecision | undefined
  let confirming: Approval | undefined
  let previousDecisions = ''
  let previousOrder: RequestId[] = []

  function target(approval: Approval) {
    const { threadId } = approval.params
    return app.threadLists.displayThread(threadId)?.title ?? threadId
  }

  function buttons(approval: Approval) {
    return allowedDecisions(app, approval).map(([decision, label]) => {
      const button = element('button')
      button.type = 'button'
      button.textContent = label
      button.disabled = app.connection !== 'connected'
      button.onclick = () => app.decide(approval, decision)
      return button
    })
  }

  function desktopCard(approval: Approval) {
    const card = element('article', 'approval')
    const label = element('h3')
    const targetLabel = element('p', 'approval-target')
    targetLabel.textContent = target(approval)
    const text = element('pre')
    text.tabIndex = 0
    text.setAttribute('aria-label', 'Approval details')
    const controls = element('div', 'approval-actions')
    label.textContent = approvalTitle(approval)
    text.textContent = approvalDetails(app, approval)
    const { threadId } = approval.params
    if (threadId !== app.activeId) {
      const open = element('button')
      open.type = 'button'
      open.textContent = `Open thread · ${target(approval)}`
      open.onclick = () => selectThread(threadId)
      controls.append(open)
    }
    const review = element('button')
    review.type = 'button'
    review.textContent = 'Review approval'
    review.onclick = () => open(approval, review)
    controls.append(review, ...buttons(approval))
    card.append(label, targetLabel, text, controls)
    return card
  }

  function canConfirm(approval: Approval, choice: ApprovalDecision) {
    return app.connection === 'connected' && app.requests.get(approval.id) === approval
      && app.allowsDecision(approval, choice)
  }

  function updateDecision(choice?: ApprovalDecision) {
    decision = choice
    cancelTurn.setAttribute('aria-pressed', String(choice === 'cancel'))
    for (const radio of actions.querySelectorAll<HTMLInputElement>('input[type="radio"]')) {
      radio.checked = radio.value === choice
    }
    confirm.textContent = choice === 'cancel' ? 'Confirm cancellation' : 'Confirm decision'
    confirm.disabled = !selected || !choice || !canConfirm(selected, choice)
  }

  actions.onchange = event => {
    const input = event.target
    if (input instanceof HTMLInputElement && input.checked) updateDecision(input.value as ApprovalDecision)
  }
  cancelTurn.onclick = () => updateDecision(decision === 'cancel' ? undefined : 'cancel')
  confirm.onclick = () => {
    if (!selected || !decision || !canConfirm(selected, decision)) return
    const choice = decision
    confirming = selected
    updateDecision()
    app.decide(confirming, choice)
    confirming = undefined
  }

  function showRequest(approval: Approval, index: number, count: number) {
    const changed = selected !== approval
    const focused = document.activeElement
    const lostFocus = actions.contains(focused) || focused === cancelTurn || focused === confirm
      || (navigation.contains(focused) && count < 2)
    selected = approval
    displayed(approval)
    expired.hidden = true
    setText(heading, approvalTitle(approval))
    setText(thread, target(approval))
    thread.title = thread.textContent
    navigation.hidden = count < 2
    setText(position, `${index + 1} of ${count}`)
    const reasonText = approval.params.reason?.trim() ?? ''
    const text = approvalDetails(app, approval, false)
    const detailsChanged = details.textContent !== text || reason.textContent !== reasonText
    setText(reason, reasonText)
    reason.hidden = !reasonText
    setText(details, text)
    details.hidden = !text
    if (changed || detailsChanged) details.scrollTop = 0

    const allowed = allowedDecisions(app, approval)
    const choices = JSON.stringify([app.connection, allowed])
    if (changed || detailsChanged || previousDecisions !== choices) {
      previousDecisions = choices
      const connected = app.connection === 'connected'
      const options = allowed.filter(([value]) => value !== 'cancel')
      actions.replaceChildren(...options.map(([value, name]) => {
        const label = element('label')
        const radio = element('input')
        radio.type = 'radio'
        radio.name = 'approval-decision'
        radio.value = value
        radio.disabled = !connected
        label.append(radio, name)
        return label
      }))
      actions.hidden = !options.length
      cancelTurn.hidden = !allowed.some(([value]) => value === 'cancel')
      cancelTurn.disabled = !connected
      updateDecision()
      if (lostFocus) heading.focus({ preventScroll: true })
    }
  }

  function render() {
    const pending = Array.from(app.approvals.values())
    approvals.hidden = mobile.matches || !pending.length
    approvals.replaceChildren(...(mobile.matches ? [] : pending.map(desktopCard)))

    const first = pending[0]
    sidebar.hidden = summary.hidden = !first
    if (first) {
      summaryRequest.textContent = `${pending.length} pending · ${approvalTitle(first)}`
      summaryThread.textContent = target(first)
    }
    if (!dialog.open) return
    if (app.connection !== 'connected' || (!first && confirming && selected === confirming)
      || (automatic && selected && app.requests.get(selected.id) !== selected && app.requests.size > 0)) {
      dialog.close()
      return
    }
    if (!first) {
      if (expired.hidden) heading.focus({ preventScroll: true })
      expired.hidden = false
      actions.hidden = cancelTurn.hidden = navigation.hidden = true
      updateDecision()
      return
    }

    let index = pending.findIndex(approval => approval === selected)
    if (index === -1) {
      // Keep the current request through arrivals and advance only when it is resolved.
      const resolved = previousOrder.findIndex(id => id === selected?.id)
      const successors = [...previousOrder.slice(resolved + 1), ...previousOrder.slice(0, resolved)]
      index = successors.map(id => pending.findIndex(approval => approval.id === id)).find(i => i >= 0) ?? 0
    }
    previousOrder = pending.map(approval => approval.id)
    showRequest(pending[index]!, index, pending.length)
  }

  function open(request: Approval, source?: HTMLButtonElement) {
    const pending = Array.from(app.approvals.values())
    const index = pending.indexOf(request)
    if (index < 0) return
    opener = source ?? (mobile.matches ? summary : undefined)
    automatic = !source
    selected = undefined
    previousOrder = pending.map(approval => approval.id)
    showRequest(request, index, pending.length)
    dialog.showModal()
    details.scrollTop = 0
  }
  for (const button of [summary, sidebar]) button.onclick = () => {
    const first = app.approvals.values().next().value
    if (first) open(first, button)
  }
  byId('close-approval').onclick = () => dialog.close()
  dialog.addEventListener('close', () => {
    if (dialog.open) return
    selected = undefined
    if (opener?.getClientRects().length && (opener !== sidebar || mobile.matches)) return
    const fallback = opener === sidebar && mobile.matches ? byId('threads-heading') : conversationHeading
    fallback.focus({ preventScroll: true })
  })
  function move(offset: number) {
    const pending = Array.from(app.approvals.values())
    const current = pending.findIndex(approval => approval.id === selected?.id)
    const index = (current + offset + pending.length) % pending.length
    if (pending[index]) showRequest(pending[index], index, pending.length)
  }
  byId('previous-approval').onclick = () => move(-1)
  byId('next-approval').onclick = () => move(1)

  return { render, open }
}
