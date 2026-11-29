import { createZstdStreams } from './zstd.ts'

const zstdProtocol = 'codex-zstd-stream-v1'
const jsonProtocol = 'codex-json'

export interface TransportEvents {
  message(raw: string): void
  disconnected(error: Error): void
}

export interface Transport {
  connect(events: TransportEvents): Promise<void>
  send(raw: string): void
  close(): void
}

export class TransportError extends Error {}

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

export class WebSocketTransport implements Transport {
  private socket?: WebSocket
  private retire?: (error: Error) => void
  private streams?: Awaited<ReturnType<typeof createZstdStreams>>

  constructor(private readonly endpoint: string, private readonly timeoutMs = 10_000) {}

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
      const timeout = setTimeout(() => retire(new TransportError('WebSocket connection timed out.')), this.timeoutMs)
      this.retire = retire

      const attempt = (offerProtocols: boolean) => {
        let socket: WebSocket
        try {
          socket = offerProtocols
            ? new WebSocket(this.endpoint, [jsonProtocol, zstdProtocol])
            : new WebSocket(this.endpoint)
        } catch {
          retire(new TransportError('The browser could not open this WebSocket URL. Check the address and HTTPS settings.'))
          return
        }

        this.socket = socket
        socket.binaryType = 'arraybuffer'
        let opened = false
        let compression: ReturnType<typeof createZstdStreams> | undefined
        const failed = (error: Error) => {
          if (this.socket !== socket) return
          if (!opened && offerProtocols) {
            detach()
            attempt(false)
          } else {
            retire(error)
          }
        }

        socket.onopen = () => {
          if (this.socket !== socket) return
          opened = true
          if (socket.protocol === zstdProtocol) {
            compression = createZstdStreams()
            void compression.then(streams => {
              if (this.socket !== socket) {
                streams.close()
                return
              }
              this.streams = streams
              clearTimeout(timeout)
              resolve()
            }, () => failed(new TransportError('Could not initialize WebSocket compression.')))
          } else {
            clearTimeout(timeout)
            resolve()
          }
        }
        const receive = (data: unknown) => {
          if (this.socket !== socket) return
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
        socket.onmessage = ({ data }) => {
          if (compression && !this.streams) {
            // Preserve arrival order if the server sends before WASM is ready.
            void compression.then(() => receive(data), () => {})
          } else {
            receive(data)
          }
        }
        socket.onerror = () => failed(new TransportError('WebSocket failed. Check network access, the proxy and App Server.'))
        socket.onclose = ({ code }) => failed(new TransportError(`WebSocket closed (${code}).`))
      }
      attempt(true)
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
