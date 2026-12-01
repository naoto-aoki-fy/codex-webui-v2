import { TransportError, type Transport } from '../transport/websocket.ts'

export type RpcId = string | number
export type RpcNotification = { method: string; params: unknown }
export type RpcRequest = RpcNotification & { id: RpcId }
type RpcErrorBody = { code: number; message: string; data?: unknown }

type Events = {
  notification(event: RpcNotification): void
  request(event: RpcRequest, restored?: true): void
  disconnected(error: Error): void
  protocolError(error: RpcProtocolError): void
  responseTime?(): void
}

type Pending = {
  method: string
  sentAt: number
  timeoutMs: number | null
  validateResult?: (result: unknown) => void
  timer?: ReturnType<typeof setTimeout>
  detach?: () => void
  resolve(result: unknown): void
  reject(error: unknown): void
}

export class RpcTimeout extends Error {}
export class RpcProtocolError extends Error {}
export class RpcRemoteError extends Error {
  readonly methodNotFound: boolean
  readonly invalidHistoryCursor: boolean
  readonly permissionDenied: boolean
  readonly commandStartFailed: boolean

  constructor(readonly code: number, method: string, message = '', readonly data?: unknown) {
    super(code === -32601
      ? `App Server does not support ${method}. Check the Codex version.`
      : `App Server rejected ${method} (RPC code ${code}).`)
    this.methodNotFound = code === -32601 || (code === -32600
      && message.startsWith(`Invalid request: unknown variant \`${method}\`,`))
    this.invalidHistoryCursor = (method === 'thread/turns/list' && code === -32600 && message.startsWith('invalid cursor'))
      || (method === 'thread/items/list' && code === -32602 && message.startsWith('cursor.itemId'))
    this.commandStartFailed = method === 'command/exec' && message.startsWith('failed to spawn command:')
    this.permissionDenied = method.startsWith('fs/') && /permission denied|access is denied|operation not permitted/i.test(message)
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

export function isRpcId(value: unknown): value is RpcId {
  return typeof value === 'string' || (typeof value === 'number' && Number.isSafeInteger(value))
}

function isRpcError(value: unknown): value is RpcErrorBody {
  return isRecord(value) && Number.isSafeInteger(value.code) && typeof value.message === 'string'
}

export class RpcClient {
  private nextId = 0
  private retired = false
  private connected = false
  private responseTime?: number
  private readonly pending = new Map<RpcId, Pending>()

  constructor(
    private readonly transport: Transport,
    private readonly events: Events,
    private readonly timeoutMs = 30_000,
  ) {}

  get latestResponseTime() { return this.responseTime }
  get socketInfo() { return this.transport.socketInfo }

  async connect(): Promise<void> {
    if (this.retired) throw new TransportError('RPC session is closed.')
    await this.transport.connect({
      message: (raw, restored) => { if (!this.retired) this.receive(raw, restored) },
      disconnected: error => this.retire(error),
    })
    if (this.retired) throw new TransportError('RPC session is closed.')
    this.connected = true
  }

  private receive(raw: string, restored?: true): void {
    let value: unknown
    try { value = JSON.parse(raw) } catch {
      this.invalid('App Server sent an invalid JSON message.')
      return
    }
    if (!isRecord(value) || ('jsonrpc' in value && value.jsonrpc !== '2.0')) {
      this.invalid()
      return
    }
    const { id, method, params, result, error } = value
    const hasResult = 'result' in value
    const hasError = 'error' in value
    if ('method' in value) {
      if (typeof method !== 'string' || !method || hasResult || hasError || ('id' in value && !isRpcId(id))) {
        this.invalid()
      } else if (isRpcId(id)) {
        const request = { id, method, params }
        if (restored) this.events.request(request, restored)
        else this.events.request(request)
      } else this.events.notification({ method, params })
      return
    }
    if (!isRpcId(id)) {
      this.invalid()
      return
    }
    const request = this.pending.get(id)
    const malformed = hasResult === hasError || (hasError && !isRpcError(error))
    if (malformed) {
      const problem = this.invalid()
      if (request) this.finish(id, request).reject(problem)
      return
    }
    if (!request) return
    const pending = this.finish(id, request)
    const elapsed = performance.now() - pending.sentAt
    if (!hasError && pending.validateResult) {
      try {
        pending.validateResult(result)
      } catch (error) {
        pending.reject(error)
        return
      }
    }
    const measured = pending.timeoutMs === null || elapsed < pending.timeoutMs
    if (measured) this.responseTime = elapsed
    if (isRpcError(error)) pending.reject(new RpcRemoteError(error.code, pending.method, error.message, error.data))
    else pending.resolve(result)
    if (measured) this.events.responseTime?.()
  }

  private invalid(message = 'App Server sent an invalid RPC frame.') {
    const error = new RpcProtocolError(message)
    this.events.protocolError(error)
    return error
  }

  private finish(id: RpcId, request: Pending) {
    clearTimeout(request.timer)
    this.pending.delete(id)
    request.detach?.()
    return request
  }

  call(
    method: string, params: unknown, signal?: AbortSignal, timeoutMs: number | null = this.timeoutMs,
    validateResult?: Pending['validateResult'],
  ): Promise<unknown> {
    if (signal?.aborted) return Promise.reject(signal.reason)
    const id = ++this.nextId
    return new Promise((resolve, reject) => {
      const forget = () => {
        this.transport.forget?.(id)
        return this.finish(id, pending)
      }
      const abort = () => forget().reject(signal?.reason)
      const timer = timeoutMs === null ? undefined : setTimeout(() => {
        forget().reject(new RpcTimeout(`${method} timed out. Check the server state before repeating an action.`))
      }, timeoutMs)
      const pending: Pending = { method, timer, timeoutMs, validateResult, sentAt: performance.now(), resolve, reject }
      if (signal) {
        pending.detach = () => signal.removeEventListener('abort', abort)
        signal.addEventListener('abort', abort, { once: true })
      }
      this.pending.set(id, pending)
      try {
        this.send({ id, method, params })
      } catch (error) {
        this.finish(id, pending).reject(error)
      }
    })
  }

  notify(method: string): void {
    this.send({ method })
  }

  respond(id: RpcId, result: unknown): void {
    this.send({ id, result })
  }

  rejectRequest(id: RpcId, error: RpcErrorBody): void {
    this.send({ id, error })
  }

  close(): void {
    this.retire(new TransportError('RPC session closed.'))
    this.transport.close()
  }

  private send(value: object): void {
    if (this.retired) throw new TransportError('RPC session is closed.')
    if (!this.connected) throw new TransportError('RPC session is not connected.')
    this.transport.send(JSON.stringify(value))
  }

  private retire(error: Error): void {
    if (this.retired) return
    this.retired = true
    this.responseTime = undefined
    for (const request of this.pending.values()) {
      clearTimeout(request.timer)
      request.detach?.()
      request.reject(error)
    }
    this.pending.clear()
    this.events.disconnected(error)
  }
}
