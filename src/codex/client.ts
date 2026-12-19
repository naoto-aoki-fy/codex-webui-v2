import { CommandExecution, type ClientParams } from './command-exec.ts'
import { initializeParams } from './initialize.ts'
import { gatewayAuthMode, providerOrigin } from './providers.ts'
import type {
  ServerRequestResults, ClientRequest, Results, ServerNotification, ServerRequest,
} from '../protocol/generated/mvp.ts'
import type { ThreadStartParams } from '../protocol/generated/v2/ThreadStartParams.ts'
import type { ThreadListParams } from '../protocol/generated/v2/ThreadListParams.ts'
import type { TurnStartParams } from '../protocol/generated/v2/TurnStartParams.ts'
import type { UserInput } from '../protocol/generated/v2/UserInput.ts'
import type { ProjectUpdateParams } from '../protocol/generated/v2/ProjectUpdateParams.ts'
import type { ProjectCreateParams } from '../protocol/generated/v2/ProjectCreateParams.ts'
import type { ProjectSortKey } from '../protocol/generated/v2/ProjectSortKey.ts'
import type { ThreadForkParams } from '../protocol/generated/v2/ThreadForkParams.ts'
import { isRecord, RpcClient, RpcProtocolError, RpcRemoteError } from '../rpc/client.ts'
import type { Transport } from '../transport/websocket.ts'
import { isThreadId, validServerRequest, validNotification, validResult } from './wire.ts'

type Events = {
  notification(event: ServerNotification): void
  request(request: ServerRequest, restored?: true): void
  disconnected(error: Error): void
  warning(message: string): void
  responseTime?(): void
}

export type ApprovalDecision = 'accept' | 'decline' | 'cancel'
export type UserInputRequest = Extract<ServerRequest, { method: 'item/tool/requestUserInput' }>
export type Approval = Exclude<ServerRequest, UserInputRequest>
export type UserInputAnswers = ReadonlyMap<string, { option?: number; text?: string }>
export type NewThreadSettings = Pick<ThreadStartParams, 'modelProvider' | 'model' | 'approvalPolicy' | 'sandbox'> & { effort?: string }
export type TurnSettings = Pick<TurnStartParams,
  'model' | 'effort' | 'collaborationMode' | 'serviceTierForTurn' | 'approvalPolicy' | 'sandboxPolicy'>
export type SkillSelection = Pick<Extract<UserInput, { type: 'skill' }>, 'name' | 'path'>

type NativeAnswers = ServerRequestResults[UserInputRequest['method']]['answers']

export function userInputAnswers(questions: UserInputRequest['params']['questions'], values: UserInputAnswers) {
  const answers: NativeAnswers = Object.create(null)
  for (const question of questions) {
    const value = values.get(question.id)
    const options = question.options ?? []
    const entry: string[] = []
    const text = value?.text?.trim()
    const other = question.isOther && value?.option === options.length
    if (!options.length || other) {
      if (!text) return
      if (options.length) entry.push('None of the above')
    } else {
      const option = value?.option == null ? undefined : options[value.option]
      if (!option) return
      entry.push(option.label)
    }
    if (text) entry.push(`user_note: ${text}`)
    answers[question.id] = { answers: entry }
  }
  return answers
}

function describe({ name, description }: { name: string; description?: string | null }) {
  return { name, description }
}

export function appDisplay({ id, name, description, isEnabled, isAccessible, pluginDisplayNames }: Results['app/list']['data'][number]) {
  return { id, name, description, isEnabled, isAccessible, pluginDisplayNames }
}

const allSources = [
  'cli', 'vscode', 'exec', 'appServer', 'subAgent', 'subAgentReview',
  'subAgentCompact', 'subAgentThreadSpawn', 'subAgentOther', 'unknown',
] satisfies NonNullable<ThreadListParams['sourceKinds']>

const history = { limit: 25, sortDirection: 'desc' } as const

export class CodexClient {
  private readonly rpc: RpcClient
  private itemsUnsupported = false
  private version?: string
  readonly commands = new CommandExecution((method, params, signal, responseTimeoutMs) =>
    this.call(method, params, signal, responseTimeoutMs))

