import { initializeParams } from '../codex/initialize.ts'
import { validInitializeResult } from '../codex/wire.ts'
import { isRecord, isRpcId, type RpcId } from '../rpc/client.ts'
import type { TabMessage, WorkerMessage } from './shared-messages.ts'
import { parseWebSocketEndpoint, TransportError, WebSocketOpenError, WebSocketTransport } from './websocket.ts'

type Frame = Record<string, unknown>
type Participant = { port: MessagePort; group?: Target; binding?: Binding }
type Binding = {
  port: MessagePort; token: number; initialized: boolean; threads: Set<string>
  calls: Map<RpcId, number>; processes: Map<string, string>
}
type Pending = { binding?: Binding; id: RpcId; method: string; process?: string }
type Target = {
  endpoint: string; compression: boolean; participants: Set<Participant>; connection?: Connection
}
type Connection = {
  target: Target; generation: number; socket: WebSocketTransport
  nextId: number; initializeTimer?: ReturnType<typeof setTimeout>; initialization?: Frame
  pending: Map<number, Pending>; processes: Map<string, { binding: Binding; localId: string; request: number }>
  requests: Map<RpcId, Frame>; settled: Set<RpcId>
}

const targets = new Map<string, Target>()
let generation = 0
const sidebarUpdates = new Set([
  'thread/started', 'thread/deleted', 'thread/name/updated', 'thread/archived', 'thread/unarchived',
  'thread/section/changed', 'thread/project/updated', 'thread/readState/changed', 'thread/status/changed',
])
const commandControls = new Set(['command/exec/write', 'command/exec/terminate'])

function post(port: MessagePort, message: WorkerMessage) { port.postMessage(message) }

function deliver(binding: Binding, frame: Frame | string, restored?: true) {
  const raw = typeof frame === 'string' ? frame : JSON.stringify(frame)
  post(binding.port, { type: 'frame', token: binding.token, raw, restored })
}

function open(binding: Binding, connection: Connection) {
  post(binding.port, {
    type: 'open', token: binding.token, generation: connection.generation, socket: connection.socket.socketInfo,
  })
}

function retire(connection: Connection, error: Error, keep?: Binding) {
  const { target, socket } = connection
  if (target.connection !== connection) return
  target.connection = undefined
  clearTimeout(connection.initializeTimer)
  socket.close()
  for (const participant of target.participants) {
    const binding = participant.binding
    if (!binding || binding === keep) continue
    participant.binding = undefined
    post(binding.port, {
      type: 'disconnect', token: binding.token, message: error.message,
      openFailure: error instanceof WebSocketOpenError ? error.reason : undefined,
    })
  }
}

function send(connection: Connection, frame: Frame) {
  try {
    connection.socket.send(JSON.stringify(frame))
    return true
  } catch {
    retire(connection, new TransportError('WebSocket could not send the message.'))
    return false
  }
}

function start(target: Target) {
  const socket = new WebSocketTransport(target.endpoint, undefined, target.compression)
  const connection: Connection = {
    target, generation: ++generation, socket, nextId: 0,
    pending: new Map(), processes: new Map(), requests: new Map(), settled: new Set(),
  }
  target.connection = connection
  for (const { port, binding } of target.participants) {
    if (!binding) post(port, { type: 'reconnect' })
  }
  void socket.connect({
    message: raw => { if (target.connection === connection) receive(connection, raw) },
    disconnected: error => retire(connection, error),
  }).then(() => {
    if (target.connection !== connection) return
    connection.initializeTimer = setTimeout(() => retire(connection, new TransportError('App Server initialization timed out.')), 30_000)
    send(connection, { id: 0, method: 'initialize', params: initializeParams })
  }).catch(() => retire(connection, new TransportError('Could not open the App Server WebSocket.')))
}

function unbind(participant: Participant, terminate = true) {
  const { group, binding } = participant
  participant.binding = undefined
  const connection = group?.connection
  if (!binding || !connection) return
  for (const request of binding.calls.values()) connection.pending.delete(request)
  for (const processId of binding.processes.values()) {
    const process = connection.processes.get(processId)
    if (process) connection.pending.delete(process.request)
    connection.processes.delete(processId)
    if (terminate) {
      // The tab's workspace helpers would have been terminated by closing its own socket.
      send(connection, { id: ++connection.nextId, method: 'command/exec/terminate', params: { processId } })
    }
  }
}

