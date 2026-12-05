import { createServer, request as httpRequest } from 'node:http'
import { createRequire } from 'node:module'
import { openSidebarOptions, expect, test as base, type Page } from '../fixtures/browser.ts'

const { wsServer: WebSocketServer } = createRequire(import.meta.url)('playwright-core/lib/utilsBundle')
const endpointKey = 'codex-webui.v2.endpoint'
const failureText = 'Could not connect to the default WebSocket URL.'

type Upgrade = {
  path: string
  protocols?: string
  refuse(): void
  accept(options?: { failInitialize?: boolean }): Promise<Peer>
}
type Peer = {
  on(event: 'message', listener: (raw: Buffer) => void): void
  send(raw: string): void
  close(code: number): void
}

async function loopback(frontend: string) {
  const upgrades: Upgrade[] = []
  const server = createServer((incoming, outgoing) => {
    const proxy = httpRequest(frontend, { path: incoming.url }, response => {
      outgoing.writeHead(response.statusCode!, response.headers)
      response.pipe(outgoing)
    })
    proxy.on('error', () => outgoing.writeHead(502).end())
    proxy.end()
  })
  const sockets = new WebSocketServer({ noServer: true })
  const pending = new Set<() => void>()
  server.on('upgrade', (request, socket, head) => {
    if (request.url !== '/codex/ws' && request.url !== '/recovery') return socket.destroy()
    const destroy = () => socket.destroy()
    pending.add(destroy)
    socket.on('close', () => pending.delete(destroy))
    upgrades.push({
      path: request.url,
      protocols: request.headers['sec-websocket-protocol'],
      refuse: () => socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'),
      accept: ({ failInitialize = false } = {}) => new Promise(resolve => {
        pending.delete(destroy)
        sockets.handleUpgrade(request, socket, head, (peer: Peer) => {
          peer.on('message', raw => {
            const { id, method } = JSON.parse(String(raw))
            if (id === undefined) return
            if (method === 'initialize' && failInitialize) {
              peer.send(JSON.stringify({ id, error: { code: -32603, message: 'Fixture initialization failed.' } }))
              return
            }
            const result = method === 'initialize' ? { userAgent: 'fixture/0.171.0' } : { data: [], nextCursor: null }
            peer.send(JSON.stringify({ id, result }))
          })
          resolve(peer)
        })
      }),
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Loopback address unavailable.')
  const host = `127.0.0.1:${address.port}`
  async function upgrade(index: number) {
    await expect.poll(() => upgrades.length).toBeGreaterThan(index)
    return upgrades[index]!
  }
  return {
    origin: `http://${host}`, endpoint: `ws://${host}/codex/ws`, recovery: `ws://${host}/recovery`,
    upgrade,
    async refuse(index: number) { (await upgrade(index)).refuse() },
    async close() {
      for (const destroy of pending) destroy()
      for (const peer of sockets.clients) peer.terminate()
      sockets.close()
      await new Promise<void>(resolve => server.close(() => resolve()))
    },
  }
}

const test = base.extend<{ server: Awaited<ReturnType<typeof loopback>> }>({
  server: async ({ baseURL }, use) => {
    const server = await loopback(baseURL!)
    try { await use(server) } finally { await server.close() }
  },
})

const dialog = (page: Page) => page.getByRole('dialog', { name: 'Connection Settings' })
const status = (page: Page) => page.locator('#status .connection-state-label')
const settings = (page: Page) => page.getByRole('button', { name: 'Connection Settings', exact: true })
const cancel = (page: Page) => dialog(page).getByRole('button', { name: 'Cancel', exact: true })
const notice = (page: Page) => dialog(page).getByText(failureText)
const url = (page: Page) => dialog(page).getByLabel('WebSocket URL')

for (const sharedWorker of [false, true]) {
  test.describe(sharedWorker ? 'SharedWorker' : 'Direct WebSocket', { tag: ['@connection', '@protocol'] }, () => {
    test.use({ sharedWorker })
    if (sharedWorker) test.beforeEach(async ({ context }) => {
      await context.addInitScript(() => {
        Object.defineProperty(window, 'WebSocket', { value: undefined })
      })
    })

    test('waits for both upgrades, opens settings on mobile and connects after saving', { tag: ['@mobile', '@persistence', ...(!sharedWorker ? ['@smoke'] : [])] }, async ({ page, server }) => {
      await page.setViewportSize({ width: 375, height: 667 })
      await page.goto(server.origin)
      const offered = await server.upgrade(0)
      expect(offered.protocols).toContain('codex-zstd-stream-v1')
      offered.refuse()
      const fallback = await server.upgrade(1)
      expect(fallback.protocols).toBeUndefined()
      await expect(status(page)).toHaveText('Connecting…')
      await expect(dialog(page)).toBeHidden()
      fallback.refuse()

      await expect(notice(page)).toBeVisible()
      await expect(dialog(page).getByRole('heading', { name: 'Connection Settings' })).toBeFocused()
      await expect(dialog(page).getByRole('heading', { name: 'Connection', exact: true })).toBeVisible()
      await expect(dialog(page).getByRole('button', { name: 'Connection', exact: true })).toHaveAttribute('aria-pressed', 'true')
      await expect(dialog(page).getByText(`Current destination ${server.endpoint}`)).toBeVisible()
      await expect(url(page)).toHaveValue('')
      await url(page).fill(server.recovery)
      await dialog(page).getByRole('button', { name: 'Save and Connect' }).click()
      const recovery = await server.upgrade(2)
      expect(recovery.path).toBe('/recovery')
      await recovery.accept()
      await expect(status(page)).toHaveText('Connected')
      await expect(dialog(page)).toBeHidden()
    })

    test('keeps the normal initialization error after a successful fallback upgrade', async ({ page, server }) => {
      await page.goto(server.origin)
      await server.refuse(0)
      const fallback = await server.upgrade(1)
      await fallback.accept({ failInitialize: true })
      await expect(page.locator('#error')).toContainText('App Server initialization failed.')
      await expect(status(page)).toHaveText('Disconnected')
      await expect(dialog(page)).toBeHidden()
    })

    test('cancellation suppresses the prompt on reconnect and reload reevaluates', { tag: '@persistence' }, async ({ page, server }) => {
      await page.goto(server.origin)
      await server.refuse(0)
      await server.refuse(1)
      await expect(notice(page)).toBeVisible()
      await cancel(page).click()
      await (await openSidebarOptions(page)).getByRole('button', { name: 'Reconnect', exact: true }).click()
      await server.refuse(2)
      await server.refuse(3)
      await expect(status(page)).toHaveText('Disconnected')
      await expect(dialog(page)).toBeHidden()

      await page.reload()
      await server.refuse(4)
      await server.refuse(5)
      await expect(notice(page)).toBeVisible()
    })

    test('a successful fallback and later disconnect, tab restore and reconnect leave settings closed', { tag: '@persistence' }, async ({ page, server }) => {
      await page.goto(server.origin)
      await server.refuse(0)
      const fallback = await server.upgrade(1)
      const peer = await fallback.accept()
      await expect(status(page)).toHaveText('Connected')
      await expect(dialog(page)).toBeHidden()
      peer.close(1011)
      await expect(page.locator('#error')).toContainText('WebSocket closed (1011).')
      await expect(dialog(page)).toBeHidden()

      await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })))
      await server.refuse(2)
      await server.refuse(3)
      await expect(status(page)).toHaveText('Disconnected')
      await expect(dialog(page)).toBeHidden()

      await (await openSidebarOptions(page)).getByRole('button', { name: 'Reconnect', exact: true }).click()
      await server.refuse(4)
      await server.refuse(5)
      await expect(status(page)).toHaveText('Disconnected')
      await expect(dialog(page)).toBeHidden()
    })

    for (const cancelBeforeFailure of [false, true]) {
      test(`manual edits take precedence ${cancelBeforeFailure ? 'after cancellation' : 'while settings are open'}`, { tag: '@persistence' }, async ({ page, server }) => {
        await page.goto(server.origin)
        await server.refuse(0)
        const fallback = await server.upgrade(1)
        await openSidebarOptions(page)
        await settings(page).click()
        await url(page).fill(server.recovery)
        await dialog(page).getByLabel('Attachment directory on App Server').fill('/unsaved/attachments')
        if (cancelBeforeFailure) await cancel(page).click()
        fallback.refuse()
        await expect(status(page)).toHaveText('Disconnected')
        if (cancelBeforeFailure) {
          await expect(dialog(page)).toBeHidden()
          await openSidebarOptions(page)
          await settings(page).click()
          await expect(url(page)).toHaveValue('')
        } else {
          await expect(url(page)).toHaveValue(server.recovery)
          await expect(dialog(page).getByLabel('Attachment directory on App Server')).toHaveValue('/unsaved/attachments')
        }
        await expect(notice(page)).toBeHidden()
      })
    }

    test('saving the exact default URL counts as configuration', { tag: '@persistence' }, async ({ page, server }) => {
      await page.goto(server.origin)
      const initial = await server.upgrade(0)
      await initial.accept()
      await expect(status(page)).toHaveText('Connected')
      await openSidebarOptions(page)
      await settings(page).click()
      await url(page).fill(server.endpoint)
      await dialog(page).getByRole('button', { name: 'Save and Connect' }).click()
      await server.refuse(1)
      await server.refuse(2)
      await expect(status(page)).toHaveText('Disconnected')
      await expect(dialog(page)).toBeHidden()
      expect(await page.evaluate(key => localStorage.getItem(key), endpointKey)).toBe(server.endpoint)

      await page.reload()
      await server.refuse(3)
      await server.refuse(4)
      await expect(status(page)).toHaveText('Disconnected')
      await expect(dialog(page)).toBeHidden()
      await openSidebarOptions(page)
      await settings(page).click()
      await expect(url(page)).toHaveValue(server.endpoint)
      await expect(notice(page)).toBeHidden()
    })
  })
}
