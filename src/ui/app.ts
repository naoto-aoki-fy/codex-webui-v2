import type { AppState } from '../state/app.ts'
import { mountApprovals } from './approvals.ts'
import { mountComposerSettings } from './composer.ts'
import { mountUserInput } from './user-input.ts'
import { byId, threadTitle } from './elements.ts'
import { element } from './items.ts'
import { Timeline } from './timeline.ts'

export function mount(app: AppState) {
  const layout = document.querySelector<HTMLElement>('.layout')!
  const mobile = matchMedia('(max-width: 40rem)')
  const threadsHeading = byId('threads-heading')
  const threads = byId('threads')
  const more = byId<HTMLButtonElement>('more-threads')
  const create = byId<HTMLButtonElement>('new-thread')
  const reconnect = document.querySelectorAll<HTMLButtonElement>('[data-reconnect]')
  const settings = document.querySelectorAll<HTMLButtonElement>('[data-settings]')
  const connectionDialog = byId<HTMLDialogElement>('connection-dialog')
  const connectionForm = byId<HTMLFormElement>('connection-form')
  const endpoint = byId<HTMLInputElement>('endpoint')
  const endpointError = byId('endpoint-error')
  const statuses = document.querySelectorAll<HTMLElement>('[data-connection-status]')
  const error = byId('error')
  const listError = byId('list-error')
  const heading = byId('title')
  const cwd = byId('cwd')
  const older = byId<HTMLButtonElement>('older')
  const empty = byId('empty')
  const composer = byId<HTMLFormElement>('composer')
  const draft = byId<HTMLTextAreaElement>('draft')
  const send = byId<HTMLButtonElement>('send')
  const steer = byId<HTMLButtonElement>('steer')
  const stop = byId<HTMLButtonElement>('stop')
  const retry = byId<HTMLButtonElement>('retry-thread')
  const confirmHistory = byId<HTMLButtonElement>('confirm-history')
  const threadStatus = byId('thread-status')
  const dialog = byId<HTMLDialogElement>('new-thread-dialog')
  const directory = byId<HTMLInputElement>('directory')
  const createForm = byId<HTMLFormElement>('new-thread-form')
  const createButton = byId<HTMLButtonElement>('create-thread')
  const createError = byId('new-thread-error')
  const scroll = byId('scroll')
  const timeline = new Timeline(byId('timeline'), scroll)
  let screen = app.activeId ? 'conversation' : 'threads'
  const historyPositions = new Map<string, number>()
  let renderedThread: string | undefined
  let restoreTop: number | undefined
  const streamingItems = new Map<string, Set<string>>()
  let streamingFrame: number | undefined
  layout.dataset.screen = screen
  const conversationVisible = () => !mobile.matches || screen === 'conversation'
  const renderApprovals = mountApprovals(app, mobile, heading, selectThread)

  const renderComposerSettings = mountComposerSettings(app)
  const renderUserInput = mountUserInput(app)

  function setScreen(next: 'threads' | 'conversation') {
    if (screen === next) return
    screen = next
    layout.dataset.screen = screen
    if (mobile.matches) (next === 'threads' ? threadsHeading : heading).focus({ preventScroll: true })
  }

  function selectThread(id: string) {
    void app.select(id)
    setScreen('conversation')
  }

  function resizeComposer() {
    if (!mobile.matches) return
    const draftTop = draft.scrollTop
    draft.style.setProperty('--draft-height', '0px')
    const border = draft.offsetHeight - draft.clientHeight
    draft.style.setProperty('--draft-height', `${draft.scrollHeight + border}px`)
    draft.scrollTop = draftTop
  }

  function updateViewport() {
    const viewport = window.visualViewport
    if (mobile.matches && viewport?.scale === 1) {
      layout.style.setProperty('--visual-height', `${viewport.height}px`)
      layout.style.setProperty('--visual-top', `${viewport.offsetTop}px`)
    } else {
      layout.style.removeProperty('--visual-height')
      layout.style.removeProperty('--visual-top')
    }
    resizeComposer()
  }

  function preserveBottom(update: () => void) {
    const atBottom = scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop <= 1
    update()
    if (atBottom) scroll.scrollTop = scroll.scrollHeight
  }

  const resize = () => preserveBottom(updateViewport)
  window.addEventListener('resize', resize)
  window.visualViewport?.addEventListener('resize', resize)
  window.visualViewport?.addEventListener('scroll', resize)
  mobile.addEventListener('change', () => {
    resize()
    renderControls()
    renderApprovals()
  })

  function renderThreads() {
    const focused = threads.contains(document.activeElement)
      ? (document.activeElement as HTMLElement).dataset.threadId : undefined
    const scrollTop = threads.scrollTop
    const ordered = Array.from(app.threads.values()).sort((a, b) => b.createdAt - a.createdAt)
    const buttons = ordered.map(thread => {
      const button = element('button', 'thread')
      button.type = 'button'
      button.dataset.threadId = thread.id
      if (thread.id === app.activeId) button.setAttribute('aria-current', 'true')
      const label = element('span')
      label.textContent = threadTitle(thread)
      const path = element('small')
      path.textContent = thread.cwd
      button.append(label, path)
      button.onclick = () => selectThread(thread.id)
      return button
    })
    threads.replaceChildren(...buttons)
    buttons.find(button => focused && button.dataset.threadId === focused)?.focus({ preventScroll: true })
    threads.scrollTop = scrollTop
    more.hidden = app.threadCursor === null && !app.listing
    more.disabled = app.listing || app.connection !== 'connected'
    more.textContent = app.listing ? 'Loading threads…' : 'More threads'
  }

  function renderControls() {
    const active = app.active
    const id = app.activeId
    const thread = id ? app.threads.get(id) : undefined
    const connected = app.connection === 'connected'
    const connectionLabel = { connected: 'Connected', connecting: 'Connecting…', disconnected: 'Disconnected' }[app.connection]
    for (const status of statuses) {
      if (status.textContent !== connectionLabel) {
        status.textContent = connectionLabel
        status.closest('button')?.setAttribute('aria-label', `${connectionLabel} · Connection Settings`)
      }
      status.dataset.state = app.connection
      status.title = app.server
    }
    for (const button of reconnect) {
      button.disabled = app.connection === 'connecting'
      button.hidden = button.id !== 'reconnect' && app.connection !== 'disconnected'
    }
    create.disabled = !connected || app.creating
    createButton.disabled = create.disabled
    for (const alert of [error, listError]) {
      if (alert.textContent !== app.error) alert.textContent = app.error
      alert.hidden = !app.error
    }
    const name = threadTitle(thread)
    if (heading.textContent !== name) heading.textContent = name
    heading.title = name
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
    const value = app.draft
    const draftChanged = draft.value !== value
    const stopHidden = !active?.running
    const draftWidthChanged = stop.hidden !== stopHidden
    if (draftChanged) draft.value = value
    send.hidden = !!active?.running
    send.disabled = !app.canSend
    steer.hidden = !active?.running
    steer.disabled = !app.canSteer
    stop.hidden = stopHidden
    stop.disabled = !app.canStop
    retry.hidden = !connected || !id || !!active?.ready || !!active?.loading
    confirmHistory.hidden = !app.canConfirmHistoryReview
    threadStatus.textContent = id && app.steering.has(id) ? 'Steering…'
      : id && app.submitting.has(id) ? 'Submitting…'
      : connected && active?.running && !active.running.started ? 'Turn queued'
      : connected && (active?.running || active?.serverActive) ? 'Turn running'
      : app.uncertainSubmission ? 'Previous message unconfirmed. Review the refreshed history before sending again.'
      : app.checkingComposerSettings ? 'Checking saved execution settings…'
      : connected && active?.ready && !active.acceptsInput ? 'Direct input is unavailable' : ''
    threadStatus.parentElement!.hidden = retry.hidden && confirmHistory.hidden && !threadStatus.textContent
    if (mobile.matches && (draftChanged || draftWidthChanged)) preserveBottom(resizeComposer)
  }

  function restoreHistoryPosition() {
    if (restoreTop !== undefined && app.active?.historyLoaded) {
      scroll.scrollTop = restoreTop
      restoreTop = undefined
    }
  }

  function cancelStreamingFrame() {
    if (streamingFrame !== undefined) cancelAnimationFrame(streamingFrame)
    streamingFrame = undefined
    streamingItems.clear()
  }

  function renderStreamingItems() {
    if (streamingFrame !== undefined) cancelAnimationFrame(streamingFrame)
    streamingFrame = undefined
    if (!streamingItems.size) return
    timeline.stream(app.active, streamingItems, conversationVisible())
    streamingItems.clear()
    if (!empty.hidden || stop.hidden || stop.disabled) renderControls()
  }

  app.subscribe(change => {
    switch (change.type) {
      case 'selection':
        cancelStreamingFrame()
        if (mobile.matches && renderedThread && restoreTop === undefined) {
          historyPositions.set(renderedThread, scroll.scrollTop)
        }
        renderedThread = app.activeId ? JSON.stringify([app.connectionEndpoint, app.activeId]) : undefined
        restoreTop = mobile.matches && renderedThread ? historyPositions.get(renderedThread) : undefined
        timeline.reset()
        timeline.history(app.active)
        renderThreads()
        renderApprovals()
        renderUserInput()
        renderControls()
        renderComposerSettings()
        restoreHistoryPosition()
        break
      case 'threads':
        renderThreads()
        renderControls()
        renderApprovals()
        renderUserInput()
        renderComposerSettings()
        break
      case 'composer':
        renderComposerSettings()
        renderControls()
        break
      case 'requests':
        renderApprovals()
        renderUserInput()
        break
      case 'controls':
        if (app.connection === 'disconnected') cancelStreamingFrame()
        renderControls()
        break
      case 'history':
        renderApprovals()
        renderComposerSettings()
        if (change.threadId === app.activeId) {
          timeline.history(app.active, !older.hidden)
          renderControls()
          restoreHistoryPosition()
        }
        break
      case 'plan': {
        if (change.threadId !== app.activeId) break
        const turn = app.active?.turns.get(change.turnId)
        if (turn) timeline.updatePlan(turn, conversationVisible())
        if (!empty.hidden) renderControls()
        break
      }
      case 'turn':
      case 'item': {
        if (change.type === 'item' && !change.streaming && Array.from(app.approvals.values()).some(
          ({ params }) => params.threadId === change.threadId && params.turnId === change.turnId
            && params.itemId === change.itemId,
        )) renderApprovals()
        if (change.threadId !== app.activeId) break
        const turn = app.active?.turns.get(change.turnId)
        if (change.type === 'item' && change.streaming) {
          let items = streamingItems.get(change.turnId)
          if (!items) streamingItems.set(change.turnId, items = new Set())
          items.add(change.itemId)
          streamingFrame ??= requestAnimationFrame(renderStreamingItems)
          break
        }
        renderStreamingItems()
        if (turn) timeline.update(turn, change.type === 'item' ? change.itemId : undefined, conversationVisible())
        if (change.type === 'turn' || !empty.hidden) renderControls()
        else if (turn?.status === 'inProgress' && (stop.hidden || stop.disabled)) renderControls()
        break
      }
    }
  })

  byId('show-threads').onclick = () => setScreen('threads')
  for (const button of reconnect) button.onclick = () => { void app.connect() }
  function clearEndpointError() {
    endpointError.textContent = ''
    endpoint.removeAttribute('aria-invalid')
  }
  for (const button of settings) {
    button.onclick = () => {
      byId('connection-endpoint').textContent = app.connectionEndpoint
      endpoint.value = app.customEndpoint
      clearEndpointError()
      connectionDialog.showModal()
      if (!mobile.matches) endpoint.focus()
    }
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
  confirmHistory.onclick = () => app.confirmHistoryReview()
  stop.onclick = () => { void app.stop() }
  draft.oninput = () => {
    preserveBottom(resizeComposer)
    app.draft = draft.value
  }
  composer.onsubmit = event => event.preventDefault()
  send.onclick = () => { void app.submit() }
  steer.onclick = () => { void app.steer() }
  create.onclick = () => {
    createError.hidden = true
    dialog.showModal()
    if (!mobile.matches) directory.focus()
  }
  byId('cancel-thread').onclick = () => dialog.close()
  createForm.onsubmit = async event => {
    event.preventDefault()
    createError.hidden = true
    const created = await app.create(directory.value)
    if (!created) {
      createError.textContent = app.error || 'Enter a working directory.'
      createError.hidden = false
    } else {
      directory.value = ''
      dialog.close()
      setScreen('conversation')
    }
  }
  renderControls()
  updateViewport()
}
