import { chromium } from '@playwright/test'
import { preview } from 'vite'

export async function verifyInChrome(nativeUrl, verify) {
  const site = await preview({ configFile: false, preview: { host: '127.0.0.1', port: 0, strictPort: true } })
  try {
    const browser = await chromium.launch({ channel: 'chrome' })
    const sockets = new Set()
    try {
      const page = await browser.newPage()
      page.setDefaultTimeout(8_000)
      // Match the deployment proxy's treatment of Origin while forwarding native frames.
      await page.routeWebSocket('**/codex/ws', route => {
        const native = new WebSocket(nativeUrl)
        sockets.add(native)
        const queued = []
        route.onMessage(frame => {
          if (native.readyState === WebSocket.OPEN) native.send(frame)
          else queued.push(frame)
        })
        native.addEventListener('open', () => {
          for (const frame of queued.splice(0)) native.send(frame)
        })
        native.addEventListener('message', event => route.send(event.data))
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
