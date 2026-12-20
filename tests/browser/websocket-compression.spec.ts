import { createServer, type RequestListener } from 'node:http'
import { createRequire } from 'node:module'
import { extname } from 'node:path'
import * as zlib from 'node:zlib'
import ts from 'typescript'
import { build } from 'vite'
import { openSidebarOptions, expect, test as base } from '../fixtures/browser.ts'

const require = createRequire(import.meta.url)
// Use the WebSocket server already bundled with the browser test harness.
const { wsServer: WebSocketServer } = require('playwright-core/lib/utilsBundle')

const zstd = 'codex-zstd-stream-v1'
const json = 'codex-json'
const offers = `${json}, ${zstd}`
const codecUrl = 'https://cdn.jsdelivr.net/npm/zstd-codec@0.1.5/lib/zstd-codec-binding-wasm.js'
const codecModule = /\/(?:src\/transport\/zstd\.ts|assets\/zstd-[\w-]+\.js)(?:\?.*)?$/
const productionBase = '/codex-webui-v2/'
const productionCodec = /(?:^|\/)assets\/zstd-[\w-]+\.js$/
type Rpc = { id?: number; method: string; params?: { name: string } }
type Session = { path: string; protocol: string; methods: string[]; types: boolean[]; window?: number }
type CompressionServer = {
  endpoint: string
  upgrades: [path: string, offered: string | undefined][]
  sessions: Session[]
  failures: unknown[]
}

function streamMessage(
  stream: ReturnType<typeof zlib.createZstdCompress> | ReturnType<typeof zlib.createZstdDecompress>,
  input: Buffer | string,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    const collect = (chunk: Buffer) => chunks.push(chunk)
    stream.on('data', collect)
    stream.once('error', reject)
    stream.write(input)
    stream.flush(zlib.constants.ZSTD_e_flush, () => {
      stream.off('data', collect)
      stream.off('error', reject)
      resolve(Buffer.concat(chunks))
    })
  })
}

const test = base.extend<{ compressionServer: CompressionServer }, { productionFiles: Map<string, string | Uint8Array> }>({
  compressionServer: async ({}, use) => {
    const fixture = await startCompressionServer()
    try {
      await use(fixture)
    } finally {
      await fixture.close()
    }
  },
  productionFiles: [async ({}, use) => {
    // Build from source with the production configuration and a fresh output.
    const result = await build({ logLevel: 'warn', build: { write: false } })
    if (!('output' in result)) throw new Error('Expected one production build output.')
    await use(new Map(result.output.map(file => [file.fileName, file.type === 'chunk' ? file.code : file.source])))
  }, { scope: 'worker' }],
})

test.skip(typeof zlib.createZstdCompress !== 'function', 'The independent zstd fixture uses Node 22.15 or newer.')

