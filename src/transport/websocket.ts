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

  constructor(private readonly endpoint: string, private readonly timeoutMs = 10_000) {}

  connect(events: TransportEvents): Promise<void> {
    if (this.socket) return Promise.reject(new TransportError('WebSocket already in use.'))
    return new Promise((resolve, reject) => {
      let socket: WebSocket
      try {
        socket = new WebSocket(this.endpoint)
      } catch {
        reject(new TransportError('The browser could not open this WebSocket URL. Check the address and HTTPS settings.'))
        return
      }
      this.socket = socket

      const retire = (error: Error) => {
        if (this.socket !== socket) return
        this.socket = undefined
        this.retire = undefined
        clearTimeout(timeout)
        socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null
        socket.close()
        reject(error)
        events.disconnected(error)
      }
      this.retire = retire
      const timeout = setTimeout(() => retire(new TransportError('WebSocket connection timed out.')), this.timeoutMs)
      socket.onopen = () => {
        if (this.socket !== socket) return
        clearTimeout(timeout)
        resolve()
      }
      socket.onmessage = ({ data }) => {
        if (this.socket === socket) events.message(typeof data === 'string' ? data : '')
      }
      socket.onerror = () => retire(new TransportError('WebSocket failed. Check network access, the proxy and App Server.'))
      socket.onclose = ({ code }) => retire(new TransportError(`WebSocket closed (${code}).`))
    })
  }

  send(raw: string): void {
    if (this.socket?.readyState !== WebSocket.OPEN) throw new TransportError('WebSocket is disconnected.')
    try { this.socket.send(raw) } catch { throw new TransportError('WebSocket could not send the message.') }
  }

  close(): void {
    this.retire?.(new TransportError('WebSocket disconnected.'))
  }
}
