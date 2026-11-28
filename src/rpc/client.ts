import type { Transport } from '../transport/websocket.ts'

export type RpcId = string | number
export type RpcNotification = { method: string; params: unknown }
export type RpcRequest = RpcNotification & { id: RpcId }
type RpcErrorBody = { code: number; message: string }

type Events = {
  notification(event: RpcNotification): void
  request(event: RpcRequest): void
  disconnected(error: Error): void
}

type Pending = {
  timer: ReturnType<typeof setTimeout>
  resolve(result: unknown): void
  reject(error: unknown): void
}

export class RpcTimeout extends Error {}

export class RpcClient {
  private nextId = 0
  private retired = false
  private readonly pending = new Map<RpcId, Pending>()

  constructor(
    private readonly transport: Transport,
    private readonly events: Events,
    private readonly timeoutMs = 30_000,
  ) {}

  async connect(): Promise<void> {
    if (this.retired) throw new Error('RPC session is closed.')
    await this.transport.connect({
      message: raw => { if (!this.retired) this.receive(raw) },
      disconnected: error => this.retire(error),
    })
  }

  private receive(raw: string): void {
    let value: unknown
    try { value = JSON.parse(raw) } catch { return }
    if (!value || typeof value !== 'object' || Array.isArray(value)) return
    const { id, method, params, result, error } = value as Record<string, unknown>
    const hasId = typeof id === 'string' || typeof id === 'number'
    if (typeof method === 'string') {
      if (hasId) this.events.request({ id, method, params })
      else if (id === undefined) this.events.notification({ method, params })
      return
    }
    if (!hasId) return
    const request = this.pending.get(id)
    if (!request || (!('result' in value) && !('error' in value))) return
    clearTimeout(request.timer)
    this.pending.delete(id)
    if ('error' in value) {
      const message = (error as Partial<RpcErrorBody> | null)?.message
      request.reject(new Error(typeof message === 'string' ? message : 'App Server returned an RPC error.'))
    } else {
      request.resolve(result)
    }
  }

  call(method: string, params: unknown): Promise<unknown> {
    const id = ++this.nextId
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new RpcTimeout(`${method} timed out. Check the server state before repeating an action.`))
      }, this.timeoutMs)
      this.pending.set(id, { timer, resolve, reject })
      try {
        this.send({ id, method, params })
      } catch (error) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(error)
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
    this.retire(new Error('RPC session closed.'))
    this.transport.close()
  }

  private send(value: object): void {
    if (this.retired) throw new Error('RPC session is closed.')
    this.transport.send(JSON.stringify(value))
  }

  private retire(error: Error): void {
    if (this.retired) return
    this.retired = true
    for (const request of this.pending.values()) {
      clearTimeout(request.timer)
      request.reject(error)
    }
    this.pending.clear()
    this.events.disconnected(error)
  }
}
