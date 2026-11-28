import { isRecord, isRpcId } from '../rpc/client.ts'

const optionalText = (value: unknown) => value == null || typeof value === 'string'
const id = (value: unknown) => typeof value === 'string' && value.length > 0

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

function thread(value: unknown) {
  return isRecord(value) && id(value.id) && status(value.status)
    && optionalText(value.name) && optionalText(value.preview) && optionalText(value.cwd)
    && (value.canAcceptDirectInput == null || typeof value.canAcceptDirectInput === 'boolean')
}

function changes(value: unknown) {
  return Array.isArray(value) && value.every(change => isRecord(change) && typeof change.path === 'string'
    && typeof change.diff === 'string' && isRecord(change.kind) && typeof change.kind.type === 'string')
}

function item(value: unknown) {
  if (!isRecord(value) || !id(value.id) || !id(value.type)) return false
  switch (value.type) {
    case 'userMessage':
      return Array.isArray(value.content) && value.content.every(input => isRecord(input) && id(input.type)
        && (input.type !== 'text' || typeof input.text === 'string'))
    case 'agentMessage': return typeof value.text === 'string'
    case 'commandExecution': return typeof value.command === 'string' && optionalText(value.aggregatedOutput)
    case 'fileChange': return changes(value.changes)
    default: return true
  }
}

function turn(value: unknown) {
  return isRecord(value) && id(value.id)
    && (value.status === 'inProgress' || value.status === 'completed'
      || value.status === 'failed' || value.status === 'interrupted')
    && Array.isArray(value.items) && value.items.every(item)
    && (value.error == null || isRecord(value.error))
}

function page(value: unknown, entry: (entry: unknown) => boolean) {
  return isRecord(value) && optionalText(value.nextCursor) && Array.isArray(value.data) && value.data.every(entry)
}

// Check fields consumed by the application. Generated types define the full wire contract.
export function validResult(method: string, value: unknown) {
  if (!isRecord(value)) return false
  switch (method) {
    case 'initialize': return id(value.userAgent)
    case 'fs/getMetadata': return typeof value.isDirectory === 'boolean'
    case 'thread/list': return page(value, thread)
    case 'thread/loaded/list': return page(value, id)
    case 'thread/turns/list': return page(value, turn)
    case 'thread/read':
    case 'thread/start': return thread(value.thread)
    case 'thread/resume':
      return thread(value.thread) && (value.initialTurnsPage == null || page(value.initialTurnsPage, turn))
    case 'turn/start': return turn(value.turn)
    default: return true
  }
}

export function validNotification(method: string, value: unknown): boolean | undefined {
  const params = isRecord(value) ? value : {}
  const threadId = id(params.threadId)
  const turnId = threadId && id(params.turnId)
  switch (method) {
    case 'thread/started': return thread(params.thread)
    case 'thread/name/updated': return threadId && optionalText(params.threadName)
    case 'thread/status/changed': return threadId && status(params.status)
    case 'turn/started':
    case 'turn/completed': return threadId && turn(params.turn)
    case 'item/started':
    case 'item/completed': return turnId && item(params.item)
    case 'item/agentMessage/delta':
    case 'item/commandExecution/outputDelta':
      return turnId && id(params.itemId) && typeof params.delta === 'string'
    case 'item/fileChange/patchUpdated': return turnId && id(params.itemId) && changes(params.changes)
    case 'serverRequest/resolved': return threadId && isRpcId(params.requestId)
    case 'error': return turnId && typeof params.willRetry === 'boolean' && isRecord(params.error)
  }
}

export function validApproval(method: string, value: unknown) {
  if (!isRecord(value) || !id(value.threadId) || !id(value.turnId) || !id(value.itemId)
    || !optionalText(value.reason)) return false
  if (method === 'item/fileChange/requestApproval') return optionalText(value.grantRoot)
  const { kind, availableDecisions, networkApprovalContext } = value
  return (kind === undefined || kind === 'command' || kind === 'humanCommand' || kind === 'writeStdin')
    && optionalText(value.command) && optionalText(value.cwd)
    && (networkApprovalContext == null || (isRecord(networkApprovalContext)
      && id(networkApprovalContext.host) && id(networkApprovalContext.protocol)))
    && (availableDecisions == null || Array.isArray(availableDecisions))
}
