export interface TransportEvents {
  message(raw: string): void
  disconnected(error: Error): void
}

export interface Transport {
  connect(events: TransportEvents): Promise<void>
  send(raw: string): void
  close(): void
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

export class WebSocketTransport implements Transport {
  private socket?: WebSocket
  private retire?: (error: Error) => void

  constructor(private readonly endpoint: string, private readonly timeoutMs = 10_000) {}

  connect(events: TransportEvents): Promise<void> {
    if (this.socket) return Promise.reject(new Error('WebSocket already in use.'))
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(this.endpoint)
      this.socket = socket

      const retire = (error: Error) => {
        if (this.socket !== socket) return
        this.socket = undefined
        this.retire = undefined
        clearTimeout(timeout)
        socket.close()
        reject(error)
        events.disconnected(error)
      }
      this.retire = retire
      const timeout = setTimeout(() => retire(new Error('WebSocket connection timed out.')), this.timeoutMs)
      socket.onopen = () => {
        if (this.socket !== socket) return
        clearTimeout(timeout)
        resolve()
      }
      socket.onmessage = ({ data }) => {
        if (this.socket === socket && typeof data === 'string') events.message(data)
      }
      socket.onerror = () => retire(new Error('WebSocket failed. Check the proxy and App Server.'))
      socket.onclose = ({ code }) => retire(new Error(`WebSocket closed (${code}).`))
    })
  }

  send(raw: string): void {
    if (this.socket?.readyState !== WebSocket.OPEN) throw new Error('WebSocket is disconnected.')
    this.socket.send(raw)
  }

  close(): void {
    this.retire?.(new Error('WebSocket disconnected.'))
  }
}
