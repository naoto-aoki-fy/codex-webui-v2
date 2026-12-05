import { workspaceBasename } from '../codex/workspace-path.ts'
import { mountThreadInspections } from './thread-inspections.ts'
import { mountCodeReview } from './code-review.ts'
import { renderUsage } from './usage.ts'
import type { AppState, ThreadAction } from '../state/app.ts'
import type { CwdOrder, ListKind, SearchScope, SidebarView, ThreadOrder } from '../state/thread-lists.ts'
import { newThreadHash, threadHash, type NewThreadTarget } from '../state/thread-route.ts'
import { standby } from './standby.ts'
import { byId, decorativeIcon, onPrimaryLink, options, updateChildren } from './elements.ts'
import { copyText, element, setText } from './text-block.ts'
import { mountProjectDialog, projectOptions } from './projects.ts'
import { mountThreadMenu } from './thread-menu.ts'

const folderThreadPageSize = 5

const actions: Record<ThreadAction, string> = {
  rename: 'Rename', archive: 'Archive', restore: 'Restore', pin: 'Pin', unpin: 'Unpin',
  read: 'Mark as read', unread: 'Mark as unread', project: 'Move to Project',
}

const statusIcons = {
  Unread: 'circle-filled',
  Running: 'loader-2',
  'Waiting for input': 'exclamation-circle',
  'Waiting for approval': 'exclamation-circle',
}

function statusIcon(status: keyof typeof statusIcons) {
  const icon = element('img')
  icon.alt = status
  icon.title = status
  const src = `${import.meta.env.BASE_URL}icons/${statusIcons[status]}.svg`
  icon.src = src
  if (status !== 'Running') {
    icon.className = 'thread-status-icon'
    return icon
  }
  const picture = element('picture', 'thread-status-icon')
  const still = element('source')
  // Select the stationary view when the browser does not pass the page preference to the SVG.
  still.media = '(prefers-reduced-motion: reduce)'
  still.srcset = `${src}?motion=reduce#still`
  picture.append(still, icon)
  return picture
}

function button(label: string, click: (event: MouseEvent) => void) {
  const node = element('button')
  node.type = 'button'
  node.textContent = label
  node.onclick = click
  return node
}

function labelIconButton(node: HTMLButtonElement, label: string) {
  node.title = label
  node.setAttribute('aria-label', label)
}

function groupPageButton(label: string, click: (event: MouseEvent) => void) {
  const node = button('', click)
  node.className = 'icon-button group-page-button'
  labelIconButton(node, label)
  node.append(decorativeIcon('chevron'))
  return node
}

function link(href: string, click: (source: HTMLAnchorElement) => void) {
  const node = element('a')
  node.href = href
  onPrimaryLink(node, () => click(node))
  return node
}

const relativeTime = new Intl.RelativeTimeFormat('en', { style: 'narrow', numeric: 'auto' })
const timeUnits = [
  ['year', 31536000, 'y'], ['month', 2592000, 'mo'], ['day', 86400, 'd'], ['hour', 3600, 'h'], ['minute', 60, 'm'],
] as const

function threadTime(timestamp: number) {
  const seconds = Math.round((timestamp * 1000 - Date.now()) / 1000)
  const unit = timeUnits.find(([, size]) => Math.abs(seconds) >= size)
  if (!unit) return { label: 'Now', text: 'Now' }
  const amount = Math.trunc(seconds / unit[1])
  const text = `${Math.abs(amount)}${unit[2]}`
  return { label: relativeTime.format(amount, unit[0]), text: amount > 0 ? `in ${text}` : text }
}