  constructor(transport: Transport, events: Events) {
    this.rpc = new RpcClient(transport, {
      notification: event => {
        const valid = validNotification(event.method, event.params)
        if (event.method === 'command/exec/outputDelta') {
          if (valid) this.commands.output(event.params as Extract<ServerNotification, { method: 'command/exec/outputDelta' }>['params'])
          else this.commands.invalidOutput(event.params)
          return
        }
        if (valid) events.notification(event as ServerNotification)
        else if (valid === false) events.warning('App Server sent an invalid notification. Check the Codex version.')
      },
      request: (request, restored) => {
        const { method, params, id } = request
        const supported = method === 'item/commandExecution/requestApproval'
          || method === 'item/fileChange/requestApproval' || method === 'item/tool/requestUserInput'
        if (supported && validServerRequest(method, params)) {
          events.request(request as ServerRequest, restored)
          return
        }
        try {
          this.rpc.rejectRequest(id, supported
            ? { code: -32602, message: 'Invalid server request parameters.' }
            : { code: -32601, message: 'Unsupported server request.' })
          events.warning(supported ? 'App Server sent an invalid server request.'
            : 'App Server requested an unsupported action. Use a compatible Codex client.')
        } catch {
          events.warning('Could not reply to an App Server request. Reconnect to refresh server state.')
        }
      },
      disconnected: error => {
        this.commands.retire(error)
        events.disconnected(error)
      },
      protocolError: error => events.warning(error.message),
      responseTime: events.responseTime,
    })
  }

  get latestResponseTime() { return this.rpc.latestResponseTime }
  get socketInfo() { return this.rpc.socketInfo }
  get appServerVersion() { return this.version }

  async connect(onOpen: () => void) {
    await this.rpc.connect()
    onOpen()
    const result = await this.call('initialize', initializeParams)
    this.rpc.notify('initialized')
    // The native user agent starts with originator/build_version. Retain the numeric version only.
    this.version = /^[\w.-]{1,64}\/(\d{1,4}\.\d{1,4}\.\d{1,4})(?:[-+][\w.+-]{1,64})?(?=\s|$)/.exec(result.userAgent)?.[1]
    return result
  }

  close() { this.rpc.close() }

  listThreads(cursor: string | null, filters: ThreadListParams = {}) {
    return this.call('thread/list', { limit: 40, ...filters, cursor })
  }

  listThreadPages(filters: ThreadListParams) {
    return this.pages(cursor => this.listThreads(cursor, filters))
  }

  listSubagents(ancestorThreadId: string) {
    return this.listThreadPages({ ancestorThreadId, archived: false, modelProviders: [], sourceKinds: ['subAgentThreadSpawn'] })
  }

  listThreadByArchive(threadId: string, archived: boolean) {
    return this.listThreads(null, {
      archived, includedThreadIds: [threadId], modelProviders: [], sourceKinds: allSources,
    })
  }

  async hasActiveDescendants(threadId: string) {
    const activeIn = async (archived: boolean) => {
      for await (const page of this.listThreadPages({
        archived, ancestorThreadId: threadId, modelProviders: [], sourceKinds: allSources,
      })) {
        if (page.data.some(thread => thread.status.type === 'active')) return true
      }
      return false
    }
    const activity = await Promise.all([activeIn(false), activeIn(true)])
    return activity.some(Boolean)
  }

  async pinnedSection(id: string) {
    for await (const page of this.pages(cursor => this.call('threadSection/list', { cursor, limit: 40 }))) {
      const section = page.data.find(section => section.id === id)
      if (section) return section
    }
  }

  searchMessages(searchTerm: string, archived: boolean, cursor: string | null) {
    // The pinned server's created_at message-search cursor loses precision
    // at a same-second boundary; updated_at retains it.
    return this.call('thread/search', { searchTerm, archived, cursor, limit: 40,
      sortKey: 'updated_at', sortDirection: 'desc',
    })
  }

  renameThread(threadId: string, name: string) {
    return this.call('thread/name/set', { threadId, name })
  }

