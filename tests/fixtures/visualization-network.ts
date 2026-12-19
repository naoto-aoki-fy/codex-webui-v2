import { createServer } from 'node:http'
import { createRequire } from 'node:module'

const { wsServer: WebSocketServer } = createRequire(import.meta.url)('playwright-core/lib/utilsBundle')

export async function visualizationNetwork(png: Buffer) {
  const requests: { path: string; origin?: string; referer?: string }[] = []
  const server = createServer((request, response) => {
    const path = request.url ?? '/'
    requests.push({ path, origin: request.headers.origin, referer: request.headers.referer })
    response.setHeader('Access-Control-Allow-Origin', '*')
    switch (path) {
      case '/library.js':
        response.writeHead(200, { 'Content-Type': 'application/javascript' })
        response.end('document.querySelector("#library").textContent = "Library loaded"')
        return
      case '/theme.css':
        response.writeHead(200, { 'Content-Type': 'text/css' })
        response.end('#library { color: rgb(0, 80, 120); }')
        return
      case '/pixel.png':
        response.writeHead(200, { 'Content-Type': 'image/png' })
        response.end(png)
        return
      case '/api':
        response.writeHead(200, { 'Content-Type': 'application/json' })
        response.end(JSON.stringify({ value: 'HTTP worked' }))
        return
      default:
        response.writeHead(404).end()
    }
  })
  const sockets = new WebSocketServer({ noServer: true })
  server.on('upgrade', (request, socket, head) => {
    requests.push({ path: request.url ?? '/', origin: request.headers.origin, referer: request.headers.referer })
    sockets.handleUpgrade(request, socket, head, (peer: { send(value: string): void }) => peer.send('WebSocket worked'))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Expected a loopback port')
  return {
    requests,
    http: `http://127.0.0.1:${address.port}`,
    ws: `ws://127.0.0.1:${address.port}/fixture`,
    async close() {
      for (const peer of sockets.clients) peer.terminate()
      sockets.close()
      await new Promise<void>(resolve => server.close(() => resolve()))
    },
  }
}
