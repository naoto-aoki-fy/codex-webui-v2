import { ThreadCatalogs } from './thread-catalogs.ts'
import { SkillCatalogs, type SkillList } from './skills.ts'
import { ThreadMcp } from './thread-mcp.ts'
import { BackgroundTerminals } from './background-terminals.ts'
import type { ReviewTarget } from '../protocol/generated/v2/ReviewTarget.ts'
import { ConnectionDetails } from './connection-details.ts'
import { structuredTurnErrorMessage } from '../codex/turn-errors.ts'
import { runConfiguration } from '../codex/run-configuration.ts'
import {
  matchesSandboxPreset, readPolicySelection, resolveNewThreadPolicies, sandboxMode, sandboxSelection, turnPolicySettings,
  type NewThreadPolicies, type PolicySelection,
} from '../codex/policies.ts'
import { defaultWriteError, providerError, providerErrorMessage, providerLabel, type ProviderError, type ProviderList } from '../codex/providers.ts'
import {
  CodexClient, userInputAnswers, type Approval, type ApprovalDecision, type SkillSelection, type UserInputAnswers, type UserInputRequest,
} from '../codex/client.ts'
import { HistoryCommand, historyOS, historyPath, type HistoryOS } from '../history/command.ts'
import { HistoryLoading } from '../history/loading.ts'
import { timestampMs, unavailableInProgressMetadata } from '../history/metadata.ts'
import { isThreadId } from '../codex/wire.ts'
import type { ConnectionIntent } from '../transport/shared-messages.ts'
import { SqliteSidebar, type SqliteThreadFilters } from '../codex/sqlite-thread-list.ts'
import type { RequestId, ServerNotification, ServerRequest } from '../protocol/generated/mvp.ts'
import type { CollaborationModeMask } from '../protocol/generated/v2/CollaborationModeMask.ts'
import type { Model } from '../protocol/generated/v2/Model.ts'
import type { ProjectSortKey } from '../protocol/generated/v2/ProjectSortKey.ts'
import type { Thread } from '../protocol/generated/v2/Thread.ts'
import type { ThreadGoalStatus } from '../protocol/generated/v2/ThreadGoalStatus.ts'
import type { ThreadItem } from '../protocol/generated/v2/ThreadItem.ts'
import { RpcRemoteError } from '../rpc/client.ts'
import { Preferences } from '../storage/preferences.ts'
import { ForkAttempts } from '../storage/fork-attempts.ts'
import { parseWebSocketEndpoint, WebSocketOpenError, type Transport } from '../transport/websocket.ts'
import { readComposerPreferences, resolveComposer, type ComposerPreferences, type EffectiveSettings } from './composer.ts'
import {
  cwdOrders, forkTitle, pinnedSectionId, sidebarViews, threadListSort, threadOrders, threadTitle, ThreadLists, ThreadPage,
  type CwdOrder, type ListKind, type SearchScope, type SidebarView, type ThreadOrder,
} from './thread-lists.ts'
import { Conversation, isTerminalTurn, type Compaction, type GoalState, type HistoryPage, type TurnView } from './conversation.ts'
import { readReconnectHistory } from './reconnect-history.ts'
import { DirectoryThreads } from './directory-threads.ts'
import type { TurnsPage } from '../protocol/generated/v2/TurnsPage.ts'
import type { ThreadItemEntry } from '../protocol/generated/v2/ThreadItemEntry.ts'
import { absoluteCommandPath, WorkspaceFilesystem } from '../workspace/filesystem.ts'
import { uploadedPathReference } from '../codex/workspace-path.ts'
import { Attachments, savedAttachments } from './attachments.ts'
import { MessageDrafts, uniqueSkills } from './message-drafts.ts'
import { Projects, type ProjectAction } from './projects.ts'
import { isAbsoluteWorkspace, workspaceFromUri } from '../codex/workspace-path.ts'
import { ResponseLog } from '../diagnostics/response-log.ts'
import { validGoalDirectory, validGoalText } from '../goals/goal-texts.ts'
import { SubagentProgress, subagentTargets } from './subagents.ts'

type Status = 'disconnected' | 'connecting' | 'connected'
type SubagentList = {
  targetId?: string
  open: boolean
  status?: 'loading' | 'ready' | 'error'
  ids?: string[]
  turns?: Map<string, ReturnType<SubagentProgress['recordTurnSummary']>>
  refreshPending?: boolean
}
type Change =
  | { type: 'controls' | 'threads' | 'selection' | 'requests' | 'composer' | 'diagnostics' | 'subagents' }
  | { type: 'metadata'; modeTurns?: ReadonlySet<string> }
  | { type: 'defaultWebSocketOpenFailure' }
  | { type: 'notification'; threadId: string; kind: 'completed' | 'failed' | 'interrupted' | 'approval' | 'question' }
  | { type: 'history'; threadId: string; pageTurnIds?: string[] }
  | { type: 'reconnecting'; retiredReads: ReadonlyMap<string, readonly string[]> }
  | { type: 'historySync'; threadId: string; itemsByTurn: ReadonlyMap<string, readonly string[]> }
  | { type: 'historyItems'; threadId: string; turnId: string; itemId?: string }
  | { type: 'turn'; threadId: string; turnId: string }
  | { type: 'plan'; threadId: string; turnId: string }
  | { type: 'item'; threadId: string; turnId: string; itemId: string; streaming?: boolean }

type GoalChange = { objective?: string; tokenBudget?: number | null; status?: ThreadGoalStatus }
const unconfirmedGoalMessage = 'Goal change unconfirmed. Refresh the goal before trying again.'
const sendStorageError = 'Could not save the message in browser storage. Free up space or allow local storage before sending.'

export type ThreadAction = 'rename' | 'archive' | 'restore' | 'pin' | 'unpin' | 'read' | 'unread' | 'project'

type Catalog = { status: 'loading' | 'ready' | 'error'; models: Model[]; providerError?: ProviderError }
type ProviderDiscovery = { status: 'loading' | 'ready' | 'error' | 'unavailable'; list?: ProviderList }
type NewThreadChoice = Pick<ComposerPreferences, 'modelId' | 'effort'> & { provider?: string; policies?: NewThreadPolicies }
type FirstMessage = {
  text: string
  send: boolean
  transferred: () => void
  failed: (message: string) => void
}
type ForkHistoryCheck = { subscribed: boolean; cutoff?: string; newestId?: string }
type ForkRetry = { readonly cutoff?: string; readonly pending: readonly string[] }
type ForkWarning = { message: string; destinationId?: string; retry?: ForkRetry }
export type ForkToast = { readonly sourceName: string; readonly destinationId: string }
const uncertainForkMessage = 'App Server may have created the fork. Review the thread list before explicitly forking again.'
const forkStorageError = 'Could not record fork status in browser storage. Allow local storage or free up space before forking.'

function isNewHistoryMessage(turn: TurnView, item: ThreadItem) {
  return (item.type === 'agentMessage' || item.type === 'userMessage') && turn.items.get(item.id)?.item?.type !== item.type
}

function awaitsRequest({ status }: Thread) {
  return status.type === 'active' && status.activeFlags.some(flag =>
    flag === 'waitingOnApproval' || flag === 'waitingOnUserInput')
}

type ComposerSelection = { raw: string; localOnly?: boolean; legacyProvider?: string }

type DemoScenario = { threadIds: readonly [string, string]; question: string }

export class AppState {
  readonly responseLog = new ResponseLog()
  connection: Status = 'disconnected'
  error = ''
  private initialized = false
  private sqliteSidebar?: SqliteSidebar
  private directories?: DirectoryThreads
  activeId: string | null
  creating = false
  threadStartUnconfirmed = false
  forking?: string
  forkWarning?: ForkWarning
  forkToast?: ForkToast
  platformFamily = ''
  historyHostOS?: HistoryOS
  projects: Projects
  threadLists = new ThreadLists()
  private regularThreadSort: NonNullable<ReturnType<typeof threadListSort>> = threadOrders['updated-desc']
  pinnedAvailable = false
  private pinnedKnown = false
  pinnedError = ''
  archivedView = false
  search: { term: string; scope: SearchScope; projectId?: string } = { term: '', scope: 'titles' }
  threadActionError = ''
  readonly threadActionErrors = new Map<string, { action: ThreadAction; message: string }>()
  private readonly acknowledgedSectionMoves = new Map<string, string | null>()
  readonly pendingThreadActions = new Map<string, ThreadAction>()
  readonly blockedThreadActions = new Map<string, ThreadAction>()
  get threads() { return this.threadLists.metadata }
  readonly requests = new Map<RequestId, ServerRequest>()
  connectionDetails?: ConnectionDetails
  private terminals?: BackgroundTerminals
  private mcp?: ThreadMcp
  private toolCatalogs?: ThreadCatalogs
  private skillsSession?: SkillCatalogs
  private readonly uncertainSkillEndpoints = new Set<string>()
  mcpReload: 'pending' | 'unconfirmed' | 'done' | 'unsupported' | undefined
  private terminalStops = new Set<string>()
  private readonly unconfirmedTerminalStops = new Set<string>()
  providers: ProviderDiscovery = { status: 'unavailable' }
  changingDefaultProvider = false
  defaultProviderFeedback = ''
  providerFilter = ''
  private readonly removedProviders = new Set<string>()
  private readonly catalogs = new Map<string | undefined, Catalog>()
  private modes: CollaborationModeMask[] = []
  modesStatus: 'unavailable' | 'loading' | 'ready' = 'unavailable'
  readonly steering = new Set<string>()
  private readonly messageDrafts: MessageDrafts
  private readonly attachmentDrafts: Attachments
  private filesystem?: WorkspaceFilesystem
  historyMetadata?: HistoryLoading
  private readonly reroutes = new Set<string>()
  private reroutesOverflowed = false
  private readonly composerSelections = new Map<string, ComposerSelection>()
  readonly submitting = new Set<string>()
  readonly interrupting = new Map<string, string>()
  private conversations = new Map<string, Conversation>()
  private readonly subagentProgress = new SubagentProgress()
  subagents: SubagentList = { open: false }
  private readonly settledRequests = new Map<RequestId, string | null>()
  private readonly completedTurnEvents = new Set<string>()
  private readonly listeners = new Set<(change: Change) => void>()
  private client?: CodexClient
  private readonly savedItemReads = new Map<TurnView, Promise<void>>()
  private fullHistoryReads = new WeakMap<HistoryPage, Promise<void>>()
  private visibleHistoryTurns: string[] = []
  private selectionRevision = 0
  private forkSourceRevision = 0
  private readOnOpen?: { id: string; displayed: boolean; checking?: boolean }
  private readonly forkHistoryChecks = new Map<string, ForkHistoryCheck>()
  private historyEndpoint?: string
  private sidebarHistoryDirectory?: string
  private historySource?: string
  private sidebarRefreshOnConnect = false
  private endpoint: string
  private destinationRevision = 0

  constructor(
    private readonly transport: (endpoint: string, useCompression: boolean, intent: ConnectionIntent) => Transport,
    private readonly preferences = new Preferences(),
    private readonly defaultEndpoint = '/codex/ws',
    readonly demo?: DemoScenario,
  ) {
    this.messageDrafts = new MessageDrafts(preferences)
    this.attachmentDrafts = new Attachments(() => this.emit({ type: 'controls' }), this.messageDrafts)
    this.endpoint = preferences.get('endpoint')
    this.activeId = demo?.threadIds[0] ?? this.savedSelection()
    if (demo) this.setDraft(demo.threadIds[0], demo.question)
    this.projects = new Projects(this.savedProjectSort())
  }

  get customEndpoint() { return this.endpoint }
  get connectionEndpoint() { return this.endpoint || this.defaultEndpoint }
  get connectionDiagnostics() {
    const filesystem = this.workspaceFilesystem
    return {
      status: this.connection, socket: this.client?.socketInfo, responseTime: this.client?.latestResponseTime,
      appServerVersion: this.client?.appServerVersion, runtime: filesystem?.capabilities?.runtime,
    }
  }
  get notificationDestinationRevision() { return this.destinationRevision }
  get browserNotifications() {
    return this.preferences.get(this.preferenceKey('browser-notifications')) === 'enabled'
  }

  setBrowserNotifications(enabled: boolean) {
    this.preferences.set(this.preferenceKey('browser-notifications'), enabled ? 'enabled' : '')
  }

  get attachmentDirectory() { return this.preferences.get(this.preferenceKey('attachment-directory')) }

  attachmentDirectoryFor(input: string) {
    try {
      return this.preferences.get(this.preferenceKey('attachment-directory', parseWebSocketEndpoint(input) || this.defaultEndpoint))
    } catch { return '' }
  }

  get historyDirectory() { return this.preferences.get(this.preferenceKey('history-directory')) }

  get goalTextDirectory() { return this.goalTextDirectoryFor(this.endpoint) }

  goalTextDirectoryFor(input: string) {
    try {
      return this.preferences.get(this.preferenceKey('goal-text-directory', parseWebSocketEndpoint(input) || this.defaultEndpoint))
    } catch { return '' }
  }

  get goalTextCommands() { return this.connection === 'connected' ? this.client?.commands : undefined }

  historyDirectoryFor(input: string) {
    try {
      return this.preferences.get(this.preferenceKey('history-directory', parseWebSocketEndpoint(input) || this.defaultEndpoint))
    } catch { return '' }
  }

  useCompressionFor(input: string) {
    try {
      return this.useCompression(parseWebSocketEndpoint(input) || this.defaultEndpoint)
    } catch { return true }
  }

  private useCompression(endpoint: string) {
    return this.preferences.get(this.preferenceKey('websocket-compression', endpoint)) !== 'disabled'
  }

  private readNewThreadPolicies(endpoint: string) {
    try {
      return readPolicySelection(JSON.parse(this.preferences.get(this.preferenceKey('new-thread-policies', endpoint))))
    } catch { return {} }
  }

  get newThreadPolicies() { return this.readNewThreadPolicies(this.connectionEndpoint) }

  newThreadPoliciesFor(input: string) {
    try {
      return this.readNewThreadPolicies(parseWebSocketEndpoint(input) || this.defaultEndpoint)
    } catch { return {} }
  }

  prepareEndpoint(input: string, directory?: string, historyDirectory?: string, useCompression?: boolean, goalTextDirectory?: string,
    policies?: PolicySelection,
  ) {
    const endpoint = parseWebSocketEndpoint(input)
    if (directory && !absoluteCommandPath(directory)) throw new Error('Use a normalized absolute Linux path for the attachment directory.')
    if (historyDirectory && !historyPath(historyDirectory, 'linux') && !historyPath(historyDirectory, 'windows')) {
      throw new Error('Use a normalized absolute path for the SQLite history directory.')
    }
    if (goalTextDirectory !== undefined && !validGoalDirectory(goalTextDirectory)) {
      throw new Error('Use an absolute Linux path for the Goal text directory.')
    }
    return {
      target: endpoint || this.defaultEndpoint,
      save: () => this.saveEndpoint(endpoint, directory, historyDirectory, useCompression, goalTextDirectory, policies),
    }
  }

  private saveEndpoint(endpoint: string, directory?: string, historyDirectory?: string, useCompression?: boolean,
    goalTextDirectory?: string, policies?: PolicySelection,
  ) {
    if (this.demo) return
    if (endpoint !== this.endpoint) {
      const changedDestination = (endpoint || this.defaultEndpoint) !== this.connectionEndpoint
      if (changedDestination) this.destinationRevision++
      this.endpoint = endpoint
      this.preferences.set('endpoint', endpoint)
      this.activeId = this.savedSelection()
      this.archivedView = false
      this.search = { term: '', scope: 'titles' }
      this.providerFilter = ''
      if (changedDestination) this.leaveForkSource()
    }
    if (directory !== undefined) this.preferences.set(this.preferenceKey('attachment-directory'), directory)
    if (historyDirectory !== undefined) this.preferences.set(this.preferenceKey('history-directory'), historyDirectory)
    if (goalTextDirectory !== undefined) this.preferences.set(this.preferenceKey('goal-text-directory'), goalTextDirectory)
    if (useCompression !== undefined) {
      this.preferences.setShared(this.preferenceKey('websocket-compression'), useCompression ? '' : 'disabled')
    }
    if (policies !== undefined) this.preferences.setShared(this.preferenceKey('new-thread-policies'),
      JSON.stringify(readPolicySelection(policies)))
  }

  private savedSelection() {
    const id = this.preferences.get(this.preferenceKey('selected'))
    return isThreadId(id) ? id : null
  }

  private savedProjectSort(): ProjectSortKey {
    return this.preferences.get(this.preferenceKey('projectSort')) === 'position' ? 'position' : 'recencyAt'
  }

  get sidebarView(): SidebarView {
    const saved = this.preferences.get(this.preferenceKey('sidebarView'))
    return sidebarViews.find(view => view === saved) ?? 'cwd'
  }

  get threadOrder(): ThreadOrder {
    const saved = this.preferences.get(this.preferenceKey('threadOrder'))
    return Object.hasOwn(threadOrders, saved) ? saved as ThreadOrder : 'updated-desc'
  }

  get cwdOrder(): CwdOrder {
    const saved = this.preferences.get(this.preferenceKey('cwdOrder'))
    return cwdOrders.find(order => order === saved) ?? 'recent'
  }

  setSidebarView(view: SidebarView) {
    if (this.sidebarView === view) return
    this.preferences.set(this.preferenceKey('sidebarView'), view)
    this.openOrdinarySidebar()
    this.emit({ type: 'threads' })
  }

  setThreadOrder(order: ThreadOrder) {
    if (this.threadOrder === order) return
    this.preferences.set(this.preferenceKey('threadOrder'), order)
    const sort = threadListSort(order)
    const refresh = (sort && sort !== this.regularThreadSort) || this.sqliteSidebar
    if (sort) this.regularThreadSort = sort
    const directoryRefresh = this.directories?.resetThreadOrder()
    if (refresh && this.client && this.initialized) {
      const ordinaryRefresh = this.refreshThreadList('ordinary')
      if (!this.usesDirectoryLists) return ordinaryRefresh
      this.emit({ type: 'threads' })
      return directoryRefresh ?? ordinaryRefresh
    }
    this.emit({ type: 'threads' })
  }

  setCwdOrder(order: CwdOrder) {
    if (this.cwdOrder === order) return
    this.preferences.set(this.preferenceKey('cwdOrder'), order)
    this.emit({ type: 'threads' })
  }

  ordinaryThreadIds(view = this.sidebarView) {
    const ids = new Set(this.threadLists.pages.ordinary.ids)
    if (view === 'projects') {
      for (const page of this.projects.pages.values()) {
        for (const id of page.ids) ids.add(id)
      }
    }
    return this.threadLists.ordinaryIds(ids, this.pinnedAvailable).filter(id => this.matchesProvider(id))
  }

  private preferenceKey(key: string, endpoint = this.connectionEndpoint) {
    // Keep the existing keys for the same-origin endpoint.
    return endpoint === this.defaultEndpoint ? key
      : `endpoint:${encodeURIComponent(endpoint)}:${key}`
  }