  archiveThread(threadId: string) {
    return this.call('thread/archive', { threadId })
  }

  restoreThread(threadId: string) {
    return this.call('thread/unarchive', { threadId })
  }

  moveThread(threadId: string, sectionId: string | null) {
    return this.call('thread/section/move', { threadId, sectionId })
  }

  updateReadState(threadId: string, type: 'read' | 'unread', expectedRevision: string) {
    return this.call('thread/readState/update', { threadId, operation: { type }, expectedRevision })
  }

  async readGoal(threadId: string) {
    const { goal } = await this.call('thread/goal/get', { threadId })
    if (goal && goal.threadId !== threadId) throw new RpcProtocolError('Unexpected thread in goal response.')
    return goal
  }

  async setGoal(threadId: string, change: Pick<ClientParams['thread/goal/set'], 'objective' | 'status' | 'tokenBudget'>) {
    const { goal } = await this.call('thread/goal/set', { ...change, threadId, origin: 'user' })
    if (goal.threadId !== threadId) throw new RpcProtocolError('Unexpected thread in goal response.')
    return goal
  }

  clearGoal(threadId: string) {
    return this.call('thread/goal/clear', { threadId, origin: 'user' })
  }

  compactThread(threadId: string) {
    return this.call('thread/compact/start', { threadId })
  }

  listLoadedThreads(cursor: string | null) {
    return this.call('thread/loaded/list', { cursor, limit: 40 })
  }

  readThread(threadId: string, signal?: AbortSignal) {
    return this.call('thread/read', { threadId, includeTurns: false }, signal)
  }

  async listProjects(sortKey: ProjectSortKey, current: () => boolean) {
    const projects = new Map<string, Results['project/list']['data'][number]>()
    for await (const page of this.pages(cursor => this.call('project/list', {
      cursor, limit: 40, sortKey, sortDirection: sortKey === 'position' ? 'asc' : 'desc',
    }))) {
      if (!current()) return
      for (const project of page.data) projects.set(project.id, project)
    }
    return projects
  }

  readProject(projectId: string) {
    return this.call('project/read', { projectId })
  }

  createProject(params: ProjectCreateParams) { return this.call('project/create', params) }
  updateProject(params: ProjectUpdateParams) { return this.call('project/update', params) }
  deleteProject(projectId: string) { return this.call('project/delete', { projectId }) }
  moveProject(projectId: string, beforeProjectId: string | null) {
    return this.call('project/move', { projectId, beforeProjectId })
  }

  assignProject(threadId: string, projectId: string | null) {
    return this.call('thread/metadata/update', { threadId, projectId: projectId ?? '' })
  }

  localEnvironment() {
    return this.call('environment/info', { environmentId: 'local' })
  }

  readDirectory(path: string) { return this.call('fs/readDirectory', { path }) }

  fileMetadata(path: string, signal?: AbortSignal) { return this.call('fs/getMetadata', { path }, signal) }

  searchFiles(root: string, query: string, cancellationToken: string) {
    return this.call('fuzzyFileSearch', { roots: [root], query, cancellationToken })
  }

  async validateDirectory(path: string) {
    const metadata = await this.fileMetadata(path)
    if (!metadata.isDirectory) throw new Error('Working directory must be a directory on the App Server host.')
  }

  createThread(cwd: string, projectId?: string, { modelProvider, model, effort, approvalPolicy, sandbox }: NewThreadSettings = {}) {
    return this.call('thread/start', {
      cwd, projectId, historyMode: 'paginated', modelProvider, model, approvalPolicy, sandbox,
      config: effort === undefined ? undefined : { model_reasoning_effort: effort },
    })
  }

  async forkThread(threadId: string, modelProvider: string, lastTurnId?: string) {
    const params: ThreadForkParams = { threadId, modelProvider, lastTurnId, excludeTurns: true }
    const value = await this.rpc.call('thread/fork', params, undefined, undefined, value => {
      const thread = isRecord(value) && isRecord(value.thread) ? value.thread : undefined
      if (!isThreadId(thread?.id) || thread.id === threadId
        || (thread.forkedFromId != null && thread.forkedFromId !== threadId)) {
        throw new RpcProtocolError('App Server did not confirm a distinct fork destination.')
      }
    })
    const { thread } = value as { thread: { id: string; forkedFromId?: string | null } }
    const result = thread.forkedFromId === threadId && validResult('thread/fork', value)
      ? value as Results['thread/fork'] : undefined
    return { id: thread.id, result }
  }

