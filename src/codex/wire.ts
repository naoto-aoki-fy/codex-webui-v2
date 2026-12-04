import type { Project } from '../protocol/generated/v2/Project.ts'
import { isRecord, isRpcId } from '../rpc/client.ts'

const optionalText = (value: unknown) => value == null || typeof value === 'string'
const optionalNumber = (value: unknown) => value == null || (typeof value === 'number' && Number.isFinite(value))
const id = (value: unknown): value is string => typeof value === 'string' && value.length > 0
export const isThreadId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]+$/.test(value)
const index = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

function status(value: unknown) {
  if (!isRecord(value)) return false
  switch (value.type) {
    case 'active': return Array.isArray(value.activeFlags) && value.activeFlags.every(flag => typeof flag === 'string')
    case 'notLoaded':
    case 'idle':
    case 'systemError': return true
    default: return false
  }
}

function section(value: unknown) {
  return isRecord(value) && id(value.id) && id(value.name)
}

function projectId(value: unknown) { return value === null || id(value) }

export function isProject(value: unknown): value is Project {
  return isRecord(value) && id(value.id) && id(value.name) && Array.isArray(value.roots)
    && value.roots.every(root => isRecord(root) && id(root.path))
    && isRecord(value.metadata) && Object.values(value.metadata).every(entry => typeof entry === 'string')
}

function readState(value: unknown) {
  if (!isRecord(value) || !id(value.revision)) return false
  const position = value.firstUnread
  return position === null || (isRecord(position) && (position.type === 'threadStart'
    || (position.type === 'turn' && id(position.turnId))))
}

function thread(value: unknown) {
  return isRecord(value) && isThreadId(value.id) && status(value.status)
    && optionalText(value.name) && optionalText(value.preview) && optionalText(value.cwd)
    && (value.projectId === undefined || projectId(value.projectId))
    && optionalNumber(value.createdAt) && optionalNumber(value.updatedAt)
    && optionalText(value.parentThreadId) && (value.ephemeral == null || typeof value.ephemeral === 'boolean')
    && (value.forkedFromId == null || isThreadId(value.forkedFromId))
    && optionalText(value.path) && optionalText(value.modelProvider)
    && (value.section == null || section(value.section))
    && (value.canAcceptDirectInput == null || typeof value.canAcceptDirectInput === 'boolean')
}

function changes(value: unknown) {
  return Array.isArray(value) && value.every(change => isRecord(change) && typeof change.path === 'string'
    && optionalText(change.diff) && isRecord(change.kind) && typeof change.kind.type === 'string'
    && optionalText(change.kind.move_path))
}

function item(value: unknown) {
  if (!isRecord(value) || !id(value.id) || !id(value.type)) return false
  switch (value.type) {
    case 'userMessage':
      return Array.isArray(value.content) && value.content.every(input => isRecord(input) && id(input.type)
        && (input.type !== 'text' || typeof input.text === 'string'))
    case 'enteredReviewMode': return typeof value.review === 'string'
    case 'agentMessage': return typeof value.text === 'string' && optionalText(value.phase)
    case 'plan': return typeof value.text === 'string'
    case 'reasoning': return Array.isArray(value.summary) && value.summary.every(part => typeof part === 'string')
    case 'commandExecution': return typeof value.command === 'string' && optionalText(value.aggregatedOutput)
      && optionalText(value.cwd) && optionalText(value.status) && optionalNumber(value.exitCode)
      && optionalNumber(value.durationMs)
    case 'mcpToolCall': return typeof value.server === 'string' && typeof value.tool === 'string'
      && optionalText(value.status) && (value.result == null || (isRecord(value.result) && Array.isArray(value.result.content)))
      && (value.error == null || (isRecord(value.error) && typeof value.error.message === 'string'))
    case 'fileChange': return optionalText(value.status) && changes(value.changes)
    default: return true
  }
}