export function mountThreadSidebar(
  app: AppState, select: (id: string) => void, newThread: (target: NewThreadTarget, source: HTMLElement) => void,
  mobile: MediaQueryList, openGoal: (id: string) => void, feedbackChanged: () => void,
) {
  const projectDialog = mountProjectDialog(app)
  const sidebar = document.querySelector<HTMLElement>('.sidebar-scroll')!
  const threads = byId('threads')
  const more = byId<HTMLButtonElement>('more-threads')
  const refreshList = byId<HTMLButtonElement>('refresh-thread-list')
  const moreIcon = decorativeIcon('chevrons-down')
  const archived = byId<HTMLButtonElement>('archived-view')
  const regularControls = byId('regular-thread-controls')
  const views = regularControls.querySelectorAll<HTMLInputElement>('input[name="sidebar-view"]')
  const projectOrderField = byId('project-order-field')
  const projectOrder = byId<HTMLSelectElement>('project-sort')
  const listOptions = byId<HTMLDetailsElement>('history-options')
  const searchToggle = byId<HTMLButtonElement>('toggle-thread-search')
  if (app.demo) searchToggle.hidden = refreshList.hidden = true
  const searchPanel = byId('history-search')
  const threadOrderField = byId('thread-order-field')
  const threadOrder = byId<HTMLSelectElement>('thread-order')
  const cwdOrderField = byId('cwd-order-field')
  const cwdOrder = byId<HTMLSelectElement>('cwd-order')
  const search = byId<HTMLInputElement>('thread-search')
  const scope = byId<HTMLSelectElement>('thread-search-scope')
  const directoryStatus = byId('directory-search-status')
  const directoryResults = byId('directory-search-results')
  const searchProject = byId<HTMLSelectElement>('thread-search-project')
  const providerFilter = byId<HTMLSelectElement>('provider-filter')
  providerFilter.onchange = () => app.setProviderFilter(providerFilter.value)
  const moveProject = byId<HTMLSelectElement>('move-project')
  const moveLabel = byId('move-project-label')
  let projectMessage = ''
  let searchProjectSignature = ''
  let moveProjectSignature = ''
  const feedback = byId('thread-list-feedback')
  const activeActions = byId<HTMLButtonElement>('active-thread-actions')
  const dialog = byId<HTMLDialogElement>('thread-actions-dialog')
  const heading = byId('thread-actions-heading')
  const notice = byId('thread-action-notice')
  const form = byId<HTMLFormElement>('thread-action-form')
  const goalTrigger = byId<HTMLButtonElement>('open-thread-goal')
  const renderInspections = mountThreadInspections(app, dialog)
  const review = mountCodeReview(app, () => { if (dialog.open) dialog.close() })
  const compact = byId<HTMLButtonElement>('compact-thread')
  const choices = byId('thread-action-buttons')
  const name = byId<HTMLInputElement>('thread-name')
  const nameLabel = byId('thread-name-label')
  const close = byId<HTMLButtonElement>('close-thread-actions')
  const copy = byId<HTMLButtonElement>('copy-thread-link')
  const confirm = byId<HTMLButtonElement>('confirm-thread-action')
  const error = byId('thread-action-error')
  let dialogId: string | undefined
  let trigger: HTMLElement | undefined
  let currentLists = app.threadLists
  let endpoint = app.connectionEndpoint
  const directoryOwner = () => ({ endpoint: app.connectionEndpoint, provider: app.providerFilter, store: app.threadLists })
  let directoryContext = directoryOwner()
  let directoryScope = false
  let directoryLoadQueued = false
  let directoryButtons = new Map<string, HTMLButtonElement>()
  let directoryJump: string | undefined
  const folderThreadLimits = new Map<string, number>()
  let confirmation: ThreadAction | undefined
  let message = ''
  let directAction: { store: AppState['threadLists']; endpoint: string; message: string } | undefined
  let menuSignature = ''
  let timer: number | undefined

  function directoryQuery() {
    return directoryScope && !searchPanel.hidden ? search.value.trim().toLowerCase() : ''
  }

  function scrollToDirectory(title: HTMLElement) {
    sidebar.scrollTop += title.getBoundingClientRect().top - sidebar.getBoundingClientRect().top
  }

  function selectDirectory(cwd: string, context: typeof directoryContext) {
    if (context !== directoryContext || context.endpoint !== app.connectionEndpoint || context.provider !== app.providerFilter
      || context.store !== app.threadLists || !directoryQuery() || !directoryButtons.has(cwd) || app.connection !== 'connected') return
    showSearch(false)
    app.setArchivedView(false)
    app.setSidebarView('cwd')
    const title = cwdGroups.get(cwd)?.querySelector('h3')
    if (!title) return
    title.focus({ preventScroll: true })
    scrollToDirectory(title)
    const page = app.directoryView?.pages.get(cwd)
    if (page && !page.loaded) {
      directoryJump = cwd
      if (!page.loading) void app.listDirectoryThreads(cwd)
    }
  }

  function renderDirectorySearch() {
    const query = directoryQuery()
    const context = directoryContext
    const results = new Map<string, HTMLButtonElement>()
    let status = ''
    if (query) {
      const { groups, pending, error } = app.directorySearchState
      for (const { cwd } of groups) {
        const name = workspaceBasename(cwd, app.platformFamily)
        if (!cwd || !name.toLowerCase().includes(query)) continue
        let candidate = directoryButtons.get(cwd)
        if (!candidate) {
          candidate = button('', () => selectDirectory(cwd, context))
          const label = element('strong')
          label.textContent = name
          const path = element('span', 'directory-search-path')
          path.textContent = cwd
          candidate.append(label, ' ', path)
        }
        candidate.disabled = app.connection !== 'connected'
        results.set(cwd, candidate)
      }
      if (app.connection === 'disconnected') status = 'Connect to search directories.'
      else if (pending || app.connection === 'connecting') status = 'Loading directories…'
      else status = error || (results.size ? '' : 'No matching directories.')
      if (pending && app.connection === 'connected' && !directoryLoadQueued) {
        directoryLoadQueued = true
        queueMicrotask(() => {
          directoryLoadQueued = false
          if (directoryQuery() && !standby.active) void app.loadDirectorySearchPage()
        })
      }
    }
    directoryButtons = results
    const focus = document.activeElement
    updateChildren(directoryResults, [...results.values()])
    if (focus instanceof HTMLButtonElement && !focus.disabled && directoryResults.contains(focus)
      && document.activeElement !== focus) focus.focus({ preventScroll: true })
    directoryResults.hidden = !results.size
    setText(directoryStatus, status)
    directoryStatus.hidden = !status
  }

  function updateSearchScope() {
    const next = scope.value === 'directories'
    if (directoryScope !== next) search.value = ''
    directoryScope = next
    search.placeholder = next ? 'Search directories' : 'Search threads'
    search.setAttribute('aria-label', search.placeholder)
  }

  function scheduleSearch() {
    window.clearTimeout(timer)
    if (directoryScope) {
      if (app.search.term) app.setSearch('', app.search.scope)
      searchProject.hidden = true
      renderDirectorySearch()
      return
    }
    app.setSearch(search.value, scope.value as SearchScope, searchProject.value || undefined)
    if (!app.search.term) return
    const page = app.threadLists.pages.search
    timer = window.setTimeout(() => {
      if (page === app.threadLists.pages.search) void app.listThreads('search')
    }, 250)
  }

  function showSearch(open: boolean) {
    searchPanel.hidden = !open
    searchToggle.setAttribute('aria-expanded', String(open))
    if (!open && directoryScope) search.value = ''
    renderDirectorySearch()
    if (open) search.focus()
    else searchToggle.focus()
  }

  searchToggle.onclick = () => showSearch(searchPanel.hidden)
  searchPanel.onkeydown = event => {
    if (event.key !== 'Escape') return
    event.preventDefault()
    event.stopPropagation()
    showSearch(false)
  }
  listOptions.onkeydown = event => {
    if (event.key !== 'Escape' || !listOptions.open) return
    event.stopPropagation()
    listOptions.open = false
    listOptions.querySelector('summary')?.focus()
  }
  search.oninput = scheduleSearch
  search.onkeydown = event => {
    if (event.key !== 'ArrowDown' || event.isComposing || !directoryQuery()) return
    const first = [...directoryButtons.values()].find(candidate => !candidate.disabled)
    if (!first) return
    event.preventDefault()
    first.focus()
  }
  scope.onchange = () => {
    updateSearchScope()
    scheduleSearch()
  }
  searchProject.onchange = scheduleSearch
  projectOrder.onchange = () => {
    projectMessage = ''
    void app.setProjectSort(projectOrder.value === 'position' ? 'position' : 'recencyAt')
  }
  archived.onclick = () => app.setArchivedView(!app.archivedView)
  for (const view of views) {
    view.onchange = () => { if (view.checked) app.setSidebarView(view.value as SidebarView) }
  }
  threadOrder.onchange = () => { void app.setThreadOrder(threadOrder.value as ThreadOrder) }
  cwdOrder.onchange = () => app.setCwdOrder(cwdOrder.value as CwdOrder)
  const mainList = () => app.search.term ? 'search' : app.archivedView ? 'archived' : 'ordinary'
  more.onclick = () => { void app.listThreads(mainList()) }
  refreshList.onclick = () => { void app.refreshSidebar() }
  const menu = mountThreadMenu(app, mobile, select, (id, source, action) => {
    const section = app.threadLists.sectionId(id)
    if (!action || action === 'rename' || action === 'archive'
      || (action === 'pin' && section && !app.threadLists.isPinned(id))) {
      open(id, source)
      if (action) ask(action)
    } else {
      void runDirectAction(id, action)
    }
  })
  function directActionFeedback() {
    if (directAction && (directAction.store !== app.threadLists || directAction.endpoint !== app.connectionEndpoint
      || app.connection === 'connecting')) directAction = undefined
    return directAction?.message ?? ''
  }

  async function runDirectAction(id: string, action: ThreadAction) {
    const title = app.threadLists.displayThread(id)?.title ?? id
    const context = directAction = { store: app.threadLists, endpoint: app.connectionEndpoint, message: '' }
    feedbackChanged()
    const result = await app.manageThread(id, action)
    if (directAction !== context || context.store !== app.threadLists || context.endpoint !== app.connectionEndpoint
      || app.connection === 'connecting') return
    context.message = result ? `${actions[action]} for ${title}: ${result}` : ''
    feedbackChanged()
  }

  activeActions.onclick = () => { if (app.activeId) menu.open(app.activeId, activeActions) }

  review.trigger.onclick = () => { if (dialogId) review.open(dialogId) }
  goalTrigger.onclick = () => { if (dialogId) openGoal(dialogId) }
  compact.onclick = () => { if (dialogId) void app.compact(dialogId) }

  function open(id: string, source: HTMLElement) {
    dialogId = id
    byId<HTMLDetailsElement>('thread-usage').open = false
    trigger = source
    confirmation = undefined
    message = ''
    menuSignature = ''
    renderDialog()
    dialog.showModal()
    renderInspections(!confirmation && id === app.activeId)
    heading.focus()
  }

  function ask(action: ThreadAction) {
    confirmation = action
    message = ''
    if (action === 'project') {
      const projectId = app.threadLists.projectId(dialogId!) ?? ''
      moveProjectSignature = updateOptions(moveProject, 'Unassigned', projectId, moveProjectSignature)
    }
    renderDialog()
    if (action === 'rename') {
      name.value = app.threadLists.displayThread(dialogId!)?.name ?? ''
      name.focus()
      name.select()
    } else if (action === 'project') moveProject.focus()
    else close.focus()
  }

  async function run(action: ThreadAction) {
    const id = dialogId
    if (!id) return
    const lists = app.threadLists
    message = ''
    const value = action === 'rename' ? name.value : action === 'project' ? moveProject.value : undefined
    const result = await app.manageThread(id, action, value)
    if (!dialog.open || dialogId !== id || app.threadLists !== lists) return
    message = result ?? ''
    if (!message || !app.threadActions(id).includes(action)) confirmation = undefined
    renderDialog()
    if (!confirmation || message) heading.focus()
  }

  function renderDialog() {
    if (!dialogId) return
    const id = dialogId
    const thread = app.threadLists.displayThread(id)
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
    heading.textContent = thread.title
    const canConfirm = !!confirmation && available.includes(confirmation) && !(confirmation === 'archive' && unsafe)
    notice.textContent = pending ? `${actions[pending]} in progress…`
      : app.blockedThreadActions.has(id) ? 'Reconnect to check the result of the previous change.'
      : confirmation === 'archive' ? unsafe ? 'Wait for active turns and pending requests to finish.'
        : 'Archiving removes this conversation and its spawned threads from the ordinary list. Their history remains available in Archived conversations. Wait for work on these threads to finish before archiving.'
      : confirmation === 'pin' ? 'Pinning replaces this conversation’s current section.'
      : confirmation === 'rename' ? 'Enter a name for this conversation.'
      : confirmation === 'project' ? 'Choose a project or remove the assignment. The working directory stays the same.'
      : !isArchived && unsafe ? 'Archiving is unavailable while the conversation has active work or pending requests.'
      : ''
    const configuration = app.threadRunConfiguration(id)
    byId('thread-run-configuration').hidden = !!confirmation
    const unavailable = configuration ? 'Not reported' : 'Not retrieved'
    const approvalPolicy = configuration?.approvalPolicy
    setText(byId('thread-sandbox'), configuration?.sandbox?.type ?? unavailable)
    setText(byId('thread-approval-policy'), approvalPolicy && typeof approvalPolicy === 'object' ? 'granular' : approvalPolicy ?? unavailable)
    setText(byId('thread-permission-profile'), configuration?.profile === null ? 'None reported' : configuration?.profile ?? unavailable)
    review.trigger.hidden = !!confirmation || id !== app.activeId
    const reviewStatus = id === app.activeId ? app.active?.reviewStatus : undefined
    review.trigger.disabled = !app.canReview(id) && reviewStatus !== 'unsupported' && reviewStatus !== 'unconfirmed'
    renderInspections(!confirmation && id === app.activeId)
    goalTrigger.hidden = !!confirmation || id !== app.activeId
    goalTrigger.disabled = app.connection !== 'connected'
    renderUsage(app, id, !!confirmation, compact)
    choices.hidden = !!confirmation
    name.hidden = nameLabel.hidden = confirmation !== 'rename'
    name.disabled = name.hidden || !canConfirm || !!pending
    moveProject.hidden = moveLabel.hidden = confirmation !== 'project'
    moveProject.disabled = moveProject.hidden || !canConfirm || !!pending
    if (!moveProject.hidden) {
      moveProjectSignature = updateOptions(moveProject, 'Unassigned', moveProject.value, moveProjectSignature)
    }
    close.textContent = confirmation ? 'Cancel' : 'Close'
    copy.hidden = !!confirmation
    confirm.hidden = !confirmation
    confirm.textContent = confirmation === 'rename' ? 'Save name' : confirmation ? actions[confirmation] : ''
    confirm.disabled = !canConfirm || !!pending
      || (confirmation === 'project' && !!moveProject.value && !app.projects.records.has(moveProject.value))
    moveProject.onchange = renderDialog
    error.textContent = message
    error.hidden = !message

    const signature = JSON.stringify([available, pending, section, isPinned, unsafe])
    if (menuSignature === signature) return
    menuSignature = signature
    const focused = (document.activeElement as HTMLElement | null)?.dataset.action
    const buttons = available.map(action => {
      const node = button(actions[action], () => {
        if (action === 'rename' || action === 'archive' || action === 'project' || (action === 'pin' && section && !isPinned)) {
          ask(action)
        } else void run(action)
      })
      node.dataset.action = action
      node.disabled = !!pending || (action === 'archive' && unsafe)
      return node
    })
    choices.replaceChildren(...buttons)
    if (focused) buttons.find(node => node.dataset.action === focused)?.focus()
  }

  copy.onclick = async () => {
    const id = dialogId
    if (!id) return
    const lists = app.threadLists
    const url = new URL(location.origin)
    url.pathname = location.pathname
    url.hash = threadHash(id)
    const copied = await copyText(url.href, dialog)
    if (!dialog.open || dialogId !== id || app.threadLists !== lists) return
    message = copied ? '' : 'Could not copy the link. Open the thread and copy the address from the browser.'
    renderDialog()
    if (copied) notice.textContent = 'Thread link copied.'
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

  let rows = new Map<string, ReturnType<typeof createRow>>()
  let projectGroups = new Map<string, HTMLElement>()
  let cwdGroups = new Map<string, HTMLElement>()

  function createRow(id: string) {
    const row = element('div', 'thread-row')
    const openThread = link(threadHash(id), () => select(id))
    openThread.className = 'thread'
    openThread.dataset.threadId = id
    const heading = element('span', 'thread-heading')
    const label = element('span', 'thread-title')
    heading.append(label)
    openThread.append(heading)
    const details = element('span', 'thread-details')
    const path = element('small')
    const provider = element('small', 'thread-provider')
    const project = element('small')
    const menuButton = button('', () => menu.open(id, menuButton))
    const menuIcon = element('span', 'ui-icon icon-dots')
    menuIcon.setAttribute('aria-hidden', 'true')
    menuButton.append(menuIcon)
    menuButton.className = 'thread-actions'
    menuButton.dataset.actionThread = id
    menuButton.setAttribute('aria-label', 'Thread actions')
    menuButton.setAttribute('aria-haspopup', 'menu')
    menuButton.setAttribute('aria-expanded', 'false')
    menuButton.title = 'Thread actions'
    const time = element('time', 'thread-time')
    row.append(openThread, time)
    if (!app.demo) row.append(menuButton)
    let unreadIcon: ReturnType<typeof statusIcon> | undefined
    let executionIcon: ReturnType<typeof statusIcon> | undefined
    let previousActivity = ''

    function update({ showProject = true, showCwdAndProvider = true } = {}) {
      const thread = app.threadLists.displayThread(id)!
      const { title } = thread
      if (id === app.activeId) {
        row.dataset.active = 'true'
        openThread.setAttribute('aria-current', 'true')
      } else {
        delete row.dataset.active
        openThread.removeAttribute('aria-current')
      }
      setText(label, title)
      openThread.title = title
      menuButton.setAttribute('aria-description', title)
      const detailItems: HTMLElement[] = []
      if (showCwdAndProvider) {
        setText(path, thread.cwd)
        path.title = thread.cwd
        detailItems.push(path)
        if (thread.modelProvider) {
          const providerLabel = app.providerLabel(thread.modelProvider)
          setText(provider, providerLabel)
          provider.title = providerLabel
          detailItems.push(provider)
        }
      }
      if (showProject && thread.projectId) {
        setText(project, app.projects.records.get(thread.projectId)?.name ?? 'Project unavailable')
        detailItems.push(project)
      }
      updateChildren(details, detailItems)
      if (!detailItems.length) details.remove()
      else if (!details.parentNode) openThread.append(details)

      const requests = [...app.requests.values()].filter(request => request.params.threadId === id)
      const flags = thread.status.type === 'active' ? thread.status.activeFlags : []
      const activity = requests.some(request => request.method === 'item/tool/requestUserInput')
        || flags.includes('waitingOnUserInput') ? 'Waiting for input'
        : requests.length || flags.includes('waitingOnApproval') ? 'Waiting for approval'
        : thread.status.type === 'active' || app.isRunning(id) ? 'Running' : ''
      if (activity !== previousActivity) {
        executionIcon?.remove()
        executionIcon = activity ? statusIcon(activity) : undefined
        if (executionIcon) heading.insertBefore(executionIcon, label)
        previousActivity = activity
      }
      const unread = app.threadLists.readState(id)?.firstUnread
      if (unread && !unreadIcon) {
        unreadIcon = statusIcon('Unread')
        heading.prepend(unreadIcon)
      } else if (!unread && unreadIcon) {
        unreadIcon.remove()
        unreadIcon = undefined
      }

      const timestamp = thread.updatedAt ?? thread.createdAt
      const date = new Date(typeof timestamp === 'number' ? timestamp * 1000 : NaN)
      if (typeof timestamp === 'number' && Number.isFinite(date.getTime())) {
        time.dateTime = date.toISOString()
        time.title = date.toLocaleString()
        const relative = threadTime(timestamp)
        setText(time, relative.text)
        time.setAttribute('aria-label', relative.label)
      } else {
        time.removeAttribute('datetime')
        time.removeAttribute('title')
        time.removeAttribute('aria-label')
        setText(time, '')
      }
    }

    return { row, update }
  }

  function pageStatus(kind: ListKind, count: number) {
    const page = app.threadLists.pages[kind]
    if (page.error) return !page.loaded && !page.stale ? button('Retry loading threads',
      () => { void app.refreshThreadList(kind) }) : undefined
    if (kind !== 'pinned' && !count && page.loaded && !page.loading && page.cursor === null) {
      const status = element('p', 'empty')
      status.textContent = kind === 'archived' ? 'No archived conversations.'
        : kind === 'search' ? 'No matching threads.' : 'No threads.'
      return status
    }
  }

  function updateOptions(select: HTMLSelectElement, blank: string, value: string, previous: string) {
    const options = projectOptions(app, blank, value)
    const signature = JSON.stringify(options.map(option => [option.value, option.text]))
    if (signature !== previous) select.replaceChildren(...options)
    select.value = value
    return signature
  }

  function renderProjects(ids: string[], renderRow: (id: string, options?: { showProject?: boolean }) => HTMLElement,
    visibleGroups: Map<string, HTMLElement>) {
    const nodes: HTMLElement[] = []
    const { projects } = app
    const grouped = new Map<string, string[]>()
    for (const id of ids) {
      const projectId = app.threadLists.projectId(id)
      if (!projectId || !projects.records.has(projectId)) continue
      const group = grouped.get(projectId) ?? []
      group.push(id)
      grouped.set(projectId, group)
    }
    if (app.connection === 'connecting' && !projects.records.size) return nodes
    const status = element('p', 'project-status')
    status.setAttribute('role', 'status')
    status.textContent = projectMessage || (app.connection !== 'connected' ? ''
      : projects.status === 'loading' ? 'Loading projects…'
      : projects.error ? projects.error
      : projects.records.size ? '' : 'No projects.')
    if (status.textContent) nodes.push(status)
    if (app.connection === 'connected' && (projects.status === 'error' || projects.status === 'unsupported')) {
      nodes.push(groupPageButton('Retry loading projects', () => { void app.loadProjects() }))
    }
    const ordered = [...projects.records.values()]
    const canManage = app.connection === 'connected' && projects.status === 'ready' && !projects.pending && !projects.stale
    ordered.forEach((project, index) => {
      const group = projectGroups.get(project.id) ?? element('section', 'project-group')
      visibleGroups.set(project.id, group)
      group.dataset.projectId = project.id
      if (app.activeId && app.threadLists.displayThread(app.activeId)?.projectId === project.id) {
        group.dataset.active = 'true'
      } else delete group.dataset.active
      group.setAttribute('aria-label', project.name)
      const collapsed = app.projectCollapsed(project.id)
      const controlKey = (key: string) => JSON.stringify([project.id, key])
      const operation = (label: string, key: string, icon: string, click: () => void) => {
        const node = button('', click)
        node.dataset.projectControl = controlKey(key)
        labelIconButton(node, label)
        node.append(decorativeIcon(icon))
        return node
      }
      const header = element('div', 'project-header')
      const projectTitle = element('h4')
      const target = { project: project.id }
      const nameLink = link(newThreadHash(target), source => newThread(target, source))
      nameLink.className = 'project-name'
      nameLink.textContent = nameLink.title = project.name
      nameLink.dataset.projectControl = controlKey('name')
      projectTitle.append(nameLink)
      const toggle = operation(`Toggle ${project.name}`, 'toggle', 'disclosure', () => app.toggleProject(project.id))
      toggle.className = 'project-toggle'
      toggle.setAttribute('aria-expanded', String(!collapsed))
      toggle.title = `${collapsed ? 'Expand' : 'Collapse'} ${project.name}`
      header.append(toggle, projectTitle)
      const children: HTMLElement[] = [header]
      if (!collapsed) {
        const actions = element('div', 'project-actions')
        const create = operation(`New thread in ${project.name}`, 'new', 'plus', () => newThread(target, create))
        create.disabled = !canManage || app.creating || app.threadStartUnconfirmed
        const edit = operation(`Edit project ${project.name}`, 'edit', 'pencil', () => projectDialog.open('edit', edit, project))
        edit.disabled = !canManage
        const remove = operation(`Delete project ${project.name}`, 'delete', 'trash', () => projectDialog.open('delete', remove, project))
        remove.disabled = !canManage
        actions.append(create, edit)
        if (projects.sortKey === 'position') {
          const move = async (direction: -1 | 1) => {
            projectMessage = ''
            const error = await app.manageProject({ type: 'move', projectId: project.id, direction })
            if (projects !== app.projects) return
            projectMessage = error ?? ''
            renderThreads()
            if (document.activeElement?.id === 'project-sort') return
            const focusTarget = [...threads.querySelectorAll('button')]
              .find(node => node.dataset.projectControl === toggle.dataset.projectControl)
            focusTarget?.focus({ preventScroll: true })
          }
          const up = operation(`Move ${project.name} up`, 'up', 'arrow-up', () => { void move(-1) })
          up.disabled = !canManage || index === 0
          const down = operation(`Move ${project.name} down`, 'down', 'arrow-down', () => { void move(1) })
          down.disabled = !canManage || index === ordered.length - 1
          actions.append(up, down)
        }
        actions.append(remove)
        header.append(actions)
        const page = projects.pages.get(project.id)
        const visible = grouped.get(project.id) ?? []
        const members = page?.sqlite ? app.threadLists.sortOrdinary(visible, 'created-desc', false) : visible
        const load = groupPageButton(page?.loading ? 'Loading project threads…' : page?.stale ? 'Refresh project threads' : page?.error ? 'Retry project threads'
          : page?.loaded ? 'More project threads' : 'Load project threads',
        () => { void app.listProjectThreads(project.id, !!page?.error) })
        load.dataset.projectControl = controlKey('load')
        load.disabled = app.connection !== 'connected' || !!page?.loading
        const listStatus = element('p', 'empty')
        listStatus.textContent = page?.error ?? ''
        if (!listStatus.textContent && !members.length && page?.loaded && page.cursor === null) {
          listStatus.textContent = 'No conversations in this project.'
        }
        children.push(...members.map(id => renderRow(id, { showProject: false })))
        if (listStatus.textContent) children.push(listStatus)
        if (!page?.loaded || page.cursor !== null || page.error || page.loading || page.stale) children.push(load)
      }
      updateChildren(group, children)
      nodes.push(group)
    })
    return nodes
  }

  function renderThreads() {
    if (standby.active) return
    const scrollTop = sidebar.scrollTop
    const sidebarBounds = sidebar.getBoundingClientRect()
    const anchors = scrollTop > 0 && currentLists === app.threadLists
      ? [...rows.values()].flatMap(({ row }) => {
        const box = row.getBoundingClientRect()
        return box.bottom > sidebarBounds.top && box.top < sidebarBounds.bottom ? [{ row, top: box.top }] : []
      }) : []
    if (directoryContext.endpoint !== app.connectionEndpoint || directoryContext.provider !== app.providerFilter
      || directoryContext.store !== app.threadLists) {
      directoryContext = directoryOwner()
      directoryButtons.clear()
      directoryJump = undefined
      if (directoryScope) search.value = ''
    }
    if (endpoint !== app.connectionEndpoint) {
      endpoint = app.connectionEndpoint
      folderThreadLimits.clear()
      rows.clear()
      projectGroups.clear()
      cwdGroups.clear()
      search.value = app.search.term
      scope.value = app.search.scope
      updateSearchScope()
    }
    if (currentLists !== app.threadLists) {
      currentLists = app.threadLists
      projectMessage = ''
      menu.close()
      if (dialog.open) dialog.close()
    }
    if (app.connection === 'connecting') {
      menu.close()
      if (dialog.open) dialog.close()
    }
    projectDialog.refresh()
    searchProjectSignature = updateOptions(searchProject, 'All projects', app.search.projectId ?? '', searchProjectSignature)
    searchProject.hidden = scope.value !== 'titles' || !app.projects.records.size
    renderDirectorySearch()
    const store = app.threadLists
    const focus = document.activeElement as HTMLElement
    const kind = mainList()
    const messageSearch = kind === 'search' && app.search.scope === 'messages'
    const configured = app.providers.list?.data.map(provider => provider.id) ?? []
    const recorded = Array.from(store.providerIds())
    const available = new Set([...configured, ...recorded, app.providers.list?.defaultProviderId, app.providerFilter])
    options(providerFilter, [{ value: '', label: 'All providers' },
      ...[...available].flatMap(id => id ? [{ value: id, label: app.providerLabel(id) }] : [])],
    app.providerFilter)
    providerFilter.hidden = providerFilter.options.length === 1
    providerFilter.disabled = messageSearch || app.connection !== 'connected'
    const filterHelp = byId('provider-filter-help')
    filterHelp.hidden = !messageSearch || !app.providerFilter
    filterHelp.textContent = filterHelp.hidden ? '' : 'Message search includes all providers.'
    const view = app.sidebarView
    regularControls.hidden = kind !== 'ordinary'
    listOptions.hidden = !!app.demo || (kind !== 'ordinary' && byId('new-project').hidden)
    for (const input of views) input.checked = input.value === view
    projectOrderField.hidden = view !== 'projects'
    projectOrder.value = app.projects.sortKey
    threadOrderField.hidden = view === 'projects'
    threadOrder.value = app.threadOrder
    cwdOrderField.hidden = view !== 'cwd'
    cwdOrder.value = app.cwdOrder
    const page = store.pages[kind]
    const directories = app.directoryView
    const nodes: HTMLElement[] = []
    const visibleRows = new Map<string, ReturnType<typeof createRow>>()
    const visibleProjects = new Map<string, HTMLElement>()
    const visibleCwds = new Map<string, HTMLElement>()
    function renderRow(id: string, options?: Parameters<ReturnType<typeof createRow>['update']>[0]) {
      const view = rows.get(id) ?? createRow(id)
      visibleRows.set(id, view)
      view.update(options)
      return view.row
    }
    if (kind === 'ordinary' && app.pinnedError) {
      nodes.push(button('Retry loading Pinned', () => { void app.retryPinned() }))
    }
    if (kind === 'ordinary' && app.pinnedAvailable) {
      const pinned = store.ids('pinned', false).filter(id => app.matchesProvider(id))
      const pinnedPage = store.pages.pinned
      if (pinned.length) {
        const title = element('h3')
        title.textContent = 'Pinned'
        nodes.push(title, ...pinned.map(id => renderRow(id)))
      }
      if (pinnedPage.error && !pinnedPage.stale) {
        nodes.push(button('Retry loading pinned threads', () => { void app.refreshThreadList('pinned', true) }))
      }
      if (pinnedPage.cursor !== null || pinnedPage.loading || pinnedPage.stale) {
        const load = button(pinnedPage.loading ? 'Loading pinned threads…' : pinnedPage.stale ? 'Refresh pinned threads' : 'More pinned threads',
          () => { void app.listThreads('pinned') })
        load.disabled = pinnedPage.loading || app.connection !== 'connected'
        nodes.push(load)
      }
    }
    const ids = directories ? [] : kind === 'ordinary'
      ? app.ordinaryThreadIds()
      : store.ids(kind, app.archivedView, app.pinnedAvailable).filter(id => messageSearch || app.matchesProvider(id))
    if (kind === 'ordinary' && view === 'projects') {
      nodes.push(...renderProjects(ids, renderRow, visibleProjects))
      const unassigned = []
      const unknown = []
      for (const id of ids) {
        const projectId = app.threadLists.projectId(id)
        if (!projectId) unassigned.push(id)
        else if (!app.projects.records.has(projectId)) unknown.push(id)
      }
      if (app.projects.records.size && unassigned.length) {
        const title = element('h3')
        title.textContent = 'Unassigned'
        nodes.push(title)
      }
      nodes.push(...unassigned.map(id => renderRow(id)))
      if (unknown.length) {
        const title = element('h3')
        title.textContent = 'Other conversations'
        nodes.push(title, ...unknown.map(id => renderRow(id)))
      }
    } else if (kind === 'ordinary') {
      if (view === 'cwd') {
        const activeCwd = app.activeId ? store.displayThread(app.activeId)?.cwd : undefined
        for (const { cwd, ids, page: directoryPage } of app.directoryGroups) {
          const group = cwdGroups.get(cwd) ?? element('section', 'cwd-group')
          visibleCwds.set(cwd, group)
          if (cwd && cwd === activeCwd) group.dataset.active = 'true'
          else delete group.dataset.active
          const title = group.querySelector('h3') ?? element('h3')
          title.tabIndex = -1
          title.dataset.cwdHeading = cwd
          if (cwd) {
            const target = { cwd }
            const folder = link(newThreadHash(target), source => newThread(target, source))
            folder.title = cwd
            const name = element('span', 'cwd-name')
            name.textContent = workspaceBasename(cwd, app.platformFamily)
            const path = element('span', 'cwd-path')
            path.textContent = cwd
            folder.append(name, ' ', path)
            title.replaceChildren(folder)
          } else title.textContent = 'Working directory unavailable'
          group.setAttribute('aria-label', cwd || title.textContent)
          const limit = directoryPage ? ids.length : folderThreadLimits.get(cwd) ?? folderThreadPageSize
          const children: HTMLElement[] = [title, ...ids.slice(0, limit).map(id => renderRow(id, { showCwdAndProvider: false }))]
          if (directoryPage) {
            if (directoryPage.error) {
              const error = element('p', 'empty')
              error.textContent = directoryPage.error
              children.push(error)
            }
            if (!directoryPage.loaded || directoryPage.loading || directoryPage.error || directoryPage.stale || directoryPage.cursor !== null) {
              const label = directoryPage.loading ? 'Loading threads…' : directoryPage.error ? 'Retry loading threads'
                : directoryPage.stale ? 'Refresh threads' : directoryPage.loaded ? 'Show more threads' : 'Load threads'
              const activate = async (event: MouseEvent) => {
                if (directoryPage.loading || app.connection !== 'connected') return
                const keyboard = event.detail === 0
                const previous = new Set(ids)
                await app.listDirectoryThreads(cwd)
                if (!keyboard || app.directoryView !== directories || directories?.pages.get(cwd) !== directoryPage) return
                const focused = document.activeElement as HTMLElement
                if (focused !== document.body && focused.dataset.expandCwd !== cwd) return
                const first = [...group.querySelectorAll<HTMLElement>('[data-thread-id]')]
                  .find(node => !previous.has(node.dataset.threadId!))
                if (first) first.focus()
                else if (!directoryPage.loading && !directoryPage.error && directoryPage.cursor === null) {
                  group.querySelector<HTMLElement>('h3 a')?.focus()
                }
              }
              const expand = groupPageButton(label, activate)
              expand.dataset.expandCwd = cwd
              expand.setAttribute('aria-disabled', String(directoryPage.loading || app.connection !== 'connected'))
              children.push(expand)
            }
          } else if (ids.length > limit) {
            const expand = groupPageButton('Show more threads', event => {
              folderThreadLimits.set(cwd, limit + folderThreadPageSize)
              renderThreads()
              if (event.detail === 0) {
                threads.querySelector<HTMLElement>(`[data-thread-id="${CSS.escape(ids[limit])}"]`)?.focus()
              }
            })
            expand.dataset.expandCwd = cwd
            children.push(expand)
          }
          updateChildren(group, children)
          nodes.push(group)
        }
      } else nodes.push(...store.sortOrdinary(ids, app.threadOrder, false, page.sqlite).map(id => renderRow(id)))
    } else nodes.push(...ids.map(id => renderRow(id)))
    if (directories?.error) nodes.push(button('Retry loading directories', () => { void app.retryDirectoryPaths() }))
    let status = directories ? undefined : pageStatus(kind, ids.length)
    if (directories?.status === 'ready' && !directories.pages.size && !directories.error) {
      status = element('p', 'empty')
      status.textContent = 'No directories.'
    }
    if (status) nodes.push(status)
    updateChildren(threads, nodes)
    rows = visibleRows
    projectGroups = visibleProjects
    cwdGroups = visibleCwds
    const { threadId, actionThread, projectControl, expandCwd, cwdHeading } = focus.dataset
    const folderLink = focus.matches('.cwd-group h3 a') ? focus.getAttribute('href') : null
    if (cwdHeading !== undefined) cwdGroups.get(cwdHeading)?.querySelector('h3')?.focus({ preventScroll: true })
    else if (threadId || actionThread || projectControl || expandCwd !== undefined || folderLink) {
      const controls = [...threads.querySelectorAll<HTMLElement>('a, button')]
      controls.find(node => threadId ? node.dataset.threadId === threadId
        : actionThread ? node.dataset.actionThread === actionThread
          : projectControl ? node.dataset.projectControl === projectControl
            : expandCwd !== undefined ? node.dataset.expandCwd === expandCwd : node.getAttribute('href') === folderLink)
        ?.focus({ preventScroll: true })
    }
    more.hidden = !!directories || (page.cursor === null && !page.loading && !page.stale)
    more.disabled = page.loading || app.connection !== 'connected'
    const moreLabel = page.loading ? 'Loading threads…' : page.stale ? 'Update list'
      : kind === 'search' ? 'More results' : kind === 'archived' ? 'More archived conversations' : 'More threads'
    more.classList.toggle('icon-button', kind === 'ordinary')
    if (kind === 'ordinary') {
      labelIconButton(more, moreLabel)
      if (more.firstChild !== moreIcon) more.replaceChildren(moreIcon)
    } else {
      more.removeAttribute('title')
      more.removeAttribute('aria-label')
      setText(more, moreLabel)
    }
    archived.textContent = app.archivedView ? 'Back to threads' : 'Archived conversations'
    archived.disabled = app.connection !== 'connected'
    refreshList.disabled = app.connection !== 'connected'
    const pendingSearch = kind === 'search' && !page.loaded && !page.error && app.connection === 'connected'
    feedback.textContent = (directories ? directories.error : page.error) || (kind === 'ordinary'
      ? app.pinnedError || store.pages.pinned.error : '') || (pendingSearch ? 'Searching…' : '')
      || (directories?.status === 'loading' ? 'Loading directories…' : '')
      || (app.sidebarUpdatePending ? 'The thread list may have changed during the disconnection.' : '')
    feedback.hidden = !feedback.textContent
    threads.setAttribute('aria-busy', String(directories ? directories.status === 'loading' : page.loading))
    sidebar.scrollTop = scrollTop
    const anchor = anchors.find(({ row }) => threads.contains(row))
    if (anchor) sidebar.scrollTop += anchor.row.getBoundingClientRect().top - anchor.top
    if (directoryJump !== undefined) {
      const title = cwdGroups.get(directoryJump)?.querySelector('h3')
      const waiting = directories?.pages.get(directoryJump)?.loading
      if (!title || title !== document.activeElement) directoryJump = undefined
      else if (!waiting) {
        directoryJump = undefined
        scrollToDirectory(title)
      }
    }
    activeActions.hidden = !!app.demo || !app.activeId || !store.has(app.activeId)
  }
  return { renderThreads, directActionFeedback, renderActions: () => {
    menu.render()
    if (dialog.open) renderDialog()
    else renderInspections(false)
    review.render()
  } }
}