function leave(participant: Participant) {
  const target = participant.group
  if (!target) return
  target.participants.delete(participant)
  unbind(participant, !!target.participants.size)
  participant.group = undefined
  if (target.participants.size) return
  if (target.connection) retire(target.connection, new TransportError('WebSocket disconnected.'))
  targets.delete(target.endpoint)
}

function join(participant: Participant, message: Extract<TabMessage, { type: 'join' }>) {
  const { port } = participant
  const { token, compression, intent } = message
  let endpoint: string
  try {
    endpoint = parseWebSocketEndpoint(message.endpoint)
    if (!endpoint) throw new Error()
  } catch {
    post(port, { type: 'disconnect', token, message: 'The shared WebSocket address is invalid.' })
    return
  }
  if (participant.group?.endpoint !== endpoint) leave(participant)
  let target = targets.get(endpoint)
  if (!target) {
    target = { endpoint, compression, participants: new Set() }
    targets.set(endpoint, target)
  }
  participant.group = target
  target.participants.add(participant)
  unbind(participant)
  const binding: Binding = {
    port, token, initialized: false, threads: new Set(), calls: new Map(), processes: new Map(),
  }
  participant.binding = binding
  if (intent === 'settings') target.compression = compression
  const current = target.connection
  // A reconnect applies to the generation the initiating tab observed. Two tabs
  // asking to replace that generation join the same replacement.
  const replace = current?.initialization && current.generation === message.generation
    && (intent === 'reconnect' || (intent === 'settings' && target.participants.size === 1))
  if (replace) retire(current, new TransportError('The shared connection is reconnecting.'), binding)
  if (!target.connection) start(target)
  else if (target.connection.initialization) open(binding, target.connection)
}

function forget(connection: Connection, binding: Binding, id: RpcId) {
  const request = binding.calls.get(id)
  if (request === undefined) return
  binding.calls.delete(id)
  const pending = connection.pending.get(request)
  if (pending?.process) pending.binding = undefined
  else connection.pending.delete(request)
}

function settle(connection: Connection, id: RpcId) {
  connection.requests.delete(id)
  connection.settled.add(id)
}

function broadcast(connection: Connection, frame: Frame | string, threadId?: string) {
  for (const { binding } of connection.target.participants) {
    if (binding?.initialized && (!threadId || binding.threads.has(threadId))) deliver(binding, frame)
  }
}

function sendFromTab(connection: Connection, binding: Binding, raw: string) {
  const frame = parseFrame(raw)
  if (!frame) return
  const { id, method } = frame
  if (method === 'initialize') {
    if (isRpcId(id) && !binding.initialized) deliver(binding, { id, result: connection.initialization })
    return
  }
  if (method === 'initialized') {
    if (binding.initialized) return
    binding.initialized = true
    for (const request of connection.requests.values()) deliver(binding, request, true)
    return
  }
  if (!binding.initialized) return
  if (isRpcId(id)) {
    if (typeof method === 'string') {
      call(connection, binding, frame, id, method)
    } else {
      const request = connection.requests.get(id)
      if (request && ('result' in frame) !== ('error' in frame) && send(connection, frame)) {
        settle(connection, id)
        const threadId = isRecord(request.params) ? request.params.threadId : undefined
        if (typeof threadId === 'string') {
          broadcast(connection, { method: 'serverRequest/resolved', params: { requestId: id, threadId } })
        }
      }
    }
  } else if (typeof method === 'string') {
    send(connection, frame)
  }
}

function call(connection: Connection, binding: Binding, frame: Frame, id: RpcId, method: string) {
  const params = isRecord(frame.params) ? frame.params : undefined
  const threadId = params?.threadId
  if (typeof threadId === 'string' && (method === 'thread/resume' || method === 'turn/start' || method === 'turn/steer')) {
    binding.threads.add(threadId)
  }
  const request = ++connection.nextId
  const localId = typeof params?.processId === 'string' ? params.processId : undefined
  let process: string | undefined
  if (method === 'command/exec' && localId) {
    if (binding.processes.has(localId)) {
      deliver(binding, { id, error: { code: -32602, message: 'Command process already exists.' } })
      return
    }
    process = `webui-shared-${request}`
    binding.processes.set(localId, process)
    connection.processes.set(process, { binding, localId, request })
    frame.params = { ...params, processId: process }
  } else if (commandControls.has(method)) {
    const processId = localId && binding.processes.get(localId)
    if (!processId) {
      deliver(binding, { id, error: { code: -32602, message: 'Command process is unavailable.' } })
      return
    }
    frame.params = { ...params, processId }
  }
  binding.calls.set(id, request)
  connection.pending.set(request, { binding, id, method, process })
  send(connection, { ...frame, id: request })
}