function itemEntry(value: unknown) {
  return isRecord(value) && id(value.turnId) && item(value.item)
    && (value.outputDeferred === undefined || typeof value.outputDeferred === 'boolean')
    && optionalNumber(value.startedAtMs) && optionalNumber(value.completedAtMs)
}

function turn(value: unknown) {
  return isRecord(value) && id(value.id)
    && (value.status === 'inProgress' || value.status === 'completed'
      || value.status === 'failed' || value.status === 'interrupted')
    && (value.rootTurnId == null || id(value.rootTurnId))
    && Array.isArray(value.items) && value.items.every(item)
    && (value.error == null || isRecord(value.error))
}

function page(value: unknown, entry: (entry: unknown) => boolean) {
  return isRecord(value) && optionalText(value.nextCursor) && optionalText(value.backwardsCursor) && Array.isArray(value.data) && value.data.every(entry)
}

function model(value: unknown) {
  return isRecord(value) && id(value.id) && id(value.model) && id(value.displayName)
    && typeof value.description === 'string' && typeof value.hidden === 'boolean'
    && typeof value.isDefault === 'boolean' && optionalText(value.defaultReasoningEffort)
    && optionalText(value.defaultServiceTier)
    && (value.availabilityNux == null || (isRecord(value.availabilityNux) && id(value.availabilityNux.message)))
    && (value.supportedReasoningEfforts == null || (Array.isArray(value.supportedReasoningEfforts)
      && value.supportedReasoningEfforts.every(entry => isRecord(entry) && id(entry.reasoningEffort)
        && typeof entry.description === 'string')))
    && (value.serviceTiers == null || (Array.isArray(value.serviceTiers) && value.serviceTiers.every(entry =>
      isRecord(entry) && id(entry.id) && id(entry.name) && typeof entry.description === 'string')))
}

function sandbox(value: unknown) {
  return value == null || (isRecord(value) && ['dangerFullAccess', 'readOnly', 'externalSandbox', 'workspaceWrite']
    .some(type => value.type === type))
}

function executionSettings(value: unknown) {
  return isRecord(value) && optionalText(value.model) && optionalText(value.modelProvider)
    && sandbox(value.sandbox) && sandbox(value.sandboxPolicy)
    && (value.approvalPolicy == null || ['untrusted', 'on-request', 'never'].includes(value.approvalPolicy as string)
      || (isRecord(value.approvalPolicy) && isRecord(value.approvalPolicy.granular)))
    && (value.activePermissionProfile == null || (isRecord(value.activePermissionProfile)
      && id(value.activePermissionProfile.id)))
    && optionalText(value.reasoningEffort) && optionalText(value.effort) && optionalText(value.serviceTier)
    && (value.collaborationMode == null || (isRecord(value.collaborationMode)
      && id(value.collaborationMode.mode)))
}

function tokenBreakdown(value: unknown) {
  return isRecord(value) && [
    'totalTokens', 'inputTokens', 'cachedInputTokens', 'cacheWriteInputTokens',
    'outputTokens', 'reasoningOutputTokens',
  ].every(key => index(value[key]))
}

function tokenUsage(value: unknown) {
  return isRecord(value) && tokenBreakdown(value.last) && tokenBreakdown(value.total)
    && (value.modelContextWindow === null || index(value.modelContextWindow))
}

function account(value: unknown) {
  return value === null || (isRecord(value) && (
    value.type === 'apiKey' || value.type === 'gcp'
    || (value.type === 'amazonBedrock' && typeof value.usesCodexManagedCredentials === 'boolean')
    || (value.type === 'chatgpt' && id(value.planType) && optionalText(value.email) && optionalText(value.workspaceName))
  ))
}

function rateWindow(value: unknown) {
  return value === null || (isRecord(value) && index(value.usedPercent)
    && (value.windowDurationMins === null || index(value.windowDurationMins))
    && (value.resetsAt === null || (index(value.resetsAt) && Number(value.resetsAt) <= 8_640_000_000_000)))
}

