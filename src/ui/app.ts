import type { Approval, ApprovalDecision } from '../codex/client.ts'
import type { Thread } from '../protocol/generated/v2/Thread.ts'
import type { AppState } from '../state/app.ts'
import { element } from './items.ts'
import { Timeline } from './timeline.ts'

function byId<T extends HTMLElement>(id: string) {
  const node = document.getElementById(id)
  if (!node) throw new Error(`Missing #${id}`)
  return node as T
}

function title(thread?: Thread) {
  return thread?.name || thread?.preview || (thread ? 'New thread' : 'Conversation')
}

const decisions: [ApprovalDecision, string][] = [
  ['accept', 'Approve once'], ['decline', 'Decline'], ['cancel', 'Cancel turn'],
]

export function mount(app: AppState) {
  const threads = byId('threads')
  const more = byId<HTMLButtonElement>('more-threads')
  const create = byId<HTMLButtonElement>('new-thread')
  const reconnect = byId<HTMLButtonElement>('reconnect')
  const connectionDialog = byId<HTMLDialogElement>('connection-dialog')
  const connectionForm = byId<HTMLFormElement>('connection-form')
  const endpoint = byId<HTMLInputElement>('endpoint')
  const endpointError = byId('endpoint-error')
  const status = byId('status')
  const error = byId('error')
  const heading = byId('title')
  const cwd = byId('cwd')
  const older = byId<HTMLButtonElement>('older')
  const empty = byId('empty')
  const approvals = byId('approvals')
  const composer = byId<HTMLFormElement>('composer')
  const draft = byId<HTMLTextAreaElement>('draft')
  const send = byId<HTMLButtonElement>('send')
  const stop = byId<HTMLButtonElement>('stop')
  const retry = byId<HTMLButtonElement>('retry-thread')
  const threadStatus = byId('thread-status')
  const dialog = byId<HTMLDialogElement>('new-thread-dialog')
  const directory = byId<HTMLInputElement>('directory')
  const createForm = byId<HTMLFormElement>('new-thread-form')
  const createButton = byId<HTMLButtonElement>('create-thread')
  const createError = byId('new-thread-error')
  const timeline = new Timeline(byId('timeline'), byId('scroll'))

  function renderThreads() {
    const focused = threads.contains(document.activeElement)
      ? (document.activeElement as HTMLElement).dataset.threadId : undefined
    const ordered = Array.from(app.threads.values()).sort((a, b) => b.createdAt - a.createdAt)
    const buttons = ordered.map(thread => {
      const button = element('button', 'thread')
      button.type = 'button'
      button.dataset.threadId = thread.id
      if (thread.id === app.activeId) button.setAttribute('aria-current', 'true')
      const label = element('span')
      label.textContent = title(thread)
      const path = element('small')
      path.textContent = thread.cwd
      button.append(label, path)
      button.onclick = () => { void app.select(thread.id) }
      return button
    })
    threads.replaceChildren(...buttons)
    buttons.find(button => focused && button.dataset.threadId === focused)?.focus()
    more.hidden = app.threadCursor === null && !app.listing
    more.disabled = app.listing || app.connection !== 'connected'
    more.textContent = app.listing ? 'Loading threads…' : 'More threads'
  }

  function renderControls() {
    const active = app.active
    const id = app.activeId
    const thread = id ? app.threads.get(id) : undefined
    const connected = app.connection === 'connected'
    status.textContent = { connected: 'Connected', connecting: 'Connecting…', disconnected: 'Disconnected' }[app.connection]
    status.dataset.state = app.connection
    status.title = app.server
    reconnect.disabled = app.connection === 'connecting'
    create.disabled = !connected || app.creating
    createButton.disabled = create.disabled
    error.textContent = app.error
    error.hidden = !app.error
    heading.textContent = title(thread)
    cwd.textContent = thread?.cwd ?? ''
    older.hidden = !active?.cursor
    older.disabled = !connected || !!active?.loading
    older.textContent = active?.loading ? 'Loading turns…' : 'Load older turns'
    empty.hidden = !!active?.turns.size
    empty.textContent = active?.loading ? 'Loading conversation…'
      : active?.ready ? 'Send a message to start the conversation.'
      : active?.historyLoaded ? 'This conversation has no stored turns.'
      : id ? 'Conversation history is unavailable.' : 'Select or create a thread.'
    draft.disabled = !id
    if (draft.value !== app.draft) draft.value = app.draft
    send.disabled = !app.canSend
    stop.hidden = !active?.running
    stop.disabled = !connected || !id || !active?.ready || !active.running?.started || app.interrupting.has(id)
    retry.hidden = !connected || !id || !!active?.ready || !!active?.loading
    threadStatus.textContent = id && app.submitting.has(id) ? 'Submitting…'
      : connected && active?.running && !active.running.started ? 'Turn queued'
      : connected && (active?.running || active?.serverActive) ? 'Turn running'
      : connected && active?.ready && !active.acceptsInput ? 'Direct input is unavailable' : ''
  }

  function renderApproval(approval: Approval) {
    const { threadId, turnId, itemId, reason } = approval.params
    const card = element('article', 'approval')
    const label = element('h3')
    const details = element('pre')
    const buttons = element('div', 'approval-actions')
    const item = app.conversation(threadId).turns.get(turnId)?.items.get(itemId)
    if (approval.method === 'item/commandExecution/requestApproval') {
      const { command, cwd, kind, networkApprovalContext, additionalPermissions } = approval.params
      label.textContent = kind === 'writeStdin' ? 'Command input approval' : 'Command approval'
      details.textContent = [
        command ?? (item?.item?.type === 'commandExecution' ? item.item.command : undefined),
        cwd, reason,
        networkApprovalContext && `${networkApprovalContext.protocol} · ${networkApprovalContext.host}`,
        additionalPermissions && JSON.stringify(additionalPermissions, null, 2),
      ].filter(Boolean).join('\n')
    } else {
      label.textContent = 'File change approval'
      const paths = item?.changes ?? (item?.item?.type === 'fileChange' ? item.item.changes : [])
      details.textContent = [reason, approval.params.grantRoot,
        ...paths.map(change => [change.path, change.diff].filter(Boolean).join('\n')),
      ].filter(Boolean).join('\n')
    }
    if (threadId !== app.activeId) {
      const open = element('button')
      open.type = 'button'
      open.textContent = `Open thread · ${title(app.threads.get(threadId))}`
      open.onclick = () => { void app.select(threadId) }
      buttons.append(open)
    }
    const allowed = approval.method === 'item/commandExecution/requestApproval'
      ? approval.params.availableDecisions : null
    const basic = decisions.filter(([decision]) => !allowed || allowed.includes(decision))
    for (const [decision, name] of basic) {
      const button = element('button')
      button.type = 'button'
      button.textContent = name
      button.onclick = () => app.decide(approval, decision)
      buttons.append(button)
    }
    if (!basic.length) details.textContent += '\nThis request requires a decision from another Codex client.'
    card.append(label, details, buttons)
    return card
  }

  function renderApprovals() {
    approvals.hidden = !app.approvals.size
    approvals.replaceChildren(...Array.from(app.approvals.values(), renderApproval))
  }

  app.subscribe(change => {
    switch (change.type) {
      case 'selection':
        timeline.reset()
        timeline.history(app.active)
        renderThreads()
        renderApprovals()
        renderControls()
        break
      case 'threads':
        renderThreads()
        renderControls()
        break
      case 'approvals':
        renderApprovals()
        break
      case 'controls':
        renderControls()
        break
      case 'history':
        if (change.threadId === app.activeId) {
          timeline.history(app.active, !older.hidden)
          renderControls()
        }
        break
      case 'turn':
      case 'item': {
        if (change.type === 'item' && Array.from(app.approvals.values()).some(
          ({ params }) => params.threadId === change.threadId && params.itemId === change.itemId,
        )) renderApprovals()
        if (change.threadId !== app.activeId) break
        const turn = app.active?.turns.get(change.turnId)
        if (turn) timeline.update(turn, change.type === 'item' ? change.itemId : undefined)
        if (change.type === 'turn' || !empty.hidden) renderControls()
        else if (turn?.status === 'inProgress' && (stop.hidden || stop.disabled)) renderControls()
        break
      }
    }
  })

  reconnect.onclick = () => { void app.connect() }
  function clearEndpointError() {
    endpointError.textContent = ''
    endpoint.removeAttribute('aria-invalid')
  }
  byId('connection-settings').onclick = () => {
    byId('connection-endpoint').textContent = app.connectionEndpoint
    endpoint.value = app.customEndpoint
    clearEndpointError()
    connectionDialog.showModal()
    endpoint.focus()
  }
  byId('cancel-connection').onclick = () => connectionDialog.close()
  endpoint.oninput = clearEndpointError
  connectionForm.onsubmit = event => {
    event.preventDefault()
    try {
      void app.saveEndpoint(endpoint.value)
      connectionDialog.close()
    } catch (error) {
      endpointError.textContent = error instanceof Error ? error.message : String(error)
      endpoint.setAttribute('aria-invalid', 'true')
      endpoint.focus()
    }
  }
  more.onclick = () => { void app.listThreads() }
  older.onclick = () => { void app.loadOlder() }
  retry.onclick = () => { if (app.activeId) void app.select(app.activeId) }
  stop.onclick = () => { void app.stop() }
  draft.oninput = () => { app.draft = draft.value }
  composer.onsubmit = event => {
    event.preventDefault()
    void app.submit()
  }
  create.onclick = () => {
    createError.hidden = true
    dialog.showModal()
    directory.focus()
  }
  byId('cancel-thread').onclick = () => dialog.close()
  createForm.onsubmit = async event => {
    event.preventDefault()
    createError.hidden = true
    await app.create(directory.value)
    if (app.error) {
      createError.textContent = app.error
      createError.hidden = false
    } else {
      directory.value = ''
      dialog.close()
    }
  }
  renderControls()
}
