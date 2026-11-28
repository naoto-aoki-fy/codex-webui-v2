import type { AppState, ThreadAction } from '../state/app.ts'
import type { ListKind, SearchScope } from '../state/thread-lists.ts'
import { threadHash } from '../state/thread-route.ts'
import { byId, threadTitle } from './elements.ts'
import { copyText, element } from './text-block.ts'

const actions: Record<ThreadAction, string> = {
  rename: 'Rename', archive: 'Archive', restore: 'Restore', pin: 'Pin', unpin: 'Unpin',
  read: 'Mark as read', unread: 'Mark as unread',
}

function button(label: string, click: () => void) {
  const node = element('button')
  node.type = 'button'
  node.textContent = label
  node.onclick = click
  return node
}

export function mountThreadSidebar(app: AppState, select: (id: string) => void) {
  const threads = byId('threads')
  const more = byId<HTMLButtonElement>('more-threads')
  const archived = byId<HTMLButtonElement>('archived-view')
  const search = byId<HTMLInputElement>('thread-search')
  const scope = byId<HTMLSelectElement>('thread-search-scope')
  const feedback = byId('thread-list-feedback')
  const activeActions = byId<HTMLButtonElement>('active-thread-actions')
  const dialog = byId<HTMLDialogElement>('thread-actions-dialog')
  const heading = byId('thread-actions-heading')
  const notice = byId('thread-action-notice')
  const form = byId<HTMLFormElement>('thread-action-form')
  const choices = byId('thread-action-buttons')
  const name = byId<HTMLInputElement>('thread-name')
  const nameLabel = byId('thread-name-label')
  const close = byId<HTMLButtonElement>('close-thread-actions')
  const confirm = byId<HTMLButtonElement>('confirm-thread-action')
  const error = byId('thread-action-error')
  let dialogId: string | undefined
  let trigger: HTMLElement | undefined
  let currentLists = app.threadLists
  let endpoint = app.connectionEndpoint
  let confirmation: ThreadAction | undefined
  let message = ''
  let menuSignature = ''
  let timer: number | undefined

  function scheduleSearch() {
    window.clearTimeout(timer)
    app.setSearch(search.value, scope.value as SearchScope)
    if (!app.search.term) return
    const page = app.threadLists.pages.search
    timer = window.setTimeout(() => {
      if (page === app.threadLists.pages.search) void app.listThreads('search')
    }, 250)
  }

  search.oninput = scheduleSearch
  scope.onchange = scheduleSearch
  archived.onclick = () => app.setArchivedView(!app.archivedView)
  const mainList = () => app.search.term ? 'search' : app.archivedView ? 'archived' : 'ordinary'
  more.onclick = () => { void app.listThreads(mainList()) }
  activeActions.onclick = () => { if (app.activeId) open(app.activeId, activeActions) }

  function open(id: string, source: HTMLElement) {
    dialogId = id
    trigger = source
    confirmation = undefined
    message = ''
    menuSignature = ''
    renderDialog()
    dialog.showModal()
    heading.focus()
  }

  function ask(action: ThreadAction) {
    confirmation = action
    message = ''
    renderDialog()
    if (action === 'rename') {
      name.value = app.threads.get(dialogId!)?.name ?? ''
      name.focus()
      name.select()
    } else close.focus()
  }

  async function run(action: ThreadAction) {
    const id = dialogId
    if (!id) return
    const lists = app.threadLists
    message = ''
    const result = await app.manageThread(id, action, action === 'rename' ? name.value : undefined)
    if (!dialog.open || dialogId !== id || app.threadLists !== lists) return
    message = result ?? ''
    if (!message || !app.threadActions(id).includes(action)) confirmation = undefined
    renderDialog()
    if (!confirmation || message) heading.focus()
  }

  function renderDialog() {
    if (!dialogId) return
    const id = dialogId
    const thread = app.threads.get(id)
    if (!thread) {
      dialog.close()
      return
    }
    const store = app.threadLists
    const pending = app.pendingThreadActions.get(id)
    const isArchived = store.archiveState(id) === true
    const isPinned = store.isPinned(id)
    const section = store.sectionId(id)
    const unsafe = !isArchived && app.archiveUnsafe(id)
    const available = app.threadActions(id)
    heading.textContent = threadTitle(thread)
    const canConfirm = !!confirmation && available.includes(confirmation) && !(confirmation === 'archive' && unsafe)
    notice.textContent = pending ? `${actions[pending]} in progress…`
      : app.blockedThreadActions.has(id) ? 'Reconnect to check the result of the previous change.'
      : confirmation === 'archive' ? unsafe ? 'Wait for active turns and pending requests to finish.'
        : 'Archiving removes this conversation and its spawned threads from the ordinary list. Their history remains available in Archived conversations. Wait for work on these threads to finish before archiving.'
      : confirmation === 'pin' ? 'Pinning replaces this conversation’s current section.'
      : confirmation === 'rename' ? 'Enter a name for this conversation.'
      : !isArchived && unsafe ? 'Archiving is unavailable while the conversation has active work or pending requests.'
      : ''
    choices.hidden = !!confirmation
    name.hidden = nameLabel.hidden = confirmation !== 'rename'
    name.disabled = name.hidden || !canConfirm || !!pending
    close.textContent = confirmation ? 'Cancel' : 'Close'
    confirm.hidden = !confirmation
    confirm.textContent = confirmation === 'rename' ? 'Save name' : confirmation ? actions[confirmation] : ''
    confirm.disabled = !canConfirm || !!pending
    error.textContent = message
    error.hidden = !message

    const signature = JSON.stringify([available, pending, section, isPinned, unsafe])
    if (menuSignature === signature) return
    menuSignature = signature
    const focused = (document.activeElement as HTMLElement | null)?.dataset.action
    const buttons = available.map(action => {
      const node = button(actions[action], () => {
        if (action === 'rename' || action === 'archive' || (action === 'pin' && section && !isPinned)) {
          ask(action)
        } else void run(action)
      })
      node.dataset.action = action
      node.disabled = !!pending || (action === 'archive' && unsafe)
      return node
    })
    const copy = button('Copy thread link', async () => {
      const lists = app.threadLists
      const url = new URL(location.origin)
      url.pathname = location.pathname
      url.hash = threadHash(id)
      const copied = await copyText(url.href)
      if (!dialog.open || dialogId !== id || app.threadLists !== lists) return
      message = copied ? '' : 'Could not copy the link. Open the thread and copy the address from the browser.'
      renderDialog()
      if (copied) notice.textContent = 'Thread link copied.'
    })
    copy.dataset.action = 'copy'
    choices.replaceChildren(...buttons, copy)
    if (focused) [...buttons, copy].find(node => node.dataset.action === focused)?.focus()
  }

  form.onsubmit = event => {
    event.preventDefault()
    if (confirmation && !confirm.disabled) void run(confirmation)
  }

  function cancel() {
    if (!confirmation) {
      dialog.close()
      return
    }
    const previous = confirmation
    confirmation = undefined
    message = ''
    renderDialog()
    const action = Array.from(choices.children).find(node => (node as HTMLElement).dataset.action === previous)
    if (action instanceof HTMLButtonElement && !action.disabled) action.focus()
    else heading.focus()
  }

  close.onclick = cancel
  dialog.oncancel = event => {
    event.preventDefault()
    cancel()
  }
  dialog.onclose = () => {
    const destination = trigger?.isConnected ? trigger
      : [...threads.querySelectorAll<HTMLButtonElement>('[data-action-thread]')]
        .find(node => node.dataset.actionThread === dialogId)
    if (destination) destination.focus({ preventScroll: true })
    else if (!activeActions.hidden) activeActions.focus({ preventScroll: true })
    else byId('threads-heading').focus({ preventScroll: true })
    dialogId = undefined
  }

  function renderRow(id: string) {
    const thread = app.threads.get(id)!
    const title = threadTitle(thread)
    const row = element('div', 'thread-row')
    const openThread = button('', () => select(id))
    openThread.className = 'thread'
    openThread.dataset.threadId = id
    if (id === app.activeId) openThread.setAttribute('aria-current', 'true')
    const label = element('span')
    label.textContent = title
    const path = element('small')
    path.textContent = thread.cwd
    openThread.append(label, path)
    const requests = [...app.requests.values()].filter(request => request.params.threadId === id)
    const flags = thread.status.type === 'active' ? thread.status.activeFlags : []
    const activity = requests.some(request => request.method === 'item/tool/requestUserInput')
      || flags.includes('waitingOnUserInput') ? 'Waiting for input'
      : requests.length || flags.includes('waitingOnApproval') ? 'Waiting for approval'
      : thread.status.type === 'active' || app.isRunning(id) ? 'Running' : ''
    const unread = app.threadLists.readState(id)?.firstUnread
    if (activity || unread) {
      const state = element('small', 'thread-activity')
      state.textContent = [unread ? 'Unread' : '', activity].filter(Boolean).join(' · ')
      openThread.append(state)
    }
    const menu = button('⋯', () => open(id, menu))
    menu.className = 'thread-actions'
    menu.dataset.actionThread = id
    menu.setAttribute('aria-label', 'Thread actions')
    menu.setAttribute('aria-haspopup', 'dialog')
    menu.setAttribute('aria-description', title)
    menu.title = title
    row.append(openThread, menu)
    return row
  }

  function pageStatus(kind: ListKind, count: number) {
    const page = app.threadLists.pages[kind]
    if (page.error) return button(page.loaded ? 'Refresh list' : 'Retry loading threads',
      () => { void app.refreshThreadList(kind) })
    if (!count && page.loaded && !page.loading && page.cursor === null) {
      const status = element('p', 'empty')
      status.textContent = kind === 'archived' ? 'No archived conversations.'
        : kind === 'search' ? 'No matching threads.' : kind === 'ordinary' ? 'No threads.' : 'No pinned threads.'
      return status
    }
  }

  return function renderThreads() {
    if (endpoint !== app.connectionEndpoint) {
      endpoint = app.connectionEndpoint
      search.value = app.search.term
      scope.value = app.search.scope
    }
    if (currentLists !== app.threadLists) {
      currentLists = app.threadLists
      if (dialog.open) dialog.close()
    }
    const store = app.threadLists
    const focus = document.activeElement as HTMLElement
    const scrollTop = threads.scrollTop
    const kind = mainList()
    const page = store.pages[kind]
    const nodes: HTMLElement[] = []
    if (kind === 'ordinary' && app.pinnedAvailable) {
      const pinned = store.ids('pinned', false)
      const pinnedPage = store.pages.pinned
      const title = element('h3')
      title.textContent = 'Pinned'
      nodes.push(title, ...pinned.map(renderRow))
      const status = pageStatus('pinned', pinned.length)
      if (status) nodes.push(status)
      if (pinnedPage.cursor !== null || pinnedPage.loading) {
        const load = button(pinnedPage.loading ? 'Loading pinned threads…' : 'More pinned threads',
          () => { void app.listThreads('pinned') })
        load.disabled = pinnedPage.loading || app.connection !== 'connected'
        nodes.push(load)
      }
      const ordinaryTitle = element('h3')
      ordinaryTitle.textContent = 'Threads'
      nodes.push(ordinaryTitle)
    }
    const ids = store.ids(kind, app.archivedView, app.pinnedAvailable)
    nodes.push(...ids.map(renderRow))
    const status = pageStatus(kind, ids.length)
    if (status) nodes.push(status)
    threads.replaceChildren(...nodes)
    const { threadId, actionThread } = focus.dataset
    if (threadId || actionThread) {
      const buttons = Array.from(threads.querySelectorAll('button'))
      buttons.find(node => threadId ? node.dataset.threadId === threadId : node.dataset.actionThread === actionThread)
        ?.focus({ preventScroll: true })
    }
    threads.scrollTop = scrollTop
    more.hidden = page.cursor === null && !page.loading
    more.disabled = page.loading || app.connection !== 'connected'
    more.textContent = page.loading ? 'Loading threads…'
      : kind === 'search' ? 'More results' : kind === 'archived' ? 'More archived conversations' : 'More threads'
    archived.textContent = app.archivedView ? 'Back to threads' : 'Archived conversations'
    archived.disabled = app.connection !== 'connected'
    const pendingSearch = kind === 'search' && !page.loaded && !page.error && app.connection === 'connected'
    feedback.textContent = page.error || (kind === 'ordinary'
      ? app.pinnedError || store.pages.pinned.error : '') || (pendingSearch ? 'Searching…' : '')
    feedback.hidden = !feedback.textContent
    threads.setAttribute('aria-busy', String(page.loading))
    activeActions.hidden = !app.activeId || !app.threads.has(app.activeId)
    if (dialog.open) renderDialog()
  }
}
