import type { createZstdStreams } from './zstd.ts'
import type { RpcId } from '../rpc/client.ts'

const zstdProtocol = 'codex-zstd-stream-v1'
const jsonProtocol = 'codex-json'

export type SocketInfo = {
  scheme: 'ws' | 'wss'
  protocol: typeof jsonProtocol | typeof zstdProtocol | ''
}

export interface TransportEvents {
  message(raw: string, restored?: true): void
  disconnected(error: Error): void
}

export interface Transport {
  readonly socketInfo?: SocketInfo
  connect(events: TransportEvents): Promise<void>
  send(raw: string): void
  forget?(id: RpcId): void
  close(): void
}

export class TransportError extends Error {}

export class WebSocketOpenError extends TransportError {
  constructor(readonly reason: 'failed' | 'timeout', message: string) { super(message) }
}

export function defaultWebSocketEndpoint(page: Location): string {
  const url = new URL('/codex/ws', page.href)
  url.protocol = page.protocol === 'https:' ? 'wss:' : 'ws:'
  return url.href
}

export function parseWebSocketEndpoint(input: string): string {
  const value = input.trim()
  if (!value) return ''
  if (!/^wss?:\/\/[^/\\?#]/i.test(value)) {
    throw new Error('Enter an absolute URL starting with ws:// or wss:// and including a hostname.')
  }
  if (/[\s\\]/.test(value)) throw new Error('The WebSocket URL cannot contain whitespace or backslashes.')
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new Error('The WebSocket URL has an invalid hostname, port, or address.')
  }
  if (value.includes('#')) throw new Error('The WebSocket URL cannot contain a fragment (#).')
  if (url.username || url.password) throw new Error('The WebSocket URL cannot contain a username or password.')
  return url.href
}

function openWebSocket(endpoint: string, offerProtocols: boolean): WebSocket {
  return offerProtocols ? new WebSocket(endpoint, [jsonProtocol, zstdProtocol]) : new WebSocket(endpoint)
}

// A page can trigger the browser's network permission prompt. Stop at the
// upgrade, without loading a codec or giving this socket to an RPC client.
export function testWebSocket(endpoint: string, useCompression: boolean, signal: AbortSignal):
  Promise<'opened' | 'failed' | 'timeout' | 'canceled'> {
  return new Promise(resolve => {
    if (signal.aborted) return resolve('canceled')
    let socket: WebSocket | undefined
    const timeoutMs = 60_000
    const deadline = performance.now() + timeoutMs
    const detach = () => {
      const previous = socket
      socket = undefined
      if (!previous) return
      previous.onopen = previous.onerror = previous.onclose = null
      previous.close()
    }
    const finish = (result: 'opened' | 'failed' | 'timeout' | 'canceled') => {
      clearTimeout(timeout)
      signal.removeEventListener('abort', cancel)
      detach()
      resolve(result)
    }
    const cancel = () => finish('canceled')
    const timeout = setTimeout(() => finish('timeout'), timeoutMs)
    signal.addEventListener('abort', cancel, { once: true })

    const attempt = (offerProtocols: boolean) => {
      let current: WebSocket
      try {
        current = openWebSocket(endpoint, offerProtocols)
      } catch {
        finish('failed')
        return
      }
      socket = current
      current.onopen = () => {
        if (socket === current) finish(performance.now() < deadline ? 'opened' : 'timeout')
      }
      current.onerror = current.onclose = () => {
        if (socket !== current) return
        if (performance.now() >= deadline) finish('timeout')
        else if (offerProtocols) {
          detach()
          attempt(false)
        } else finish('failed')
      }
    }
    attempt(useCompression)
  })
}

export class WebSocketTransport implements Transport {
  private socket?: WebSocket
  private retire?: (error: Error) => void
  private streams?: Awaited<ReturnType<typeof createZstdStreams>>

  constructor(
    private readonly endpoint: string,
    private readonly timeoutMs = 10_000,
    private readonly useCompression = true,
  ) {}

