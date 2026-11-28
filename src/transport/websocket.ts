export interface TransportEvents {
  message(raw: string): void
  disconnected(error: Error): void
}

export interface Transport {
  connect(events: TransportEvents): Promise<void>
  send(raw: string): void
  close(): void
}

export class WebSocketTransport implements Transport {
  private socket?: WebSocket
  private retire?: (error: Error) => void

  constructor(private readonly endpoint = '/codex/ws', private readonly timeoutMs = 10_000) {}

  connect(events: TransportEvents): Promise<void> {
    if (this.socket) return Promise.reject(new Error('WebSocket already in use.'))
    return new Promise((resolve, reject) => {
      const url = new URL(this.endpoint, location.href)
      if (url.protocol === 'https:') url.protocol = 'wss:'
      if (url.protocol === 'http:') url.protocol = 'ws:'
      const socket = new WebSocket(url)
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