  // Resuming subscribes this connection to a thread. The application retains opened
  // subscriptions for the session so running turns and approvals survive navigation.
  resumeThread(threadId: string, latestOnly = false) {
    return this.call('thread/resume', {
      threadId, excludeTurns: true,
      initialTurnsPage: latestOnly ? { ...history, limit: 1, itemsView: 'summary' }
        : { ...history, itemsView: this.historyView() },
    })
  }

  private historyView() {
    return this.itemsUnsupported ? 'full' : 'summary'
  }

  listTurns(
    threadId: string, cursor: string | null, sortDirection: 'asc' | 'desc' = history.sortDirection,
    summaries = false, limit: number = history.limit,
  ) {
    return this.call('thread/turns/list', {
      threadId, cursor, limit, sortDirection, itemsView: summaries ? 'summary' : this.historyView(),
    })
  }

  async listTurnItems(threadId: string, turnId: string, signal?: AbortSignal, afterItemId?: string) {
    const entries: Results['thread/items/list']['data'] = []
    const ids = new Set<string>()
    for await (const page of this.pages(cursor => this.itemHistory(() => this.call('thread/items/list', {
      threadId, turnId, cursor: cursor ?? (afterItemId ? { type: 'item', itemId: afterItemId } : null), sortDirection: 'asc',
      deferOutput: { commandExecution: true, mcpToolCall: true },
    }, signal)))) {
      for (const entry of page.data) {
        if (entry.turnId !== turnId || ids.has(entry.item.id)) {
          throw new RpcProtocolError('Unexpected item in thread/items/list response.')
        }
        ids.add(entry.item.id)
        entries.push(entry)
      }
    }
    return entries
  }

  async readTurnItem(threadId: string, turnId: string, itemId: string, signal?: AbortSignal) {
    const { data } = await this.itemHistory(() => this.call('thread/items/read', {
      threadId, turnId, itemIds: [itemId],
    }, signal))
    const [entry] = data
    if (data.length !== 1 || entry.turnId !== turnId || entry.item.id !== itemId || entry.outputDeferred) {
      throw new RpcProtocolError('Unexpected item in thread/items/read response.')
    }
    return entry.item
  }

  private async itemHistory<T>(read: () => Promise<T>) {
    if (this.itemsUnsupported) throw new RpcRemoteError(-32601, 'thread/items')
    try {
      return await read()
    } catch (error) {
      if (error instanceof RpcRemoteError && error.methodNotFound) this.itemsUnsupported = true
      throw error
    }
  }

  async listBackgroundTerminals(threadId: string, cursor: string | null) {
    const { data, nextCursor } = await this.call('thread/backgroundTerminals/list', { threadId, cursor, limit: 25 })
    return { nextCursor, data: data.map(({ processId, command, cwd, osPid, cpuPercent, rssKb }) => ({
      processId, command, cwd, osPid, cpuPercent,
      // The generated bigint is a JSON number on the wire.
      rssKb: rssKb == null ? null : Number(rssKb),
    })) }
  }

  async terminateBackgroundTerminal(threadId: string, processId: string) {
    const { terminated } = await this.call('thread/backgroundTerminals/terminate', { threadId, processId })
    return terminated
  }

  async listMcpServers(threadId: string, cursor: string | null) {
    const { data, nextCursor } = await this.call('mcpServerStatus/list', {
      threadId, cursor, limit: 25, detail: 'toolsAndAuthOnly',
    })
    return { nextCursor, data: data.map(({ name, environmentId, authStatus, runtimeStatus }) => ({
      name, environmentId: environmentId ?? null, authStatus, runtimeStatus: runtimeStatus ?? null,
    })) }
  }