  get socketInfo(): SocketInfo | undefined {
    const socket = this.socket
    if (!socket || socket.readyState !== WebSocket.OPEN || (socket.protocol === zstdProtocol && !this.streams)) return
    const protocol = socket.protocol
    if (protocol !== jsonProtocol && protocol !== zstdProtocol && protocol !== '') return
    return { scheme: socket.url.startsWith('wss:') ? 'wss' : 'ws', protocol }
  }

  connect(events: TransportEvents): Promise<void> {
    if (this.retire) return Promise.reject(new TransportError('WebSocket already in use.'))
    return new Promise((resolve, reject) => {
      const detach = () => {
        const socket = this.socket
        this.socket = undefined
        if (socket) {
          socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null
          socket.close()
        }
      }
      const retire = (error: Error) => {
        clearTimeout(timeout)
        this.retire = undefined
        detach()
        this.streams?.close()
        this.streams = undefined
        reject(error)
        events.disconnected(error)
      }
      let opened = false
      const timeout = setTimeout(() => {
        const message = 'WebSocket connection timed out.'
        retire(opened ? new TransportError(message) : new WebSocketOpenError('timeout', message))
      }, this.timeoutMs)
      this.retire = retire

      const attempt = (offerProtocols: boolean) => {
        opened = false
        let socket: WebSocket
        try {
          socket = openWebSocket(this.endpoint, offerProtocols)
        } catch {
          retire(new WebSocketOpenError('failed', 'The browser could not open this WebSocket URL. Check the address and HTTPS settings.'))
          return
        }

        this.socket = socket
        socket.binaryType = 'arraybuffer'
        const failed = (message: string, allowFallback = !opened) => {
          if (this.socket !== socket) return
          if (allowFallback && offerProtocols) {
            detach()
            attempt(false)
          } else {
            retire(opened ? new TransportError(message) : new WebSocketOpenError('failed', message))
          }
        }

        socket.onopen = async () => {
          if (this.socket !== socket) return
          opened = true
          if (socket.protocol === zstdProtocol) {
            try {
              const { createZstdStreams } = await import('./zstd.ts')
              if (this.socket !== socket || socket.readyState !== WebSocket.OPEN) return
              const streams = await createZstdStreams()
              if (this.socket !== socket || socket.readyState !== WebSocket.OPEN) {
                streams.close()
                return
              }
              this.streams = streams
              clearTimeout(timeout)
              resolve()
            } catch {
              failed('Could not initialize WebSocket compression.', true)
            }
          } else {
            clearTimeout(timeout)
            resolve()
          }
        }
        socket.onmessage = ({ data }) => {
          if (this.socket !== socket) return
          // RPC initialization has yet to start while the codec is loading.
          if (socket.protocol === zstdProtocol && !this.streams) {
            retire(new TransportError('App Server sent a WebSocket message before compression was ready.'))
            return
          }
          let raw: string
          try {
            if (this.streams) {
              if (!(data instanceof ArrayBuffer)) throw new TransportError('Expected a binary WebSocket message.')
              raw = this.streams.decode(data)
            } else {
              if (typeof data !== 'string') throw new TransportError('Expected a text WebSocket message.')
              raw = data
            }
          } catch {
            retire(new TransportError('App Server sent an invalid WebSocket message.'))
            return
          }
          events.message(raw)
        }
        socket.onerror = () => failed('WebSocket failed. Check network access, the proxy and App Server.')
        socket.onclose = ({ code }) => failed(`WebSocket closed (${code}).`)
      }
      attempt(this.useCompression)
    })
  }

  send(raw: string): void {
    if (this.socket?.readyState !== WebSocket.OPEN ||
        (this.socket.protocol === zstdProtocol && !this.streams)) {
      throw new TransportError('WebSocket is disconnected.')
    }
    try {
      this.socket.send(this.streams ? this.streams.encode(raw) : raw)
    } catch {
      const error = new TransportError('WebSocket could not send the message.')
      if (this.streams) this.retire?.(error)
      throw error
    }
  }

  close(): void {
    this.retire?.(new TransportError('WebSocket disconnected.'))
  }
}