async function startCompressionServer(serve?: RequestListener) {
  const server = createServer(serve)
  // A legacy proxy forwards the upgrade but returns no selected protocol.
  const sockets = new WebSocketServer({
    noServer: true,
    handleProtocols: (_: Set<string>, request: { url: string }) => {
      if (request.url?.startsWith('/compressed')) return zstd
      if (request.url === '/disabled') return json
      return false
    },
  })
  const upgrades: CompressionServer['upgrades'] = []
  const sessions: Session[] = []
  const failures: unknown[] = []
  server.on('upgrade', (request, socket, head) => {
    const path = request.url!
    upgrades.push([path, request.headers['sec-websocket-protocol']])
    sockets.handleUpgrade(request, socket, head, (peer: {
      on(event: 'message', handler: (data: Buffer, binary: boolean) => void): void
      on(event: 'close', handler: () => void): void
      on(event: 'error', handler: (error: Error) => void): void
      send(data: string | Buffer): void
      protocol: string
      terminate(): void
    }) => {
      const compressed = peer.protocol === zstd
      const send = zlib.createZstdCompress({ params: { [zlib.constants.ZSTD_c_windowLog]: 20 } })
      const receive = zlib.createZstdDecompress()
      const session: Session = { path, protocol: peer.protocol, methods: [], types: [] }
      // Chrome refuses the first legacy 101 before sending an RPC.
      sessions.push(session)
      let pending = Promise.resolve()
      let closed = false
      let thread = { id: 'alpha', name: 'Alpha', cwd: '/workspace', createdAt: 1, status: { type: 'idle' } }
      peer.on('close', () => {
        closed = true
        void pending.finally(() => {
          send.destroy()
          receive.destroy()
        })
      })
      peer.on('error', error => failures.push(error))
      peer.on('message', (data: Buffer, binary: boolean) => {
        pending = pending.then(async () => {
          if (compressed && !session.methods.length) session.window = data[5]
          const frame: Rpc = JSON.parse(compressed ? (await streamMessage(receive, data)).toString() : data.toString())
          session.methods.push(frame.method)
          session.types.push(binary)
          if (frame.id === undefined || closed) return
          let result: unknown
          switch (frame.method) {
            case 'initialize': result = { userAgent: 'fixture/0.171.0' }; break
            case 'thread/list': result = { data: [thread], nextCursor: null }; break
            case 'project/list':
            case 'thread/loaded/list': result = { data: [], nextCursor: null }; break
            case 'thread/read': result = { thread }; break
            case 'thread/resume': result = { thread, initialTurnsPage: { data: [], nextCursor: null } }; break
            case 'thread/name/set': thread = { ...thread, name: frame.params!.name }; result = {}; break
          }
          const response = JSON.stringify(result === undefined
            ? { id: frame.id, error: { code: -32601, message: 'Method unavailable' } }
            : { id: frame.id, result })
          const payload = compressed ? await streamMessage(send, response) : response
          if (!closed) peer.send(payload)
        }).catch(error => { failures.push(error); peer.terminate() })
      })
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Fixture address unavailable.')
  return {
    origin: `http://127.0.0.1:${address.port}`,
    endpoint: `ws://127.0.0.1:${address.port}`, upgrades, sessions, failures,
    async close() {
      for (const peer of sockets.clients) peer.terminate()
      sockets.close()
      await new Promise<void>(resolve => server.close(() => resolve()))
    },
  }
}

test.describe('', { tag: ['@connection', '@protocol'] }, () => {
  test('production emits one zstd module and both dynamic imports resolve to it', ({ productionFiles }) => {
    const files = [...productionFiles.keys()]
    const codecs = files.filter(file => productionCodec.test(file))
    expect(codecs).toHaveLength(1)
    for (const name of ['index', 'shared-worker']) {
      const entries = files.filter(file => file.startsWith(`assets/${name}-`) && file.endsWith('.js'))
      expect(entries).toHaveLength(1)
      const seen = new Set<string>()
      const imports: string[] = []
      function visit(url: URL) {
        if (seen.has(url.href)) return
        seen.add(url.href)
        expect(url.pathname.startsWith(productionBase), url.href).toBe(true)
        const file = url.pathname.slice(productionBase.length)
        const contents = productionFiles.get(file)
        expect(contents, file).toBeDefined()
        const source = ts.createSourceFile(file, String(contents), ts.ScriptTarget.Latest)
        function findImport(node: ts.Node) {
          if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node))
            && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
            visit(new URL(node.moduleSpecifier.text, url))
          }
          if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
            const [specifier] = node.arguments
            if (specifier && ts.isStringLiteralLike(specifier)) {
              const path = new URL(specifier.text, url).pathname
              if (productionCodec.test(path)) imports.push(path)
            }
          }
          ts.forEachChild(node, findImport)
        }
        findImport(source)
      }
      visit(new URL(productionBase + entries[0], 'https://example.test'))
      expect(imports).toEqual([productionBase + codecs[0]])
    }
  })

  for (const { name, path, protocol, offered, failCodec } of [
    { name: 'zstd selected', path: '/compressed', protocol: zstd, offered: offers },
    { name: 'JSON selected', path: '/disabled', protocol: json, offered: offers },
    { name: 'compression disabled', path: '/compressed', protocol: '', offered: undefined },
    { name: 'shared module missing', path: '/compressed', protocol: '', offered: offers, failCodec: true },
  ]) {
    test(`production page and SharedWorker with ${name}`, async ({ browser, productionFiles }) => {
      const codecRequests: string[] = []
      const mimeTypes: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' }
      const server = await startCompressionServer((request, response) => {
        const pathname = new URL(request.url!, 'http://localhost').pathname
        const isCodec = productionCodec.test(pathname)
        if (isCodec) codecRequests.push(pathname)
        const file = pathname.slice(productionBase.length) || 'index.html'
        const source = pathname.startsWith(productionBase) && !(isCodec && failCodec) && productionFiles.get(file)
        if (!source) return response.writeHead(404).end()
        response.writeHead(200, { 'Content-Type': mimeTypes[extname(file)] ?? 'application/octet-stream' }).end(source)
      })
      const codecFile = [...productionFiles.keys()].find(file => productionCodec.test(file))
      const expectedUpgrades = failCodec ? [[path, offers], [path, undefined]] : [[path, offered]]
      try {
        for (const shared of [false, true]) {
          const context = await browser.newContext()
          try {
            // Make the test fail if the SharedWorker silently uses a direct socket.
            await context.addInitScript(({ endpoint, shared, disabled }) => {
              Object.defineProperty(window, shared ? 'WebSocket' : 'SharedWorker', { value: undefined })
              localStorage.setItem('codex-webui.v2.endpoint', endpoint)
              if (disabled) {
                localStorage.setItem(`codex-webui.v2.endpoint:${encodeURIComponent(endpoint)}:websocket-compression`, 'disabled')
              }
            }, { endpoint: server.endpoint + path, shared, disabled: offered === undefined })
            const page = await context.newPage()
            const upgradeStart = server.upgrades.length
            const sessionStart = server.sessions.length
            const requestStart = codecRequests.length
            await page.goto(server.origin + productionBase)
            await expect(page.locator('#status .connection-state-label')).toHaveText('Connected')
            await expect(page.locator('#threads [data-thread-id=alpha]')).toBeVisible()

            expect(server.upgrades.slice(upgradeStart)).toEqual(expectedUpgrades)
            expect(codecRequests.slice(requestStart)).toEqual(protocol === zstd || failCodec ? [productionBase + codecFile] : [])
            const sessions = server.sessions.slice(sessionStart)
            expect(sessions.map(session => session.protocol)).toEqual(failCodec ? [zstd, ''] : [protocol])
            if (failCodec) expect(sessions[0].methods).toEqual([])
            const connected = sessions.at(-1)!
            expect(connected.methods.slice(0, 2)).toEqual(['initialize', 'initialized'])
            expect(connected.methods).toContain('thread/list')
            expect(connected.types.every(binary => binary === (protocol === zstd))).toBe(true)
          } finally {
            await context.close()
          }
        }
        expect(server.failures).toEqual([])
      } finally {
        await server.close()
      }
    })
  }

  test('negotiates binary and text upgrades, falls back once on a legacy proxy, and sends each operation once', { tag: '@threads' }, async ({ page, compressionServer }) => {
    const { endpoint, upgrades, sessions, failures } = compressionServer
    const moduleRequests: string[] = []
    page.on('request', request => {
      if (codecModule.test(request.url())) moduleRequests.push(request.url())
    })
    await page.routeWebSocket('**/codex/ws', socket => socket.close())
    await page.goto('/')
    const expectedTypes = { disabled: json, legacy: '', compressed: zstd }
    for (const [mode, protocol] of Object.entries(expectedTypes)) {
      if (mode !== 'disabled') await (await openSidebarOptions(page)).getByRole('button', { name: 'Connection Settings', exact: true }).click()
      await page.getByLabel('WebSocket URL').fill(`${endpoint}/${mode}`)
      await page.getByRole('button', { name: 'Save and Connect' }).click()
      await expect(page.locator('#status .connection-state-label')).toHaveText('Connected')
      await expect(page.locator('#threads [data-thread-id=alpha]')).toBeVisible()
      const session = sessions.at(-1)!
      expect(session.path).toBe('/' + mode)
      expect(session.protocol).toBe(protocol)
      expect(session.methods[0]).toBe('initialize')
      expect(session.methods.filter(method => method === 'initialize')).toHaveLength(1)
      expect(session.methods).toContain('thread/list')
      await (await openSidebarOptions(page)).getByRole('button', { name: 'Connection Settings', exact: true }).click()
      const diagnostics = page.locator('#connection-diagnostics')
      if (await diagnostics.getAttribute('open') === null) await diagnostics.locator('summary').click()
      await expect(diagnostics.locator('#diagnostic-status')).toHaveText('Connected')
      await expect(diagnostics.locator('#diagnostic-scheme')).toHaveText('ws')
      await expect(diagnostics.locator('#diagnostic-method')).toHaveText(protocol || 'JSON without subprotocol')
      await expect(diagnostics.locator('#diagnostic-response-time')).toHaveText(/^\d+ ms$/)
      await page.getByRole('button', { name: 'Cancel', exact: true }).click()

      if (mode === 'compressed') {
        expect(session.window).toBe(0x48)
        await page.locator('#threads [data-thread-id=alpha]').click()
        await page.getByRole('button', { name: 'Conversation actions' }).click()
        await page.getByRole('menuitem', { name: 'Properties', exact: true }).click()
        await page.getByRole('button', { name: 'Rename', exact: true }).click()
        await page.getByRole('textbox', { name: 'Thread name' }).fill('日本語の会話')
        await page.getByRole('button', { name: 'Save name' }).click()
        await expect(page.locator('#title')).toHaveText('日本語の会話')
        await page.getByRole('dialog', { name: '日本語の会話' }).getByRole('button', { name: 'Close' }).click()
      }
      expect(moduleRequests).toHaveLength(mode === 'compressed' ? 1 : 0)
      expect(session.types.every(binary => binary === (mode === 'compressed'))).toBe(true)
    }
    expect(upgrades).toEqual([
      ['/disabled', offers], ['/legacy', offers], ['/legacy', undefined], ['/compressed', offers],
    ])
    expect(sessions.map(s => s.methods.filter(method => method === 'initialize').length)).toEqual([1, 0, 1, 1])
    expect(sessions.map(s => s.methods.filter(method => method === 'thread/name/set').length)).toEqual([0, 0, 0, 1])
    expect(failures).toEqual([])
  })

  test('saves a text-only preference per endpoint and restores automatic compression when enabled', { tag: '@persistence' }, async ({ page, compressionServer }) => {
    const { endpoint, upgrades, sessions, failures } = compressionServer
    const settings = page.getByRole('button', { name: 'Connection Settings', exact: true })
    const url = page.getByLabel('WebSocket URL')
    const compression = page.getByRole('checkbox', { name: 'Use zstd compression when available' })
    const save = page.getByRole('button', { name: 'Save and Connect' })
    const cancel = page.getByRole('button', { name: 'Cancel', exact: true })
    const status = page.locator('#status .connection-state-label')
    const codecRequests: string[] = []
    const moduleRequests: string[] = []
    page.on('request', request => {
      if (request.url() === codecUrl) codecRequests.push(request.url())
      if (codecModule.test(request.url())) moduleRequests.push(request.url())
    })
    async function expectConnection(path: string, compressed: boolean) {
      await expect(status).toHaveText('Connected')
      await expect(page.locator('#threads [data-thread-id=alpha]')).toBeVisible()
      const session = sessions.at(-1)!
      expect(session.path).toBe(path)
      expect(session.protocol).toBe(compressed ? zstd : '')
      expect(session.methods[0]).toBe('initialize')
      expect(session.methods.filter(method => method === 'initialize')).toHaveLength(1)
      expect(session.types.every(binary => binary === compressed)).toBe(true)
    }

    await page.routeWebSocket('**/codex/ws', socket => socket.close())
    await page.goto('/')
    await url.fill(`${endpoint}/compressed`)
    await expect(compression).toBeChecked()
    await compression.uncheck()
    await save.click()
    await expectConnection('/compressed', false)
    expect(upgrades).toEqual([['/compressed', undefined]])

    await openSidebarOptions(page)
    await settings.click()
    await expect(compression).not.toBeChecked()
    await compression.check()
    await page.getByLabel('Attachment directory on App Server').fill('relative/path')
    await save.click()
    await expect(page.getByRole('dialog', { name: 'Connection Settings' }).getByRole('alert')).toContainText('absolute Linux path')
    expect(upgrades).toHaveLength(1)
    await page.getByLabel('Attachment directory on App Server').clear()
    await cancel.click()
    await expect(status).toHaveText('Connected')
    expect(upgrades).toHaveLength(1)

    await page.reload()
    await expectConnection('/compressed', false)
    await (await openSidebarOptions(page)).getByRole('button', { name: 'Reconnect', exact: true }).click()
    await expectConnection('/compressed', false)
    expect(codecRequests).toHaveLength(0)
    expect(moduleRequests).toHaveLength(0)

    await openSidebarOptions(page)
    await settings.click()
    await expect(compression).not.toBeChecked()
    await url.fill(`${endpoint}/compressed-other`)
    await expect(compression).toBeChecked()
    await save.click()
    await expectConnection('/compressed-other', true)
    expect(codecRequests).toHaveLength(1)
    expect(moduleRequests).toHaveLength(1)

    await openSidebarOptions(page)
    await settings.click()
    await url.fill(`  ${endpoint}/compressed  `)
    await expect(compression).not.toBeChecked()
    await compression.check()
    await save.click()
    await expectConnection('/compressed', true)
    await page.reload()
    await expectConnection('/compressed', true)

    expect(upgrades).toEqual([
      ['/compressed', undefined], ['/compressed', undefined], ['/compressed', undefined],
      ['/compressed-other', offers], ['/compressed', offers], ['/compressed', offers],
    ])
    expect(failures).toEqual([])
  })

  test('falls back to text before RPC when the compression module cannot load', async ({ page, compressionServer }) => {
    const { endpoint, upgrades, sessions, failures } = compressionServer
    let moduleRequests = 0
    await page.route(codecModule, async route => {
      moduleRequests += 1
      await route.abort()
    })
    await page.addInitScript(url => localStorage.setItem('codex-webui.v2.endpoint', url), `${endpoint}/compressed`)
    await page.goto('/')
    await expect(page.locator('#status .connection-state-label')).toHaveText('Connected')
    await expect(page.locator('#threads [data-thread-id=alpha]')).toBeVisible()
    expect(moduleRequests).toBe(1)
    expect(upgrades).toEqual([['/compressed', offers], ['/compressed', undefined]])
    expect(sessions[0].methods).toEqual([])
    expect(sessions[1].methods.filter(method => method === 'initialize')).toEqual(['initialize'])
    expect(sessions[1].types.every(binary => !binary)).toBe(true)
    expect(failures).toEqual([])
  })

  test('falls back to text before RPC when the CDN codec fails integrity verification', async ({ page, compressionServer }) => {
    const { endpoint, upgrades, sessions, failures } = compressionServer
    let codecRequests = 0
    await page.routeWebSocket('**/codex/ws', socket => socket.close())
    await page.route(codecUrl, async route => {
      codecRequests += 1
      const response = await route.fetch()
      expect(response.ok()).toBe(true)
      // Change the hash while leaving the binding able to initialize.
      await route.fulfill({
        contentType: 'text/javascript',
        headers: { 'Access-Control-Allow-Origin': '*' },
        body: `${await response.text()}\n// Modified CDN response.`,
      })
    })
    await page.goto('/')
    await page.getByLabel('WebSocket URL').fill(`${endpoint}/compressed`)
    await page.getByRole('button', { name: 'Save and Connect' }).click()
    await expect(page.locator('#status .connection-state-label')).toHaveText('Connected')
    await expect(page.locator('#threads [data-thread-id=alpha]')).toBeVisible()
    expect(codecRequests).toBe(1)
    expect(upgrades).toEqual([['/compressed', offers], ['/compressed', undefined]])
    expect(sessions.map(session => session.methods.filter(method => method === 'initialize'))).toEqual([[], ['initialize']])
    expect(sessions[0].methods).toEqual([])
    expect(sessions[1].types.every(binary => !binary)).toBe(true)
    expect(failures).toEqual([])
  })

  test.describe('shared compression', () => {
    test.use({ sharedWorker: true })

    test('negotiates zstd in the worker and defers a saved change until the next shared connection', { tag: '@persistence' }, async ({
      page, context, compressionServer,
    }) => {
      const { endpoint, upgrades, sessions, failures } = compressionServer
      await context.addInitScript(url => localStorage.setItem('codex-webui.v2.endpoint', url), `${endpoint}/compressed`)
      const other = await context.newPage()
      const tabs = [page, other]
      const settings = (tab: typeof page) => tab.getByRole('button', { name: 'Connection Settings', exact: true })
      async function expectMethod(tab: typeof page, method: string) {
        await openSidebarOptions(tab)
        await settings(tab).click()
        const diagnostics = tab.locator('#connection-diagnostics')
        if (await diagnostics.getAttribute('open') === null) await diagnostics.locator('summary').click()
        await expect(diagnostics.locator('#diagnostic-method')).toHaveText(method)
        await tab.getByRole('button', { name: 'Cancel', exact: true }).click()
      }

      await Promise.all(tabs.map(tab => tab.goto('/#/thread/alpha')))
      for (const tab of tabs) await expect(tab.locator('#status .connection-state-label')).toHaveText('Connected')
      expect(upgrades).toEqual([['/compressed', offers]])
      expect(sessions[0].methods.slice(0, 2)).toEqual(['initialize', 'initialized'])
      expect(sessions[0].types.every(Boolean)).toBe(true)
      await expectMethod(page, zstd)

      await openSidebarOptions(page)
      await settings(page).click()
      await page.getByRole('checkbox', { name: 'Use zstd compression when available' }).uncheck()
      await page.getByRole('button', { name: 'Save and Connect' }).click()
      await expect(page.locator('#status .connection-state-label')).toHaveText('Connected')
      expect(upgrades).toHaveLength(1)
      for (const tab of tabs) await expectMethod(tab, zstd)

      await (await openSidebarOptions(other)).locator('#reconnect').click()
      await expect.poll(() => sessions.length).toBe(2)
      for (const tab of tabs) await expect(tab.locator('#status .connection-state-label')).toHaveText('Connected')
      expect(upgrades).toEqual([['/compressed', offers], ['/compressed', undefined]])
      expect(sessions[1].methods.slice(0, 2)).toEqual(['initialize', 'initialized'])
      expect(sessions[1].types.every(binary => !binary)).toBe(true)
      for (const tab of tabs) await expectMethod(tab, 'JSON without subprotocol')
      expect(failures).toEqual([])
    })
  })
})