  subscribe(listener: (change: Change) => void) {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private emit(change: Change) {
    if (change.type === 'history' && change.threadId === this.activeId && change.pageTurnIds === undefined) {
      this.responseLog.reset('history-reload', change.threadId)
    }
    if (change.type === 'selection' || ((change.type === 'turn' || change.type === 'history' || change.type === 'historySync')
      && change.threadId === this.activeId)) this.syncInProgressMetadata()
    if (change.type === 'selection' || ((change.type === 'history' || change.type === 'historySync' || change.type === 'historyItems')
      && change.threadId === this.activeId)) this.subagentProgress.useHistory(this.active)
    for (const listener of this.listeners) listener(change)
    if (change.type === 'controls' || change.type === 'selection' || change.type === 'composer' || change.type === 'history') {
      this.checkDraftSkills()
    }
    if (change.type === 'selection' || (change.type === 'history' && change.threadId === this.activeId)) {
      this.refreshHistoricalMetadata(false, change.type === 'history' ? change.pageTurnIds : undefined)
    }
  }

  refreshHistoricalMetadata(invalidate = false, pageTurnIds?: string[], onlyTargets = false) {
    if (invalidate) {
      this.historyMetadata?.clear()
      this.syncInProgressMetadata()
      this.emit({ type: 'metadata' })
    }
    if (this.activeId && this.active && !this.active.reconnectMetadataRefresh) {
      this.historyMetadata?.request(this.activeId, this.active, this.historyDirectory, pageTurnIds, onlyTargets)
    }
  }

  private syncInProgressMetadata() {
    if (this.active?.reconnectMetadataRefresh) return
    this.historyMetadata?.syncInProgress(this.activeId, this.active, this.historyDirectory)
  }

  inProgressMetadata(turnId: string) {
    if (!this.activeId || !this.initialized) return
    const metadata = this.historyMetadata
      ? this.historyMetadata.inProgress(this.activeId, turnId)
      : unavailableInProgressMetadata(turnId)
    if (metadata && (this.active?.turns.get(turnId)?.modelRerouted
      || this.reroutes.has(JSON.stringify([this.activeId, turnId])))) {
      return { ...metadata, model: { status: 'conflict' as const } }
    }
    return metadata
  }

  historicalModelConflict(ownerId: string, turnId: string) {
    return this.reroutesOverflowed || this.reroutes.has(JSON.stringify([ownerId, turnId]))
  }

  conversation(threadId: string) {
    let conversation = this.conversations.get(threadId)
    if (!conversation) {
      conversation = new Conversation()
      this.conversations.set(threadId, conversation)
    }
    return conversation
  }

  get active() {
    return this.activeId ? this.conversations.get(this.activeId) : undefined
  }

  isRunning(id: string) {
    const live = this.conversations.get(id)
    return !!(live?.running || live?.serverActive || this.submitting.has(id) || this.steering.has(id))
  }

  get approvals() {
    return new Map([...this.requests].filter((entry): entry is [RequestId, Approval] =>
      entry[1].method !== 'item/tool/requestUserInput'))
  }

  get activeProvider() {
    return this.active?.execution.modelProvider
      ?? (this.activeId ? this.threadLists.displayThread(this.activeId)?.modelProvider : undefined)
  }

  providerLabel(id: string) { return providerLabel(this.providers.list, id) }

  get catalog() { return this.activeId ? this.catalogs.get(this.activeProvider) : undefined }

  get activeProviderIssue() {
    const error = this.active?.providerError ?? this.catalog?.providerError
      ?? (this.activeProvider && this.removedProviders.has(this.activeProvider) ? 'modelProviderNotConfigured' : undefined)
    return error ? providerErrorMessage(error) : ''
  }

  async refreshProviders() {
    if (this.changingDefaultProvider) return
    const client = this.client
    if (!client || !this.initialized) return
    await this.discoverProviders(client)
    if (this.client === client && this.activeId && this.active?.providerError) {
      void this.resume(this.activeId)
    }
  }

  private async discoverProviders(client: CodexClient, invalidate = true) {
    const snapshot: ProviderDiscovery = { status: 'loading', list: this.providers.list }
    this.providers = snapshot
    this.emit({ type: 'threads' })
    try {
      const list = await client.listProviders()
      if (this.client !== client || this.providers !== snapshot) return
      this.providers = { status: 'ready', list }
      if (snapshot.list && list.defaultProviderId !== snapshot.list.defaultProviderId) {
        this.connectionDetails?.providerCapabilities.reset()
      }
      const marker = this.preferenceKey('default-provider-unconfirmed')
      if (this.preferences.get(marker)) {
        this.preferences.set(marker, '')
        if (!this.changingDefaultProvider) {
          this.defaultProviderFeedback = `Effective default confirmed as ${this.providerLabel(list.defaultProviderId)}.`
        }
      }
      for (const provider of snapshot.list?.data ?? []) {
        if (provider.id !== list.defaultProviderId && !list.data.some(entry => entry.id === provider.id)) {
          this.removedProviders.add(provider.id)
        }
      }
      for (const { id } of list.data) this.removedProviders.delete(id)
      this.removedProviders.delete(list.defaultProviderId)
      if (invalidate) {
        const active = this.activeProvider
        const previous = this.catalogs.get(active)
        this.catalogs.clear()
        if (active && previous?.providerError) {
          this.catalogs.set(active, { status: 'error', models: [], providerError: previous.providerError })
        }
        if (this.activeId && active) void this.refreshModels(active, true)
      }
      return list
    } catch (error) {
      if (this.client !== client || this.providers !== snapshot) return
      this.providers = {
        status: error instanceof RpcRemoteError && error.methodNotFound ? 'unavailable' : 'error',
        list: snapshot.list,
      }
    } finally {
      if (this.client === client) this.emit({ type: 'threads' })
    }
  }

  get canSetDefaultProvider() {
    return this.connection === 'connected' && this.providers.status === 'ready'
      && !!this.providers.list?.canChangeDefault && !this.changingDefaultProvider
      && !this.preferences.get(this.preferenceKey('default-provider-unconfirmed'))
  }

  async setDefaultProvider(id: string, expected: ProviderList) {
    const client = this.client
    if (!client || !this.canSetDefaultProvider || this.providers.list !== expected
      || expected.defaultProviderId === id || !expected.data.some(provider => provider.id === id)) return
    const uncertain = this.preferenceKey('default-provider-unconfirmed')
    this.changingDefaultProvider = true
    this.connectionDetails?.providerCapabilities.reset()
    this.defaultProviderFeedback = 'Updating the App Server default…'
    this.preferences.set(uncertain, 'true')
    this.emit({ type: 'controls' })
    let feedback = ''
    try {
      if (await client.setDefaultProvider(id) === 'okOverridden') {
        feedback = 'The saved setting is overridden by higher-precedence configuration.'
      }
    } catch (error) {
      feedback = defaultWriteError(error)
    }
    if (this.client !== client) return
    const list = await this.discoverProviders(client)
    if (this.client !== client) return
    this.changingDefaultProvider = false
    this.defaultProviderFeedback = [
      feedback || (list && list.defaultProviderId !== id ? 'App Server resolved a different default provider.' : ''),
      list ? `Effective default is ${this.providerLabel(list.defaultProviderId)}.`
        : 'Refresh providers to check the effective default before trying again.',
    ].filter(Boolean).join(' ')
    this.emit({ type: 'controls' })
  }

  get preferredProvider() { return this.preferences.get(this.preferenceKey('new-thread-provider')) || undefined }

  newThreadProviderId(provider?: string) {
    return provider ?? this.providers.list?.defaultProviderId
  }

  canUseNewThreadProvider(provider?: string) {
    return !this.changingDefaultProvider && (!provider || (this.providers.status === 'ready'
      && !!this.providers.list?.data.some(entry => entry.id === provider)))
  }

  newThreadCatalog(provider?: string) {
    const id = this.newThreadProviderId(provider)
    return id && this.providers.status === 'ready' ? this.catalogs.get(id) : undefined
  }

  newThreadChoiceError(provider?: string, modelId?: string, effort?: string | null) {
    if (!this.canUseNewThreadProvider(provider)) return 'The selected provider is unavailable.'
    const catalog = this.newThreadCatalog(provider)
    if (catalog?.providerError) return providerErrorMessage(catalog.providerError)
    if (modelId && catalog?.status !== 'ready') {
      return catalog?.status === 'error' ? 'The model catalog could not be retrieved.' : 'The model catalog is still loading.'
    }
    const model = catalog?.models.find(model => model.id === modelId)
    if (modelId && !model) return 'The selected model is unavailable for this provider.'
    if (effort == null) return
    if (!model) return 'Choose a model before setting its reasoning effort.'
    if (!model.supportedReasoningEfforts?.some(option => option.reasoningEffort === effort)) {
      return 'The selected reasoning effort is unavailable for this model.'
    }
  }

  loadNewThreadCatalog(provider?: string, retry = false) {
    const id = this.newThreadProviderId(provider)
    if (id && this.providers.status === 'ready' && this.canUseNewThreadProvider(provider)) {
      return this.refreshModels(id, retry)
    }
  }

  newThreadPreferences(provider?: string) {
    const id = this.newThreadProviderId(provider)
    return id ? readComposerPreferences(this.preferences.get(this.preferenceKey(`new-thread-composer.${id}`))) : {}
  }

  private composerSelection(key: string): ComposerSelection {
    const current = this.composerSelections.get(key)
    if (current) return current
    const selection = { raw: this.preferences.readShared(key) ?? this.preferences.get(key) }
    this.composerSelections.set(key, selection)
    return selection
  }

  private refreshComposerSelection(key: string) {
    const current = this.composerSelection(key)
    if (current.localOnly) return false
    const raw = this.preferences.readShared(key)
    if (raw === undefined || raw === current.raw) return false
    const changed = JSON.stringify(readComposerPreferences(raw)) !== JSON.stringify(readComposerPreferences(current.raw))
    this.composerSelections.set(key, { raw, legacyProvider: changed ? this.active?.execution.modelProvider : current.legacyProvider })
    return changed
  }

  handleComposerStorage(event: StorageEvent) {
    if (!this.activeId) return
    const key = this.preferenceKey(`composer.${this.activeId}`)
    if (this.preferences.affects(event, key) && this.refreshComposerSelection(key)) this.emit({ type: 'composer' })
  }

  private get composerPreferences() {
    if (!this.activeId) return {}
    const selection = this.composerSelection(this.preferenceKey(`composer.${this.activeId}`))
    const saved = readComposerPreferences(selection.raw)
    const provider = saved.modelProvider ?? selection.legacyProvider
    if (provider && provider !== this.activeProvider) {
      // A provider change invalidates model preferences but still requires an explicit Plan selection to be honored.
      return saved.mode === 'plan' ? { mode: saved.mode } : {}
    }
    return saved
  }

  get composerSettings() {
    const saved = this.composerPreferences
    const catalog = this.catalog
    const resolved = resolveComposer(saved, this.active?.execution ?? {},
      catalog?.models ?? [], this.modes, this.active?.fastModeEnabled ?? false)
    const planAdvertised = this.modes.some(mode => mode.mode === 'plan')
    const planNeedsModel = saved.mode === 'plan' && catalog?.status === 'ready' && this.modesStatus === 'ready'
      && planAdvertised && resolved.settings.collaborationMode?.mode !== 'plan'
    let planIssue = ''
    if (saved.mode === 'plan') {
      if (this.connection === 'disconnected') planIssue = 'Reconnect to check whether Plan can be applied.'
      else if (catalog?.status === 'error') planIssue = 'Model catalog unavailable. Retry it in Execution settings.'
      else if (this.modesStatus === 'unavailable' && this.initialized) {
        planIssue = 'Collaboration modes could not be loaded. Reconnect to retry.'
      } else if (!catalog || catalog.status === 'loading') planIssue = 'Loading model catalog…'
      else if (this.modesStatus !== 'ready') planIssue = 'Loading collaboration modes…'
      else if (!planAdvertised) planIssue = 'App Server did not advertise Plan mode. Reconnect to refresh modes.'
      else if (planNeedsModel) {
        planIssue = 'No compatible model for Plan. Change or refetch models in Execution settings.'
      }
    }
    return { ...resolved, selectedMode: saved.mode, planIssue, planNeedsModel }
  }

  get composerModelPreference() { return this.composerPreferences.modelId }

  updateComposer(values: Partial<ComposerPreferences>) {
    if (!this.activeId || this.connection !== 'connected') return
    const saved = { ...this.composerPreferences, ...values, modelProvider: this.activeProvider }
    if ('modelId' in values) {
      const current = resolveComposer(saved, this.active?.execution ?? {},
        this.catalog?.models ?? [], this.modes, this.active?.fastModeEnabled ?? false)
      saved.effort = current.effort
      if (saved.serviceTier !== 'priority' || !current.advertisedFastTier) saved.serviceTier = current.serviceTier
    }
    const key = this.preferenceKey(`composer.${this.activeId}`)
    const raw = JSON.stringify(saved)
    this.composerSelections.set(key, { raw, localOnly: !this.preferences.set(key, raw) })
    this.emit({ type: 'composer' })
  }

  retryModels() { return this.refreshModels(this.activeProvider, true) }

  private async refreshModels(provider?: string, refetch = false) {
    const client = this.client
    if (!client || !this.initialized) return
    const existing = this.catalogs.get(provider)
    if (existing && (!refetch || existing.status === 'loading')) return
    const pending: Catalog = { status: 'loading', models: [], providerError: existing?.providerError }
    this.catalogs.set(provider, pending)
    const current = () => this.client === client && this.catalogs.get(provider) === pending
    this.emit({ type: 'composer' })
    try {
      const models = await client.listModels(provider)
      if (!current()) return
      this.catalogs.set(provider, { status: 'ready', models })
    } catch (error) {
      if (!current()) return
      this.catalogs.set(provider, { status: 'error', models: [], providerError: providerError(error) ?? pending.providerError })
    }
    this.emit({ type: 'composer' })
  }

  private async refreshModes(client: CodexClient) {
    this.modesStatus = 'loading'
    this.emit({ type: 'composer' })
    try {
      const { data } = await client.listCollaborationModes()
      if (this.client !== client) return
      this.modes = data
      this.modesStatus = 'ready'
    } catch {
      if (this.client !== client) return
      this.modesStatus = 'unavailable'
    }
    this.emit({ type: 'composer' })
  }

  private async refreshFastMode(client: CodexClient, id: string, conversation: Conversation) {
    const enabled = await client.fastModeEnabled(id).catch(() => false)
    if (this.client !== client) return
    conversation.fastModeEnabled = enabled
    if (this.activeId === id) this.emit({ type: 'composer' })
  }

  threadRunConfiguration(id: string) {
    return this.connection === 'connected' ? this.conversations.get(id)?.runConfiguration : undefined
  }

  threadUsage(id: string) {
    return this.connection === 'connected' ? this.conversations.get(id)?.tokenUsage : undefined
  }

  threadCompaction(id: string) {
    return this.connection === 'connected' ? this.conversations.get(id)?.compaction : undefined
  }

  private canStartIdleOperation(id: string) {
    return id === this.activeId && this.idleThread && !this.active?.loading && !this.activeProviderIssue
      && !this.uncertainSubmission && ![...this.requests.values()].some(request => request.params.threadId === id)
  }

  canCompact(id: string) {
    return this.canStartIdleOperation(id) && this.active?.compaction?.status !== 'unsupported'
  }

  canReview(id: string) {
    return this.canStartIdleOperation(id) && this.active?.reviewStatus !== 'unsupported'
  }

  async review(id: string, target: ReviewTarget) {
    const client = this.client
    const conversation = this.active
    if (!client || !conversation || !this.canReview(id)) return false
    if ((target.type === 'baseBranch' && !target.branch.trim())
      || (target.type === 'commit' && !target.sha.trim())
      || (target.type === 'custom' && !target.instructions.trim())) return false
    this.submitting.add(id)
    conversation.reviewStatus = 'submitting'
    this.emit({ type: 'controls' })
    try {
      const turn = await client.startReview(id, target)
      if (this.client !== client || this.threadLists.isDeleted(id)) return false
      conversation.updateTurn(turn).reviewRoot = true
      conversation.reviewStatus = undefined
      this.emit({ type: 'turn', threadId: id, turnId: turn.id })
      return true
    } catch (error) {
      if (this.client === client) {
        conversation.reviewStatus = error instanceof RpcRemoteError && error.methodNotFound ? 'unsupported'
          : error instanceof RpcRemoteError && (error.code === -32600 || error.code === -32602)
            ? 'rejected' : 'unconfirmed'
      }
      return false
    } finally {
      if (this.client === client) {
        this.submitting.delete(id)
        this.emit({ type: 'controls' })
      }
    }
  }

  async compact(id: string) {
    const client = this.client
    const conversation = this.active
    if (!client || !conversation || !this.canCompact(id)) return
    const compact: Compaction = { status: 'submitting', awaitingReply: true }
    conversation.compaction = compact
    this.emit({ type: 'controls' })
    try {
      await client.compactThread(id)
      if (compact.status === 'submitting') compact.status = 'accepted'
    } catch (error) {
      if (compact.status === 'submitting') {
        compact.status = error instanceof RpcRemoteError && error.methodNotFound ? 'unsupported'
          : error instanceof RpcRemoteError && (error.code === -32600 || error.code === -32602)
            ? 'rejected' : 'unconfirmed'
      }
    } finally {
      compact.awaitingReply = false
      if (this.client === client) this.emit({ type: 'controls' })
    }
  }

  get backgroundTerminals() {
    const { client, activeId } = this
    if (!client || this.connection !== 'connected' || !activeId) return
    if (!this.terminals) {
      const current = () => this.client === client && this.terminals === state && this.activeId === activeId
      const state: BackgroundTerminals = new BackgroundTerminals(activeId, client, this.terminalStops, current,
        () => { if (this.client === client) this.emit({ type: 'controls' }) })
      if (this.unconfirmedTerminalStops.delete(activeId)) state.feedback = 'Could not confirm previous termination.'
      this.terminals = state
    }
    return this.terminals
  }

  private rememberPendingTerminalStops() {
    for (const id of this.terminalStops) this.unconfirmedTerminalStops.add(id)
  }

  get threadMcp() {
    const { client, activeId } = this
    if (!client || this.connection !== 'connected' || !activeId) return
    if (!this.mcp) {
      const current = () => this.client === client && this.mcp === state && this.activeId === activeId
      const state: ThreadMcp = new ThreadMcp(activeId, client, current,
        () => { if (this.client === client) this.emit({ type: 'controls' }) },
        () => {
          if (this.mcpReload !== 'unconfirmed') return
          this.mcpReload = undefined
          this.emit({ type: 'controls' })
        })
      this.mcp = state
    }
    return this.mcp
  }

  get threadCatalogs() {
    const { client, activeId } = this
    if (!client || this.connection !== 'connected' || !activeId) return
    const cwd = this.threads.get(activeId)?.cwd ?? ''
    if (this.toolCatalogs?.cwd !== cwd) {
      this.toolCatalogs?.reset()
      const current = () => this.client === client && this.toolCatalogs === state
        && this.activeId === activeId && (this.threads.get(activeId)?.cwd ?? '') === cwd
      const state: ThreadCatalogs = new ThreadCatalogs(activeId, cwd, client, current,
        () => { if (this.client === client) this.emit({ type: 'controls' }) })
      this.toolCatalogs = state
    }
    return this.toolCatalogs
  }

  get skillCatalogs() {
    const { client } = this
    if (!client || this.connection !== 'connected') return
    if (!this.skillsSession) {
      const current = () => this.client === client && this.connection === 'connected' && this.skillsSession === session
      const session: SkillCatalogs = new SkillCatalogs(client, current, () => {
        if (current()) this.emit({ type: 'controls' })
      }, this.uncertainSkillEndpoints.has(this.connectionEndpoint))
      this.skillsSession = session
    }
    return this.skillsSession
  }

  private retireSkillCatalogs() {
    if (this.skillsSession?.changing && this.historyEndpoint) this.uncertainSkillEndpoints.add(this.historyEndpoint)
    this.skillsSession = undefined
  }

  get threadSkills() {
    const { activeId, workspaceCwd } = this
    if (!activeId || !workspaceCwd) return
    return this.skillCatalogs?.forThread(activeId, workspaceCwd,
      () => this.activeId === activeId && this.workspaceCwd === workspaceCwd)
  }

  get canReloadMcp() {
    return this.connection === 'connected' && this.mcpReload !== 'pending'
      && this.mcpReload !== 'unconfirmed' && this.mcpReload !== 'unsupported'
  }

  async reloadMcp() {
    const client = this.client
    if (!client || !this.canReloadMcp) return
    this.mcpReload = 'pending'
    this.emit({ type: 'controls' })
    let state: AppState['mcpReload']
    try {
      await client.reloadMcp()
      state = 'done'
    } catch (error) {
      state = error instanceof RpcRemoteError && error.methodNotFound ? 'unsupported' : 'unconfirmed'
    }
    if (this.client !== client) return
    this.mcpReload = state
    this.mcp?.invalidate()
    this.emit({ type: 'controls' })
  }

  threadGoal(id: string) {
    return this.connection === 'connected' ? this.conversations.get(id)?.goal : undefined
  }

  async readGoal(id: string, source: 'automatic' | 'refresh' = 'refresh') {
    const client = this.client
    if (!client || !this.initialized || id !== this.activeId || this.threadLists.isDeleted(id)
      || (source === 'refresh' && this.connection !== 'connected')) return
    const state = this.conversation(id).goal
    if (state.read === 'loading' || state.mutation === 'pending') return
    const selection = this.selectionRevision
    const revision = ++state.revision
    const current = () => this.client === client && this.selectionRevision === selection && state.revision === revision
    state.read = 'loading'
    this.emit({ type: 'controls' })
    try {
      const goal = await client.readGoal(id)
      if (current()) {
        this.acceptGoal(state, goal)
        if (source === 'refresh') {
          state.mutation = undefined
          state.feedback = undefined
        }
      }
    } catch (error) {
      if (current()) {
        state.read = error instanceof RpcRemoteError && error.methodNotFound ? 'unsupported' : 'error'
      }
    } finally {
      if (this.client === client && this.selectionRevision === selection) this.emit({ type: 'controls' })
    }
  }

  canEditGoal(id: string) {
    const active = this.active
    return this.connection === 'connected' && id === this.activeId && !!active?.ready && !active.loading
      && active.acceptsInput && !this.inputLocked(id) && !this.submitting.has(id) && !this.steering.has(id)
      && active.goal.read === 'ready'
  }

  get goalActivationIssue() {
    return this.uncertainSubmission ? 'Review the previous submission before activating a goal.' : this.activeProviderIssue
  }

  async changeGoal(id: string, change: GoalChange | 'clear'): Promise<boolean> {
    const client = this.client
    const state = this.active?.goal
    if (!client || !state || !this.canEditGoal(id)) return false
    if (change === 'clear' && !state.value) return false
    if (change !== 'clear') {
      if (!state.value && !change.objective) return false
      if (change.objective !== undefined && !validGoalText(change.objective.trim())) return false
      if (typeof change.tokenBudget === 'number'
        && (!Number.isSafeInteger(change.tokenBudget) || change.tokenBudget <= 0)) return false
      const resultingStatus = change.status ?? state.value?.status ?? 'active'
      if (resultingStatus === 'active' && this.goalActivationIssue) return false
    }
    const revision = ++state.revision
    state.mutation = 'pending'
    state.feedback = undefined
    this.emit({ type: 'controls' })
    try {
      let goal = null
      if (change === 'clear') await client.clearGoal(id)
      else goal = await client.setGoal(id, change)
      if (this.client !== client) return false
      if (revision === state.revision) this.acceptGoal(state, goal)
      state.mutation = undefined
      return true
    } catch (error) {
      if (this.client !== client) return false
      const rejected = error instanceof RpcRemoteError && (error.methodNotFound || error.code === -32600 || error.code === -32602)
      state.mutation = rejected ? undefined : 'unconfirmed'
      if (error instanceof RpcRemoteError && error.methodNotFound) state.read = 'unsupported'
      state.feedback = rejected ? 'App Server rejected the goal change.' : unconfirmedGoalMessage
      return false
    } finally {
      if (this.client === client) this.emit({ type: 'controls' })
    }
  }

  private acceptGoal(state: GoalState, goal: GoalState['value']) {
    state.revision++
    state.value = goal
    state.read = 'ready'
  }

  private setExecution(id: string, settings: EffectiveSettings) {
    const conversation = this.conversation(id)
    conversation.execution = settings
    if (settings.modelProvider) {
      const selection = this.composerSelection(this.preferenceKey(`composer.${id}`))
      if (selection.raw) selection.legacyProvider ??= settings.modelProvider
    }
    if (this.activeId === id) {
      void this.refreshModels(this.activeProvider)
      this.emit({ type: 'composer' })
    }
  }

  get draft() {
    return this.activeId ? this.draftFor(this.activeId) : ''
  }

  set draft(value: string) {
    if (this.demo) return
    if (this.activeId) this.setDraft(this.activeId, value)
    this.emit({ type: 'controls' })
  }

  private setDraft(id: string, value: string) {
    return this.messageDrafts.writeBody(this.attachmentKey(id), this.preferenceKey(`draft.${id}`), value)
  }

  get newThreadFeedback() {
    return this.activeId ? this.preferences.get(this.preferenceKey(`new-thread-feedback.${this.activeId}`)) : ''
  }

  private draftFor(id: string) {
    return this.messageDrafts.body(this.attachmentKey(id), this.preferenceKey(`draft.${id}`))
  }

  private attachmentKey(id: string) { return this.preferenceKey(`attachments.${id}`) }

  get pendingPolicies(): PolicySelection {
    return this.activeId ? this.messageDrafts.get(this.attachmentKey(this.activeId))?.policies ?? {} : {}
  }

  get canEditThreadPolicies() {
    const id = this.activeId
    return !!id && this.connection === 'connected' && !!this.active?.ready && this.active.acceptsInput
      && !this.inputLocked(id) && !this.submitting.has(id) && !this.steering.has(id)
  }

  setThreadPolicy<K extends keyof PolicySelection>(field: K, value: PolicySelection[K]) {
    const id = this.activeId
    if (!id || !this.canEditThreadPolicies) return
    const current = this.active?.runConfiguration
    const sandbox = sandboxSelection(value)
    const same = field === 'approval' ? current?.approvalPolicy === value
      : !!sandbox && !current?.profile && matchesSandboxPreset(current?.sandbox, sandbox)
    const policies = readPolicySelection({ ...this.pendingPolicies, [field]: same ? undefined : value })
    if (!this.messageDrafts.writePolicies(this.attachmentKey(id), this.preferenceKey(`draft.${id}`), policies, this.uncertainSubmission)) {
      this.report('Could not save the policy change in browser storage.')
    }
    this.emit({ type: 'controls' })
  }
  get attachments() { return this.activeId ? this.attachmentDrafts.entries(this.attachmentKey(this.activeId)) : [] }
  get attachmentError() {
    return this.activeId ? this.attachmentDrafts.error(this.attachmentKey(this.activeId)) : undefined
  }
  get attachmentLimitError() {
    return this.activeId ? this.attachmentDrafts.limitError(this.attachmentKey(this.activeId)) : undefined
  }

  get canAttach() {
    return !this.demo && !!this.activeId && this.connection === 'connected' && !!this.active?.acceptsInput
      && this.threadLists.archiveState(this.activeId) !== true
  }

  get draftSkills() {
    return this.activeId ? this.messageDrafts.get(this.attachmentKey(this.activeId))?.skills ?? [] : []
  }

  private checkDraftSkills() {
    if (!this.draftSkills.length) return
    const list = this.threadSkills
    if (list?.detail.state === 'unread') {
      queueMicrotask(() => {
        if (list.current() && this.draftSkills.length && !this.skillsSession?.changing) void list.open(true)
      })
    }
  }

  get draftSkillStatus() {
    const skills = this.draftSkills
    if (!skills.length) return []
    const list = this.threadSkills
    const checking = !!list && (this.skillsSession?.changing || ['unread', 'loading'].includes(list.detail.state))
    const ready = list?.detail.state === 'ready' && !!list.groups.length
    const listed = new Map(ready ? list.rows.map(row => [row.path, row]) : [])
    const complete = ready && list.groups.every(group => group.errors === 0)
    return skills.map(skill => {
      const row = listed.get(skill.path)
      const status = checking ? 'checking' : row ? (row.enabled ? 'enabled' : 'disabled')
        : complete ? 'deleted' : 'unavailable'
      return { name: row?.name ?? skill.name, path: skill.path, status } as const
    })
  }

  private get skillInput() {
    const checked = this.draftSkillStatus
    return checked.every(skill => skill.status === 'enabled') ? checked.map(({ name, path }) => ({ name, path })) : undefined
  }

  setDraftSkill(path: string, selected: boolean, list?: SkillList) {
    const id = this.activeId
    if (!id) return
    const skills = this.draftSkills
    let next: SkillSelection[]
    if (selected) {
      if (list !== this.threadSkills || list?.detail.state !== 'ready' || this.skillsSession?.changing || !this.canAttach
        || skills.some(skill => skill.path === path)) return
      const row = list.rows.find(skill => skill.path === path && skill.enabled)
      if (!row) return
      next = [...skills, { name: row.name, path }]
    } else {
      next = skills.filter(skill => skill.path !== path)
      if (next.length === skills.length) return
    }
    if (!this.messageDrafts.writeSkills(this.attachmentKey(id), this.preferenceKey(`draft.${id}`), next, this.uncertainSubmission)) {
      this.report('Could not save the skill selection in browser storage.')
      return
    }
    this.emit({ type: 'controls' })
  }

  get attachmentUploadDestination() {
    const configured = this.attachmentDirectory
    const cwd = this.workspaceCwd.replace(/\/+$/, '')
    const path = configured || cwd
    const error = absoluteCommandPath(path) ? '' : configured
      ? 'Enter a normalized absolute Linux attachment directory in Connection Settings.'
      : 'The current thread has no valid Linux working directory. Set an attachment directory in Connection Settings to upload.'
    return { path, source: configured ? 'configured' : 'cwd', error } as const
  }

  addAttachments(files: FileList | readonly File[]) {
    if (this.activeId && this.canAttach) return this.attachmentDrafts.add(this.attachmentKey(this.activeId), files)
  }

  addGeneralAttachments(files: readonly File[]) {
    if (!this.activeId || !this.canAttach || !files.length) return
    const key = this.attachmentKey(this.activeId)
    const capabilities = this.workspaceFilesystem?.capabilities
    if (capabilities && !capabilities.upload) {
      this.attachmentDrafts.warn(key, `${capabilities.message} Recheck Python in Workspace files.`)
      return
    }
    for (const entry of this.attachmentDrafts.addFiles(key, files)) void this.prepareAttachment(entry.id)
  }

  dropAttachments(files: FileList) {
    const images: File[] = []
    const general: File[] = []
    for (const file of files) {
      if (['image/png', 'image/jpeg'].includes(file.type) || /\.(?:png|jpe?g)$/i.test(file.name)) images.push(file)
      else general.push(file)
    }
    if (general.length) this.addGeneralAttachments(general)
    if (images.length) void this.addAttachments(images)
  }

  attachmentReady(entry: (typeof this.attachments)[number]) {
    return !entry.transfer && !entry.error && (entry.kind === 'image'
      ? !!entry.url : !!entry.reference && !!this.filesystem && entry.verified === this.filesystem.session)
  }

  async prepareAttachment(id: number) {
    const fs = this.workspaceFilesystem
    if (!this.activeId || !this.canAttach || !fs) return
    const cwd = this.workspaceCwd
    const destination = this.attachmentUploadDestination
    const key = this.attachmentKey(this.activeId)
    const entry = this.attachmentDrafts.entries(key).find(candidate => candidate.id === id)
    if (entry?.kind !== 'file') return
    if (entry.reference ? fs.capabilities?.read === false : destination.error || fs.capabilities?.upload === false) return
    return this.attachmentDrafts.prepare(key, id, fs.session, async (entry, signal, progress) => {
      if (entry.file) return fs.upload(destination, entry.file, cwd, signal, progress)
      const reference = entry.reference!
      const capabilities = await fs.check()
      signal.throwIfAborted()
      if (this.workspaceFilesystem !== fs) throw new Error('Connection changed while checking the file.')
      if (!capabilities.read) throw new Error(`${capabilities.message} Recheck Python in Workspace files.`)
      await fs.verify(reference.path, entry.size, reference.checksum, cwd, signal)
      return reference
    })
  }

  cancelAttachment(id: number) {
    if (this.activeId) this.attachmentDrafts.cancel(this.attachmentKey(this.activeId), id)
  }

  removeAttachment(id: number) {
    if (this.activeId) this.attachmentDrafts.remove(this.attachmentKey(this.activeId), new Set([id]))
  }

  dismissAttachmentError() {
    if (this.activeId) this.attachmentDrafts.dismissError(this.attachmentKey(this.activeId))
  }

  private get preparedInput() {
    const attachments = this.attachments
    const skills = this.skillInput
    return !this.attachmentError && !this.attachmentLimitError && attachments.every(entry => this.attachmentReady(entry))
      && !!skills && (!!this.draft.trim() || attachments.length > 0 || skills.length > 0)
  }

  get uncertainSubmission() {
    const id = this.activeId
    return !!id && !this.submitting.has(id) && !this.steering.has(id)
      && (this.messageDrafts.get(this.attachmentKey(id))?.reviewRequired
        ?? !!this.preferences.get(this.preferenceKey(`unconfirmed.${id}`)))
  }

  get stashedMessage() {
    const id = this.activeId
    if (!id || this.submitting.has(id) || this.steering.has(id)) return
    const sent = this.messageDrafts.get(this.attachmentKey(id))?.sent
    if (!sent) return
    const held = this.attachmentDrafts.held(sent.operation)
    return {
      operation: sent.operation, body: sent.body, failed: sent.failed,
      names: [...(held?.map(entry => entry.name || 'Clipboard image') ?? sent.files.map(file => file.name)),
        ...sent.skills.map(skill => `${skill.name} · ${skill.path}`)],
      missingImages: !held && sent.imageCount > 0,
    }
  }

  get hasDraftContent() { return !!this.draft || !!this.attachments.length || !!this.draftSkills.length }

  recoverMessage(operation: string, choice: 'restore' | 'insert' | 'replace' | 'discard') {
    const id = this.activeId
    const message = this.stashedMessage
    if (!id || message?.operation !== operation || (choice === 'restore' && this.hasDraftContent)) return false
    const key = this.attachmentKey(id)
    const draft = this.messageDrafts.get(key)
    const sent = draft?.sent
    if (!draft || sent?.operation !== operation) return false
    const discard = choice === 'discard'
    const insert = choice === 'insert'
    const body = insert ? [sent.body, this.draft].filter(Boolean).join('\n\n') : sent.body
    const entries = discard ? [] : [
      ...(this.attachmentDrafts.held(operation) ?? this.attachmentDrafts.fromReferences(sent.files)),
      ...(insert ? this.attachments : []),
    ]
    const next = discard ? { ...draft, sent: undefined }
      : { ...draft, body, files: savedAttachments(entries), sent: undefined,
        skills: insert ? uniqueSkills([...sent.skills, ...draft.skills]) : sent.skills }
    if (!this.messageDrafts.save(key, next, !discard)) return false
    if (!discard) {
      const error = insert ? this.attachmentError : undefined
      const warning = message.missingImages ? 'Reattach the images lost when the page was reloaded.' : ''
      if (next.skills.length) this.threadSkills?.invalidate()
      this.attachmentDrafts.replace(key, entries, [error, warning].filter(Boolean).join(' ') || undefined)
    }
    this.attachmentDrafts.release(operation)
    this.preferences.set(this.preferenceKey(`new-thread-feedback.${id}`), '')
    this.error = ''
    this.emit({ type: 'controls' })
    return true
  }

  private get idleThread() {
    const id = this.activeId
    const active = this.active
    return !!id && this.connection === 'connected' && !!active?.ready
      && !this.inputLocked(id) && active.acceptsInput && !active.serverActive && !active.running
      && !this.submitting.has(id) && !this.steering.has(id)
  }

  get checkingComposerSettings() {
    if (!this.idleThread) return false
    const { modelId, effort, mode, serviceTier } = this.composerPreferences
    return !!((mode && this.modesStatus === 'loading')
      || ((modelId || effort !== undefined || serviceTier) && this.catalog?.status === 'loading')
      || ((serviceTier === 'priority' || serviceTier === 'default')
        && this.active?.fastModeEnabled === undefined && this.composerSettings.advertisedFastTier))
  }

  private get sendSettings() {
    if (this.demo && (this.activeId !== this.demo.threadIds[0] || this.draft !== this.demo.question)) return
    if (!this.idleThread || this.activeProviderIssue || this.uncertainSubmission || this.stashedMessage
      || this.checkingComposerSettings || !this.preparedInput) return
    const { settings, planIssue } = this.composerSettings
    if (!planIssue) return settings
  }

  get canSend() { return this.sendSettings !== undefined }

  get planReservedForNextTurn() {
    const active = this.active
    const running = active?.running
    return this.composerPreferences.mode === 'plan' && !!(running || active?.serverActive)
      && (running?.mode ?? active?.execution.mode) !== 'plan'
  }

  get canSteer() {
    if (this.demo) return false
    const id = this.activeId
    const active = this.active
    return !!id && this.connection === 'connected' && !!active?.ready && !this.activeProviderIssue && !this.inputLocked(id) && active.acceptsInput
      && !!active.running?.started && !this.interrupting.has(id) && !this.submitting.has(id)
      && !this.steering.has(id) && !this.uncertainSubmission && !this.stashedMessage && !this.planReservedForNextTurn && this.preparedInput
      && this.attachments.every(entry => entry.kind === 'image')
  }

  get canStop() {
    if (this.demo) return false
    const id = this.activeId
    const running = this.active?.running
    return !!id && this.connection === 'connected' && !this.subagentViewOnly && !!running?.started && !running.reviewRoot
      && (this.active?.ready || this.active?.steerUnconfirmed) && !this.interrupting.has(id)
  }

  get canConfirmHistoryReview() { return this.idleThread && this.uncertainSubmission }

  confirmHistoryReview() {
    const id = this.activeId
    if (!id || !this.canConfirmHistoryReview) return
    const key = this.attachmentKey(id)
    const draft = this.messageDrafts.get(key)
    const saved = draft ? this.messageDrafts.save(key, { ...draft, reviewRequired: false })
      : this.preferences.setPersistent(this.preferenceKey(`unconfirmed.${id}`), '')
    if (!saved) return this.report('Could not save the history review in browser storage.')
    this.error = ''
    this.emit({ type: 'controls' })
  }

  async connect(intent: ConnectionIntent | 'initial' = 'join') {
    const usingInitialDefault = intent === 'initial' && !this.endpoint
    let endpoint: string
    try {
      endpoint = this.endpoint ? parseWebSocketEndpoint(this.endpoint) : this.defaultEndpoint
    } catch {
      this.report('Saved WebSocket address is invalid. Open Connection Settings and enter a valid address.')
      return
    }
    const previous = this.client
    const sameEndpoint = this.historyEndpoint === endpoint
    this.subagents = { open: sameEndpoint && this.subagents.open, targetId: sameEndpoint ? this.subagents.targetId : undefined }
    this.subagentProgress.reset(sameEndpoint)
    const historyDirectory = this.historyDirectory
    const retainSidebar = sameEndpoint && this.sidebarHistoryDirectory === historyDirectory
    const previousDirectories = retainSidebar ? this.directories : undefined
    this.directories?.stop()
    this.sidebarHistoryDirectory = historyDirectory
    this.sidebarRefreshOnConnect = false
    if (this.historyEndpoint !== undefined) this.readOnOpen = undefined
    this.responseLog.reset('reconnect', this.activeId, !sameEndpoint)
    if (sameEndpoint) this.rememberPendingTerminalStops()
    else this.unconfirmedTerminalStops.clear()
    this.terminals?.list.reset()
    this.terminals = undefined
    this.terminalStops = new Set()
    this.mcp?.reset()
    this.mcp = undefined
    this.toolCatalogs?.reset()
    this.toolCatalogs = undefined
    this.retireSkillCatalogs()
    this.mcpReload = sameEndpoint && (this.mcpReload === 'pending' || this.mcpReload === 'unconfirmed')
      ? 'unconfirmed' : undefined
    const previousHistory = sameEndpoint ? this.active : undefined
    const retainDisplay = !!previousHistory?.latestHistory && !this.verifyingForkHistory
    const previousMetadata = retainDisplay ? this.historyMetadata : undefined
    this.historyEndpoint = endpoint
    this.client = undefined
    this.connectionDetails?.resetAuthentication()
    this.connectionDetails?.providerCapabilities.reset()
    this.filesystem = undefined
    if (retainDisplay) this.historyMetadata?.suspend()
    else this.historyMetadata?.clear()
    this.historyMetadata = previousMetadata
    this.reroutes.clear()
    this.reroutesOverflowed = false
    previous?.close()
    this.connection = 'connecting'
    this.error = ''
    this.initialized = false
    this.sqliteSidebar = undefined
    this.creating = false
    this.forking = undefined
    this.forkSourceRevision++
    this.forkWarning = undefined
    this.forkToast = undefined
    if (!sameEndpoint) this.forkHistoryChecks.clear()
    else for (const check of this.forkHistoryChecks.values()) {
      check.subscribed = false
      check.newestId = undefined
    }
    if (retainSidebar) {
      this.threadLists.retain()
      this.projects.retain()
    } else this.resetSidebar()
    this.platformFamily = ''
    this.historyHostOS = undefined
    this.threadStartUnconfirmed = false
    this.pinnedError = ''
    this.threadActionError = ''
    this.threadActionErrors.clear()
    this.pendingThreadActions.clear()
    this.acknowledgedSectionMoves.clear()
    this.blockedThreadActions.clear()
    const previousConversations = this.conversations
    this.conversations = new Map()
    if (sameEndpoint) {
      for (const [id, { goal }] of previousConversations) {
        if (goal.mutation) {
          const state = this.conversation(id).goal
          state.mutation = 'unconfirmed'
          state.feedback = unconfirmedGoalMessage
        }
      }
    }
    let retiredReads: ReadonlyMap<string, readonly string[]> | undefined
    let retainedConversation: Conversation | undefined
    if (this.activeId && previousHistory) {
      const conversation = this.conversation(this.activeId)
      conversation.retainHistoryReads(previousHistory)
      if (retainDisplay) {
        retainedConversation = conversation
        retiredReads = conversation.retainDisplayedHistory(previousHistory)
      }
    }
    this.savedItemReads.clear()
    this.fullHistoryReads = new WeakMap()
    if (!retainDisplay) this.visibleHistoryTurns = []
    this.requests.clear()
    this.settledRequests.clear()
    this.completedTurnEvents.clear()
    this.submitting.clear()
    this.steering.clear()
    this.catalogs.clear()
    this.removedProviders.clear()
    this.providers = { status: 'unavailable' }
    this.changingDefaultProvider = false
    this.defaultProviderFeedback = this.preferences.get(this.preferenceKey('default-provider-unconfirmed'))
      ? 'The previous default change was unconfirmed. Check the effective default after providers load.' : ''
    this.modes = []
    this.modesStatus = 'unavailable'
    this.interrupting.clear()
    let initializing = false
    const transport = this.transport(endpoint, this.useCompression(endpoint), intent === 'initial' ? 'join' : intent)
    const client = new CodexClient(transport, {
      notification: event => { if (this.client === client) this.notify(event) },
      request: (request, restored) => {
        if (this.client !== client) return
        const settled = this.settledRequests.get(request.id)
        if (settled === null || settled === request.params.threadId) return
        const previous = this.requests.get(request.id)
        if (previous) {
          if (JSON.stringify(previous) !== JSON.stringify(request)) {
            this.settleRequest(request.id)
            this.report('Conflicting server requests. Reconnect to refresh pending requests.')
          }
          return
        }
        this.requests.set(request.id, request)
        this.emit({ type: 'requests' })
        const question = request.method === 'item/tool/requestUserInput'
        const { threadId } = request.params
        const conversation = this.conversations.get(threadId)
        if (!restored && !conversation?.resumingRequests
          && !conversation?.restoredRequestFlags?.includes(question ? 'waitingOnUserInput' : 'waitingOnApproval')) {
          this.emit({ type: 'notification', threadId, kind: question ? 'question' : 'approval' })
        }
      },
      disconnected: error => {
        if (this.client !== client) return
        this.client = undefined
        this.initialized = false
        this.directories?.stop()
        this.readOnOpen = undefined
        this.connectionDetails?.resetAuthentication()
        this.connectionDetails?.providerCapabilities.reset()
        this.connectionDetails = undefined
        this.mcp?.reset()
        this.mcp = undefined
        this.toolCatalogs?.reset()
        this.toolCatalogs = undefined
        this.retireSkillCatalogs()
        const reloadingMcp = this.mcpReload === 'pending'
        if (reloadingMcp) this.mcpReload = 'unconfirmed'
        this.rememberPendingTerminalStops()
        this.terminals?.list.reset()
        this.terminals = undefined
        this.filesystem = undefined
        this.historyMetadata?.suspend()
        this.connection = 'disconnected'
        if (this.subagents.open) this.subagents = { ...this.subagents, status: 'error' }
        const executing = this.submitting.size || this.steering.size || this.active?.serverActive || this.active?.running
          || [...this.conversations.values()].some(thread => thread.compacting || thread.reviewStatus === 'unconfirmed')
        const goalChange = [...this.conversations.values()].some(thread => thread.goal.mutation)
        const projectChange = this.projects.pending || [...this.pendingThreadActions.values()].includes('project')
        this.error = initializing
          ? 'Connection closed during App Server initialization. Check the proxy and Codex version.'
          : this.terminalStops.size
          ? 'Connection lost. Could not confirm termination. Reconnect and refresh background processes.'
          : reloadingMcp
          ? 'Connection lost. Could not confirm MCP reload. Reconnect and refresh MCP servers in a thread.'
          : executing
          ? 'Connection lost during execution. Reconnect and review the conversation before repeating any action.'
          : this.forking && this.forkUnconfirmed(this.forking)
          ? `Connection lost while forking. Reconnect to refresh the thread list. ${uncertainForkMessage}`
          : this.creating || projectChange || goalChange
          ? 'Connection lost during a thread or project change. Reconnect and check the server state before trying again.'
          : `${error.message} Reconnect to refresh server state.`
        this.requests.clear()
        this.settledRequests.clear()
        this.submitting.clear()
        this.steering.clear()
        this.catalogs.clear()
        this.providers = { status: 'unavailable' }
        if (this.changingDefaultProvider) {
          this.changingDefaultProvider = false
          this.defaultProviderFeedback = 'Connection lost during the default change. Reconnect to check the effective default.'
        }
        this.modes = []
        this.modesStatus = 'unavailable'
        this.interrupting.clear()
        this.emit({ type: 'composer' })
        this.creating = false
        this.forking = undefined
        if (this.forkWarning?.retry) this.forkWarning = undefined
        this.pendingThreadActions.clear()
        for (const page of Object.values(this.threadLists.pages)) page.loading = false
        for (const page of this.projects.pages.values()) page.loading = false
        this.emit({ type: 'requests' })
        this.emit({ type: 'threads' })
        if (usingInitialDefault && error instanceof WebSocketOpenError) this.emit({ type: 'defaultWebSocketOpenFailure' })
      },
      warning: error => { if (this.client === client) this.report(error) },
      responseTime: () => { if (this.client === client) this.emit({ type: 'diagnostics' }) },
    })
    this.client = client
    this.connectionDetails = new ConnectionDetails(client, () => {
      if (this.client === client) this.emit({ type: 'controls' })
    })
    this.filesystem = new WorkspaceFilesystem(client.commands, () => {
      if (this.client === client) this.emit({ type: 'controls' })
    })
    this.emit({ type: 'threads' })
    this.emit(retiredReads ? { type: 'reconnecting', retiredReads } : { type: 'selection' })
    try {
      const info = await client.connect(() => {
        initializing = true
        if (this.client === client) this.emit({ type: 'diagnostics' })
      })
      if (this.client !== client) return
      initializing = false
      this.initialized = true
      this.platformFamily = info.platformFamily ?? ''
      const os = this.historyHostOS = historyOS(info.platformOs)
      const codexHome = typeof info.codexHome === 'string' ? info.codexHome : ''
      const command = os && new HistoryCommand(client, os)
      const historySource = JSON.stringify([info.platformOs ?? '', codexHome])
      const sourceChanged = this.historySource !== undefined && this.historySource !== historySource
      const retainDirectories = sourceChanged ? undefined : previousDirectories
      if (retainSidebar && sourceChanged) this.resetSidebar()
      this.historySource = historySource
      const retiredModes = sourceChanged ? retainedConversation?.retireHistorySource() : undefined
      if (command && (!historyDirectory || historyPath(historyDirectory, command.os))) {
        this.sqliteSidebar = new SqliteSidebar(client, codexHome, historyDirectory, command)
        this.directories = new DirectoryThreads(this.sqliteSidebar, this.threadLists,
          (cwd, cursor, current) => this.readSidebarThreads(client, 'directoryThreads', {
            archived: false, cwd, ...threadOrders[this.threadOrder],
            ...(this.providerFilter && { modelProviders: [this.providerFilter] }),
          }, cursor, current),
          () => { if (this.client === client) this.emit({ type: 'threads' }) },
          () => {
            if (this.client !== client) return
            this.openOrdinarySidebar()
            this.emit({ type: 'threads' })
          }, () => this.cwdOrder, this.providerFilter, retainDirectories)
      } else {
        this.directories = undefined
      }
      if (command && historyPath(codexHome, command.os)) {
        this.historyMetadata = new HistoryLoading(client, codexHome, recovery => {
          if (this.client !== client || !this.activeId) return
          const modeTurns = new Set<string>()
          if (recovery?.threadId === this.activeId) {
            for (const [id, mode] of recovery.modes) {
              const turn = this.active?.turns.get(id)
              if (!turn || (turn.status === 'inProgress') !== recovery.inProgress) continue
              turn.rolloutMode = mode
              if (mode && (mode.status === 'conflict' || mode.value === 'default')) turn.provisionalPlanRejected = true
              modeTurns.add(id)
            }
          }
          this.emit({ type: 'metadata', modeTurns })
        }, command)
        if (this.active?.reconnectingHistory && retainSidebar && !sourceChanged) this.historyMetadata.retain(previousMetadata)
      } else {
        this.historyMetadata = undefined
      }
      if (retiredModes && this.active === retainedConversation) this.emit({ type: 'metadata', modeTurns: retiredModes })
    } catch (error) {
      if (this.client === client) {
        client.close()
        this.report(initializing ? `App Server initialization failed. ${this.message(error)}` : error)
      }
      return
    }
    if (!this.projects.stale && this.projects.status !== 'unsupported') void this.loadProjects()
    this.openOrdinarySidebar()
    const selected = this.activeId
    const synchronization = selected ? this.resume(selected) : undefined
    if (selected) void this.readGoal(selected, 'automatic')
    const requests = this.restoreRequests(client)
    void this.discoverProviders(client, false)
    void this.refreshModes(client)
    await synchronization
    if (this.client === client) {
      this.connection = 'connected'
      this.emit({ type: 'threads' })
      if (this.subagents.open) void this.loadSubagents()
      this.checkDraftSkills()
      void this.markOpenedThreadRead()
      if (!this.pinnedKnown || (this.pinnedAvailable && !this.threadLists.pages.pinned.loaded)) void this.discoverPinned(client)
      if (this.archivedView && !this.threadLists.pages.archived.loaded) void this.listThreads('archived')
      if (this.search.term && !this.threadLists.pages.search.loaded) void this.listThreads('search')
      if (this.sidebarRefreshOnConnect) void this.refreshSidebar(true)
    }
    await requests
  }

  private resetSidebar() {
    this.threadLists = new ThreadLists()
    this.directories = undefined
    this.regularThreadSort = threadListSort(this.threadOrder) ?? threadOrders['updated-desc']
    this.projects = new Projects(this.savedProjectSort())
    this.pinnedAvailable = false
    this.pinnedKnown = false
  }

  private async restoreRequests(client: CodexClient) {
    try {
      const seen = new Set<string>()
      let cursor: string | null = null
      do {
        const page = await client.listLoadedThreads(cursor)
        if (this.client !== client) return
        // A thread can unload between listing its ID and reading its current status.
        for (let index = 0; index < page.data.length; index += 8) {
          if (this.client !== client) return
          await Promise.all(page.data.slice(index, index + 8).map(async id => {
            const thread = await this.refreshThread(client, id).catch(() => undefined)
            if (this.client === client && thread && awaitsRequest(thread)) await this.resume(id)
          }))
        }
        cursor = page.nextCursor ?? null
        if (cursor && seen.has(cursor)) throw new Error('App Server repeated a loaded-thread cursor.')
        if (cursor) seen.add(cursor)
      } while (cursor && this.client === client)
    } catch (error) {
      if (this.client === client) this.report(`Could not refresh pending requests. ${this.message(error)}`)
    }
  }

  private async discoverPinned(client: CodexClient) {
    try {
      this.pinnedError = ''
      const supported = this.sqliteSidebar ? await this.sqliteSidebar.pinned() : undefined
      if (this.client !== client) return
      const available = supported ?? !!(await client.pinnedSection(pinnedSectionId))
      if (this.client !== client) return
      this.pinnedAvailable = available
      this.pinnedKnown = true
      if (available) await this.listThreads('pinned')
      else this.emit({ type: 'threads' })
    } catch (error) {
      if (this.client !== client) return
      if (error instanceof RpcRemoteError && error.code === -32601) this.pinnedKnown = true
      else {
        this.pinnedError = `Could not load the Pinned section. ${this.message(error)}`
      }
      this.emit({ type: 'threads' })
    }
  }

  setProjectSort(sortKey: ProjectSortKey) {
    if (sortKey === this.projects.sortKey) return
    this.preferences.set(this.preferenceKey('projectSort'), sortKey)
    this.projects.setSortKey(sortKey)
    const refresh = this.loadProjects()
    if (!refresh) this.emit({ type: 'threads' })
    return refresh
  }

  loadProjects() {
    const client = this.client
    if (!client || !this.initialized) return
    const sqlite = this.sqliteSidebar
    return this.projects.load(async (sort, current) => {
      if (sqlite) {
        const records = await sqlite.projects(sort, current)
        if (records || !current()) return records
      }
      return client.listProjects(sort, current)
    }, () => this.client === client, deleted => {
      for (const id of deleted) this.removeProject(id)
      this.emit({ type: 'threads' })
    })
  }

  retryPinned() {
    if (this.client && this.pinnedError) return this.discoverPinned(this.client)
  }

  private removeProject(id: string) {
    const { projects, threadLists: store } = this
    const page = projects.pages.get(id)
    if (page) for (const threadId of page.ids) store.pages.ordinary.ids.add(threadId)
    projects.pages.delete(id)
    projects.records.delete(id)
    store.removeProject(id)
    if (this.search.projectId === id) {
      this.setSearch(this.search.term, this.search.scope)
      if (this.search.term) void this.listThreads('search')
    }
  }

  projectCollapsed(id: string) {
    return this.preferences.get(this.preferenceKey(`project.collapsed.${id}`)) === 'true'
  }

  toggleProject(id: string) {
    const collapsed = !this.projectCollapsed(id)
    this.preferences.set(this.preferenceKey(`project.collapsed.${id}`), collapsed ? 'true' : '')
    this.emit({ type: 'threads' })
    if (!collapsed && !this.projects.page(id).loaded) void this.listProjectThreads(id)
  }

  async listProjectThreads(id: string, refresh = false) {
    if (!this.projects.records.has(id) || this.connection !== 'connected') return
    const page = this.projects.page(id)
    await this.loadThreadPage('ordinary', page, id, refresh || !!page.stale)
  }

  get lastWorkspace() { return this.preferences.get(this.preferenceKey('workspace')) }

  async initialWorkspace() {
    const client = this.client
    if (!client || this.connection !== 'connected') return
    try {
      const { cwd } = await client.localEnvironment()
      if (this.client === client && cwd) return workspaceFromUri(cwd, this.platformFamily)
    } catch {
      // The local environment is optional. The user can enter an absolute path.
    }
  }

  private directoryClient(path: string) {
    const client = this.client
    if (!client || this.connection !== 'connected') throw new Error('Connect to App Server to select a directory.')
    if (!isAbsoluteWorkspace(path, this.platformFamily)) throw new Error('Enter an absolute path on the App Server host.')
    return client
  }

  async browseWorkspace(path: string) {
    return this.directoryClient(path).readDirectory(path)
  }

  get workspaceCwd() { return this.activeId ? this.threads.get(this.activeId)?.cwd ?? '' : '' }

  get workspaceFilesystem() { return this.connection === 'connected' ? this.filesystem : undefined }

  fileMetadata(path: string, signal?: AbortSignal) { return this.directoryClient(path).fileMetadata(path, signal) }

  searchWorkspace(query: string, cancellationToken: string) {
    const root = this.workspaceCwd
    return this.directoryClient(root).searchFiles(root, query, cancellationToken)
  }

  async selectWorkspace(path: string) {
    await this.directoryClient(path).validateDirectory(path)
  }

  async manageProject(action: ProjectAction) {
    const client = this.client
    const projects = this.projects
    if (!client || this.connection !== 'connected' || projects.status !== 'ready' || projects.pending || projects.stale) {
      return 'Wait for the project list to refresh.'
    }
    if (action.type === 'move' && !projects.canMove) return 'Select Manual order to move projects.'
    const projectId = action.type === 'edit' ? action.expected.id : 'projectId' in action ? action.projectId : undefined
    if (projectId && !projects.records.has(projectId)) return 'This project is no longer available.'
    const target = action.type === 'move' ? projects.moveTarget(action.projectId, action.direction) : undefined
    if (action.type === 'move' && target === undefined) return 'This project is already at the end of the list in that direction.'
    projects.pending = true
    this.emit({ type: 'threads' })
    let sent = false
    let acknowledged = false
    try {
      if ('name' in action && action.name !== undefined && !action.name.trim()) throw new Error('Enter a project name.')
      if ('roots' in action) {
        for (const root of action.roots ?? []) await this.selectWorkspace(root.path)
      }
      if (this.client !== client) return
      if (projectId && !projects.records.has(projectId)) return 'This project is no longer available.'
      switch (action.type) {
        case 'create':
          sent = true
          await client.createProject({ name: action.name, roots: action.roots, metadata: action.metadata,
            idempotencyKey: crypto.randomUUID?.() ?? Array.from(crypto.getRandomValues(new Uint8Array(16)),
              byte => byte.toString(16).padStart(2, '0')).join('') })
          break
        case 'edit': {
          const { expected, name, roots, metadata } = action
          const { project } = await client.readProject(expected.id)
          if (this.client !== client) return
          if ((name !== undefined && project.name !== expected.name)
            || (roots !== undefined && JSON.stringify(project.roots) !== JSON.stringify(expected.roots))
            || (metadata !== undefined && JSON.stringify(project.metadata) !== JSON.stringify(expected.metadata))) {
            projects.invalidate()
            await this.loadProjects()
            return projects.status === 'ready'
              ? 'The fields you edited have changed on App Server. Reopen the editor to see the latest values.'
              : 'The fields you edited have changed on App Server. Refresh projects before reopening the editor.'
          }
          sent = true
          await client.updateProject({ projectId: expected.id, name, roots, metadata })
          break
        }
        case 'delete':
          sent = true
          await client.deleteProject(action.projectId)
          if (this.client === client) this.removeProject(action.projectId)
          break
        case 'move':
          if (!projects.canMove) return 'Wait for the manual project list to refresh.'
          sent = true
          await client.moveProject(action.projectId, target!)
          break
      }
      acknowledged = true
    } catch (error) {
      if (!sent) return this.message(error)
      if (this.client === client) {
        projects.invalidate()
        await this.loadProjects()
        if (this.client !== client) return
        return `Could not confirm the project change. ${this.message(error)} ${projects.status === 'ready'
          ? 'Check the refreshed projects before trying again.' : 'Refresh projects before trying again.'}`
      }
    } finally {
      if (this.client === client) {
        if (acknowledged) {
          projects.invalidate()
          await this.loadProjects()
        }
        if (this.client === client) {
          projects.pending = false
          this.emit({ type: 'threads' })
        }
      }
    }
  }

  private async readSidebarThreads(
    client: CodexClient, feature: string, filters: SqliteThreadFilters, cursor: string | null, current: () => boolean,
  ) {
    const sql = await this.sqliteSidebar?.threads(feature, filters, cursor)
    if (!sql || !current()) return
    const { data, readStates } = sql
    if (!data.length || (readStates && data.every(row => row.projectId !== undefined && row.sectionId !== undefined))) {
      return sql
    }

    // SQL supplies the page and its cursor. The native list supplies missing fields.
    const remaining = new Map(data.map(row => [row.id, row]))
    const receipts = new Map(readStates)
    const sortKey = filters.sortKey === 'title' ? 'updated_at' : filters.sortKey
    for await (const page of client.listThreadPages({
      ...filters, sortKey, modelProviders: [], includedThreadIds: [...remaining.keys()],
    })) {
      if (!current()) return
      for (const thread of page.data) {
        const row = remaining.get(thread.id)
        if (!row) continue
        remaining.delete(thread.id)
        if (row.projectId === undefined) row.projectId = thread.projectId
        if (row.sectionId === undefined) row.sectionId = thread.section?.id ?? null
        if (!readStates && page.readStates && Object.hasOwn(page.readStates, thread.id)) {
          const receipt = page.readStates[thread.id]
          if (receipt) receipts.set(thread.id, receipt)
        }
      }
      if (!remaining.size) break
    }
    return { ...sql, readStates: receipts }
  }

  async listThreads(kind: ListKind = 'ordinary') {
    if (kind === 'ordinary' && this.usesDirectoryLists) {
      await this.directoryView?.open()
      return
    }
    await this.loadThreadPage(kind, this.threadLists.pages[kind])
  }

  get directoryView() {
    return this.sidebarListKind === 'ordinary' && this.usesDirectoryLists ? this.directories : undefined
  }

  private get sqliteDirectories() {
    return this.directories?.status === 'unsupported' ? undefined : this.directories
  }

  private get usesDirectoryLists() {
    return this.sidebarView === 'cwd' && this.sqliteDirectories
  }

  get directoryGroups() {
    if (this.sqliteDirectories) return this.sqliteDirectories.groups(this.cwdOrder, this.threadOrder, this.providerFilter)
    const sorted = this.threadLists.sortOrdinary(this.ordinaryThreadIds('cwd'), this.threadOrder, true,
      this.threadLists.pages.ordinary.sqlite)
    return this.threadLists.groupByCwd(sorted, this.cwdOrder).map(group => ({ ...group, page: undefined }))
  }

  get directorySearchState() {
    const directories = this.sqliteDirectories
    const page = this.threadLists.pages.ordinary
    const pending = directories ? directories.status === 'loading' || (!directories.pathsReady && !directories.error)
      : page.loading || (!page.error && (!page.loaded || page.cursor !== null))
    return { pending, error: directories ? directories.error : page.error,
      groups: directories && !directories.pathsReady ? [] : this.directoryGroups }
  }

  loadDirectorySearchPage() {
    if (this.connection !== 'connected') return
    if (this.sqliteDirectories) return this.sqliteDirectories.open(true)
    const page = this.threadLists.pages.ordinary
    if (!page.error && (!page.loaded || page.cursor !== null)) return this.loadThreadPage('ordinary', page)
  }

  private openOrdinarySidebar() {
    if (!this.initialized) return
    if (this.usesDirectoryLists || !this.threadLists.pages.ordinary.loaded) void this.listThreads()
  }

  retryDirectoryPaths() {
    if (this.connection === 'connected') return this.directoryView?.discover(true)
  }

  listDirectoryThreads(cwd: string) {
    if (this.connection === 'connected') return this.directoryView?.load(cwd)
  }

  private refreshDirectoryThread(id: string) {
    if (!this.directories) return
    const known = this.threads.get(id)
    if (known?.ephemeral || known?.parentThreadId || known?.attachedToThreadId) return
    const cwd = this.threadLists.displayThread(id)?.cwd
    if (cwd !== undefined) this.directories.refreshCwd(cwd)
  }

  get sidebarListKind(): ListKind {
    return this.search.term ? 'search' : this.archivedView ? 'archived' : 'ordinary'
  }

  private get visibleProjectPages() {
    return this.sidebarListKind === 'ordinary' && this.sidebarView === 'projects'
      ? [...this.projects.pages].filter(([id]) => this.projects.records.has(id) && !this.projectCollapsed(id)) : []
  }

  get sidebarUpdatePending() {
    const kind = this.sidebarListKind
    const directories = this.directoryView
    return !!((directories ? [...directories.pages.values()].some(page => page.stale) : this.threadLists.pages[kind].stale)
      || (kind === 'ordinary' && this.threadLists.pages.pinned.stale)
      || (kind === 'ordinary' && this.sidebarView === 'projects' && this.projects.stale)
      || this.visibleProjectPages.some(([, page]) => page.stale))
  }

  async refreshSidebar(waitingOnly = false) {
    if (this.connection !== 'connected') return
    const eligible = (stale?: ThreadPage['stale']) => !waitingOnly || stale === 'waiting'
    const kind = this.sidebarListKind
    const page = this.threadLists.pages[kind]
    const operations: Promise<void>[] = []
    const directories = this.directoryView
    if (directories) {
      if (!waitingOnly || [...directories.pages.values()].some(page => page.stale === 'waiting')) {
        operations.push(directories.discover(true, waitingOnly))
      }
    } else if (eligible(page.stale)) operations.push(this.loadThreadPage(kind, page, undefined, true))
    if (kind === 'ordinary') {
      const pinned = this.threadLists.pages.pinned
      if (this.pinnedAvailable && eligible(pinned.stale)) operations.push(this.loadThreadPage('pinned', pinned, undefined, true))
      else if (this.pinnedError && !waitingOnly && this.client) operations.push(this.discoverPinned(this.client))
      if (this.sidebarView === 'projects' && eligible(this.projects.stale)) {
        const projects = this.loadProjects()
        if (projects) operations.push(projects)
      }
      for (const [id, members] of this.visibleProjectPages) {
        if (members.loaded && eligible(members.stale)) operations.push(this.loadThreadPage('ordinary', members, id, true))
      }
    }
    await Promise.all(operations)
  }

  private async loadThreadPage(kind: ListKind, page: ThreadPage, projectId?: string, replace = !!page.stale) {
    const client = this.client
    const store = this.threadLists
    if (!client || !this.initialized || page.loading || (!replace && page.loaded && page.cursor === null)) return
    const archived = kind === 'archived' || (kind === 'search' && this.archivedView)
    const { term, scope, projectId: searchProject } = this.search
    if (kind === 'search' && !term) return
    const revision = store.begin()
    const resultPage = replace ? new ThreadPage() : page
    const pageCount = replace ? Math.max(1, page.pageCount) : 1
    const initialIds = replace ? new Set(page.ids) : undefined
    const merges: (() => void)[] = []
    page.loading = true
    page.replacing = replace
    page.error = ''
    this.emit({ type: 'threads' })
    const awaitingRequests = new Set<string>()
    const current = () => this.client === client && this.threadLists === store
      && (projectId ? this.projects.pages.get(projectId) : store.pages[kind]) === page
    try {
      const sort = kind === 'pinned' ? { sortKey: 'section_position', sortDirection: 'asc' } as const
        : kind === 'archived' ? threadOrders['updated-desc']
        : projectId || kind === 'search' ? threadOrders['created-desc']
        : this.sqliteSidebar ? threadOrders[this.threadOrder] : this.regularThreadSort
      const filters: SqliteThreadFilters = {
        archived, ...sort,
        ...(this.providerFilter && { modelProviders: [this.providerFilter] }),
        ...(kind === 'pinned' && { sectionId: pinnedSectionId }),
        ...(kind === 'search' && { searchTerm: term, projectId: searchProject }),
        ...(projectId && { projectId }),
      }
      const messages = kind === 'search' && scope === 'messages'
      const feature = projectId ? 'projectMembers' : filters.projectId !== undefined ? 'projectTitles'
        : kind === 'pinned' ? 'pinnedMembers' : kind
      for (let index = 0; index < pageCount; index++) {
        const cursor = resultPage.cursor
        const sql = !messages && this.sqliteSidebar && (!resultPage.loaded || resultPage.sqlite)
          ? await this.readSidebarThreads(client, feature, filters, cursor, current)
          : undefined
        if (!current()) return
        if (sql) {
          merges.push(() => {
            for (const row of sql.data) {
              store.mergeRow(row, revision, sql.readStates?.get(row.id) ?? null)
              store.setArchived(row.id, archived, revision)
              if (kind === 'ordinary') store.markListed(row.id)
            }
          })
          resultPage.sqlite = true
          resultPage.append(sql.data.map(row => row.id), sql.nextCursor)
        } else {
          if (resultPage.sqlite) throw new Error('The SQLite list schema changed. Refresh this list.')
          const result = messages
            ? await client.searchMessages(term, archived, cursor)
            : await client.listThreads(cursor, { ...filters, modelProviders: filters.modelProviders ?? [],
              ...(filters.sortKey === 'title' ? this.regularThreadSort : {
                sortKey: filters.sortKey, sortDirection: filters.sortDirection,
              }),
            })
          if (!current()) return
          const threads = result.data.map(row => 'thread' in row ? row.thread : row)
          merges.push(() => {
            for (const thread of threads) {
              const receipt = 'readStates' in result
                ? Object.hasOwn(result.readStates ?? {}, thread.id) ? result.readStates![thread.id] : null
                : undefined
              store.merge(thread, revision, receipt)
              store.setArchived(thread.id, archived, revision)
              if (kind === 'ordinary') store.markListed(thread.id)
              const current = this.threads.get(thread.id)
              if (!archived && current && !store.archiveState(thread.id) && awaitsRequest(current)) awaitingRequests.add(thread.id)
            }
          })
          resultPage.append(threads.map(thread => thread.id), result.nextCursor)
        }
        if (replace && resultPage.error) throw new Error(resultPage.error)
        if (resultPage.cursor === null) break
      }
      for (const merge of merges) merge()
      if (replace) {
        const added = [...page.ids].filter(id => !initialIds!.has(id))
        resultPage.ids = new Set([...added, ...resultPage.ids].filter(id => !store.isDeleted(id)))
        page.replace(resultPage)
      }
    } catch (error) {
      if (current()) {
        page.error = `Could not load threads. ${this.message(error)}`
        if (replace) page.stale = 'failed'
      }
    } finally {
      if (current()) {
        page.loading = page.replacing = false
        const reconcile = page.reconcile && !page.error
        page.reconcile = false
        this.emit({ type: 'threads' })
        if (reconcile) void this.refreshChangedList(kind)
      }
    }
    for (const id of awaitingRequests) void this.resume(id)
  }

  refreshThreadList(kind: ListKind, retainRows = false) {
    if (kind === 'ordinary' && retainRows && this.usesDirectoryLists) return this.directoryView?.discover(true)
    if (retainRows) return this.loadThreadPage(kind, this.threadLists.pages[kind], undefined, true)
    const page = new ThreadPage()
    if (kind === 'ordinary') page.ids = this.threadLists.pendingStarts()
    this.threadLists.pages[kind] = page
    return this.listThreads(kind)
  }

  matchesProvider(id: string) {
    return !this.providerFilter || this.threadLists.displayThread(id)?.modelProvider === this.providerFilter
  }

  setProviderFilter(provider: string) {
    if (this.providerFilter === provider) return
    this.providerFilter = provider
    this.directories?.resetProvider(provider)
    const projects = [...this.projects.pages.keys()]
    this.projects.pages.clear()
    for (const kind of ['ordinary', 'pinned', 'archived', 'search'] as const) {
      if (kind === 'ordinary' || (kind === 'pinned' && this.pinnedAvailable)
        || (kind === 'archived' && this.archivedView) || (kind === 'search' && this.search.term)) {
        void this.refreshThreadList(kind)
      } else this.threadLists.pages[kind] = new ThreadPage()
    }
    for (const id of projects) if (!this.projectCollapsed(id)) void this.listProjectThreads(id)
    this.emit({ type: 'threads' })
  }

  setArchivedView(value: boolean) {
    if (value === this.archivedView) return
    this.archivedView = value
    if (!value && !this.search.term) this.openOrdinarySidebar()
    this.threadLists.pages.search = new ThreadPage()
    this.emit({ type: 'threads' })
    if (value && !this.threadLists.pages.archived.loaded) void this.listThreads('archived')
    if (this.search.term) void this.listThreads('search')
  }

  setSearch(term: string, scope: SearchScope, projectId?: string) {
    this.search = { term: term.trim(), scope, projectId: scope === 'titles' ? projectId : undefined }
    if (!this.search.term && !this.archivedView) this.openOrdinarySidebar()
    this.threadLists.pages.search = new ThreadPage()
    this.emit({ type: 'threads' })
  }

  private refreshSearch(titlesOnly = false) {
    const page = this.threadLists.pages.search
    if ((page.loading || page.loaded || page.error) && (!titlesOnly || this.search.scope === 'titles')) {
      void this.refreshChangedList('search')
    }
  }

  private refreshChangedList(kind: ListKind) {
    if (kind === 'ordinary' && this.directoryView) return this.directoryView.discover(true)
    const page = this.threadLists.pages[kind]
    if (page.replacing) {
      page.reconcile = true
      return
    }
    if (page.stale) return
    if (kind !== this.sidebarListKind && !(kind === 'pinned' && this.sidebarListKind === 'ordinary')) {
      if (page.loaded) page.stale = 'waiting'
      return
    }
    return page.loaded ? this.loadThreadPage(kind, page, undefined, true) : this.refreshThreadList(kind)
  }

  private displayedSidebarThread(id: string) {
    const kind = this.sidebarListKind
    const { pages } = this.threadLists
    if (kind !== 'ordinary') return pages[kind].ids.has(id)
    if (!this.matchesProvider(id)) return false
    if (pages.pinned.ids.has(id)) return true
    if (this.directoryView) {
      const cwd = this.threadLists.displayThread(id)?.cwd
      return cwd !== undefined && !!this.directoryView.pages.get(cwd)?.ids.has(id)
    }
    if (this.sidebarView === 'projects') {
      const project = this.threadLists.projectId(id)
      if (project && this.projects.records.has(project) && this.projectCollapsed(project)) return false
      if (project && this.projects.pages.get(project)?.ids.has(id)) return true
    }
    return pages.ordinary.ids.has(id)
  }

  get parentThreadId() {
    return this.activeId ? this.parentOf(this.activeId) : undefined
  }

  parentOf(id: string) {
    const parent = this.threads.get(id)?.parentThreadId
    return isThreadId(parent) && parent !== id ? parent : undefined
  }

  get subagentViewOnly() {
    const id = this.activeId
    if (!id) return false
    const thread = this.threads.get(id)
    const parent = this.parentOf(id)
    const hasPath = this.subagentProgress.hasPath(id, thread)
    return !!(parent || hasPath || this.subagentProgress.knows(id))
      && ((!!this.active?.historyLoaded && (!this.active.ready || !this.active.acceptsInput))
        || thread?.canAcceptDirectInput === false || (hasPath && thread?.canAcceptDirectInput !== true))
  }

  subagentName(id: string, eventPath?: string) {
    return this.subagentProgress.label(id, this.threads.get(id), eventPath)
  }

  get subagentRows() {
    return this.subagents.ids?.flatMap(id => {
      const thread = this.threads.get(id)
      return thread && this.threadLists.archiveState(id) !== true
        ? [this.subagentProgress.row(thread, this.conversations.get(id), this.subagents.turns?.get(id))] : []
    })
  }

  closeSubagents() {
    this.subagents = { open: false }
    this.emit({ type: 'subagents' })
  }

  openSubagents(targetId: string) {
    this.subagents = { open: true, targetId }
    void this.loadSubagents()
  }

  toggleSubagents() {
    if (this.subagents.open) this.closeSubagents()
    else if (this.activeId) this.openSubagents(this.activeId)
  }

  async loadSubagents() {
    const { client, threadLists: store } = this
    const parent = this.subagents.targetId
    if (!parent || !client || this.connection !== 'connected' || !this.subagents.open
      || this.subagents.status === 'loading') return
    const request = this.subagents = { open: true, targetId: parent, status: 'loading', ids: this.subagents.ids, turns: this.subagents.turns }
    const current = () => this.client === client && this.subagents === request && this.threadLists === store
    const revision = store.begin()
    const descendants = new Map<string, Thread>()
    // Indexed sidebar rows carry no native ancestry. Read metadata without selecting
    // or acknowledging the target, and retire it with the descendant request.
    const metadata = store.metadata.has(parent) ? Promise.resolve(true) : client.readThread(parent).then(({ thread, readState }) => {
      if (!current()) return false
      if (thread.id !== parent) return false
      store.merge(thread, revision, readState)
      this.emit({ type: 'subagents' })
      return true
    }, () => false)
    this.emit({ type: 'subagents' })
    try {
      for await (const page of client.listSubagents(parent)) {
        if (!current()) return
        for (const thread of page.data) {
          if (thread.id !== parent) descendants.set(thread.id, thread)
        }
      }
      for (const [id, thread] of descendants) {
        store.merge(thread, revision)
        store.setArchived(id, false, revision)
      }
      this.subagents.ids = [...descendants.keys()]
      const metadataReady = await metadata
      if (!current()) return
      this.subagents.status = metadataReady ? 'ready' : 'error'
    } catch {
      if (current()) this.subagents.status = 'error'
    } finally {
      if (current()) {
        this.emit({ type: 'subagents' })
        if (this.subagents.status === 'ready') {
          if (this.subagents.refreshPending) void this.loadSubagents()
          else void this.readSubagentTurns(client, descendants.keys(), request, current)
        }
      }
    }
  }

  private async readSubagentTurns(client: CodexClient, ids: MapIterator<string>, list: SubagentList, current: () => boolean) {
    const read = async () => {
      for (const id of ids) {
        if (!current()) return
        const observed = this.subagentProgress.observation(id)
        try {
          const { data: [latest] } = await client.listTurns(id, null, 'desc', true, 1)
          if (current() && latest && this.subagentProgress.observation(id) === observed) {
            (list.turns ??= new Map()).set(id, this.subagentProgress.recordTurnSummary(id, latest))
            this.emit({ type: 'subagents' })
          }
        } catch {
          // The row still has thread status and any available delegation events.
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(4, list.ids?.length ?? 0) }, read))
  }

  private refreshSubagents() {
    if (!this.subagents.open) return
    if (this.subagents.status === 'loading') this.subagents.refreshPending = true
    else if (this.subagents.status === 'ready') void this.loadSubagents()
  }

  private sidebarNotification(event: ServerNotification) {
    switch (event.method) {
      case 'thread/started':
        return !event.params.thread.ephemeral && !event.params.thread.parentThreadId && !event.params.thread.attachedToThreadId
      case 'thread/deleted': case 'thread/name/updated': case 'thread/archived': case 'thread/unarchived':
      case 'thread/section/changed': case 'thread/project/updated': case 'project/changed':
        return true
      case 'thread/readState/changed':
        return this.displayedSidebarThread(event.params.threadId) && JSON.stringify(event.params.readState.firstUnread)
          !== JSON.stringify(this.threadLists.readState(event.params.threadId)?.firstUnread ?? null)
      case 'thread/status/changed':
        return this.displayedSidebarThread(event.params.threadId) && JSON.stringify(event.params.status)
          !== JSON.stringify(this.threadLists.displayThread(event.params.threadId)?.status)
      case 'turn/started': case 'turn/completed':
        return this.displayedSidebarThread(event.params.threadId)
          && this.conversations.get(event.params.threadId)?.turns.get(event.params.turn.id)?.status !== event.params.turn.status
      default:
        return false
    }
  }

  private setSelection(id: string | null) {
    this.responseLog.reset('thread-switch', id)
    if (this.active?.goal.read === 'loading') this.active.goal.read = 'unread'
    this.selectionRevision++
    this.forkSourceRevision++
    this.subagents = { open: false }
    this.readOnOpen = undefined
    this.mcp?.reset()
    this.mcp = undefined
    this.toolCatalogs?.reset()
    this.toolCatalogs = undefined
    this.skillsSession?.leaveThread()
    this.terminals?.list.reset()
    this.terminals = undefined
    this.historyMetadata?.clear()
    if (id !== this.forkWarning?.destinationId) this.forkWarning = undefined
    this.forkToast = undefined
    this.activeId = id
    if (id) this.refreshComposerSelection(this.preferenceKey(`composer.${id}`))
    this.visibleHistoryTurns = []
    if (!id || this.threadLists.has(id)) this.preferences.set(this.preferenceKey('selected'), id ?? '')
    this.error = ''
    this.emit({ type: 'selection' })
    if (this.activeProvider) void this.refreshModels(this.activeProvider)
  }

  async select(id: string | null, explicit = false) {
    if (this.demo && (id === null || !this.demo.threadIds.includes(id))) return
    const changed = this.activeId !== id
    if (changed) this.setSelection(id)
    if (!id) return
    if (this.threadLists.isDeleted(id)) {
      this.report('This conversation was deleted. Select a different thread.')
      return
    }
    const client = this.client
    if (explicit) {
      this.readOnOpen = { id, displayed: !!this.active?.historyLoaded }
      void this.markOpenedThreadRead()
    } else if (client && this.active?.ready && this.threadLists.readState(id) === undefined) {
      void this.refreshThread(client, id).catch(() => {})
    }
    const synchronization = this.resume(id)
    if (changed) void this.readGoal(id, 'automatic')
    await synchronization
  }

  private async markOpenedThreadRead() {
    const open = this.readOnOpen
    const client = this.client
    if (!open?.displayed || open.checking || !client || this.connection !== 'connected'
      || this.pendingThreadActions.has(open.id)) return
    const { id } = open
    open.checking = true
    try {
      if (!this.threadLists.hasCurrentReceipt(id)) await this.refreshThread(client, id)
    } catch {
      if (this.readOnOpen === open) this.readOnOpen = undefined
      return
    }
    if (this.readOnOpen !== open) return
    open.checking = false
    if (this.pendingThreadActions.has(id)) return
    this.readOnOpen = undefined
    if (this.threadLists.readState(id)?.firstUnread) await this.manageThread(id, 'read')
  }

  private async refreshThread(client: CodexClient, id: string, refreshName = false) {
    const revision = this.threadLists.begin()
    const { thread, readState } = await client.readThread(id)
    if (this.client !== client) return
    this.threadLists.merge(thread, revision, readState ?? null)
    const current = this.threads.get(id)
    if (refreshName && current && !this.threadLists.nameChangedAfter(id, revision)) {
      this.threadLists.setName(id, current.name)
    }
    this.emit({ type: 'threads' })
    return current
  }

  private async lookupArchive(client: CodexClient, id: string, archived: boolean) {
    const revision = this.threadLists.begin()
    const { data, readStates } = await client.listThreadByArchive(id, archived)
    if (this.client !== client) return false
    const thread = data.find(thread => thread.id === id)
    if (!thread) return false
    this.threadLists.merge(thread, revision, Object.hasOwn(readStates ?? {}, id) ? readStates![id] : null)
    if (!this.threadLists.archiveChangedAfter(id, revision)) this.applyArchive(id, archived, revision)
    return true
  }

  private *threadAncestry(id: string) {
    const seen = new Set<string>()
    let current: string | null = id
    while (current && !seen.has(current)) {
      seen.add(current)
      yield current
      current = this.threads.get(current)?.parentThreadId ?? null
    }
  }

  private inputLocked(id: string) {
    const live = this.conversations.get(id)
    if (this.threadLists.archiveState(id) || this.forking === id || live?.compacting || live?.goal.mutation
      || live?.reviewStatus === 'unconfirmed' || (id === this.activeId && this.subagentViewOnly)) return true
    for (const ancestor of this.threadAncestry(id)) {
      if (this.pendingThreadActions.get(ancestor) === 'archive'
        || this.blockedThreadActions.get(ancestor) === 'archive') return true
    }
    return false
  }

  archiveUnsafe(id: string) {
    const affected = new Set([id])
    for (const thread of this.threads.values()) {
      for (const ancestor of this.threadAncestry(thread.id)) {
        if (ancestor === id) {
          affected.add(thread.id)
          break
        }
      }
    }
    for (const candidate of affected) {
      const live = this.conversations.get(candidate)
      if (live?.running || live?.serverActive || live?.loading || live?.compacting || live?.goal.mutation
        || live?.reviewStatus === 'unconfirmed'
        || this.threadLists.displayThread(candidate)?.status.type === 'active'
        || this.submitting.has(candidate) || this.steering.has(candidate) || this.forking === candidate) return true
    }
    return [...this.requests.values()].some(request => affected.has(request.params.threadId))
  }

  private applyArchive(id: string, archived: boolean, snapshotRevision?: number) {
    const store = this.threadLists
    if (store.isDeleted(id)) return
    const changed = store.archiveState(id) !== archived
    const { ordinary, pinned, archived: archivePage } = store.pages
    const previousList = archived ? ordinary.ids.has(id) || pinned.ids.has(id)
      || [...this.projects.pages.values()].some(page => page.ids.has(id)) : archivePage.ids.has(id)
    if (snapshotRevision === undefined) store.applyArchiveEvent(id, archived)
    else store.setArchived(id, archived, snapshotRevision)
    if (archived) {
      this.forkHistoryChecks.delete(id)
      const live = this.conversations.get(id)
      if (live) live.ready = false
    }
    if (!changed) return
    if (snapshotRevision === undefined && this.subagents.targetId && id !== this.subagents.targetId
      && [...this.threadAncestry(id)].includes(this.subagents.targetId)) this.refreshSubagents()
    this.refreshDirectoryThread(id)
    if (this.activeId === id || [...(this.historyMetadata?.snapshot?.turns.values() ?? [])]
      .some(turn => turn.ownerId === id)) this.refreshHistoricalMetadata(true)
    if (archived) {
      ordinary.ids.delete(id)
      pinned.ids.delete(id)
      for (const page of this.projects.pages.values()) page.ids.delete(id)
    } else archivePage.ids.delete(id)
    if (!archived || this.archivedView || archivePage.loaded
      || (this.directoryView && !store.has(id))) {
      const page = archived ? archivePage : ordinary
      if (previousList) page.ids = new Set([id, ...page.ids])
      else if (!page.stale && !page.replacing && this.client) void this.refreshLifecycleRow(this.client, id, archived)
      else if (snapshotRevision === undefined && !store.isDeleted(id)) {
        const thread = store.displayThread(id)
        if (thread && !this.threads.get(id)?.parentThreadId && !this.threads.get(id)?.attachedToThreadId) {
          page.ids = new Set([id, ...page.ids])
        } else if (page.replacing) page.reconcile = true
      }
    }
    if (this.pinnedAvailable && store.isPinned(id)) void this.refreshChangedList('pinned')
    this.refreshSearch()
    this.emit({ type: 'threads' })
  }

  private async refreshLifecycleRow(client: CodexClient, id: string, archived: boolean) {
    const store = this.threadLists
    const revision = store.begin()
    // Use ordinary listing filters when adding a lifecycle event's ID. Archive
    // and restore can also emit events for children excluded from sidebar lists.
    const current = () => this.client === client && !store.isDeleted(id)
      && (store.archiveState(id) ?? archived) === archived
    try {
      const filters = { archived, includedThreadIds: [id], ...threadOrders['updated-desc'] }
      const sql = this.sqliteSidebar
        ? await this.readSidebarThreads(client, archived ? 'archived' : 'ordinary', filters, null, current)
        : undefined
      if (!current()) return
      if (sql) {
        const row = sql.data.find(row => row.id === id)
        if (!row) return
        store.mergeRow(row, revision, sql.readStates?.get(id) ?? null)
      } else {
        const result = await client.listThreads(null, { archived, includedThreadIds: [id], modelProviders: [] })
        if (!current()) return
        const thread = result.data.find(thread => thread.id === id)
        if (!thread) return
        store.merge(thread, revision, Object.hasOwn(result.readStates ?? {}, id) ? result.readStates![id] : null)
      }
    } catch {
      // A failed event refresh can be recovered by explicitly refreshing the list.
      return
    }
    store.setArchived(id, archived, revision)
    const page = archived ? store.pages.archived : store.pages.ordinary
    page.ids = new Set([id, ...page.ids])
    this.refreshDirectoryThread(id)
    if (!archived && this.pinnedAvailable && store.isPinned(id)) void this.refreshChangedList('pinned')
    this.emit({ type: 'threads' })
  }

  private applySection(id: string, section: string | null, notified = false) {
    const store = this.threadLists
    const wasPinned = store.isPinned(id) || store.pages.pinned.ids.has(id)
    store.setSection(id, section)
    this.refreshDirectoryThread(id)
    if (this.directoryView && !store.has(id) && this.client && !store.archiveState(id)) {
      void this.refreshLifecycleRow(this.client, id, false)
    }
    if (wasPinned && section !== pinnedSectionId && !store.archiveState(id)) {
      store.pages.ordinary.ids = new Set([id, ...store.pages.ordinary.ids])
    }
    // A notification can describe a move within the same section. Only the
    // ordering read includes the native position and pagination anchor.
    const refresh = this.pinnedAvailable && (wasPinned || section === pinnedSectionId || (notified && !store.has(id)))
      ? this.refreshChangedList('pinned') : undefined
    this.emit({ type: 'threads' })
    return refresh
  }

  threadActions(id: string): ThreadAction[] {
    if (this.demo) return []
    const thread = this.threadLists.displayThread(id)
    if (!thread || this.connection !== 'connected' || this.blockedThreadActions.has(id) || !this.threadLists.isFresh(id)) return []
    const actions: ThreadAction[] = []
    if (this.threadLists.archiveState(id)) actions.push('restore')
    else if (!thread.ephemeral) {
      actions.push('rename')
      if (this.pinnedAvailable && !this.threadLists.pages.pinned.stale) actions.push(this.threadLists.isPinned(id) ? 'unpin' : 'pin')
      actions.push('archive')
    }
    if (!thread.ephemeral && this.projects.status === 'ready' && !this.projects.stale && (this.projects.records.size || thread.projectId)) {
      actions.push('project')
    }
    const receipt = this.threadLists.hasCurrentReceipt(id) && this.threadLists.readState(id)
    if (receipt) actions.push(receipt.firstUnread ? 'read' : 'unread')
    return actions
  }

  private recordThreadActionError(id: string, action: ThreadAction, message: string) {
    this.threadActionError = message
    if (message) this.threadActionErrors.set(id, { action, message })
    else this.threadActionErrors.delete(id)
  }

  async manageThread(id: string, action: ThreadAction, name = '') {
    const client = this.client
    const store = this.threadLists
    if (!client || this.pendingThreadActions.has(id) || !this.threadActions(id).includes(action)) return
    if ((action === 'unread' || action === 'read') && this.readOnOpen?.id === id) this.readOnOpen = undefined
    if (action === 'archive' && this.archiveUnsafe(id)) return
    const receipt = store.readState(id)
    if (action === 'rename' && !/[^\p{White_Space}]/u.test(name)) {
      this.recordThreadActionError(id, action, 'Enter a non-empty thread name.')
      this.emit({ type: 'threads' })
      return this.threadActionError
    }

    const revision = store.begin()
    this.pendingThreadActions.set(id, action)
    this.recordThreadActionError(id, action, '')
    this.emit({ type: 'threads' })
    let sent = false
    let acknowledged = false
    try {
      if (action === 'archive') {
        const descendantsActive = await client.hasActiveDescendants(id)
        if (this.client !== client) return
        const current = await this.refreshThread(client, id)
        if (this.client !== client) return
        if (!current || descendantsActive || store.archiveState(id) || this.archiveUnsafe(id)) {
          throw new Error('Wait for active turns and pending requests to finish before archiving.')
        }
      }
      sent = true
      switch (action) {
        case 'project': {
          const destination = name || null
          if (destination && !this.projects.records.has(destination)) {
            sent = false
            throw new Error('The selected project is no longer available.')
          }
          const { thread } = await client.assignProject(id, destination)
          if (this.client !== client) return
          if (thread.projectId !== destination) throw new Error('App Server returned a different project assignment.')
          if (!store.projectChangedAfter(id, revision)) store.setProject(id, thread.projectId)
          if (this.search.projectId) this.refreshSearch(true)
          break
        }
        case 'rename':
          await client.renameThread(id, name)
          acknowledged = true
          if (this.client === client && !store.nameChangedAfter(id, revision)) {
            await this.refreshThread(client, id, true)
            if (this.client === client) {
              this.refreshDirectoryThread(id)
              this.refreshSearch(true)
            }
          }
          break
        case 'archive':
          await client.archiveThread(id)
          if (this.client === client && !store.archiveEventAfter(id, revision)) this.applyArchive(id, true)
          break
        case 'restore': {
          const result = await client.restoreThread(id)
          if (this.client !== client) return
          store.merge(result.thread, revision)
          if (!store.archiveEventAfter(id, revision)) this.applyArchive(id, false)
          if (this.activeId === id && !store.archiveState(id)) void this.resume(id)
          break
        }
        case 'pin':
        case 'unpin': {
          const section = action === 'pin' ? pinnedSectionId : null
          await client.moveThread(id, section)
          if (this.client === client && !store.sectionChangedAfter(id, revision)) {
            this.acknowledgedSectionMoves.set(id, section)
            await this.applySection(id, section)
            if (this.client === client) this.acknowledgedSectionMoves.delete(id)
          }
          break
        }
        case 'read':
        case 'unread': {
          const result = await client.updateReadState(id, action, receipt!.revision)
          if (this.client === client) store.setReadState(id, result.readState, revision)
          break
        }
      }
    } catch (error) {
      if (this.client !== client) return
      const refreshed = !sent || await this.reconcileThreadAction(client, id, action)
      if (this.client !== client) return
      if (!refreshed) this.blockedThreadActions.set(id, action)
      if (!sent) this.threadActionError = this.message(error)
      else if (action === 'project' && error instanceof RpcRemoteError && refreshed
        && this.conversations.get(id)?.historyLoaded && this.conversations.get(id)?.turns.size === 0) {
        this.threadActionError = 'App Server rejected the assignment. A new conversation can be moved after its first turn is stored.'
      } else if (acknowledged) {
        this.threadActionError = refreshed ? '' : 'App Server saved the name. Reconnect to refresh the displayed name.'
      } else {
        const instruction = refreshed ? 'Check the refreshed state before trying again.'
          : 'Reconnect to check the server state before trying again.'
        this.threadActionError = `Could not confirm the thread change. ${this.message(error)} ${instruction}`
      }
      this.recordThreadActionError(id, action, this.threadActionError)
      return this.threadActionError
    } finally {
      if (this.client === client) {
        this.pendingThreadActions.delete(id)
        this.emit({ type: 'threads' })
        if (this.readOnOpen?.id === id) void this.markOpenedThreadRead()
      }
    }
  }

  private async reconcileThreadAction(client: CodexClient, id: string, action: ThreadAction) {
    try {
      if (action === 'archive' || action === 'restore') {
        const archived = await this.lookupArchive(client, id, true)
        if (this.client !== client) return false
        if (!archived && !await this.lookupArchive(client, id, false)) return false
        if (this.client === client && this.activeId === id && !this.threadLists.archiveState(id)) void this.resume(id)
        return true
      }
      const section = action === 'pin' || action === 'unpin'
      const wasPinned = section && this.threadLists.isPinned(id)
      const thread = await this.refreshThread(client, id, action === 'rename')
      if (this.client !== client || !thread) return false
      if (section && this.pinnedAvailable) {
        this.refreshDirectoryThread(id)
        if (wasPinned && !this.threadLists.isPinned(id)) {
          this.threadLists.pages.ordinary.ids = new Set([id, ...this.threadLists.pages.ordinary.ids])
        }
        await this.refreshThreadList('pinned')
      }
      this.refreshSearch(true)
      return true
    } catch {
      return false
    }
  }

  get verifyingForkHistory() {
    const id = this.activeId
    const source = id ? this.threads.get(id)?.forkedFromId : undefined
    return !!id && (this.forkHistoryChecks.has(id)
      || (!!this.forking && source === this.forking && !this.active?.ready))
  }

  private async resume(id: string) {
    const client = this.client
    const conversation = this.conversation(id)
    if (!client || !this.initialized || (conversation.ready && !conversation.providerError) || conversation.loading
      || this.threadLists.isDeleted(id)) return
    const revision = this.threadLists.begin()
    const knownThread = this.threads.get(id)
    const statusRevision = conversation.statusRevision
    const activityRevision = conversation.activityRevision
    const executionRevision = conversation.executionRevision
    const fork = this.forkHistoryChecks.get(id)
    // A started notification can expose the fork before its cutoff is known here.
    if (!fork && this.forking && this.threads.get(id)?.forkedFromId === this.forking) return
    const differential = !fork && conversation.reconnectingHistory
    const subscribed = fork?.subscribed
    const retryingBoundary = conversation.historyLoaded
    conversation.loading = true
    if (this.activeId === id) this.error = ''
    this.emit({ type: 'controls' })
    try {
      let result
      let resumeError: unknown
      if (!subscribed && !this.threadLists.liveArchiveState(id)) {
        conversation.resumingRequests = true
        try {
          result = await client.resumeThread(id, differential)
          // The server replays pending requests after sending the resume response.
          const status = conversation.statusRevision === statusRevision ? result.thread.status : conversation.status
          conversation.restoredRequestFlags = status?.type === 'active' ? status.activeFlags : undefined
        } catch (error) {
          resumeError = error
          if (this.client === client) conversation.providerError = providerError(error)
        } finally {
          conversation.resumingRequests = false
        }
      }
      if (this.client !== client || this.conversations.get(id) !== conversation || this.threadLists.isDeleted(id)) return
      if (result) {
        conversation.providerError = undefined
        this.threadLists.merge(result.thread, revision)
        this.threadLists.setArchived(id, false, revision)
      }
      if (!result && !subscribed && !this.threadLists.liveArchiveState(id)) {
        // Thread has no archive field. Use a server-filtered ID lookup after a failed resume.
        await this.lookupArchive(client, id, true).catch(() => false)
        if (this.client !== client || this.conversations.get(id) !== conversation || this.threadLists.isDeleted(id)) return
        if (!this.threads.has(id) && (conversation.providerError || this.activeId === id)) {
          await this.refreshThread(client, id).catch(() => {})
          if (this.client !== client || this.threadLists.isDeleted(id)) return
        }
        if (this.activeId === id && !this.threadLists.archiveState(id) && !this.subagentViewOnly) {
          this.report(`Could not resume the thread. ${this.message(resumeError)}`)
        }
      }
      if (!result && !subscribed && conversation.historyLoaded
        && (!differential || !this.threadLists.archiveState(id))) return
      if (fork && result) fork.subscribed = true
      const resumePage = result?.initialTurnsPage
      const page = resumePage ?? await client.listTurns(id, null, 'desc', differential)
      if (this.client !== client || this.conversations.get(id) !== conversation || this.threadLists.isDeleted(id)) return
      if (result && !this.threadLists.archiveState(id)) {
        if (conversation.executionRevision === executionRevision) {
          conversation.runConfiguration = runConfiguration(result)
          this.setExecution(id, {
            model: result.model, modelProvider: result.thread.modelProvider || result.modelProvider, effort: result.reasoningEffort,
            mode: result.collaborationMode?.mode, serviceTier: result.serviceTier,
          })
        }
        void this.refreshFastMode(client, id, conversation)
        if (conversation.statusRevision === statusRevision) {
          if (!differential || conversation.activityRevision === activityRevision) conversation.serverActive = result.thread.status.type === 'active'
          conversation.status = result.thread.status
        }
        conversation.acceptsInput = this.subagentProgress.acceptsInput(result.thread, knownThread)
      }
      if (fork) {
        fork.newestId = undefined
        const newest = page.data[0]
        if (!newest) throw new Error('App Server has not returned the stored turns yet.')
        if (fork.cutoff !== undefined && (newest.id !== fork.cutoff || !isTerminalTurn(newest.status))) {
          throw new Error('The latest stored turn differs from the selected completed turn.')
        }
        fork.newestId = newest.id
      }
      // The fresh page and its cursor must stay together when resuming after a read-only view.
      if (differential) {
        do {
          await this.synchronizeDisplayedHistory(client, id, conversation, page, !resumePage)
          if (this.client !== client || this.conversations.get(id) !== conversation || this.threadLists.isDeleted(id)) return
        } while (conversation.reconnectingHistory)
      } else {
        conversation.refreshHistory(page.data, page.nextCursor)
        conversation.saveLatestHistory(page)
      }
      let showedSummary = false
      if (fork) {
        const boundary = conversation.turns.get(fork.newestId!)!
        if (boundary.savedHistory && !boundary.itemOrderConfirmed) {
          showedSummary = true
          this.emit({ type: 'history', threadId: id })
          if (boundary.itemsRead !== 'error' || retryingBoundary) {
            await this.verifyForkTurn(client, id, conversation, boundary)
          }
          if (this.client !== client || this.conversations.get(id) !== conversation) return
        }
        if (!boundary.itemOrderConfirmed) throw new Error('The latest stored turn items could not be loaded.')
      }
      conversation.ready = !!(result || subscribed) && !this.threadLists.archiveState(id)
      if (conversation.ready) this.forkHistoryChecks.delete(id)
      if (conversation.ready) conversation.steerUnconfirmed = false
      if (this.activeId === id && this.threads.has(id)) this.preferences.set(this.preferenceKey('selected'), id)
      if ((result || subscribed) && this.activeId === id && this.readOnOpen?.id !== id
        && this.threadLists.readState(id) === undefined) {
        void this.refreshThread(client, id).catch(() => {})
      }
      if (!differential && !showedSummary) this.emit({ type: 'history', threadId: id })
      this.loadHistoryItems()
      if (this.readOnOpen?.id === id) {
        this.readOnOpen.displayed = true
        void this.markOpenedThreadRead()
      }
      this.emit({ type: 'threads' })
    } catch (error) {
      if (this.client === client && this.conversations.get(id) === conversation && this.activeId === id) {
        if (this.readOnOpen?.id === id && !this.readOnOpen.displayed) this.readOnOpen = undefined
        this.report(fork
          ? `The fork was created, but its history could not be verified or loaded. Use Retry conversation. ${this.message(error)}`
          : `Could not synchronize conversation history. ${this.message(error)}`)
      }
    } finally {
      if (this.client === client && this.conversations.get(id) === conversation) {
        conversation.loading = false
        this.emit({ type: 'controls' })
        if (this.activeId === id && !conversation.ready && this.threadLists.archiveState(id) === false
          && this.threadLists.archiveEventAfter(id, revision)) void this.resume(id)
      }
    }
  }

  private async synchronizeDisplayedHistory(
    client: CodexClient, id: string, conversation: Conversation, page: TurnsPage, latestFromList: boolean,
  ) {
    const revision = conversation.rewindRevision
    const current = () => this.client === client && this.conversations.get(id) === conversation
      && !this.threadLists.isDeleted(id) && revision === conversation.rewindRevision
    const history = await readReconnectHistory(client, id, conversation, page, current, latestFromList)
    if (!current()) return
    const changed = new Map<string, readonly string[]>()
    for (const turnId of history.removed) {
      if (!conversation.turns.get(turnId)?.observed && conversation.turns.delete(turnId)) changed.set(turnId, [])
    }
    if (id === this.activeId) this.historyMetadata?.remove([...changed.keys()])
    if (history.olderCursor !== undefined) conversation.cursor = history.olderCursor

    const priorOrder = new Set(conversation.turns.keys())
    for (const { turn: snapshot, page, index } of history.snapshots) {
      const turn = conversation.updateTurn(snapshot, 'history')
      turn.savedStatus = snapshot.status
      if (snapshot.itemsView === 'summary') turn.savedHistory = { page, index, status: turn.status }
      if (priorOrder.has(turn.id) && snapshot.status === 'inProgress') turn.reconnectItems = true
      changed.set(turn.id, snapshot.items.map(item => item.id))
    }
    if (changed.size && history.order.length) {
      // Saved order takes precedence. Keep notifications for turns beyond the read.
      const verified = new Set(history.order)
      const before = [...priorOrder]
      const first = before.findIndex(id => verified.has(id))
      const prefix = first < 0 ? [] : before.slice(0, first)
      const order = new Set([...prefix, ...history.order, ...conversation.turns.keys()])
      const ordered = [...order].map(id => conversation.turns.get(id)!).filter(Boolean)
      conversation.turns.clear()
      for (const turn of ordered) conversation.turns.set(turn.id, turn)
    }
    if (changed.size) this.emit({ type: 'historySync', threadId: id, itemsByTurn: changed })

    for (const { turn: snapshot } of history.snapshots) {
      if (!current()) return
      const turn = conversation.turns.get(snapshot.id)!
      if (!turn.reconnectItems || turn.verifyCompletedItems) continue
      let status = turn.terminalEventObserved ? turn.status : snapshot.status
      let entries
      try {
        entries = await this.readReconnectItems(client, id, turn)
        if (!current()) return
        if (turn.verifyCompletedItems) continue
        if (status === 'inProgress' && turn.terminalEventObserved) {
          status = turn.status
          entries = await this.readReconnectItems(client, id, turn)
          if (!current()) return
          if (turn.verifyCompletedItems) continue
        }
      } catch (error) {
        if (turn.verifyCompletedItems) continue
        throw error
      }
      status = entries.status ?? status
      conversation.mergeSavedItems(turn, entries.data, status, entries)
      turn.reconnectItems = status === 'inProgress'
      turn.savedStatus = status
      if (turn.savedHistory) turn.savedHistory.status = status
      this.emit({ type: 'historySync', threadId: id,
        itemsByTurn: new Map([[turn.id, entries.data.map(entry => entry.item.id)]]) })
    }
    conversation.saveLatestHistory(history.latest)
    conversation.reconnectingHistory = false
    conversation.rewindRevision = 0
    const refreshMetadata = conversation.reconnectMetadataRefresh
    conversation.reconnectMetadataRefresh = false
    if (id === this.activeId) {
      if (refreshMetadata) {
        this.syncInProgressMetadata()
        this.refreshHistoricalMetadata(false, this.visibleHistoryTurns)
      } else if (changed.size) this.refreshHistoricalMetadata(false, [...changed.keys()], true)
    }
  }

  private async readReconnectItems(client: CodexClient, id: string, turn: TurnView): Promise<{
    data: ThreadItemEntry[]; after?: string; status?: TurnView['status']
  }> {
    const after = turn.savedItemAnchor
    if (after) {
      try {
        const data = await client.listTurnItems(id, turn.id, undefined, after)
        if (!data.some(entry => entry.item.id === after)) return { after, data }
      } catch (error) {
        if (!(error instanceof RpcRemoteError) || (!error.invalidHistoryCursor && !error.methodNotFound)) throw error
      }
    }
    try {
      return { data: await client.listTurnItems(id, turn.id) }
    } catch (error) {
      if (!(error instanceof RpcRemoteError) || !error.methodNotFound) throw error
      return this.readLegacyTurnItems(client, id, turn)
    }
  }

  private async readLegacyTurnItems(client: CodexClient, id: string, turn: TurnView) {
    // Legacy Item listing is unavailable. Locate the target with summaries and
    // reverse from its inclusive cursor so the full response contains only it.
    const source = turn.savedHistory
    const direction = source?.page.sortDirection ?? 'desc'
    let cursor = source?.page.cursor ?? null
    if (source?.index) {
      const skipped = await client.listTurns(id, cursor, direction, true, source.index)
      cursor = skipped.nextCursor
      if (!cursor) throw new Error('The requested turn was missing from saved history.')
    }
    const seen = new Set<string | null>()
    do {
      if (seen.has(cursor)) throw new Error('App Server repeated a history cursor.')
      seen.add(cursor)
      const page = await client.listTurns(id, cursor, direction, true, 1)
      if (page.data[0]?.id === turn.id) {
        const full = page.backwardsCursor
          ? await client.listTurns(id, page.backwardsCursor, direction === 'asc' ? 'desc' : 'asc', false, 1)
          : await client.listTurns(id, cursor, direction, false, 1)
        const snapshot = full.data[0]
        if (snapshot?.id === turn.id && snapshot.itemsView === 'full') return {
          status: snapshot.status,
          data: snapshot.items.map(item => ({ turnId: turn.id, item, startedAtMs: null, completedAtMs: null })),
        }
        break
      }
      cursor = page.nextCursor
    } while (cursor)
    throw new Error('The requested turn was missing from saved history.')
  }

  async loadOlder() {
    const id = this.activeId
    const conversation = this.active
    const client = this.client
    if (!id || !client || this.connection !== 'connected' || !conversation?.cursor || conversation.loading) return
    conversation.loading = true
    this.emit({ type: 'controls' })
    try {
      const cursor = conversation.cursor
      const page = await client.listTurns(id, cursor)
      if (this.client !== client || this.conversations.get(id) !== conversation) return
      conversation.mergePage(page.data, false, { cursor })
      conversation.cursor = page.nextCursor
      this.emit({ type: 'history', threadId: id, pageTurnIds: page.data.map(turn => turn.id) })
    } catch (error) {
      if (this.client === client && this.conversations.get(id) === conversation && this.activeId === id) this.report(error)
    } finally {
      if (this.client === client && this.conversations.get(id) === conversation) {
        conversation.loading = false
        this.emit({ type: 'controls' })
      }
    }
  }

  setVisibleHistoryTurns(ids: string[]) {
    if (ids.length === this.visibleHistoryTurns.length && ids.every((id, index) => id === this.visibleHistoryTurns[index])) return
    this.visibleHistoryTurns = ids
    this.loadHistoryItems()
  }

  private loadHistoryItems() {
    const client = this.client
    if (!client) return
    for (const [id, conversation] of this.conversations) {
      if (conversation.reconnectingHistory) continue
      const active = id === this.activeId
      const queued = [...conversation.turns.values()]
        .filter(turn => turn.itemsRead === 'queued' && (active || turn.verifyCompletedItems)).map(turn => turn.id)
      for (const turnId of new Set([...queued, ...(active ? this.visibleHistoryTurns : [])])) {
        if (this.savedItemReads.size >= 2) return
        const turn = conversation.turns.get(turnId)
        if (!turn || (!turn.savedHistory && !turn.verifyCompletedItems) || (turn.itemOrderConfirmed && !turn.reconnectItems)
          || (turn.itemsRead && turn.itemsRead !== 'queued') || this.savedItemReads.has(turn)) continue
        void this.loadSavedItems(client, id, conversation, turn)
      }
    }
  }

  retryHistoryItems(turnId: string) {
    const id = this.activeId
    const conversation = this.active
    const turn = conversation?.turns.get(turnId)
    const client = this.client
    if (!client || !id || !conversation || turn?.itemsRead !== 'error') return
    const fork = this.forkHistoryChecks.get(id)
    if (fork?.subscribed && fork.newestId === turnId) {
      void this.resume(id)
      return
    }
    turn.itemsRead = 'queued'
    this.emit({ type: 'historyItems', threadId: id, turnId })
    this.loadHistoryItems()
  }

  private async verifyForkTurn(client: CodexClient, id: string, conversation: Conversation, turn: TurnView) {
    while (this.savedItemReads.size >= 2 && !this.savedItemReads.has(turn)) {
      await Promise.race(this.savedItemReads.values())
      if (this.client !== client || this.conversations.get(id) !== conversation) return
    }
    if (!turn.itemOrderConfirmed) {
      await (this.savedItemReads.get(turn) ?? this.loadSavedItems(client, id, conversation, turn))
    }
  }

  private loadSavedItems(client: CodexClient, id: string, conversation: Conversation, turn: TurnView) {
    const history = turn.savedHistory
    const verifyCompletion = !!turn.verifyCompletedItems
    const requestedStatus = verifyCompletion ? 'completed' : history?.status ?? turn.status
    const current = () => this.client === client && this.conversations.get(id) === conversation
      && conversation.turns.get(turn.id) === turn
    turn.itemsRead = 'loading'
    const request = (async () => {
      try {
        let entries: Awaited<ReturnType<AppState['readReconnectItems']>> | undefined
        try {
          entries = turn.reconnectItems && !verifyCompletion
            ? await this.readReconnectItems(client, id, turn)
            : { data: await client.listTurnItems(id, turn.id) }
        } catch (error) {
          if (!(error instanceof RpcRemoteError) || !error.methodNotFound) throw error
          if (current() && (verifyCompletion || !turn.verifyCompletedItems)) {
            if (verifyCompletion || history?.page.reconnect) entries = await this.readLegacyTurnItems(client, id, turn)
            else if (history) await this.loadFullHistoryPage(client, id, conversation, history.page)
          }
        }
        // A read started before completion cannot verify which fragments were saved.
        if (!verifyCompletion && turn.verifyCompletedItems) return
        if (entries && current()) {
          const differential = !!(turn.reconnectItems || history?.page.reconnect)
          const restoredMessages = entries.data.some(({ item }) => isNewHistoryMessage(turn, item))
          const status = entries.status ?? requestedStatus
          conversation.mergeSavedItems(turn, entries.data, status,
            !verifyCompletion && turn.reconnectItems ? entries : undefined, verifyCompletion)
          if (turn.reconnectItems && status !== 'inProgress') {
            turn.reconnectItems = false
            turn.savedStatus = status
          }
          if (id === this.activeId && (restoredMessages || verifyCompletion)) this.refreshHistoricalMetadata(false, [turn.id], differential)
          if (history?.status === 'inProgress' && turn.savedHistory?.status !== 'inProgress' && !turn.itemOrderConfirmed) {
            turn.itemsRead = undefined
          }
        }
        if (current() && turn.itemsRead === 'loading') throw new Error('The requested turn was missing from saved history.')
      } catch {
        if (this.conversations.get(id) === conversation && !turn.itemOrderConfirmed) turn.itemsRead = 'error'
      } finally {
        this.savedItemReads.delete(turn)
        if (current() && turn.verifyCompletedItems && !verifyCompletion) turn.itemsRead = 'queued'
        if (this.conversations.get(id) === conversation) this.emit({ type: 'historyItems', threadId: id, turnId: turn.id })
        // Let a fork waiting on a slot take it before starting another visible turn.
        setTimeout(() => { if (this.client === client) this.loadHistoryItems() }, 0)
      }
    })()
    this.savedItemReads.set(turn, request)
    this.emit({ type: 'historyItems', threadId: id, turnId: turn.id })
    return request
  }

  private loadFullHistoryPage(client: CodexClient, id: string, conversation: Conversation, history: HistoryPage) {
    const pending = this.fullHistoryReads.get(history)
    if (pending) return pending
    const reading = client.listTurns(id, history.cursor, history.sortDirection).then(page => {
      if (this.client !== client || this.conversations.get(id) !== conversation) return
      const restoredTurns = []
      for (const snapshot of page.data) {
        const turn = conversation.turns.get(snapshot.id)
        if (turn?.savedHistory?.page !== history || turn.verifyCompletedItems || snapshot.itemsView !== 'full') continue
        try {
          const restoredMessages = snapshot.items.some(item => isNewHistoryMessage(turn, item))
          conversation.mergeSavedItems(turn, snapshot.items.map(item => ({
            turnId: turn.id, item, startedAtMs: null, completedAtMs: null,
          })), snapshot.status)
          if (restoredMessages) restoredTurns.push(turn.id)
        } catch {
          turn.itemsRead = 'error'
        }
        this.emit({ type: 'historyItems', threadId: id, turnId: turn.id })
      }
      if (id === this.activeId && restoredTurns.length) this.refreshHistoricalMetadata(false, restoredTurns, history.reconnect)
    }).finally(() => this.fullHistoryReads.delete(history))
    this.fullHistoryReads.set(history, reading)
    return reading
  }

  async readHistoryOutput(turnId: string, itemId: string) {
    const id = this.activeId
    const conversation = this.active
    const turn = conversation?.turns.get(turnId)
    const view = turn?.items.get(itemId)
    const client = this.client
    if (!client || !id || !conversation || !turn || !view?.outputDeferred || view.outputRead === 'loading') return
    const current = () => this.conversations.get(id) === conversation
    view.outputRead = 'loading'
    this.emit({ type: 'historyItems', threadId: id, turnId, itemId })
    try {
      let item
      try {
        item = await client.readTurnItem(id, turnId, itemId)
      } catch (error) {
        if (!(error instanceof RpcRemoteError) || !error.methodNotFound || !turn.savedHistory || this.client !== client || !current()) throw error
        await this.loadFullHistoryPage(client, id, conversation, turn.savedHistory.page)
        if (view.outputDeferred) throw error
      }
      if (!current() || this.client !== client || !view.outputDeferred) return
      if (!item || item.type !== view.item?.type) throw new Error('Unexpected saved item type.')
      view.item = { ...item, startedAtMs: item.startedAtMs ?? view.item.startedAtMs,
        completedAtMs: item.completedAtMs ?? view.item.completedAtMs }
      view.outputDeferred = undefined
      view.outputRead = undefined
      view.fetchedOutput = true
    } catch {
      if (current() && view.outputDeferred) view.outputRead = 'error'
    } finally {
      if (current()) this.emit({ type: 'historyItems', threadId: id, turnId, itemId })
    }
  }

  private forkSourceEligible(id: string, historical: boolean) {
    const thread = this.threads.get(id)
    const live = this.conversations.get(id)
    if (this.connection !== 'connected' || this.activeId !== id || this.activeProviderIssue
      || this.threadLists.archiveState(id) !== false || !thread?.path || thread.ephemeral
      || !thread.modelProvider || thread.parentThreadId || thread.attachedToThreadId
      || !live?.acceptsInput || this.verifyingForkHistory || this.uncertainSubmission
      || this.pendingThreadActions.has(id) || this.blockedThreadActions.has(id)) return false
    if (historical) return true
    return (thread.status.type === 'idle' || thread.status.type === 'notLoaded')
      && live.ready && live.historyLoaded && !!live.turns.size
      && !live.serverActive && !live.running && !this.submitting.has(id) && !this.steering.has(id)
      && ![...this.requests.values()].some(request => request.params.threadId === id)
  }

  get canFork() {
    return !!this.activeId && !this.forking && this.forkSourceEligible(this.activeId, false)
  }

  get canForkFromTurn() {
    return !!this.activeId && !this.forking && this.forkSourceEligible(this.activeId, true)
  }

  private forkTurnEligible(id: string, turnId: string) {
    const turn = this.conversations.get(id)?.turns.get(turnId)
    return !!turn && isTerminalTurn(turn.status)
  }

  forkAvailable(cutoff?: string) {
    return cutoff === undefined ? this.canFork : this.canForkFromTurn && this.forkTurnEligible(this.activeId!, cutoff)
  }

  leaveForkSource() {
    this.forkSourceRevision++
    if (!this.forkWarning && !this.forkToast) return
    this.forkWarning = undefined
    this.forkToast = undefined
    this.emit({ type: 'controls' })
  }

  dismissForkToast(toast: ForkToast) {
    if (this.forkToast !== toast) return
    this.forkToast = undefined
    this.emit({ type: 'controls' })
  }

  private forkAttempts(id: string) {
    return new ForkAttempts(this.preferences, this.preferenceKey(`fork-unconfirmed.${id}`))
  }

  forkUnconfirmed(id: string) {
    const saved = this.forkAttempts(id).read()
    return !!saved && (saved.marked || saved.pending.length > 0)
  }

  private checkForkAttempts(attempts: ForkAttempts, cutoff: string | undefined, retry?: ForkRetry) {
    const saved = attempts.read()
    if (!saved) this.forkWarning = { message: forkStorageError }
    else if (retry) {
      const stillPending = retry.pending.length
        ? retry.pending.some(key => saved.pending.includes(key))
        : saved.marked && saved.pending.length === 0
      if (stillPending) return true
      this.forkWarning = { message: 'The previous fork status changed. Review the thread list before forking.' }
    } else if (saved.marked || saved.pending.length) {
      this.forkWarning = { message: uncertainForkMessage, retry: { cutoff, pending: saved.pending } }
    } else return true
    return false
  }

  private async saveForkTitle(client: CodexClient, destinationId: string, title: string, warning?: ForkWarning, toast?: ForkToast) {
    const screenRevision = this.forkSourceRevision
    const revision = this.threadLists.begin()
    try {
      await client.renameThread(destinationId, title)
    } catch (error) {
      if (screenRevision !== this.forkSourceRevision || (toast && this.forkToast !== toast)) return
      const message = error instanceof RpcRemoteError
        ? 'App Server rejected the fork title save.'
        : 'Could not confirm that the fork title was saved.'
      this.forkWarning = { message: warning ? `${warning.message} ${message}` : message, destinationId: warning?.destinationId }
      this.emit({ type: 'controls' })
      return
    }
    if (this.client === client && !this.threadLists.nameChangedAfter(destinationId, revision)) {
      const thread = await this.refreshThread(client, destinationId, true).catch(() => undefined)
      if (this.client === client && thread) this.refreshSearch(true)
    }
  }

  async fork(id: string, cutoff?: string) {
    return this.createFork(id, cutoff)
  }

  async retryFork(retry: ForkRetry) {
    const id = this.activeId
    if (!id || this.forkWarning?.retry !== retry) return
    return this.createFork(id, retry.cutoff, retry)
  }

  private async createFork(id: string, cutoff?: string, retry?: ForkRetry) {
    const client = this.client
    if (!client || id !== this.activeId || !this.forkAvailable(cutoff)) return
    const sourceRevision = ++this.forkSourceRevision
    const attempts = this.forkAttempts(id)
    if (!this.checkForkAttempts(attempts, cutoff, retry)) {
      this.emit({ type: 'controls' })
      return
    }
    const ownsSource = () => sourceRevision === this.forkSourceRevision
    this.forking = id
    this.forkWarning = undefined
    this.emit({ type: 'controls' })
    let attempt: string | undefined
    try {
      const stored = await this.lookupArchive(client, id, false)
      if (this.client !== client || !ownsSource()) return
      if (!stored) {
        this.forkWarning = { message: 'The source is no longer in the stored, unarchived thread list. Refresh the conversation before forking.' }
        return
      }
      const source = await this.refreshThread(client, id)
      if (this.client !== client || !ownsSource()) return
      if (!source || !this.forkSourceEligible(id, cutoff !== undefined)
        || (cutoff !== undefined && !this.forkTurnEligible(id, cutoff))) {
        this.forkWarning = { message: 'The source conversation changed. Reopen it and check its history before forking.' }
        return
      }
      const title = forkTitle(source)
      const revision = this.threadLists.begin()
      if (!this.checkForkAttempts(attempts, cutoff, retry)) return
      attempt = attempts.start(retry?.pending)
      if (!attempt) {
        this.forkWarning = { message: forkStorageError }
        return
      }
      const { id: destinationId, result } = await client.forkThread(id, source.modelProvider, cutoff)
      if (this.client !== client) return
      attempts.settle(attempt)
      if (this.threadLists.isDeleted(destinationId)) {
        this.forkWarning = { message: 'App Server reported that the fork destination was deleted.' }
        return
      }
      if (!result) {
        this.forkHistoryChecks.set(destinationId, { subscribed: false, cutoff })
        this.forkWarning = { message: 'The fork has a destination ID, but App Server returned incomplete details. Open the fork to reload it.', destinationId }
        void this.lookupArchive(client, destinationId, false).catch(() => {})
        void this.refreshThreadList('ordinary', true)
        return
      }
      const { thread } = result
      this.threadLists.merge(thread, revision)
      this.threadLists.setArchived(destinationId, false, revision)
      this.threadLists.addStarted(destinationId)
      this.refreshDirectoryThread(destinationId)
      this.refreshSearch()
      if (result.modelProvider !== source.modelProvider || thread.modelProvider !== source.modelProvider) {
        this.forkHistoryChecks.set(destinationId, { subscribed: false, cutoff })
        const warning = { message: 'The fork was created with a different provider. Review its settings before continuing.', destinationId }
        this.forkWarning = warning
        void this.saveForkTitle(client, destinationId, title, warning)
        this.emit({ type: 'threads' })
        return
      }
      const live = this.conversation(destinationId)
      if (!live.statusRevision) {
        live.status = thread.status
        live.serverActive ||= thread.status.type === 'active'
      }
      if (!live.executionRevision) {
        this.setExecution(destinationId, {
          model: result.model, modelProvider: result.thread.modelProvider || result.modelProvider, effort: result.reasoningEffort,
          serviceTier: result.serviceTier,
        })
      }
      live.acceptsInput = this.subagentProgress.acceptsInput(thread)
      if (!live.ready && !live.loading && !this.threadLists.archiveState(destinationId)) {
        this.forkHistoryChecks.set(destinationId, { subscribed: true, cutoff })
      }
      let warning: ForkWarning | undefined
      if (this.threads.get(destinationId)?.projectId !== source.projectId) {
        warning = { message: 'The fork has a different project assignment. Use Move to Project in its conversation actions to change it.', destinationId }
      } else if (thread.cwd !== source.cwd) {
        warning = { message: 'App Server reported a different working directory for the fork. Review the directory before continuing.', destinationId }
      }
      let toast: ForkToast | undefined
      if (warning) this.forkWarning = warning
      else if (!ownsSource() && this.activeId !== destinationId) {
        toast = { sourceName: threadTitle(source), destinationId }
        this.forkToast = toast
      }
      this.emit({ type: 'threads' })
      if (ownsSource()) void this.select(destinationId)
      else if (this.activeId === destinationId) void this.resume(destinationId)
      void this.saveForkTitle(client, destinationId, title, warning, toast)
      void this.refreshFastMode(client, destinationId, live)
    } catch (error) {
      if (this.client !== client || (!attempt && !ownsSource())) return
      if (attempt && (!(error instanceof RpcRemoteError) || ![-32601, -32602].includes(error.code))) {
        this.forkWarning = { message: uncertainForkMessage }
        void this.refreshThreadList('ordinary', true)
        this.refreshSearch()
      } else {
        if (attempt) attempts.settle(attempt)
        this.forkWarning = { message: `Could not fork the conversation. ${this.message(error)}` }
      }
    } finally {
      if (this.client === client) {
        this.forking = undefined
        this.emit({ type: 'controls' })
        const selected = this.activeId
        if (selected && this.threads.get(selected)?.forkedFromId === id) void this.resume(selected)
      }
    }
  }

  async create(cwd: string, projectId?: string, choice: NewThreadChoice = {}, current = () => true, first?: FirstMessage) {
    if (this.creating || this.threadStartUnconfirmed) return
    const failed = (error: unknown) => {
      if (first) first.failed(this.message(error))
      else this.report(error)
    }
    let client: CodexClient
    try {
      client = this.directoryClient(cwd)
      if (projectId && (this.projects.status !== 'ready' || !this.projects.records.has(projectId))) {
        throw new Error('The selected project is no longer available.')
      }
    } catch (error) {
      failed(error)
      return
    }
    const originalSelection = this.activeId
    const knownIds = new Set(this.threads.keys())
    const revision = this.threadLists.begin()
    this.creating = true
    this.error = ''
    this.emit({ type: 'controls' })
    let sent = false
    const { provider, modelId, effort } = choice
    const policies = resolveNewThreadPolicies(choice.policies ?? {}, this.newThreadPolicies)
    const expectedProvider = this.newThreadProviderId(provider)
    const expectedCatalog = this.newThreadCatalog(provider)
    try {
      await client.validateDirectory(cwd)
      if (this.client !== client || !current()) return
      if (projectId && !this.projects.records.has(projectId)) throw new Error('The selected project is no longer available.')
      if (!this.canUseNewThreadProvider(provider) || this.newThreadProviderId(provider) !== expectedProvider) {
        throw new Error('Provider configuration changed. Review the provider choice before creating the thread.')
      }
      const catalog = this.newThreadCatalog(provider)
      if (modelId && catalog !== expectedCatalog) {
        throw new Error('The model catalog changed. Review the model choice before creating the thread.')
      }
      const choiceError = this.newThreadChoiceError(provider, modelId, effort)
      if (choiceError) throw new Error(choiceError)
      const model = catalog?.models.find(model => model.id === modelId)
      const selectedEffort = effort ?? undefined
      sent = true
      const result = await client.createThread(cwd, projectId, {
        modelProvider: provider, model: model?.model, effort: selectedEffort, ...policies,
      })
      const { thread } = result
      if (this.client !== client) return
      if (knownIds.has(thread.id) || thread.id === originalSelection) {
        throw new Error('App Server did not confirm a distinct new thread.')
      }
      const conversation = this.conversation(thread.id)
      this.threadLists.merge(thread, revision)
      this.threadLists.setArchived(thread.id, false, revision)
      this.threadLists.addStarted(thread.id)
      this.refreshDirectoryThread(thread.id)
      if (!conversation.statusRevision) conversation.serverActive = thread.status.type === 'active'
      if (!conversation.executionRevision) {
        conversation.runConfiguration = runConfiguration(result)
        this.setExecution(thread.id, {
          model: result.model, modelProvider: result.thread.modelProvider || result.modelProvider, effort: result.reasoningEffort,
          serviceTier: result.serviceTier,
        })
      }
      void this.refreshFastMode(client, thread.id, conversation)
      conversation.historyLoaded = true
      conversation.acceptsInput = this.subagentProgress.acceptsInput(thread)
      conversation.ready = true
      this.preferences.set(this.preferenceKey('workspace'), thread.cwd || cwd)
      const actualProvider = thread.modelProvider || result.modelProvider
      this.preferences.set(this.preferenceKey('new-thread-provider'), provider ?? '')
      if (expectedProvider && actualProvider === expectedProvider && (!model || model.model === result.model)) {
        this.preferences.set(this.preferenceKey(`new-thread-composer.${expectedProvider}`),
          JSON.stringify({ modelId, effort: selectedEffort }))
      }
      const discrepancies = []
      if ((expectedProvider && actualProvider !== expectedProvider)
        || (thread.modelProvider && result.modelProvider !== thread.modelProvider)) {
        discrepancies.push(`App Server reported provider ${this.providerLabel(actualProvider)}.`)
      }
      if (model && result.model !== model.model) discrepancies.push(`App Server selected model ${result.model}.`)
      if (selectedEffort !== undefined && result.reasoningEffort !== selectedEffort) {
        discrepancies.push(`App Server returned reasoning effort ${result.reasoningEffort ?? 'Automatic'}.`)
      }
      const configuration = conversation.runConfiguration
      if (policies.approvalPolicy && configuration?.approvalPolicy !== policies.approvalPolicy) {
        discrepancies.push('App Server did not confirm the requested approval policy.')
      }
      if (policies.sandbox && sandboxMode(configuration?.sandbox) !== policies.sandbox) {
        discrepancies.push('App Server did not confirm the requested sandbox mode.')
      }
      if ((thread.projectId || undefined) !== projectId) {
        discrepancies.push(projectId
          ? 'The requested project was not assigned. Use Move to Project once the first turn is stored.'
          : 'App Server assigned a project to the thread.')
      }
      if (thread.cwd !== cwd) {
        discrepancies.push(thread.cwd ? `App Server resolved the working directory to ${thread.cwd}.`
          : 'App Server did not report a working directory.')
      } else if (result.cwd !== undefined && result.cwd !== cwd) {
        discrepancies.push('App Server reported inconsistent working directories.')
      }
      const destination = this.activeId === originalSelection && current()
      if (first) {
        const saved = this.setDraft(thread.id, first.text)
        if (first.send && !saved) {
          this.emit({ type: 'threads' })
          failed(`Conversation created. ${sendStorageError}`)
          return thread
        }
        first.transferred()
        if (first.send && (!conversation.acceptsInput || conversation.serverActive || conversation.running)) {
          discrepancies.push('The new thread cannot accept direct input right now.')
        }
        if (first.send && !destination) discrepancies.push('Open this thread to send the saved first message.')
        if (discrepancies.length) {
          this.preferences.set(this.preferenceKey(`new-thread-feedback.${thread.id}`),
            `Conversation created. ${discrepancies.join(' ')}`)
        }
      }
      this.emit({ type: 'threads' })
      if (destination) {
        this.setSelection(thread.id)
        if (first?.send && !discrepancies.length) {
          if (this.client === client && this.activeId === thread.id && this.idleThread && first.text.trim()) {
            // The start response confirmed the settings for this new thread. Inherit them on the first turn.
            void this.submitDraft(client, thread.id, first.text, {}, [], [], true)
          } else {
            this.preferences.set(this.preferenceKey(`new-thread-feedback.${thread.id}`),
              'Conversation created. Review the thread before sending the saved first message.')
          }
        }
        void this.readGoal(thread.id, 'automatic')
        if (!first && discrepancies.length) this.report(`Conversation created. ${discrepancies.join(' ')}`)
      }
      return thread
    } catch (error) {
      if (this.client === client && (sent || current())) {
        if (sent && (!(error instanceof RpcRemoteError) || error.code === -32603)) {
          this.threadStartUnconfirmed = true
          void this.refreshThreadList('ordinary', true)
          failed('Could not confirm thread creation. Check the refreshed list and reconnect before creating another thread.')
        } else failed(error)
      } else if (sent && first) {
        first.failed('Could not confirm thread creation. Check the thread list before creating another thread.')
      }
    } finally {
      if (this.client === client) {
        this.creating = false
        this.emit({ type: 'controls' })
      }
    }
  }

  async submit() {
    const id = this.activeId
    const client = this.client
    if (!id || !client) return
    if (this.refreshComposerSelection(this.preferenceKey(`composer.${id}`))) {
      this.error = 'Execution settings changed in another tab. Review the selection and send again.'
      this.emit({ type: 'composer' })
      return
    }
    const draft = this.draft
    const settings = this.sendSettings
    const skills = this.skillInput
    if (!settings || !skills) return
    return this.submitDraft(client, id, draft, settings, this.attachments, skills, false, this.pendingPolicies)
  }

  private async submitDraft(client: CodexClient, id: string, draft: string,
    settings: NonNullable<AppState['sendSettings']>, attachments: AppState['attachments'], skills: SkillSelection[], first = false,
    policies: PolicySelection = {},
  ) {
    const requestedMode = settings.collaborationMode?.mode
    const mode = requestedMode ?? this.conversation(id).execution.mode
    const paths = attachments.flatMap(entry => entry.reference ? [uploadedPathReference(entry.reference.path)] : [])
    const text = [draft, ...paths].filter(Boolean).join('\n')
    await this.sendDraft(client, id, draft, attachments, skills, this.submitting, async images => {
      const { turn } = await client.startTurn(id, text, { ...settings, ...turnPolicySettings(policies) }, images, skills)
      if (this.client === client) {
        const updated = this.conversation(id).updateTurn(turn)
        updated.mode = mode
        updated.submittedMode = requestedMode
        this.emit({ type: 'turn', threadId: id, turnId: turn.id })
      }
    }, first, policies)
  }

  async steer() {
    const id = this.activeId
    const client = this.client
    const turn = this.active?.running
    const skills = this.skillInput
    if (!id || !client || !turn || !skills || !this.canSteer) return
    const draft = this.draft
    await this.sendDraft(client, id, draft, this.attachments, skills, this.steering,
      images => client.steer(id, turn.id, draft, images, skills))
  }

  private async sendDraft(client: CodexClient, id: string, body: string, attachments: AppState['attachments'],
    skills: SkillSelection[], pending: Set<string>, send: (images: string[]) => Promise<unknown>, first = false,
    policies: PolicySelection = {},
  ) {
    const key = this.attachmentKey(id)
    const previous = this.messageDrafts.get(key)
    if (previous?.sent || previous?.reviewRequired) {
      return this.report('Review the previous send before submitting another message.')
    }
    const feedback = this.preferenceKey(`new-thread-feedback.${id}`)
    const images = attachments.flatMap(entry => entry.url ? [entry.url] : [])
    const operation = this.messageDrafts.start(key, body, savedAttachments(attachments), images.length, skills)
    if (!operation) return this.report(sendStorageError)

    pending.add(id)
    this.attachmentDrafts.hold(operation, attachments)
    this.attachmentDrafts.replace(key, [])
    this.preferences.set(this.preferenceKey(`draft.${id}`), '')
    this.preferences.set(feedback, '')
    this.error = ''
    this.emit({ type: 'controls' })
    try {
      await send(images)
      const saved = this.messageDrafts.acknowledge(key, operation, false, policies)
      this.attachmentDrafts.release(operation)
      if (!saved && this.client === client && this.activeId === id) {
        this.report('App Server confirmed the send, but browser storage could not be updated.')
      }
    } catch (error) {
      const rejected = error instanceof RpcRemoteError
      if (rejected && !this.messageDrafts.acknowledge(key, operation, true)
        && this.client === client && this.activeId === id) {
        this.report('App Server rejected the send, but browser storage could not be updated.')
      }
      if (first) {
        this.preferences.set(feedback, rejected ? `Could not send the first message. ${this.message(error)}`
          : 'Could not confirm the first message. Review the conversation before sending again.')
      }
      if (this.client === client) {
        const conversation = this.conversation(id)
        conversation.providerError = providerError(error)
        if (!rejected) {
          conversation.ready = false
          if (pending === this.steering) conversation.steerUnconfirmed = true
          if (this.activeId === id) this.emit({ type: 'composer' })
        }
      }
    } finally {
      if (this.client === client) pending.delete(id)
      this.emit({ type: 'controls' })
    }
  }

  async stop() {
    const id = this.activeId
    const turn = this.active?.running
    const client = this.client
    if (!id || !client || !turn || !this.canStop) return
    this.interrupting.set(id, turn.id)
    this.emit({ type: 'controls' })
    try {
      await client.interrupt(id, turn.id)
    } catch (error) {
      if (this.client === client) {
        // An ambiguous interruption stays guarded until a lifecycle event or reconnect.
        if (error instanceof RpcRemoteError && this.interrupting.get(id) === turn.id) this.interrupting.delete(id)
        this.report(error)
      }
    }
  }

  decide(approval: Approval, decision: ApprovalDecision) {
    const client = this.client
    if (!client || this.connection !== 'connected' || this.requests.get(approval.id) !== approval
      || !this.allowsDecision(approval, decision)) return
    this.settleRequest(approval.id)
    try {
      client.respond(approval, decision)
    } catch {
      this.report('Could not send the approval response. Reconnect to refresh pending approvals.')
    }
  }

  approvalItem(approval: Approval) {
    const { threadId, turnId, itemId } = approval.params
    return this.conversations.get(threadId)?.turns.get(turnId)?.items.get(itemId)
  }

  approvalCommand(approval: Extract<Approval, { method: 'item/commandExecution/requestApproval' }>) {
    const { command, kind } = approval.params
    const item = this.approvalItem(approval)?.item
    return command ?? ((!kind || kind === 'command') && item?.type === 'commandExecution' ? item.command : undefined)
  }

  allowsDecision(approval: Approval, decision: ApprovalDecision) {
    if (decision !== 'accept' && decision !== 'decline' && decision !== 'cancel') return false
    if (approval.method === 'item/commandExecution/requestApproval') {
      const { availableDecisions } = approval.params
      if (availableDecisions && !availableDecisions.includes(decision)) return false
      return decision !== 'accept' || !!this.approvalCommand(approval)?.trim() || !!approval.params.networkApprovalContext
    }
    if (decision !== 'accept') return true
    const view = this.approvalItem(approval)
    return !!(view?.changes ?? (view?.item?.type === 'fileChange' ? view.item.changes : undefined))?.length
  }

  answer(request: UserInputRequest, values: UserInputAnswers) {
    const client = this.client
    if (!client || this.connection !== 'connected' || this.requests.get(request.id) !== request) return
    const answers = userInputAnswers(request.params.questions, values)
    if (!answers) return
    this.settleRequest(request.id)
    try {
      client.answer(request, answers)
    } catch {
      this.report('Could not send the answers. Reconnect to refresh pending requests.')
    }
  }

  private settleRequest(id: RequestId) {
    this.settledRequests.set(id, null)
    if (this.requests.delete(id)) this.emit({ type: 'requests' })
  }

  private notify(event: ServerNotification) {
    const refreshSidebar = this.sidebarNotification(event) && this.sidebarUpdatePending
    switch (event.method) {
      case 'project/changed':
        this.projects.invalidate()
        if (event.params.changeType === 'deleted') this.removeProject(event.params.projectId)
        if (!this.projects.stale) void this.loadProjects()
        this.emit({ type: 'threads' })
        break
      case 'thread/project/updated': {
        const { threadId, projectId } = event.params
        const previous = this.threadLists.projectId(threadId)
        this.threadLists.setProject(threadId, projectId)
        if (previous !== projectId && projectId && this.threadLists.has(threadId)) {
          const page = this.projects.pages.get(projectId)
          if (page?.replacing && this.threadLists.archiveState(threadId) !== true) page.ids.add(threadId)
        }
        if (this.search.projectId) this.refreshSearch(true)
        this.emit({ type: 'threads' })
        if (this.client && !this.threadLists.pages.ordinary.stale && !this.threadLists.pages.ordinary.replacing
          && this.threadLists.archiveState(threadId) === undefined && !this.threadLists.has(threadId)) {
          void this.refreshLifecycleRow(this.client, threadId, false)
        }
        break
      }
      case 'thread/started': {
        const { thread } = event.params
        if (thread.ephemeral === true) return
        const revision = this.threadLists.begin()
        this.threadLists.merge(thread, revision)
        this.threadLists.setArchived(thread.id, false, revision)
        if (this.subagents.targetId && thread.id !== this.subagents.targetId
          && [...this.threadAncestry(thread.id)].includes(this.subagents.targetId)) {
          this.refreshSubagents()
          this.emit({ type: 'subagents' })
        }
        if (!thread.parentThreadId && !thread.attachedToThreadId) {
          this.threadLists.addStarted(thread.id)
          this.refreshDirectoryThread(thread.id)
          this.refreshSearch(true)
        }
        this.emit({ type: 'threads' })
        break
      }
      case 'thread/name/updated':
        this.threadLists.setName(event.params.threadId, event.params.threadName ?? null)
        this.refreshDirectoryThread(event.params.threadId)
        this.refreshSearch(true)
        this.emit({ type: 'threads' })
        break
      case 'thread/archived':
      case 'thread/unarchived': {
        const { threadId } = event.params
        const archived = event.method === 'thread/archived'
        this.applyArchive(threadId, archived)
        if (!archived && this.activeId === threadId) void this.resume(threadId)
        break
      }
      case 'thread/reverted': {
        const { threadId } = event.params
        const conversation = this.conversations.get(threadId)
        if (conversation?.reconnectingHistory) {
          conversation.rewindRevision++
          for (const turn of conversation.turns.values()) {
            turn.observed = false
            turn.terminalEventObserved = false
            for (const item of turn.items.values()) item.live = false
          }
          if (!conversation.loading && threadId === this.activeId) void this.resume(threadId)
          break
        }
        this.conversations.delete(threadId)
        if (this.activeId === threadId) {
          this.historyMetadata?.clear()
          this.emit({ type: 'metadata' })
          this.emit({ type: 'history', threadId })
          void this.resume(threadId)
        }
        break
      }
      case 'thread/deleted':
        this.forkHistoryChecks.delete(event.params.threadId)
        this.refreshDirectoryThread(event.params.threadId)
        this.threadLists.delete(event.params.threadId)
        for (const page of this.projects.pages.values()) page.ids.delete(event.params.threadId)
        if (this.activeId === event.params.threadId) this.setSelection(null)
        if (this.subagents.ids?.includes(event.params.threadId)) this.refreshSubagents()
        this.emit({ type: 'threads' })
        break
      case 'thread/section/changed': {
        const { threadId, sectionId } = event.params
        if (this.acknowledgedSectionMoves.get(threadId) === sectionId) {
          this.acknowledgedSectionMoves.delete(threadId)
        } else void this.applySection(threadId, sectionId, true)
        break
      }
      case 'thread/readState/changed':
        this.threadLists.setReadState(event.params.threadId, event.params.readState)
        this.emit({ type: 'threads' })
        break
      case 'skills/changed':
        this.skillsSession?.invalidate()
        break
      case 'app/list/updated':
        this.toolCatalogs?.updateApps(event.params)
        break
      case 'mcpServer/startupStatus/updated':
        this.mcp?.startup(event.params)
        break
      case 'account/updated':
        this.connectionDetails?.resetAuthentication()
        this.emit({ type: 'controls' })
        break
      case 'account/rateLimits/updated':
        this.connectionDetails?.updateRates(event.params.rateLimits)
        break
      case 'remoteControl/status/changed':
        this.connectionDetails?.updateRemote(event.params)
        break
      case 'thread/goal/updated':
      case 'thread/goal/cleared': {
        const id = event.params.threadId
        this.acceptGoal(this.conversation(id).goal, event.method === 'thread/goal/updated' ? event.params.goal : null)
        if (this.activeId === id) this.emit({ type: 'controls' })
        break
      }
      case 'thread/tokenUsage/updated':
        this.conversation(event.params.threadId).tokenUsage = event.params.tokenUsage
        this.emit({ type: 'controls' })
        break
      case 'thread/settings/updated': {
        const { threadId, threadSettings } = event.params
        this.conversation(threadId).executionRevision++
        this.conversation(threadId).runConfiguration = runConfiguration(threadSettings)
        this.setExecution(threadId, {
          model: threadSettings.model, modelProvider: threadSettings.modelProvider,
          effort: threadSettings.effort, mode: threadSettings.collaborationMode?.mode,
          serviceTier: threadSettings.serviceTier,
        })
        break
      }
      case 'thread/status/changed': {
        const { threadId, status } = event.params
        const conversation = this.conversation(threadId)
        conversation.status = status
        conversation.restoredRequestFlags = conversation.restoredRequestFlags?.filter(flag =>
          status.type === 'active' && status.activeFlags.includes(flag))
        conversation.statusRevision++
        conversation.serverActive = status.type === 'active'
        this.threadLists.setStatus(threadId, status)
        this.emit({ type: 'threads' })
        break
      }
      case 'model/rerouted': {
        const { threadId, turnId } = event.params
        const turn = this.conversations.get(threadId)?.turns.get(turnId)
        if (turn?.status === 'inProgress') turn.modelRerouted = true
        const key = JSON.stringify([threadId, turnId])
        this.reroutes.delete(key)
        if (this.reroutes.size === 1024) {
          this.reroutes.delete(this.reroutes.values().next().value!)
          this.reroutesOverflowed = true
        }
        this.reroutes.add(key)
        this.emit({ type: 'metadata' })
        break
      }
      case 'turn/started':
      case 'turn/completed': {
        const { threadId, turn } = event.params
        const conversation = this.conversation(threadId)
        const previousTurn = conversation.turns.get(turn.id)
        const verifyingItems = previousTurn?.verifyCompletedItems
        // The enclosing turn can include wait results already applied by item/completed.
        const newItems = turn.items.filter(item => !previousTurn?.items.get(item.id)?.completed)
        const recordApplied = event.method === 'turn/completed'
          ? this.responseLog.beforeCompletion(threadId, turn.id, previousTurn, turn.items)
          : undefined
        const updated = conversation.updateTurn(turn, 'event')
        if (this.parentOf(threadId) || this.subagentProgress.knows(threadId)) {
          const latest = [...conversation.turns.values()].at(-1)
          if (latest === updated) this.subagentProgress.observeTurn(threadId, updated)
        }
        let delegation = false
        for (const item of newItems) delegation = this.subagentProgress.observe(item) || delegation
        if (delegation) this.emit({ type: 'subagents' })
        recordApplied?.(updated)
        const compact = conversation.compaction
        if (event.method === 'turn/completed' && compact?.turnId === turn.id
          && conversation.compacting && compact.status !== 'completed') {
          compact.status = 'ended'
        }
        if (event.method === 'turn/completed') {
          this.refreshDirectoryThread(threadId)
          if (updated.savedHistory && (!updated.itemOrderConfirmed || updated.reconnectItems)) {
            updated.savedHistory = { ...updated.savedHistory, status: updated.status }
            if (updated.reconnectItems && !updated.verifyCompletedItems && updated.itemsRead !== 'loading') updated.itemsRead = 'queued'
            else if (updated.itemsRead === 'loaded') updated.itemsRead = undefined
          }
          if (updated.verifyCompletedItems && !verifyingItems && !this.savedItemReads.has(updated)) updated.itemsRead = 'queued'
          const key = JSON.stringify([threadId, turn.id])
          if (turn.status !== 'inProgress' && !this.completedTurnEvents.has(key)) {
            this.completedTurnEvents.add(key)
            this.emit({ type: 'notification', threadId, kind: turn.status })
          }
          if (this.interrupting.get(threadId) === turn.id) this.interrupting.delete(threadId)
          if (updated.reviewRoot) {
            // Inline review finishes on the outer turn even when a delegate was active.
            for (const delegate of conversation.turns.values()) {
              if (delegate.id === turn.id || delegate.rootTurnId !== turn.id || delegate.status !== 'inProgress') continue
              delegate.status = updated.status
              delegate.terminalEventObserved = true
              if (delegate.reconnectItems && delegate.savedHistory) {
                delegate.savedHistory = { ...delegate.savedHistory, status: delegate.status }
                if (delegate.itemsRead !== 'loading') delegate.itemsRead = 'queued'
              }
              if (this.interrupting.get(threadId) === delegate.id) this.interrupting.delete(threadId)
              this.emit({ type: 'turn', threadId, turnId: delegate.id })
            }
          }
        }
        if (event.method === 'turn/completed' && (this.activeId === threadId || updated.verifyCompletedItems)) this.loadHistoryItems()
        conversation.activityRevision++
        conversation.serverActive = updated.status === 'inProgress' || !!conversation.running
        this.emit({ type: 'turn', threadId, turnId: turn.id })
        if (this.activeId === threadId) {
          this.emit({ type: 'controls' })
          if (event.method === 'turn/completed') {
            const differential = !!(conversation.reconnectingHistory || updated.reconnectItems || updated.savedHistory?.page.reconnect)
            this.refreshHistoricalMetadata(false, [turn.id], differential)
          }
        }
        break
      }
      case 'item/started':
      case 'item/completed': {
        const { item, threadId, turnId } = event.params
        const timestamp = event.method === 'item/completed' ? event.params.completedAtMs : event.params.startedAtMs
        const conversation = this.conversation(threadId)
        const recordApplied = event.method === 'item/completed' && this.responseLog.recording
          ? this.responseLog.beforeCompletion(threadId, turnId, conversation.turns.get(turnId), item)
          : undefined
        if (!conversation.updateItem(turnId, item, event.method === 'item/completed', timestampMs(timestamp) ? timestamp : undefined)) break
        if (this.subagentProgress.observe(item)) {
          if (threadId === this.subagents.targetId && event.method === 'item/completed'
            && ((item.type === 'collabAgentToolCall' && item.tool === 'spawnAgent' && item.status === 'completed')
              || (item.type === 'subAgentActivity' && item.kind === 'started'))
            && subagentTargets(item).some(id => !this.subagents.ids?.includes(id))) this.refreshSubagents()
          this.emit({ type: 'subagents' })
        } else if (event.method === 'item/completed' && item.type === 'agentMessage'
          && (this.parentOf(threadId) || this.subagentProgress.knows(threadId))) {
          const latest = [...conversation.turns.values()].at(-1)
          if (latest?.id === turnId && isTerminalTurn(latest.status)) {
            this.subagentProgress.observeTurn(threadId, latest)
            this.emit({ type: 'subagents' })
          }
        }
        recordApplied?.(conversation.turns.get(turnId))
        const compact = conversation.compaction
        if (compact && item.type === 'contextCompaction' && conversation.compacting) {
          compact.turnId ??= turnId
          if (compact.turnId === turnId && event.method === 'item/completed') {
            compact.status = 'completed'
            this.emit({ type: 'controls' })
          }
        }
        const thread = this.threads.get(threadId)
        if (thread && !thread.preview && item.type === 'userMessage') {
          const preview = item.content.find(input => input.type === 'text')?.text
          if (preview) {
            this.threads.set(threadId, { ...thread, preview })
            this.emit({ type: 'threads' })
          }
        }
        this.emit({ type: 'item', threadId, turnId, itemId: item.id })
        break
      }
      case 'item/agentMessage/delta':
      case 'item/plan/delta':
      case 'item/commandExecution/outputDelta': {
        const { threadId, turnId, itemId, delta } = event.params
        const stream = event.method === 'item/agentMessage/delta' ? 'agentMessage'
          : event.method === 'item/plan/delta' ? 'plan' : 'commandExecution'
        if (stream === 'agentMessage') this.responseLog.stream(threadId, turnId, itemId, delta.length)
        if (this.conversation(threadId).append(turnId, itemId, stream, delta)) {
          this.emit({ type: 'item', threadId, turnId, itemId, streaming: true })
        }
        break
      }
      case 'item/reasoning/summaryPartAdded':
      case 'item/reasoning/summaryTextDelta': {
        const { threadId, turnId, itemId, summaryIndex } = event.params
        const delta = event.method === 'item/reasoning/summaryTextDelta' ? event.params.delta : undefined
        if (this.conversation(threadId).updateSummary(turnId, itemId, summaryIndex, delta)) {
          this.emit({ type: 'item', threadId, turnId, itemId, streaming: true })
        }
        break
      }
      case 'turn/plan/updated': {
        const { threadId, turnId } = event.params
        if (this.conversation(threadId).updatePlan(event.params)) {
          this.emit({ type: 'plan', threadId, turnId })
        }
        break
      }
      case 'item/fileChange/patchUpdated': {
        const { threadId, turnId, itemId, changes } = event.params
        if (this.conversation(threadId).updatePatch(turnId, itemId, changes)) {
          this.emit({ type: 'item', threadId, turnId, itemId })
        }
        break
      }
      case 'serverRequest/resolved': {
        const { requestId, threadId } = event.params
        const request = this.requests.get(requestId)
        if (request?.params.threadId === threadId) this.settleRequest(requestId)
        else if (!request && !this.settledRequests.has(requestId)) this.settledRequests.set(requestId, threadId)
        break
      }
      case 'error': {
        const { threadId, turnId, willRetry, error } = event.params
        if (!willRetry) {
          const turn = this.conversations.get(threadId)?.turns.get(turnId)
          if (turn) {
            turn.failed = true
            turn.error ??= structuredTurnErrorMessage(error.codexErrorInfo) ?? null
            this.emit({ type: 'turn', threadId, turnId })
          } else if (this.activeId === threadId) {
            // A turn can fail before Codex reports that execution began.
            this.report(structuredTurnErrorMessage(error.codexErrorInfo)
              ?? 'App Server reported an execution error before the turn began.')
          }
        }
        break
      }
    }
    if (refreshSidebar) {
      if (this.connection === 'connecting') this.sidebarRefreshOnConnect = true
      else void this.refreshSidebar(true)
    }
  }

  private report(error: unknown) {
    this.error = this.message(error)
    this.emit({ type: 'controls' })
  }

  private message(error: unknown) {
    const admission = providerError(error)
    if (admission) return providerErrorMessage(admission)
    return error instanceof Error ? error.message : typeof error === 'string' ? error : 'Unexpected App Server error.'
  }
}