function parseFrame(raw: string) {
  try {
    const frame: unknown = JSON.parse(raw)
    return isRecord(frame) ? frame : undefined
  } catch { return undefined }
}

function receive(connection: Connection, raw: string) {
  const frame = parseFrame(raw)
  if (!frame || ('jsonrpc' in frame && frame.jsonrpc !== '2.0')) {
    broadcast(connection, raw)
    return
  }
  const { id, method, params, result } = frame
  if (!connection.initialization && id === 0 && !('method' in frame)) {
    clearTimeout(connection.initializeTimer)
    if ('error' in frame || !isRecord(result) || !validInitializeResult(result)) {
      retire(connection, new TransportError('App Server initialization failed. Check the proxy and Codex version.'))
    } else if (send(connection, { method: 'initialized' })) {
      connection.initialization = result
      for (const { binding } of connection.target.participants) if (binding) open(binding, connection)
    }
  } else if (typeof method === 'string' && method && isRpcId(id) && !('result' in frame || 'error' in frame)) {
    if (connection.settled.has(id)) return
    const previous = connection.requests.get(id)
    if (previous) {
      if (previous.method !== method || JSON.stringify(previous.params) !== JSON.stringify(params)) {
        retire(connection, new TransportError('Conflicting server requests. Reconnect to refresh pending requests.'))
      }
      return
    }
    connection.requests.set(id, frame)
    broadcast(connection, raw)
  } else if (!('method' in frame) && typeof id === 'number') {
    const pending = connection.pending.get(id)
    if (!pending) return
    connection.pending.delete(id)
    const { binding, process } = pending
    if (process) {
      const owner = connection.processes.get(process)
      owner?.binding.processes.delete(owner.localId)
      connection.processes.delete(process)
    }
    if (!binding) return
    binding.calls.delete(pending.id)
    if ((pending.method === 'thread/start' || pending.method === 'thread/fork')
      && isRecord(result) && isRecord(result.thread) && typeof result.thread.id === 'string') {
      binding.threads.add(result.thread.id)
    }
    deliver(binding, { ...frame, id: pending.id })
  } else if (method === 'command/exec/outputDelta' && isRecord(params) && typeof params.processId === 'string') {
    const owner = connection.processes.get(params.processId)
    if (owner) deliver(owner.binding, { ...frame, params: { ...params, processId: owner.localId } })
  } else {
    if (method === 'serverRequest/resolved' && isRecord(params) && isRpcId(params.requestId)) {
      const request = connection.requests.get(params.requestId)
      if (typeof params.threadId === 'string' && (!request || (isRecord(request.params) && request.params.threadId === params.threadId))) {
        settle(connection, params.requestId)
      }
    }
    const threadId = isRecord(params) && typeof params.threadId === 'string' ? params.threadId : undefined
    const scoped = method !== 'serverRequest/resolved' && typeof method === 'string' && !sidebarUpdates.has(method)
    broadcast(connection, raw, scoped ? threadId : undefined)
  }
}

const scope = globalThis as unknown as { onconnect(event: MessageEvent): void }
scope.onconnect = event => {
  const port = event.ports[0]
  const participant: Participant = { port }
  port.addEventListener('close', () => leave(participant))
  port.onmessage = ({ data }: MessageEvent<TabMessage>) => {
    if (!data) return
    if (data.type === 'join') return join(participant, data)
    if (data.type === 'leave') {
      leave(participant)
      port.close()
      return
    }
    const { binding, group } = participant
    if (binding?.token !== data.token || !group?.connection) return
    if (data.type === 'unbind') unbind(participant)
    else if (group.connection.initialization) {
      if (data.type === 'send') sendFromTab(group.connection, binding, data.raw)
      else if (data.type === 'forget') forget(group.connection, binding, data.id)
    }
  }
  post(port, { type: 'hello' })
}
