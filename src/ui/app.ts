import { historyPath } from '../history/command.ts'
import { mountConnectionDetails } from './connection-details.ts'
import { mountProviderControls } from './providers.ts'
import type { AppState } from '../state/app.ts'
import { Preferences } from '../storage/preferences.ts'
import { defaultWebSocketEndpoint, testWebSocket } from '../transport/websocket.ts'
import { NewThreadDraft } from '../state/new-thread.ts'
import { isAbsoluteWorkspace } from '../codex/workspace-path.ts'
import { mountApprovals } from './approvals.ts'
import { mountComposerSettings } from './composer.ts'
import { mountUserInput } from './user-input.ts'
import { threadTitle } from '../state/thread-lists.ts'
import { byId, onPrimaryLink } from './elements.ts'
import { mountThreadSidebar } from './threads.ts'
import { mountThreadGoal } from './thread-goal.ts'
import { mountThreadNavigation, type NewThreadRoute } from './thread-navigation.ts'
import { mountForkToast } from './fork-toast.ts'
import { Timeline, type ReadingPosition } from './timeline.ts'
import { projectOptions, workspaceStarts } from './projects.ts'
import { mountWorkspace, mountWorkspaceFiles } from './workspace.ts'
import { mountAttachments } from './attachments.ts'
import { mountMessageRecovery } from './message-recovery.ts'
import { newThreadHash, threadHash, type NewThreadTarget } from '../state/thread-route.ts'
import { mountBrowserNotifications } from './browser-notifications.ts'
import { mountSidebarLayout } from './sidebar-layout.ts'
import { mountConnectionDiagnostics } from './connection-diagnostics.ts'
import { ModelPickerLog } from './model-picker-log.ts'
import { pageTitle } from './page-title.ts'
import { standby } from './standby.ts'
import { mountRequestAutoDisplay } from './request-auto-display.ts'
import { mountComposerSkills, mountSkillSettings } from './skills.ts'
import { mountPolicies } from './policies.ts'