function rateSnapshot(value: unknown) {
  return isRecord(value) && optionalText(value.limitId) && optionalText(value.limitName)
    && rateWindow(value.primary) && rateWindow(value.secondary)
}

function remoteStatus(value: Record<string, unknown>) {
  return ['disabled', 'connecting', 'connected', 'errored'].some(status => value.status === status)
    && (value.environmentId === null || id(value.environmentId))
}

function threadGoal(value: unknown) {
  return isRecord(value) && isThreadId(value.threadId) && id(value.objective)
    && ['active', 'paused', 'blocked', 'usageLimited', 'budgetLimited', 'complete'].some(status => value.status === status)
    && (value.tokenBudget === null || (index(value.tokenBudget) && value.tokenBudget !== 0))
    && index(value.tokensUsed) && index(value.timeUsedSeconds) && index(value.createdAt)
}

const mcpStates = ['notStarted', 'starting', 'connected', 'authenticationRequired', 'failed', 'cancelled', 'disabled']
const mcpAuthStates = ['unknown', 'unsupported', 'notLoggedIn', 'bearerToken', 'oAuth']
const mcpStartupStates = ['starting', 'ready', 'failed', 'cancelled']

function namedDescription(value: unknown) {
  return isRecord(value) && id(value.name) && optionalText(value.description)
}

function mcpStatus(value: unknown) {
  return isRecord(value) && id(value.name) && optionalText(value.environmentId)
    && (value.runtimeStatus == null || mcpStates.some(state => state === value.runtimeStatus))
    && mcpAuthStates.some(state => state === value.authStatus) && optionalText(value.toolsError)
    && isRecord(value.tools) && Object.values(value.tools).every(namedDescription)
    && Array.isArray(value.resources) && value.resources.every(namedDescription)
    && Array.isArray(value.resourceTemplates) && value.resourceTemplates.every(namedDescription)
}

function skillMetadata(value: unknown) {
  return namedDescription(value) && isRecord(value) && id(value.path) && id(value.scope)
    && typeof value.enabled === 'boolean' && optionalText(value.pluginId)
}

function pluginSummary(value: unknown) {
  return isRecord(value) && id(value.id) && id(value.name)
    && typeof value.installed === 'boolean' && typeof value.enabled === 'boolean'
    && (value.interface == null || (isRecord(value.interface) && optionalText(value.interface.displayName)
      && optionalText(value.interface.shortDescription) && optionalText(value.interface.longDescription)))
}

function appsEntry(value: unknown) {
  return namedDescription(value) && isRecord(value) && id(value.id)
    && typeof value.isAccessible === 'boolean' && typeof value.isEnabled === 'boolean'
    && Array.isArray(value.pluginDisplayNames) && value.pluginDisplayNames.every(entry => typeof entry === 'string')
}

export function validInitializeResult(value: unknown) {
  return isRecord(value) && id(value.userAgent) && optionalText(value.platformFamily)
    && optionalText(value.platformOs) && optionalText(value.codexHome)
}

