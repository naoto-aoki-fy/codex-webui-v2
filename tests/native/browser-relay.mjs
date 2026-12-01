import { chromium } from '@playwright/test'
import { preview } from 'vite'

function relayDirection(network, deliver) {
  let available = performance.now()
  return frame => {
    if (!network) return deliver(frame)
    const now = performance.now()
    available = Math.max(now, available) + Buffer.byteLength(frame) * 1000 / network.bytesPerSecond
    setTimeout(() => deliver(frame), available - now + network.oneWayLatencyMs)
  }
}

export async function verifyInChrome(nativeUrl, verify, { outDir = 'dist', network, onFrame } = {}) {
  const site = await preview({ configFile: false, build: { outDir }, preview: { host: '127.0.0.1', port: 0, strictPort: true } })
  try {
    const browser = await chromium.launch({ channel: 'chrome' })
    const sockets = new Set()
    try {
      const page = await browser.newPage()
      page.setDefaultTimeout(8_000)
      await page.addInitScript(() => {
        Object.defineProperty(window, 'SharedWorker', { configurable: true, value: undefined })
      })
      // Match the deployment proxy's treatment of Origin while forwarding native frames.
      await page.routeWebSocket('**/codex/ws', route => {
        const native = new WebSocket(nativeUrl)
        sockets.add(native)
        const queued = []
        route.onMessage(relayDirection(network, frame => {
          onFrame?.('sent', frame)
          if (native.readyState === WebSocket.OPEN) native.send(frame)
          else if (native.readyState === WebSocket.CONNECTING) queued.push(frame)
        }))
        native.addEventListener('open', () => {
          for (const frame of queued.splice(0)) native.send(frame)
        })
        const receive = relayDirection(network, frame => {
          if (!sockets.has(native)) return
          onFrame?.('received', frame)
          route.send(frame)
        })
        native.addEventListener('message', event => receive(event.data))
        native.addEventListener('close', () => {
          if (sockets.delete(native)) route.close()
        })
        route.onClose(() => native.close())
      })

      const { port } = site.httpServer.address()
      await verify(page, `http://127.0.0.1:${port}`)
    } finally {
      for (const socket of sockets) {
        sockets.delete(socket)
        socket.close()
      }
      await browser.close()
    }
  } finally {
    await site.close()
  }
}