  async readMcpServer(threadId: string, serverName: string, environmentId: string | null) {
    const { data } = await this.call('mcpServerStatus/list', { threadId, serverName, environmentId, detail: 'full' })
    const registration = data.find(row => row.name === serverName && (row.environmentId ?? null) === environmentId)
    if (!registration) return null
    return {
      toolsFailed: registration.toolsError != null,
      tools: Object.values(registration.tools).flatMap(tool => tool ? [describe(tool)] : []),
      resources: registration.resources.map(describe),
      resourceTemplates: registration.resourceTemplates.map(describe),
    }
  }

  reloadMcp() { return this.call('config/mcpServer/reload', undefined) }

  async listSkills(cwd?: string, forceReload = false) {
    const { data } = await this.call('skills/list', { cwds: cwd === undefined ? [] : [cwd], ...(forceReload ? { forceReload } : {}) })
    return data.map(entry => ({
      cwd: entry.cwd,
      skills: entry.skills.map(({ name, description, path, scope, pluginId, enabled }) => ({
        name, description, path, scope, pluginId, enabled,
      })),
      errors: entry.errors.length,
    }))
  }

  async writeSkill(path: string, enabled: boolean) {
    const result = await this.call('skills/config/write', { path, enabled })
    return result.effectiveEnabled
  }

  async listInstalledPlugins(cwd: string) {
    const { marketplaces, marketplaceLoadErrors } = await this.call('plugin/installed', { cwds: [cwd] })
    return {
      plugins: marketplaces.flatMap(({ name: marketplace, path: marketplacePath, plugins }) =>
        plugins.filter(plugin => plugin.installed).map(({ name, enabled, interface: presentation }) => ({
          name, marketplace, marketplacePath: marketplacePath ?? null, enabled,
          displayName: presentation?.displayName ?? name, description: presentation?.shortDescription,
        }))),
      errors: marketplaceLoadErrors.length,
    }
  }

  async readPlugin(pluginName: string, marketplace: string, marketplacePath: string | null) {
    const source = marketplacePath ? { marketplacePath } : { remoteMarketplaceName: marketplace }
    const { plugin } = await this.call('plugin/read', { pluginName, ...source })
    const matchesMarket = marketplacePath ? plugin.marketplacePath === marketplacePath
      : plugin.marketplacePath == null && plugin.marketplaceName === marketplace
    if (!matchesMarket || plugin.summary.name !== pluginName) throw new RpcProtocolError('Unexpected plugin identity.')
    return {
      description: plugin.summary.interface?.longDescription ?? plugin.description,
      skills: plugin.skills.map(describe), apps: plugin.apps.map(describe), mcpServers: plugin.mcpServers,
    }
  }

  async listApps(threadId: string, cursor: string | null) {
    const { data, nextCursor } = await this.call('app/list', { threadId, cursor, limit: 25 })
    return { data: data.map(appDisplay), nextCursor }
  }

  readAccount() { return this.call('account/read', { refreshToken: false }) }
  readRateLimits() { return this.call('account/rateLimits/read', { excludeResetCreditDetails: true }) }
  readMemoryStatus() { return this.call('memory/status', {}) }
  readRemoteControl() { return this.call('remoteControl/status/read', undefined) }
  listRemoteClients(environmentId: string, cursor: string | null) {
    return this.call('remoteControl/client/list', { environmentId, cursor, limit: 25 })
  }

  async readProviderCapabilities() {
    const { imageGeneration, webSearch } = await this.call('modelProvider/capabilities/read', {})
    return { imageGeneration, webSearch }
  }

  async listProviders() {
    const { data, defaultProviderId, canChangeDefault } = await this.call('modelProvider/list', {})
    return {
      defaultProviderId, canChangeDefault,
      data: data.map(({ id, name, canEdit, baseUrl, settings }) => ({
        id, name, canEdit, type: settings.type,
        origin: providerOrigin(baseUrl),
        auth: settings.type === 'customGateway' ? gatewayAuthMode(settings.auth?.mode) : undefined,
      })),
    }
  }

  async setDefaultProvider(providerId: string) {
    const { status } = await this.call('modelProvider/default/set', { providerId })
    return status
  }