// Check fields consumed by the application. Generated types define the full wire contract.
export function validResult(method: string, value: unknown) {
  if (!isRecord(value)) return false
  switch (method) {
    case 'thread/backgroundTerminals/list': return page(value, entry => isRecord(entry)
      && id(entry.processId) && typeof entry.command === 'string' && typeof entry.cwd === 'string'
      && (entry.osPid == null || index(entry.osPid)) && optionalNumber(entry.cpuPercent)
      && (entry.rssKb == null || index(entry.rssKb)))
    case 'thread/backgroundTerminals/terminate': return typeof value.terminated === 'boolean'
    case 'command/exec': return Number.isSafeInteger(value.exitCode) && value.stdout === '' && value.stderr === ''
    case 'command/exec/write':
    case 'command/exec/terminate': return Object.keys(value).length === 0
    case 'initialize': return validInitializeResult(value)
    case 'fs/getMetadata': return typeof value.isDirectory === 'boolean'
      && typeof value.isFile === 'boolean' && typeof value.isSymlink === 'boolean'
      && typeof value.createdAtMs === 'number' && Number.isFinite(value.createdAtMs)
      && typeof value.modifiedAtMs === 'number' && Number.isFinite(value.modifiedAtMs)
    case 'fs/readDirectory': return Array.isArray(value.entries) && value.entries.every(entry =>
      isRecord(entry) && id(entry.fileName) && typeof entry.isDirectory === 'boolean' && typeof entry.isFile === 'boolean')
    case 'fuzzyFileSearch': return Array.isArray(value.files) && value.files.every(file =>
      isRecord(file) && id(file.root) && id(file.path) && id(file.file_name) && index(file.score)
      && (file.match_type === 'file' || file.match_type === 'directory')
      && (file.indices === null || (Array.isArray(file.indices) && file.indices.every(index))))
    case 'environment/info': return value.cwd === null || id(value.cwd)
    case 'project/list': return page(value, isProject)
    case 'project/read':
    case 'project/create':
    case 'project/update': return isProject(value.project)
    case 'thread/list': return page(value, thread) && (value.readStates == null
      || (isRecord(value.readStates) && Object.values(value.readStates).every(readState)))
    case 'threadSection/list': return page(value, section)
    case 'thread/search': return page(value, entry =>
      isRecord(entry) && thread(entry.thread) && typeof entry.snippet === 'string')
    case 'thread/name/set':
    case 'thread/compact/start':
    case 'thread/archive':
    case 'project/delete':
    case 'project/move':
    case 'thread/section/move': return Object.keys(value).length === 0
    case 'thread/metadata/update':
    case 'thread/unarchive': return thread(value.thread)
    case 'thread/goal/get': return value.goal === null || threadGoal(value.goal)
    case 'thread/goal/set': return threadGoal(value.goal)
    case 'thread/goal/clear': return typeof value.cleared === 'boolean'
    case 'thread/readState/update': return readState(value.readState)
    case 'thread/loaded/list': return page(value, isThreadId)
    case 'thread/turns/list': return page(value, turn)
    case 'thread/items/list': return page(value, itemEntry)
    case 'thread/items/read': return Array.isArray(value.data) && value.data.every(itemEntry)
    case 'thread/read':
      return thread(value.thread) && (value.readState == null || readState(value.readState))
    case 'thread/start': return thread(value.thread) && executionSettings(value)
    case 'thread/fork':
      return thread(value.thread) && isRecord(value.thread) && id(value.thread.path)
        && typeof value.thread.ephemeral === 'boolean' && !value.thread.ephemeral
        && projectId(value.thread.projectId) && id(value.thread.cwd) && id(value.thread.modelProvider)
        && id(value.model) && id(value.modelProvider) && executionSettings(value)
    case 'thread/resume':
      return thread(value.thread) && executionSettings(value) && (value.initialTurnsPage == null || page(value.initialTurnsPage, turn))
    case 'mcpServerStatus/list': return page(value, mcpStatus)
    case 'config/mcpServer/reload': return Object.keys(value).length === 0
    case 'skills/list': return Array.isArray(value.data) && value.data.every(entry => isRecord(entry)
      && id(entry.cwd) && Array.isArray(entry.skills) && entry.skills.every(skillMetadata) && Array.isArray(entry.errors))
    case 'skills/config/write': return typeof value.effectiveEnabled === 'boolean'
    case 'plugin/installed': return Array.isArray(value.marketplaceLoadErrors)
      && Array.isArray(value.marketplaces) && value.marketplaces.every(market => isRecord(market)
        && id(market.name) && optionalText(market.path) && Array.isArray(market.plugins) && market.plugins.every(pluginSummary))
    case 'plugin/read': {
      const plugin = value.plugin
      return isRecord(plugin) && id(plugin.marketplaceName) && optionalText(plugin.marketplacePath)
        && pluginSummary(plugin.summary) && optionalText(plugin.description)
        && Array.isArray(plugin.skills) && plugin.skills.every(namedDescription)
        && Array.isArray(plugin.apps) && plugin.apps.every(namedDescription)
        && Array.isArray(plugin.mcpServers) && plugin.mcpServers.every(id)
    }
    case 'app/list': return page(value, appsEntry)
    case 'account/read': return account(value.account) && typeof value.requiresOpenaiAuth === 'boolean'
    case 'account/rateLimits/read': return rateSnapshot(value.rateLimits)
      && (value.rateLimitsByLimitId == null || (isRecord(value.rateLimitsByLimitId)
        && Object.values(value.rateLimitsByLimitId).every(rateSnapshot)))
    case 'memory/status': return index(value.v2ConsolidatedThreads) && typeof value.v2Ready === 'boolean'
    case 'remoteControl/status/read': return remoteStatus(value)
    case 'remoteControl/client/list': return page(value, entry => isRecord(entry)
      && id(entry.clientId) && optionalText(entry.displayName) && optionalText(entry.deviceType) && optionalText(entry.platform))
    case 'modelProvider/capabilities/read':
      return typeof value.imageGeneration === 'boolean' && typeof value.webSearch === 'boolean'
    case 'modelProvider/list': {
      if (!id(value.defaultProviderId) || typeof value.canChangeDefault !== 'boolean' || !Array.isArray(value.data)) return false
      const ids = new Set<string>()
      return value.data.every(entry => {
        if (!isRecord(entry) || !id(entry.id) || ids.has(entry.id) || typeof entry.name !== 'string'
          || typeof entry.canEdit !== 'boolean' || !isRecord(entry.settings) || !id(entry.settings.type)) return false
        const auth = entry.settings.auth
        if (entry.settings.type === 'customGateway' && auth != null
          && (!isRecord(auth) || !id(auth.mode))) return false
        ids.add(entry.id)
        return true
      })
    }
    case 'modelProvider/default/set':
      return (value.status === 'ok' || value.status === 'okOverridden') && id(value.version) && id(value.filePath)
    case 'model/list': return page(value, model)
    case 'experimentalFeature/list': return page(value, entry =>
      isRecord(entry) && id(entry.name) && typeof entry.enabled === 'boolean')
    case 'collaborationMode/list': return Array.isArray(value.data) && value.data.every(mode =>
      isRecord(mode) && id(mode.name) && optionalText(mode.mode) && optionalText(mode.model)
      && optionalText(mode.reasoning_effort))
    case 'turn/steer': return id(value.turnId)
    case 'review/start': return isThreadId(value.reviewThreadId) && turn(value.turn)
    case 'turn/start': return turn(value.turn)
    default: return true
  }
}

