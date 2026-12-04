import { approvalPolicies, approvalSelection, matchesSandboxPreset, sandboxMode, sandboxModes, sandboxSelection } from '../codex/policies.ts'
import type { AppState } from '../state/app.ts'
import type { NewThreadDraft } from '../state/new-thread.ts'
import { byId } from './elements.ts'

export function mountPolicies(app: AppState, newDraft: () => NewThreadDraft | undefined) {
  const select = (id: string, placeholder: string, options: readonly string[], serverDefault = false) => {
    const element = byId<HTMLSelectElement>(id)
    element.replaceChildren(new Option(placeholder, ''),
      ...(serverDefault ? [new Option('Server default', 'server-default')] : []),
      ...options.map(value => new Option(value, value)))
    return element
  }
  const defaultApproval = select('default-approval', 'Server default', approvalPolicies)
  const defaultSandbox = select('default-sandbox', 'Server default', sandboxModes)
  const newApproval = select('new-thread-approval', 'Connection default', approvalPolicies, true)
  const newSandbox = select('new-thread-sandbox', 'Connection default', sandboxModes, true)
  const pendingApproval = select('pending-approval', 'Keep current', approvalPolicies)
  const pendingSandbox = select('pending-sandbox', 'Keep current', sandboxModes)
  const currentApproval = byId('effective-approval')
  const currentSandbox = byId('effective-sandbox')
  const indicator = byId('pending-policy-indicator')
  const trigger = byId<HTMLButtonElement>('composer-policies')
  const dialog = byId<HTMLDialogElement>('thread-policies-dialog')
  const tools = byId<HTMLDetailsElement>('composer-tools')
  const toolsTrigger = tools.querySelector('summary')!
  let shownId: string | undefined

  trigger.onclick = () => {
    if (!shownId || !tools.open) return
    tools.open = false
    toolsTrigger.focus({ preventScroll: true })
    dialog.showModal()
  }
  newApproval.onchange = () => newDraft()?.setPolicy('approval',
    newApproval.value === 'server-default' ? 'server-default' : approvalSelection(newApproval.value))
  newSandbox.onchange = () => newDraft()?.setPolicy('sandbox',
    newSandbox.value === 'server-default' ? 'server-default' : sandboxSelection(newSandbox.value))
  pendingApproval.onchange = () => app.setThreadPolicy('approval', approvalSelection(pendingApproval.value))
  pendingSandbox.onchange = () => app.setThreadPolicy('sandbox', sandboxSelection(pendingSandbox.value))

  return {
    connectionChoice: () => ({ approval: approvalSelection(defaultApproval.value), sandbox: sandboxSelection(defaultSandbox.value) }),
    renderConnection(input: string) {
      const defaults = app.newThreadPoliciesFor(input)
      defaultApproval.value = defaults.approval ?? ''
      defaultSandbox.value = defaults.sandbox ?? ''
    },
    renderNew(draft: NewThreadDraft) {
      const defaults = app.newThreadPolicies
      newApproval.options[0]!.text = `Connection default (${defaults.approval ?? 'Server default'})`
      newSandbox.options[0]!.text = `Connection default (${defaults.sandbox ?? 'Server default'})`
      newApproval.value = draft.policies.approval ?? ''
      newSandbox.value = draft.policies.sandbox ?? ''
    },
    renderExisting(id: string | undefined, collapsed: boolean) {
      if ((id !== shownId || collapsed) && dialog.open) dialog.close()
      shownId = id
      trigger.hidden = !id
      if (!id) return
      const config = app.threadRunConfiguration(id)
      const approval = config?.approvalPolicy
      const sandbox = config?.sandbox
      const mode = sandboxMode(sandbox)
      currentApproval.textContent = typeof approval === 'object' && approval ? 'granular' : approval ?? 'Unavailable'
      currentSandbox.textContent = mode ? matchesSandboxPreset(sandbox, mode) ? mode : `${mode} (custom settings)`
        : sandbox?.type === 'externalSandbox' ? 'External sandbox' : 'Unavailable'
      const { approval: nextApproval, sandbox: nextSandbox } = app.pendingPolicies
      pendingApproval.value = nextApproval ?? ''
      pendingSandbox.value = nextSandbox ?? ''
      pendingApproval.disabled = pendingSandbox.disabled = !app.canEditThreadPolicies
      indicator.hidden = !nextApproval && !nextSandbox
    },
  }
}