  async listModels(modelProvider?: string) {
    const models = new Map<string, Results['model/list']['data'][number]>()
    for await (const page of this.pages(cursor => this.call('model/list', { cursor, limit: 40, modelProvider }))) {
      for (const model of page.data) {
        if (!model.hidden && !models.has(model.id)) models.set(model.id, model)
      }
    }
    return [...models.values()]
  }

  listCollaborationModes() {
    return this.call('collaborationMode/list', {})
  }

  async fastModeEnabled(threadId: string) {
    for await (const page of this.pages(cursor => this.call('experimentalFeature/list', { threadId, cursor }))) {
      const feature = page.data.find(feature => feature.name === 'fast_mode')
      if (feature) return feature.enabled
    }
    return false
  }

  private async *pages<Page extends { nextCursor: string | null }>(load: (cursor: string | null) => Promise<Page>) {
    const seen = new Set<string>()
    let cursor: string | null = null
    do {
      const page = await load(cursor)
      yield page
      cursor = page.nextCursor ?? null
      if (cursor !== null) {
        if (seen.has(cursor)) throw new RpcProtocolError('App Server repeated a page cursor.')
        seen.add(cursor)
      }
    } while (cursor !== null)
  }

  async startReview(threadId: string, target: ClientParams['review/start']['target']) {
    const { turn, reviewThreadId } = await this.call('review/start', { threadId, target, delivery: 'inline' })
    if (reviewThreadId !== threadId) throw new RpcProtocolError('Unexpected thread in review response.')
    return turn
  }

  startTurn(threadId: string, text: string, settings: TurnSettings, images: readonly string[] = [],
    skills: readonly SkillSelection[] = [],
  ) {
    return this.call('turn/start', { threadId, input: this.turnInput(text, images, skills), ...settings })
  }

  async steer(threadId: string, expectedTurnId: string, text: string, images: readonly string[] = [],
    skills: readonly SkillSelection[] = [],
  ) {
    const { turnId } = await this.call('turn/steer', { threadId, expectedTurnId, input: this.turnInput(text, images, skills) })
    if (turnId !== expectedTurnId) throw new RpcProtocolError('Unexpected turn in turn/steer response.')
  }

  private turnInput(text: string, images: readonly string[], skills: readonly SkillSelection[]): TurnStartParams['input'] {
    const input: TurnStartParams['input'] = []
    if (text || (!images.length && !skills.length)) input.push({ type: 'text', text, text_elements: [] })
    for (const url of images) input.push({ type: 'image', url })
    for (const { name, path } of skills) input.push({ type: 'skill', name, path })
    return input
  }

  interrupt(threadId: string, turnId: string) {
    return this.call('turn/interrupt', { threadId, turnId })
  }

  respond(approval: Approval, decision: ApprovalDecision) {
    const result: ServerRequestResults[Approval['method']] = { decision }
    this.rpc.respond(approval.id, result)
  }

  answer(request: UserInputRequest, answers: NativeAnswers) {
    this.rpc.respond(request.id, { answers })
  }

  private async call<M extends ClientRequest['method']>(
    method: M,
    params: ClientParams[M],
    signal?: AbortSignal,
    responseTimeoutMs?: number | null,
  ): Promise<Results[M]> {
    const result = await this.rpc.call(method, params, signal, responseTimeoutMs, result => {
      if (!validResult(method, result)) {
        throw new RpcProtocolError(`Invalid ${method} response. Check the Codex version.`)
      }
      if (params && 'threadId' in params && (method === 'thread/read' || method === 'thread/resume'
        || method === 'thread/unarchive' || method === 'thread/metadata/update')
        && (result as Results['thread/read']).thread.id !== params.threadId) {
        throw new RpcProtocolError(`Unexpected thread in ${method} response.`)
      }
      if (params && 'projectId' in params && (method === 'project/read' || method === 'project/update')
        && (result as Results['project/read']).project.id !== params.projectId) {
        throw new RpcProtocolError(`Unexpected project in ${method} response.`)
      }
    })
    return result as Results[M]
  }
}