export function validNotification(method: string, value: unknown): boolean | undefined {
  const params = isRecord(value) ? value : {}
  const hasThread = isThreadId(params.threadId)
  const turnId = hasThread && id(params.turnId)
  switch (method) {
    case 'skills/changed': return isRecord(value)
    case 'app/list/updated': return Array.isArray(params.data) && params.data.every(appsEntry)
    case 'mcpServer/startupStatus/updated': return (params.threadId == null || hasThread)
      && id(params.name) && optionalText(params.environmentId) && mcpStartupStates.some(state => state === params.status)
    case 'command/exec/outputDelta': return id(params.processId)
      && (params.stream === 'stdout' || params.stream === 'stderr')
      && typeof params.deltaBase64 === 'string' && typeof params.capReached === 'boolean'
    case 'thread/started': return thread(params.thread)
    case 'thread/name/updated': return hasThread && optionalText(params.threadName)
    case 'thread/archived':
    case 'thread/unarchived':
    case 'thread/reverted':
    case 'thread/deleted': return hasThread
    case 'thread/section/changed': return hasThread && (params.sectionId === null || id(params.sectionId))
    case 'thread/project/updated': return hasThread && projectId(params.projectId)
    case 'project/changed': return id(params.projectId)
      && (params.changeType === 'created' || params.changeType === 'updated' || params.changeType === 'deleted')
    case 'thread/readState/changed': return hasThread && readState(params.readState)
    case 'thread/settings/updated': return hasThread && executionSettings(params.threadSettings)
    case 'account/updated': return (params.authMode === null || id(params.authMode))
      && (params.planType === null || id(params.planType)) && optionalText(params.reason)
    case 'account/rateLimits/updated': return rateSnapshot(params.rateLimits)
    case 'remoteControl/status/changed': return remoteStatus(params)
    case 'thread/goal/updated': return hasThread && isRecord(params.goal)
      && params.goal.threadId === params.threadId && threadGoal(params.goal)
    case 'thread/goal/cleared': return hasThread
    case 'thread/tokenUsage/updated': return turnId && tokenUsage(params.tokenUsage)
    case 'thread/status/changed': return hasThread && status(params.status)
    case 'turn/started':
    case 'turn/completed': return hasThread && turn(params.turn)
    case 'model/rerouted': return turnId && id(params.fromModel) && id(params.toModel)
    case 'item/started':
    case 'item/completed': return turnId && item(params.item)
    case 'item/agentMessage/delta':
    case 'item/plan/delta':
    case 'item/commandExecution/outputDelta':
      return turnId && id(params.itemId) && typeof params.delta === 'string'
    case 'item/reasoning/summaryPartAdded':
    case 'item/reasoning/summaryTextDelta':
      return turnId && id(params.itemId) && index(params.summaryIndex)
        && (method === 'item/reasoning/summaryPartAdded' || typeof params.delta === 'string')
    case 'turn/plan/updated':
      return turnId && optionalText(params.explanation) && Array.isArray(params.plan)
        && params.plan.every(step => isRecord(step) && typeof step.step === 'string'
          && (step.status === 'pending' || step.status === 'inProgress' || step.status === 'completed'))
    case 'item/fileChange/patchUpdated': return turnId && id(params.itemId) && changes(params.changes)
    case 'serverRequest/resolved': return hasThread && isRpcId(params.requestId)
    case 'error': return turnId && typeof params.willRetry === 'boolean' && isRecord(params.error)
  }
}