export function mount(app: AppState, clearFavicon?: () => void, canUseSharedWorker?: () => boolean) {
  const demo = app.demo
  const layout = document.querySelector<HTMLElement>('.layout')!
  const standbyScreen = byId('standby-screen')
  const resume = byId<HTMLButtonElement>('resume')
  const openNewTab = byId<HTMLButtonElement>('standby-open-new-tab')
  let standbyPosition: ReadingPosition | undefined
  const mobile = matchMedia('(max-width: 767px)')
  const connectionDialog = byId<HTMLDialogElement>('connection-dialog')
  const defaultWebSocketFailure = byId('default-websocket-failure')
  let connectionPromptDismissed = false
  window.addEventListener('pagehide', () => { connectionPromptDismissed = true }, { once: true })
  const connectionForm = byId<HTMLFormElement>('connection-form')
  byId('try-demo').onclick = () => {
    cancelConnectionTest()
    const url = new URL(location.href)
    url.searchParams.set('demo', '1')
    location.assign(url.href)
  }
  const settingsContent = byId('settings-content')
  const settingsTabs = connectionForm.querySelectorAll<HTMLButtonElement>('[data-settings-tab]')
  const settingsSections = settingsContent.querySelectorAll<HTMLElement>('[data-settings-category]')
  let settingsCategory = 'connection'
  const connectionSkills = mountSkillSettings(app, byId('settings-skills'),
    () => connectionDialog.open && (!mobile.matches || settingsCategory === 'skills'), () => app.skillCatalogs?.connection)

  function showSettingsCategory(category = settingsCategory) {
    settingsCategory = category
    for (const section of settingsSections) section.hidden = mobile.matches && section.dataset.settingsCategory !== category
    for (const tab of settingsTabs) tab.setAttribute('aria-pressed', String(tab.dataset.settingsTab === category))
    settingsContent.scrollTop = 0
    if (mobile.matches && category === 'skills') connectionSkills.node.open = true
    connectionSkills.render()
  }
  for (const tab of settingsTabs) tab.onclick = () => showSettingsCategory(tab.dataset.settingsTab)
  const renderBrowserNotifications = mountBrowserNotifications(app)
  const modelLog = new ModelPickerLog()
  const renderConnectionDiagnostics = mountConnectionDiagnostics(app, connectionDialog, modelLog)
  const endpoint = byId<HTMLInputElement>('endpoint')
  const endpointDescription = endpoint.getAttribute('aria-describedby') ?? ''
  const useCompression = byId<HTMLInputElement>('websocket-compression')
  const attachmentDirectory = byId<HTMLInputElement>('attachment-directory')
  const goalTextDirectory = byId<HTMLInputElement>('goal-text-directory')
  const endpointError = byId('endpoint-error')
  const testGuidance = byId('connection-test-guidance')
  const saveConnection = byId<HTMLButtonElement>('save-connection')
  const defaultPolicies = byId<HTMLFieldSetElement>('default-thread-policies')
  let pendingConnectionTest: AbortController | undefined
  const pageSocketOrigin = new URL(defaultWebSocketEndpoint(location)).origin
  const historyDirectory = byId<HTMLInputElement>('history-directory')
  const metadataControls = byId<HTMLDetailsElement>('history-metadata-controls')
  const metadataSummary = byId('history-metadata-summary')
  const metadataStatus = byId('history-metadata-status')
  const metadataRefresh = byId<HTMLButtonElement>('refresh-metadata')
  const error = byId('error')
  const listError = byId('list-error')
  const heading = byId('title')
  const cwd = byId('cwd')
  const projectLabel = byId('conversation-project')
  const forkAgain = byId<HTMLButtonElement>('fork-again')
  const forkStatus = byId('fork-status')
  const forkFeedback = byId('fork-feedback')
  const forkWarningLink = byId<HTMLAnchorElement>('fork-warning-link')
  const older = byId<HTMLButtonElement>('older')
  const empty = byId('empty')
  const composer = byId<HTMLFormElement>('composer')
  const conversationPane = byId('conversation-pane')
  const questionSummary = byId('user-input-summary')
  const draft = byId<HTMLTextAreaElement>('draft')
  const send = byId<HTMLButtonElement>('send')
  const steer = byId<HTMLButtonElement>('steer')
  const stop = byId<HTMLButtonElement>('stop')
  const retry = byId<HTMLButtonElement>('retry-thread')
  const confirmHistory = byId<HTMLButtonElement>('confirm-history')
  const threadFeedback = byId('thread-feedback')
  const threadStatus = byId('thread-status')
  const refreshThreadProviders = byId<HTMLButtonElement>('refresh-thread-providers')
  const directory = byId<HTMLInputElement>('directory')
  const newThreadProject = byId<HTMLSelectElement>('new-thread-project')
  const newSettings = byId('new-thread-settings')
  const newComposerFeedback = byId('new-thread-composer-feedback')
  const newFields = byId<HTMLFieldSetElement>('new-thread-settings-fields')
  const toggleNewSettings = byId<HTMLButtonElement>('toggle-new-settings')
  const workspace = mountWorkspace(app, byId('thread-workspace'), directory, {
    applyOnBrowse: true,
    useDefault(path) {
      if (!newDraft) return
      newDraft.discoveredWorkspace = path
      renderControls()
    },
  })
  const projectStatus = byId('new-thread-project-status')
  const retryProjects = byId<HTMLButtonElement>('new-thread-retry-projects')
  let newThreadRoute: NewThreadRoute | undefined
  let newDraft: NewThreadDraft | undefined
  const newDrafts = new Map<string, NewThreadDraft>()
  const failedSendDrafts = new WeakSet<NewThreadDraft>()
  let cancelingNewThread = false
  let createTarget: NewThreadTarget = null
  let optionsSignature = ''
  let workspaceContext = ''
  const creatingThread = () => !!newDraft
  const renderAttachments = mountAttachments(app, composer, draft, creatingThread)
  const renderMessageRecovery = mountMessageRecovery(app, draft)
  const sendNew = byId<HTMLButtonElement>('send-new-thread')
  const createEmpty = byId<HTMLButtonElement>('create-empty-thread')
  const createError = byId('new-thread-error')
  const scroll = byId('scroll')
  let conversationFilesystem = app.workspaceFilesystem
  let fileThread = app.activeId
  let fileSession = new AbortController()
  function resetFileSession() {
    fileSession.abort()
    fileSession = new AbortController()
  }
  window.addEventListener('pagehide', resetFileSession)
  const timeline = new Timeline(byId('timeline'), scroll,
    startFork,
    (path, trigger) => workspaceFiles.open(path, trigger),
    (owner, turnId) => app.historicalModelConflict(owner ?? app.activeId ?? '', turnId),
    turnId => app.inProgressMetadata(turnId),
    ids => app.setVisibleHistoryTurns(ids),
    turnId => app.retryHistoryItems(turnId),
    (turnId, itemId) => { void app.readHistoryOutput(turnId, itemId) },
    () => ({ filesystem: conversationFilesystem, cwd: app.workspaceCwd, signal: fileSession.signal }),
    (id, path) => app.subagentName(id, path))
  const workspaceFiles = mountWorkspaceFiles(app, draft, timeline.markdown)
  const presentation = new Preferences(undefined, !!demo)
  const renderMath = byId<HTMLInputElement>('render-math')
  renderMath.checked = presentation.get('render-math') !== 'off'
  timeline.setMathEnabled(renderMath.checked)
  renderMath.onchange = () => {
    presentation.set('render-math', renderMath.checked ? '' : 'off')
    timeline.setMathEnabled(renderMath.checked)
  }
  const renderMermaid = byId<HTMLInputElement>('render-mermaid')
  renderMermaid.checked = presentation.get('render-mermaid') === 'on'
  timeline.setMermaidEnabled(renderMermaid.checked)
  renderMermaid.onchange = () => {
    presentation.set('render-mermaid', renderMermaid.checked ? 'on' : '')
    timeline.setMermaidEnabled(renderMermaid.checked)
  }
  const sidebar = mountSidebarLayout(layout, mobile, !app.activeId, demo ? new Preferences(undefined, true) : undefined)
  const create = document.querySelectorAll<HTMLAnchorElement>('a[data-sidebar-action="new"]')
  const standbyControls = document.querySelectorAll<HTMLButtonElement>('button[data-sidebar-action="standby"]')
  const reconnect = document.querySelectorAll<HTMLButtonElement>('[data-reconnect]')
  const settings = document.querySelectorAll<HTMLButtonElement>('[data-settings]')
  const statuses = document.querySelectorAll<HTMLElement>('[data-connection-status]')
  let standbyTrigger: HTMLElement = sidebar.options.trigger
  const composerTools = byId<HTMLDetailsElement>('composer-tools')
  const composerToolsTrigger = composerTools.querySelector('summary')!
  const renderComposerSkills = mountComposerSkills(app, composerTools)
  const listOptions = byId<HTMLDetailsElement>('history-options')
  // Check the original target before a control can rerender the page.
  layout.addEventListener('click', event => {
    if (!(event.target instanceof Node)) return
    for (const menu of [composerTools, listOptions]) {
      if (menu.open && !menu.contains(event.target)) menu.open = false
    }
  }, { capture: true })
  const composerGoal = byId<HTMLButtonElement>('composer-thread-goal')
  const goal = mountThreadGoal(app, scroll, preserveBottom)
  composerGoal.onclick = () => {
    const id = app.activeId
    if (!id || composerGoal.disabled || !composerTools.open) return
    composerTools.open = false
    // The modal restores focus to the element focused when it opens.
    composerToolsTrigger.focus({ preventScroll: true })
    goal.open(id)
  }
  const hideComposer = byId<HTMLButtonElement>('hide-composer')
  const expandComposer = byId<HTMLButtonElement>('expand-composer')
  const composerViewActions = expandComposer.parentElement!
  const composerEditor = byId('composer-editor')
  const demoStatus = byId('demo-status')
  if (demo) {
    byId('demo-banner').hidden = false
    byId('restart-demo').onclick = () => location.reload()
    byId('exit-demo').onclick = () => {
      const url = new URL(location.href)
      url.searchParams.delete('demo')
      location.assign(url.href)
    }
    sidebar.options.trigger.hidden = composerTools.hidden = composerViewActions.hidden = true
    byId('pick-model').hidden = byId('pick-effort').hidden = true
    draft.readOnly = true
    draft.removeAttribute('placeholder')
  }
  const showThreadsFromExpanded = byId<HTMLButtonElement>('show-threads-from-expanded')
  const showComposer = byId<HTMLButtonElement>('show-composer')
  let composerView: 'normal' | 'collapsed' | 'expanded' = 'normal'
  const renderForkToast = mountForkToast(app, () => (composerView === 'expanded' ? draft : heading).focus({ preventScroll: true }))
  const historyPositions = new Map<string, { top: number; operations: ReturnType<Timeline['openOperations']> }>()
  let renderedThread: string | undefined
  let restoreTop: number | undefined
  const streamingItems = new Map<string, Set<string>>()
  let streamingFrame: number | undefined
  let routeError = ''
  const conversationVisible = () => !newDraft && composerView !== 'expanded'
  const displayedThread = () => newDraft ? undefined : app.activeId
  const autoDisplay = mountRequestAutoDisplay(app, displayedThread)
  const approvals = mountApprovals(app, mobile, heading, selectThread, autoDisplay.displayed)

  const providers = mountProviderControls(app, () => newDraft, renderControls)
  const policies = mountPolicies(app, () => newDraft)
  const composerSettings = mountComposerSettings(app, modelLog, () => providers.choice().modelId, creatingThread)
  const { closePickers } = composerSettings
  const renderConnectionDetails = mountConnectionDetails(app, connectionDialog)
  const userInput = mountUserInput(app, displayedThread, autoDisplay.displayed)
  const scheduleRequestDisplay = autoDisplay.watch(userInput.open, approvals.open)
  const { renderThreads, renderActions, threadActionFeedback } = mountThreadSidebar(app, selectThread, navigateNewThread, mobile, goal.open)

  function selectThread(id: string) {
    if (newThreadRoute && id === app.activeId) leaveNewThread()
    else void app.select(id, true)
    sidebar.showDrawer(false, heading)
  }

  function setComposerView(view: typeof composerView, focus = true) {
    if (standby.active) {
      standby.render(() => setComposerView(view, false))
      return
    }
    preserveBottom(() => {
      composerView = view
      layout.dataset.composer = view
      composerTools.open = false
      closePickers()
      const expanded = view === 'expanded'
      if (expanded) sidebar.showDrawer(false)
      const label = expanded ? 'Exit expanded input' : 'Expand message input'
      expandComposer.setAttribute('aria-expanded', String(expanded))
      expandComposer.setAttribute('aria-label', label)
      expandComposer.title = label
      showThreadsFromExpanded.hidden = !expanded
      renderControls()
      resizeComposer()
    })
    if (focus) {
      const target = view === 'collapsed' ? showComposer : draft.disabled ? expandComposer : draft
      target.focus({ preventScroll: true })
    }
  }

  function restoreFailedSendComposer() {
    if (standby.active || !newDraft || !failedSendDrafts.delete(newDraft) || composerView !== 'expanded') return false
    setComposerView('normal', false)
    return true
  }

  hideComposer.onclick = () => setComposerView('collapsed')
  showComposer.onclick = () => setComposerView('normal')
  expandComposer.onclick = () => setComposerView(composerView === 'expanded' ? 'normal' : 'expanded')
  showThreadsFromExpanded.onclick = () => {
    setComposerView('normal', false)
    preserveBottom(() => {
      sidebar.open()
      resizeComposer()
    })
  }
  function resizeComposer() {
    if (composerView === 'expanded' || (composerView === 'collapsed' && !newDraft)) return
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

  const resize = () => { if (!standby.active) preserveBottom(updateViewport) }
  window.addEventListener('resize', resize)
  window.visualViewport?.addEventListener('resize', resize)
  window.visualViewport?.addEventListener('scroll', resize)
  mobile.addEventListener('change', () => {
    if (standby.active) return
    if (mobile.matches && toggleNewSettings.getAttribute('aria-expanded') === 'false') composerSettings.closeProvider()
    resize()
    renderControls()
    approvals.render()
    showSettingsCategory()
  })

  function renderMetadataControls() {
    metadataControls.hidden = !app.historyMetadata || !app.active?.turns.size
    const loader = app.historyMetadata
    const status = loader?.loading ? '' : loader?.status ?? ''
    const label = loader?.loading ? 'Recovering historical metadata…'
      : status ? 'Historical metadata unavailable' : 'Historical metadata'
    if (metadataSummary.textContent !== label) metadataSummary.textContent = label
    metadataStatus.hidden = !status
    if (metadataStatus.textContent !== status) metadataStatus.textContent = status
    metadataRefresh.disabled = loader?.loading === true
  }

  function renderControls() {
    if (standby.active) return
    const collapsed = !newDraft && composerView === 'collapsed'
    if (collapsed && composer.parentElement !== conversationPane) conversationPane.append(composer)
    else if (!collapsed && composer.parentElement === conversationPane) questionSummary.after(composer)
    renderActions()
    renderMetadataControls()
    const active = app.active
    const id = app.activeId
    const thread = id ? app.threads.get(id) : undefined
    const connected = app.connection === 'connected'
    composerGoal.disabled = !!newDraft || !connected || !id
    goal.render()
    const connectionLabel = { connected: 'Connected', connecting: 'Connecting…', disconnected: 'Disconnected' }[app.connection]
    const connecting = app.connection === 'connecting'
    for (const status of statuses) {
      if (status.dataset.state === app.connection) continue
      status.dataset.state = app.connection
      status.title = connectionLabel
      status.querySelector('.connection-state-label')!.textContent = connectionLabel
    }
    for (const button of reconnect) button.disabled = connecting
    const displayed = id ? app.threadLists.displayThread(id) : undefined
    const creationCwd = displayed?.cwd
    const project = displayed?.projectId
    createTarget = creationCwd ? (project ? { cwd: creationCwd, project } : { cwd: creationCwd }) : project ? { project } : null
    const creationDisabled = !!demo || !connected || app.creating || app.threadStartUnconfirmed
    for (const link of create) {
      link.href = newThreadHash(createTarget)
      link.setAttribute('aria-disabled', String(creationDisabled))
      link.tabIndex = creationDisabled ? -1 : 0
    }
    if (newDraft) renderNewThread()
    policies.renderExisting(newDraft ? undefined : id ?? undefined, collapsed)
    if (connectionDialog.open) {
      providers.renderServer()
      connectionSkills.render()
    }
    renderConnectionDetails()
    const actionFeedback = threadActionFeedback()
    const message = routeError || (newDraft ? (app.connection !== 'connected' ? app.error : '') || actionFeedback
      : app.error || app.newThreadFeedback || actionFeedback || app.threadActionError)
    for (const alert of [error, listError]) {
      if (alert.textContent !== message) alert.textContent = message
      alert.hidden = !message
    }
    const name = newDraft ? 'New thread' : threadTitle(thread)
    if (heading.textContent !== name) heading.textContent = name
    heading.title = name
    const tabTitle = pageTitle(newDraft || id ? name : undefined, newDraft ? undefined : thread?.cwd, app.platformFamily)
    if (document.title !== tabTitle) document.title = tabTitle
    cwd.textContent = thread?.cwd ?? ''
    const provider = app.activeProvider
    const providerHeading = byId('conversation-provider')
    providerHeading.textContent = provider ? app.providerLabel(provider) : ''
    providerHeading.title = providerHeading.textContent
    providerHeading.hidden = !provider
    projectLabel.textContent = thread?.projectId ? app.projects.records.get(thread.projectId)?.name ?? 'Project unavailable' : ''
    projectLabel.title = projectLabel.textContent
    projectLabel.hidden = !projectLabel.textContent
    timeline.setForkAvailable(app.canForkFromTurn)
    const creatingFork = !!id && id === app.forking && conversationVisible()
    const forkWarning = app.forkWarning
    const forkRetry = forkWarning?.retry
    forkAgain.hidden = !forkRetry
    forkAgain.disabled = !!forkRetry && !app.forkAvailable(forkRetry.cutoff)
    forkAgain.onclick = forkRetry ? event => {
      if (event.detail <= 1 && !forkAgain.disabled && conversationVisible()) runFork(forkAgain, () => app.retryFork(forkRetry))
    } : null
    const forkMessage = forkWarning?.message ?? (creatingFork ? 'Creating conversation fork…' : '')
    forkFeedback.hidden = !forkMessage
    forkStatus.classList.toggle('error', !!forkWarning)
    if (forkStatus.textContent !== forkMessage) forkStatus.textContent = forkMessage
    const destination = forkWarning?.destinationId
    forkWarningLink.hidden = !destination || (!newDraft && destination === id)
    if (destination) forkWarningLink.href = threadHash(destination)
    renderForkToast()
    older.hidden = !active?.cursor
    older.disabled = !connected || !!active?.loading
    older.textContent = active?.loading ? 'Loading turns…' : 'Load older turns'
    empty.hidden = !!active?.turns.size
    empty.textContent = active?.loading ? 'Loading conversation…'
      : active?.ready ? 'Send a message to start the conversation.'
      : active?.historyLoaded ? 'This conversation has no stored turns.'
      : id ? 'Conversation history is unavailable.' : 'Select or create a thread.'
    draft.disabled = newDraft ? app.creating : !id || app.verifyingForkHistory || app.subagentViewOnly
    const value = newDraft ? newDraft.body : app.draft
    const draftChanged = draft.value !== value
    const stopHidden = !!demo || !!newDraft || !active?.running
    const draftWidthChanged = stop.hidden !== stopHidden
    if (draftChanged) draft.value = value
    workspaceFiles.render(!!newDraft)
    renderAttachments()
    renderComposerSkills(!!newDraft)
    showComposer.hidden = !collapsed
    send.hidden = !!newDraft || collapsed || (!demo && !!active?.running)
    send.disabled = !!newDraft || !app.canSend
    steer.hidden = !!demo || !!newDraft || collapsed || !active?.running
    steer.disabled = !!newDraft || !app.canSteer
    stop.hidden = stopHidden
    stop.disabled = !!newDraft || !app.canStop
    if (demo) {
      composer.hidden = id !== demo.threadIds[0]
      const description = composer.hidden ? 'This sample conversation is view-only.'
        : value ? 'Press Send to play one scripted response.'
        : active?.running || (id && app.submitting.has(id)) ? 'Playing the scripted response…'
        : 'Scripted response complete. Restart the demo to play it again.'
      if (demoStatus.textContent !== description) demoStatus.textContent = description
      draft.placeholder = value ? '' : 'Scripted question sent.'
    }
    const archived = !!id && app.threadLists.archiveState(id) === true
    const hideRetry = !connected || !id || (archived && !!active?.historyLoaded) || !!active?.ready || !!active?.loading
    const providerIssue = app.activeProviderIssue
    const planIssue = app.composerSettings.planIssue
    const hideRefresh = !connected || archived || !providerIssue
    const hideConfirm = !app.canConfirmHistoryReview
    const stashed = renderMessageRecovery(!!newDraft)
    refreshThreadProviders.disabled = app.providers.status === 'loading' || app.changingDefaultProvider || !!active?.loading
    const statusText = archived ? 'Archived conversation. Restore to send messages.'
      : id && app.steering.has(id) ? 'Steering…'
      : id && app.submitting.has(id) ? 'Submitting…'
      : stashed?.failed ? `Send failed. ${providerIssue || 'Review or restore the stashed message.'}`
      : app.uncertainSubmission ? 'Send unconfirmed. Review the refreshed history before sending again.'
      : stashed ? 'Send unconfirmed. Review or restore the stashed message.'
      : connected && app.planReservedForNextTurn ? 'The Plan will be applied to the next turn'
      : connected && active?.running && !active.running.started ? 'Turn queued'
      : connected && (active?.running || active?.serverActive) ? 'Turn running'
      : active?.reviewStatus === 'unconfirmed' ? 'Review start unconfirmed. Reconnect and review the conversation.'
      : active?.compaction?.status === 'unconfirmed' ? 'Compaction unconfirmed. Reconnect and review the conversation.'
      : active?.goal.mutation === 'unconfirmed' ? 'Goal change unconfirmed. Refresh the goal from Thread actions.'
      : providerIssue ? providerIssue
      : planIssue ? `Plan selected. ${planIssue}`
      : app.checkingComposerSettings ? 'Checking saved execution settings…'
      : connected && (app.subagentViewOnly || (active?.ready && !active.acceptsInput))
        ? 'Direct input is unavailable' : ''
    if (threadStatus.textContent !== statusText || retry.hidden !== hideRetry
      || refreshThreadProviders.hidden !== hideRefresh || confirmHistory.hidden !== hideConfirm) {
      preserveBottom(() => {
        if (threadStatus.textContent !== statusText) threadStatus.textContent = statusText
        retry.hidden = hideRetry
        refreshThreadProviders.hidden = hideRefresh
        confirmHistory.hidden = hideConfirm
        threadFeedback.hidden = hideRetry && hideRefresh && hideConfirm && !statusText && !stashed
      })
    }
    if (draftChanged || draftWidthChanged) preserveBottom(resizeComposer)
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

  function recordResponseDom(turnId?: string, itemId?: string, changesOnly = false) {
    if (!app.responseLog.recording || app.activeId === null) return
    app.responseLog.rendered(app.activeId, turnId, itemId, (turn, item) => timeline.responseDom(turn, item), changesOnly)
  }

  let followReconnect = false
  let followAfterDisconnect: boolean | undefined
  let lastConnection = app.connection
  const followConversation = () => conversationVisible() && (!app.active?.reconnectingHistory || followReconnect)

  function renderStreamingItems() {
    if (streamingFrame !== undefined) cancelAnimationFrame(streamingFrame)
    streamingFrame = undefined
    if (standby.active || !streamingItems.size) return
    timeline.stream(app.active, streamingItems, followConversation())
    if (app.responseLog.recording) {
      for (const [turnId, items] of streamingItems) {
        for (const itemId of items) recordResponseDom(turnId, itemId, true)
      }
    }
    streamingItems.clear()
    if (!empty.hidden || stop.hidden || stop.disabled) renderControls()
  }

  app.subscribe(change => {
    timeline.setRenderersActive(app.connection === 'connected' && !standby.active)
    const disconnected = app.connection === 'disconnected' && lastConnection !== 'disconnected'
    if (disconnected) {
      followAfterDisconnect = standbyPosition?.follow ?? (conversationVisible() && timeline.nearBottom())
    }
    lastConnection = app.connection
    if (disconnected || conversationFilesystem !== app.workspaceFilesystem || fileThread !== app.activeId) {
      resetFileSession()
      conversationFilesystem = app.workspaceFilesystem
      fileThread = app.activeId
    }
    if (standby.active) return
    switch (change.type) {
      case 'defaultWebSocketOpenFailure':
        if (!connectionPromptDismissed) openConnectionSettings(true)
        break
      case 'reconnecting':
        followReconnect = followAfterDisconnect ?? (conversationVisible() && timeline.nearBottom())
        followAfterDisconnect = undefined
        cancelStreamingFrame()
        metadataControls.open = false
        if (change.retiredReads.size) timeline.reconcileHistory(app.active, change.retiredReads, followReconnect)
        break
      case 'selection':
        followReconnect = false
        followAfterDisconnect = undefined
        cancelStreamingFrame()
        const nextThread = app.activeId ? JSON.stringify([app.connectionEndpoint, app.activeId]) : undefined
        const switched = renderedThread !== nextThread
        if (switched && renderedThread && restoreTop === undefined) {
          historyPositions.set(renderedThread, { top: scroll.scrollTop, operations: timeline.openOperations() })
        }
        metadataControls.open = false
        renderedThread = nextThread
        const position = switched && renderedThread ? historyPositions.get(renderedThread) : undefined
        restoreTop = position?.top
        timeline.reset(position?.operations, nextThread)
        timeline.history(app.active)
        recordResponseDom()
        renderThreads()
        approvals.render()
        userInput.render()
        renderControls()
        if (!newDraft) composerSettings.render()
        restoreHistoryPosition()
        break
      case 'threads':
        renderThreads()
        renderControls()
        timeline.refreshAgentLinks()
        approvals.render()
        userInput.render()
        if (!newDraft) composerSettings.render()
        break
      case 'subagents':
        renderActions()
        timeline.refreshAgentLinks()
        if (app.activeId && !newDraft && app.subagentViewOnly !== draft.disabled) renderControls()
        break
      case 'composer':
        if (!newDraft) composerSettings.render()
        renderControls()
        break
      case 'requests':
        renderThreads()
        approvals.render()
        userInput.render()
        renderControls()
        break
      case 'controls':
        if (app.connection === 'disconnected') cancelStreamingFrame()
        renderControls()
        break
      case 'metadata':
        timeline.metadata(app.active, app.historyMetadata?.snapshot, change.modeTurns)
        renderMetadataControls()
        break
      case 'history':
        approvals.render()
        if (!newDraft) composerSettings.render()
        if (change.threadId === app.activeId) {
          const keepPosition = change.pageTurnIds !== undefined
          timeline.history(app.active, keepPosition, renderControls)
          timeline.refreshAgentLinks()
          recordResponseDom(undefined, undefined, true)
          restoreHistoryPosition()
        }
        break
      case 'historySync':
        if (change.threadId === app.activeId) {
          renderStreamingItems()
          timeline.reconcileHistory(app.active, change.itemsByTurn, followReconnect && conversationVisible())
          timeline.refreshAgentLinks()
          for (const id of change.itemsByTurn.keys()) recordResponseDom(id, undefined, true)
          approvals.render()
          renderControls()
        }
        break
      case 'historyItems': {
        if ([...app.approvals.values()].some(({ params }) => params.threadId === change.threadId
          && params.turnId === change.turnId && (change.itemId === undefined || params.itemId === change.itemId))) approvals.render()
        if (change.threadId !== app.activeId) break
        const turn = app.active?.turns.get(change.turnId)
        if (turn) {
          const follow = change.itemId === undefined && !!turn.savedHistory?.page.reconnect
            && followReconnect && conversationVisible()
          timeline.updateSavedItems(turn, change.itemId, follow)
          timeline.refreshAgentLinks()
          if (app.subagents.open) renderActions()
          recordResponseDom(change.turnId, change.itemId, true)
        }
        break
      }
      case 'plan': {
        if (change.threadId !== app.activeId) break
        const turn = app.active?.turns.get(change.turnId)
        if (turn) timeline.updatePlan(turn, followConversation())
        if (!empty.hidden) renderControls()
        break
      }
      case 'turn':
      case 'item': {
        if (change.type === 'turn') {
          renderThreads()
          if (app.subagents.open) renderActions()
        }
        if (change.type === 'item' && !change.streaming && Array.from(app.approvals.values()).some(
          ({ params }) => params.threadId === change.threadId && params.turnId === change.turnId
            && params.itemId === change.itemId,
        )) approvals.render()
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
        const itemId = change.type === 'item' ? change.itemId : undefined
        if (turn) {
          timeline.update(turn, itemId, followConversation())
          recordResponseDom(change.turnId, itemId)
        }
        if (change.type === 'turn' || !empty.hidden) renderControls()
        else if (turn?.status === 'inProgress' && (stop.hidden || stop.disabled)) renderControls()
        break
      }
    }
  })

  let routedThread: string | null | undefined
  let displayedRoute: { id: string | null; message: string; newThread?: NewThreadRoute }
  function renderRoute(id: string | null, message: string, newThread?: NewThreadRoute, focusRoute = true) {
    const changed = newThread !== newThreadRoute
    if (changed) {
      newThreadRoute = newThread
      cancelingNewThread = false
      newDraft = undefined
      workspaceContext = ''
      workspace.reset([])
      if (newThread) {
        const endpoint = app.connectionEndpoint
        const key = JSON.stringify([endpoint, newThread.hash])
        newDraft = newDrafts.get(key) ?? new NewThreadDraft(endpoint, newThread.hash, newThread.target)
        newDrafts.set(key, newDraft)
      }
      layout.toggleAttribute('data-new-thread', !!newDraft)
      // Keep Create first after the new-thread draft in keyboard order.
      if (newDraft) composerEditor.prepend(composerViewActions)
      else composerEditor.append(composerViewActions)
      newSettings.hidden = newComposerFeedback.hidden = createEmpty.hidden = sendNew.hidden = !newDraft
      if (newDraft) newSettings.scrollTop = 0
      composerTools.open = false
      composerTools.hidden = !!newDraft
      toggleNewSettings.setAttribute('aria-expanded', 'false')
      closePickers()
    }
    routeError = message
    // Leaving New thread for the unselected route must not hide the thread drawer.
    if (changed && !newThread && !id && composerView === 'expanded') setComposerView('normal', false)
    if (changed || id !== routedThread) {
      routedThread = id
      userInput.render()
      sidebar.showDrawer(!id && !newDraft, id || newDraft ? heading : undefined)
    }
    if (!restoreFailedSendComposer()) renderControls()
    if (changed && newDraft && focusRoute) {
      // Avoid opening the virtual keyboard before the user taps the editor.
      const focus = mobile.matches || draft.disabled
        ? (composerView === 'expanded' ? expandComposer : heading)
        : draft
      focus.focus({ preventScroll: true })
    } else if (changed) {
      composerSettings.render()
      if (id && focusRoute) {
        const focus = composerView === 'collapsed' ? showComposer : draft
        focus.focus({ preventScroll: true })
      }
    }
  }
  const navigation = mountThreadNavigation(app, (id, message, newThread) => {
    displayedRoute = { id, message, newThread }
    if (!standby.active) {
      renderRoute(id, message, newThread)
      scheduleRequestDisplay()
    }
  })
  function startFork(trigger: HTMLButtonElement, cutoff?: string) {
    const id = app.activeId
    if (!id || !conversationVisible() || !app.forkAvailable(cutoff)) return
    runFork(trigger, () => app.fork(id, cutoff))
    if (app.forkWarning?.retry && document.activeElement === trigger) forkStatus.focus({ preventScroll: true })
  }
  function runFork(trigger: HTMLButtonElement, operation: () => Promise<void>) {
    const id = app.activeId
    const owner = app.threadLists
    void operation().then(() => {
      if (standby.active || owner !== app.threadLists || document.activeElement !== document.body || !conversationVisible()) return
      const target = app.activeId === id && !trigger.hidden && trigger.isConnected ? trigger : heading
      target.focus({ preventScroll: true })
    })
  }
  for (const button of reconnect) button.onclick = () => { void app.connect('reconnect') }
  function clearEndpointError() {
    endpointError.textContent = ''
    endpoint.removeAttribute('aria-invalid')
    attachmentDirectory.removeAttribute('aria-invalid')
    historyDirectory.removeAttribute('aria-invalid')
    goalTextDirectory.removeAttribute('aria-invalid')
  }
  function openConnectionSettings(automatic = false) {
    connectionPromptDismissed = true
    if (connectionDialog.open) return
    defaultWebSocketFailure.hidden = !automatic
    endpoint.setAttribute('aria-describedby', automatic ? `${defaultWebSocketFailure.id} ${endpointDescription}` : endpointDescription)
    byId('connection-endpoint').textContent = app.connectionEndpoint
    endpoint.value = app.customEndpoint
    policies.renderConnection(endpoint.value)
    useCompression.checked = app.useCompressionFor(endpoint.value)
    attachmentDirectory.value = app.attachmentDirectory
    historyDirectory.value = app.historyDirectory
    goalTextDirectory.value = app.goalTextDirectory
    clearEndpointError()
    const os = app.historyHostOS
    if (os && historyDirectory.value && !historyPath(historyDirectory.value, os)) {
      endpointError.textContent = os === 'windows'
        ? 'Use an absolute Windows drive path for the SQLite history directory.'
        : 'Use an absolute Unix path for the SQLite history directory.'
      historyDirectory.setAttribute('aria-invalid', 'true')
    }
    connectionDialog.showModal()
    showSettingsCategory('connection')
    renderBrowserNotifications()
    renderConnectionDiagnostics()
    providers.renderServer()
    renderConnectionDetails()
    if (!mobile.matches) endpoint.focus()
  }
  for (const button of settings) button.onclick = () => openConnectionSettings()
  for (const id of ['close-connection', 'cancel-connection']) {
    byId(id).onclick = () => {
      cancelConnectionTest()
      connectionDialog.close()
    }
  }
  connectionDialog.addEventListener('cancel', cancelConnectionTest)
  connectionDialog.addEventListener('close', () => {
    if (!connectionDialog.open) cancelConnectionTest()
  })
  window.addEventListener('pagehide', () => {
    if (!pendingConnectionTest) return
    cancelConnectionTest()
    connectionDialog.close()
  })
  function setConnectionTestWaiting(waiting: boolean) {
    testGuidance.textContent = waiting ? 'Please allow access to the local network when your browser prompts you' : ''
    for (const field of [endpoint, attachmentDirectory, historyDirectory, goalTextDirectory, useCompression, defaultPolicies, saveConnection]) {
      field.disabled = waiting
    }
  }
  function cancelConnectionTest() {
    if (!pendingConnectionTest) return
    pendingConnectionTest.abort()
    pendingConnectionTest = undefined
    setConnectionTestWaiting(false)
  }
  endpoint.oninput = () => {
    clearEndpointError()
    policies.renderConnection(endpoint.value)
    useCompression.checked = app.useCompressionFor(endpoint.value)
    attachmentDirectory.value = app.attachmentDirectoryFor(endpoint.value)
    historyDirectory.value = app.historyDirectoryFor(endpoint.value)
    goalTextDirectory.value = app.goalTextDirectoryFor(endpoint.value)
  }
  attachmentDirectory.oninput = historyDirectory.oninput = clearEndpointError
  goalTextDirectory.oninput = clearEndpointError
  connectionForm.onsubmit = async event => {
    event.preventDefault()
    if (pendingConnectionTest || !connectionDialog.open) return
    clearEndpointError()
    const compression = useCompression.checked
    let prepared: ReturnType<AppState['prepareEndpoint']>
    try {
      prepared = app.prepareEndpoint(endpoint.value, attachmentDirectory.value, historyDirectory.value,
        compression, goalTextDirectory.value, policies.connectionChoice())
    } catch (error) {
      endpointError.textContent = error instanceof Error ? error.message : String(error)
      const field = endpointError.textContent.includes('SQLite history directory') ? historyDirectory
        : endpointError.textContent.includes('attachment directory') ? attachmentDirectory
          : endpointError.textContent.includes('Goal text directory') ? goalTextDirectory : endpoint
      if (mobile.matches) showSettingsCategory(field === endpoint ? 'connection' : 'history')
      field.setAttribute('aria-invalid', 'true')
      field.focus()
      return
    }
    if (canUseSharedWorker?.() && new URL(prepared.target).origin !== pageSocketOrigin &&
        !(app.connection === 'connected' && new URL(app.connectionEndpoint).href === prepared.target)) {
      const test = pendingConnectionTest = new AbortController()
      setConnectionTestWaiting(true)
      const result = await testWebSocket(prepared.target, compression, test.signal)
      if (pendingConnectionTest !== test || !connectionDialog.open) return
      pendingConnectionTest = undefined
      setConnectionTestWaiting(false)
      if (result !== 'opened') {
        const reason = result === 'timeout' ? 'The WebSocket test timed out after 60 seconds.' : 'The WebSocket test could not connect.'
        endpointError.textContent = `${reason} Check the WebSocket URL, that App Server is running, and your browser's site permissions.`
        return
      }
    }
    prepared.save()
    connectionDialog.close()
    if (!demo) void app.connect('settings')
  }
  metadataRefresh.onclick = () => app.refreshHistoricalMetadata(true)
  older.onclick = () => { void app.loadOlder() }
  retry.onclick = () => { if (app.activeId) void app.select(app.activeId) }
  confirmHistory.onclick = () => app.confirmHistoryReview()
  refreshThreadProviders.onclick = () => { void app.refreshProviders() }
  stop.onclick = () => { if (!newDraft) void app.stop() }
  draft.oninput = () => {
    preserveBottom(resizeComposer)
    if (newDraft) {
      if (app.creating) return
      newDraft.body = draft.value
      renderControls()
    } else app.draft = draft.value
  }
  let composingDraft = false
  draft.addEventListener('compositionstart', () => { composingDraft = true })
  draft.addEventListener('compositionend', () => { composingDraft = false })
  draft.addEventListener('keydown', event => {
    if (demo || event.key !== 'Enter' || event.defaultPrevented || event.shiftKey || event.ctrlKey || event.altKey
      || event.metaKey || composingDraft || event.isComposing || event.keyCode === 229 || composerView === 'expanded') return
    event.preventDefault()
    if (event.repeat) return
    const action = [sendNew, send, steer].find(button => !button.hidden)
    if (action && !action.disabled) action.click()
  })
  composer.onsubmit = event => event.preventDefault()
  send.onclick = () => {
    if (!newDraft) void app.submit()
    if (composerView === 'expanded') setComposerView('normal')
    else if (app.activeId && app.submitting.has(app.activeId)) draft.focus({ preventScroll: true })
  }
  steer.onclick = () => {
    if (!newDraft) void app.steer()
    if (composerView === 'expanded') setComposerView('normal')
    else if (app.activeId && app.steering.has(app.activeId)) draft.focus({ preventScroll: true })
  }
  function renderNewThread() {
    const draft = newDraft!
    const { status, stale, error, records } = app.projects
    const project = status === 'ready' && !stale ? records.get(draft.project) : undefined
    const unavailable = !!draft.project && !project
    const choices = projectOptions(app, 'Unassigned', draft.project)
    const signature = JSON.stringify(choices.map(option => [option.value, option.text]))
    if (signature !== optionsSignature) {
      optionsSignature = signature
      newThreadProject.replaceChildren(...choices)
    }
    newThreadProject.value = draft.project
    const location = draft.cwd(project?.roots[0]?.path, app.lastWorkspace)
    if (directory.value !== location) directory.value = location
    const starts = workspaceStarts(app, draft.project)
    const context = JSON.stringify([app.connection, draft.project, starts, unavailable])
    if (context !== workspaceContext) {
      workspaceContext = context
      workspace.reset(starts, app.connection === 'connected' && !unavailable)
      if (unavailable && stale && app.connection === 'connected') queueMicrotask(() => { void app.loadProjects() })
    }

    const message = !unavailable ? '' : status === 'loading' || (status === 'ready' && stale) ? 'Loading the linked project…'
      : status === 'ready' ? 'The linked project was not found on this App Server.'
        : `Could not load the linked project. ${error}`.trim()
    projectStatus.textContent = message
    projectStatus.hidden = !message
    retryProjects.hidden = !unavailable || status === 'loading'
    retryProjects.disabled = app.connection !== 'connected'
    newFields.disabled = app.creating
    policies.renderNew(draft)
    composerSettings.renderNew(providers.renderNew())
    createEmpty.disabled = app.connection !== 'connected' || app.creating || app.threadStartUnconfirmed
      || cancelingNewThread || unavailable || !isAbsoluteWorkspace(location, app.platformFamily) || !providers.validNew()
    sendNew.disabled = createEmpty.disabled || !draft.body.trim()
    const feedback = app.creating ? 'Creating thread…' : draft.error || (location && !isAbsoluteWorkspace(location, app.platformFamily)
      ? 'Enter an absolute path on the App Server host.' : '')
    if (createError.textContent !== feedback) createError.textContent = feedback
    createError.classList.toggle('error', !app.creating)
    createError.setAttribute('role', app.creating ? 'status' : 'alert')
    createError.hidden = !feedback
  }

  function leaveNewThread() {
    if (cancelingNewThread || !newThreadRoute || location.hash !== newThreadRoute.hash) return
    cancelingNewThread = true
    renderControls()
    navigation.cancelNew()
  }

  directory.oninput = () => {
    if (!newDraft || app.creating) return
    newDraft.setDirectory(directory.value)
    newDraft.error = ''
    renderControls()
  }
  newThreadProject.onchange = () => {
    if (!newDraft || app.creating) return
    newDraft.project = newThreadProject.value
    newDraft.error = ''
    renderControls()
  }
  toggleNewSettings.onclick = () => {
    const expanded = toggleNewSettings.getAttribute('aria-expanded') !== 'true'
    toggleNewSettings.setAttribute('aria-expanded', String(expanded))
    if (!expanded) composerSettings.closeProvider()
  }
  function navigateNewThread(target: NewThreadTarget) {
    navigation.openNew(target)
    sidebar.showDrawer(false, heading)
  }
  for (const link of create) {
    const preventDisabledLink = (event: MouseEvent) => {
      if (link.getAttribute('aria-disabled') === 'true') event.preventDefault()
    }
    link.addEventListener('click', preventDisabledLink)
    link.addEventListener('auxclick', preventDisabledLink)
    onPrimaryLink(link, () => navigateNewThread(createTarget))
  }
  retryProjects.onclick = () => { void app.loadProjects() }
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || event.defaultPrevented || standby.active || sidebar.drawerOpen
      || document.querySelector('dialog:modal')) return
    const target = event.target
    if (composerTools.open && (composerView === 'expanded' || (target instanceof Node && composer.contains(target)))) {
      event.preventDefault()
      composerTools.open = false
      composerToolsTrigger.focus()
    } else if (composerView === 'expanded') {
      event.preventDefault()
      setComposerView('normal')
    } else if (newDraft && target instanceof Node && layout.contains(target)) leaveNewThread()
  })

  async function createFromComposer(send: boolean) {
    const route = newThreadRoute
    const body = newDraft
    const endpoint = app.connectionEndpoint
    const current = () => !cancelingNewThread && app.connectionEndpoint === endpoint && newThreadRoute === route
      && !!route && location.hash === route.hash
    if (!body || !current() || (send ? sendNew.disabled : createEmpty.disabled)) return
    body.error = ''
    if (send && composerView === 'expanded') setComposerView('normal')
    await app.create(directory.value, body.project || undefined, { ...providers.choice(), policies: body.policies }, current, {
      text: body.body, send,
      transferred: () => {
        body.clear()
        if (current() && composerView !== 'normal') setComposerView('normal', false)
      },
      failed: message => {
        body.error = message
        if (send) failedSendDrafts.add(body)
        if (body !== newDraft || cancelingNewThread || app.connectionEndpoint !== endpoint || location.hash !== route?.hash) return
        if (!restoreFailedSendComposer()) renderControls()
      },
    })
  }
  sendNew.onclick = () => { void createFromComposer(true) }
  createEmpty.onclick = () => { void createFromComposer(false) }
  for (const button of standbyControls) button.onclick = () => {
    if (standby.active || document.querySelector('dialog:modal')) return
    standbyTrigger = button.hidden || button.closest('[hidden]') ? sidebar.options.trigger : button
    standbyPosition = timeline.readingPosition(conversationVisible())
    cancelStreamingFrame()
    closePickers()
    resetFileSession()
    standby.enter()
    timeline.setRenderersActive(false)
    layout.hidden = true
    standbyScreen.hidden = false
    resume.focus()
  }
  openNewTab.onclick = () => {
    const url = new URL(location.href)
    url.hash = ''
    window.open(url.href, '_blank', 'noopener')
  }
  resume.onclick = () => {
    if (!standby.active) return
    standby.leave()
    standbyScreen.hidden = true
    layout.hidden = false
    const thread = app.activeId ? JSON.stringify([app.connectionEndpoint, app.activeId]) : undefined
    if (thread !== renderedThread) {
      if (renderedThread && standbyPosition) {
        historyPositions.set(renderedThread, { top: standbyPosition.top, operations: timeline.openOperations() })
      }
      renderedThread = thread
      const position = thread ? historyPositions.get(thread) : undefined
      restoreTop = position?.top
      standbyPosition = undefined
      metadataControls.open = false
      timeline.reset(position?.operations, thread)
    }
    const { id, message, newThread } = displayedRoute
    renderRoute(id, message, newThread, false)
    sidebar.update()
    renderThreads()
    approvals.render()
    userInput.render()
    if (!newDraft) composerSettings.render()
    showSettingsCategory()
    renderBrowserNotifications()
    renderConnectionDiagnostics()
    timeline.refresh(app.active, app.historyMetadata?.snapshot, standbyPosition, () => {
      renderControls()
      updateViewport()
      standby.flush()
    })
    timeline.setRenderersActive(app.connection === 'connected')
    restoreHistoryPosition()
    recordResponseDom(undefined, undefined, true)
    standbyPosition = undefined
    clearFavicon?.()
    const target = standbyTrigger.getClientRects().length && !standbyTrigger.closest('[inert]') ? standbyTrigger : heading
    target.focus({ preventScroll: true })
    scheduleRequestDisplay()
  }
  navigation.initialize()
  renderThreads()
  renderControls()
  updateViewport()
}
