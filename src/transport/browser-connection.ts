import type { ConnectionIntent, TabMessage, WorkerMessage } from './shared-messages.ts'
import { TransportError, WebSocketOpenError, WebSocketTransport, type SocketInfo, type Transport, type TransportEvents } from './websocket.ts'

type Binding = {
  token: number; events: TransportEvents; resolve(): void; reject(error: Error): void; socket?: SocketInfo
}

class WorkerStartupError extends TransportError {}

class SharedConnection {
  private readonly worker = new SharedWorker(new URL('./shared-worker.ts', import.meta.url), { type: 'module' })
  private readonly port = this.worker.port
  private readonly ready: Promise<void>
  private binding?: Binding
  private token = 0
  private generation = 0
  private closed = false
  private abortStartup?: (error: Error) => void

  constructor(readonly endpoint: string, reconnect: () => void, onClose: () => void) {
    this.ready = new Promise<void>((resolve, reject) => {
      const fail = () => {
        if (this.closed) return
        this.close(this.abortStartup ? new WorkerStartupError('The shared connection worker could not start.')
          : new TransportError('The shared connection worker closed.'))
        onClose()
      }
      const timeout = setTimeout(fail, 4_000)
      this.abortStartup = error => { clearTimeout(timeout); reject(error) }
      this.worker.addEventListener('error', fail)
      this.port.addEventListener('close', fail)
      this.port.onmessage = ({ data }: MessageEvent<WorkerMessage>) => {
        if (this.closed) return
        if (data.type === 'hello') {
          clearTimeout(timeout)
          this.abortStartup = undefined
          resolve()
          return
        }
        const binding = this.binding
        if (data.type === 'reconnect') {
          if (!binding) reconnect()
          return
        }
        if (binding?.token !== data.token) return
        switch (data.type) {
          case 'open':
            this.generation = data.generation
            binding.socket = data.socket
            binding.resolve()
            break
          case 'frame':
            binding.events.message(data.raw, data.restored)
            break
          case 'disconnect':
            this.disconnect(data.openFailure
              ? new WebSocketOpenError(data.openFailure, data.message)
              : new TransportError(data.message))
            break
        }
      }
    })
  }

  private post(message: TabMessage) { this.port.postMessage(message) }

  private disconnect(error: Error) {
    const binding = this.binding
    this.binding = undefined
    if (!binding) return
    binding.socket = undefined
    binding.reject(error)
    binding.events.disconnected(error)
  }

  close(error = new TransportError('WebSocket disconnected.')) {
    if (this.closed) return
    this.closed = true
    this.abortStartup?.(error)
    this.abortStartup = undefined
    this.post({ type: 'leave' })
    this.port.close()
    this.disconnect(error)
  }

  transport(compression: boolean, intent: ConnectionIntent, fallback: () => Transport): Transport {
    const connection = this
    let direct: Transport | undefined
    let binding: Binding | undefined
    let closed = false
    return {
      get socketInfo() { return direct?.socketInfo ?? binding?.socket },
      async connect(events) {
        try {
          await connection.ready
        } catch (error) {
          if (closed || !(error instanceof WorkerStartupError)) throw error
          direct = fallback()
          return direct.connect(events)
        }
        if (closed || connection.closed) throw new TransportError('The shared connection closed before joining.')
        return new Promise<void>((resolve, reject) => {
          const token = ++connection.token
          binding = connection.binding = { token, events, resolve, reject }
          connection.post({
            type: 'join', token, endpoint: connection.endpoint, compression, intent, generation: connection.generation,
          })
        })
      },
      send(raw) {
        if (direct) return direct.send(raw)
        if (closed || !binding || connection.binding !== binding) throw new TransportError('WebSocket is disconnected.')
        connection.post({ type: 'send', token: binding.token, raw })
      },
      forget(id) {
        if (binding && connection.binding === binding) connection.post({ type: 'forget', token: binding.token, id })
      },
      close() {
        closed = true
        direct?.close()
        if (!binding || connection.binding !== binding) return
        connection.post({ type: 'unbind', token: binding.token })
        connection.disconnect(new TransportError('WebSocket disconnected.'))
      },
    }
  }
}

export function browserConnection(reconnect: () => void) {
  let shared: SharedConnection | undefined
  let available = typeof SharedWorker === 'function'
  function leave() {
    const previous = shared
    shared = undefined
    previous?.close()
  }
  window.addEventListener('pagehide', leave)
  function transport(endpoint: string, compression: boolean, intent: ConnectionIntent): Transport {
    if (shared?.endpoint !== endpoint) leave()
    const direct = () => new WebSocketTransport(endpoint, undefined, compression)
    if (!available) return direct()
    try {
      if (!shared) {
        const connection = new SharedConnection(endpoint, reconnect, () => {
          if (shared === connection) shared = undefined
        })
        shared = connection
      }
      return shared.transport(compression, intent, () => {
        available = false
        return direct()
      })
    } catch {
      available = false
      return direct()
    }
  }
  return { transport, canUseSharedWorker: () => available }
}