export function validServerRequest(method: string, value: unknown) {
  if (!isRecord(value) || !isThreadId(value.threadId) || !id(value.turnId) || !id(value.itemId)) return false
  if (method === 'item/tool/requestUserInput') {
    const seen = new Set<string>()
    return typeof value.isBlocking === 'boolean' && Array.isArray(value.questions) && value.questions.length > 0
      && value.questions.every(question => {
        if (!isRecord(question) || typeof question.id !== 'string' || !question.id || seen.has(question.id)
          || typeof question.header !== 'string' || !id(question.question)
          || typeof question.isOther !== 'boolean' || typeof question.isSecret !== 'boolean') return false
        seen.add(question.id)
        return question.options === null || (Array.isArray(question.options) && question.options.every(option =>
          isRecord(option) && id(option.label) && typeof option.description === 'string'))
      })
  }
  if (!optionalText(value.reason)) return false
  if (method === 'item/fileChange/requestApproval') return optionalText(value.grantRoot)
  const { kind, availableDecisions, networkApprovalContext } = value
  return (kind === undefined || kind === 'command' || kind === 'humanCommand' || kind === 'writeStdin')
    && optionalText(value.command) && optionalText(value.cwd)
    && (networkApprovalContext == null || (isRecord(networkApprovalContext)
      && id(networkApprovalContext.host) && id(networkApprovalContext.protocol)))
    && (availableDecisions == null || Array.isArray(availableDecisions))
}
