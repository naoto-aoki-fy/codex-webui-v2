import { readFile } from 'node:fs/promises'
import { createServer, type RequestListener } from 'node:http'
import { createRequire } from 'node:module'
import { extname } from 'node:path'
import * as zlib from 'node:zlib'
import { build } from 'vite'
import { markedUrl, openSidebarOptions, expect, test as base } from '../fixtures/browser.ts'

const require = createRequire(import.meta.url)
// Use the WebSocket server already bundled with the browser test harness.
const { wsServer: WebSocketServer } = require('playwright-core/lib/utilsBundle')

const zstd = 'codex-zstd-stream-v1'
const json = 'codex-json'
const offers = `${json}, ${zstd}`
const codecUrl = /\/assets\/zstd-binding-[\w-]{8}\.js$/
const codecModule = /\/src\/transport\/zstd\.ts(?:\?.*)?$/
const productionBase = '/codex-webui-v2/'
const productionCodec = /(?:^|\/)assets\/zstd-[\w-]{8}\.js$/
const relativeCodecImport = /\bimport\s*\(\s*(['"`])(\.\.?\/[^'"`]*zstd-[\w-]+\.js)\1\s*\)/g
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
            case 'thread/resume': result = {
              thread,
              initialTurnsPage: { data: [{
                id: 'history', status: 'completed', error: null,
                items: [{ id: 'reply', type: 'agentMessage', text: '**Bundled Markdown**' }],
              }], nextCursor: null },
            }; break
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
  test('production emits both original vendor scripts separately and shares one zstd module', async ({ productionFiles }) => {
    const files = [...productionFiles.keys()]
    const codecs = files.filter(file => productionCodec.test(file))
    expect(codecs).toHaveLength(1)
    for (const [pattern, original, signature] of [
      [markedUrl, new URL('./marked.umd.js', import.meta.resolve('marked')), /passThroughHooksRespectAsync/],
      [codecUrl, new URL('./lib/zstd-codec-binding-wasm.js', import.meta.resolve('zstd-codec')),
        /data:application\/octet-stream;base64,[\w+/=]{128}/],
    ] as const) {
      const assets = files.filter(file => pattern.test('/' + file))
      expect(assets).toHaveLength(1)
      const [asset] = assets
      expect(Buffer.from(productionFiles.get(asset)!).equals(await readFile(original)), asset).toBe(true)
      expect(String(productionFiles.get(asset))).toMatch(signature)
      for (const file of files.filter(file => file.endsWith('.js') && file !== asset)) {
        expect(signature.test(String(productionFiles.get(file))), file).toBe(false)
      }
      const consumer = pattern === markedUrl ? files.find(file => file.startsWith('assets/index-') && file.endsWith('.js'))! : codecs[0]
      expect(String(productionFiles.get(consumer))).toContain('./' + asset.split('/').at(-1))
    }
    for (const file of files.filter(file => file.endsWith('.js'))) {
      expect(String(productionFiles.get(file)), file).not.toContain('cdn.jsdelivr.net')
    }
    for (const name of ['index', 'shared-worker']) {
      const entries = files.filter(file => file.startsWith(`assets/${name}-`) && file.endsWith('.js'))
      expect(entries).toHaveLength(1)
      const entry = entries[0]
      const imports = [...String(productionFiles.get(entry)).matchAll(relativeCodecImport)]
      const entryUrl = new URL(productionBase + entry, 'https://example.test')
      expect(imports.map(([, , path]) => new URL(path, entryUrl).pathname)).toEqual([productionBase + codecs[0]])
    }
  })

  for (const { name, path, protocol, offered, failure } of [
    { name: 'zstd selected', path: '/compressed', protocol: zstd, offered: offers },
    { name: 'JSON selected', path: '/disabled', protocol: json, offered: offers },
    { name: 'compression disabled', path: '/compressed', protocol: '', offered: undefined },
    { name: 'shared module missing', path: '/compressed', protocol: '', offered: offers, failure: 'missing' },
    { name: 'vendor integrity failure', path: '/compressed', protocol: '', offered: offers, failure: 'integrity' },
    { name: 'runtime code generation blocked', path: '/compressed', protocol: '', offered: offers, failure: 'csp' },
  ]) {
    test(`production page and SharedWorker with ${name}`, async ({ browser, productionFiles }) => {
      const assetRequests: string[] = []
      const mimeTypes: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' }
      const server = await startCompressionServer((request, response) => {
        const pathname = new URL(request.url!, 'http://localhost').pathname
        const isCodec = productionCodec.test(pathname)
        const isVendor = codecUrl.test(pathname) || markedUrl.test(pathname)
        if (isCodec || isVendor) assetRequests.push(pathname)
        const file = pathname.slice(productionBase.length) || 'index.html'
        const source = pathname.startsWith(productionBase) && !(isCodec && failure === 'missing') && productionFiles.get(file)
        if (!source) return response.writeHead(404).end()
        const evalPolicy = failure === 'csp' ? "'wasm-unsafe-eval'" : "'unsafe-eval'"
        response.writeHead(200, {
          'Content-Type': mimeTypes[extname(file)] ?? 'application/octet-stream',
          'Content-Security-Policy': `script-src 'self' ${evalPolicy}; connect-src 'self' ${server.endpoint}`,
        }).end(isVendor && failure === 'integrity'
          ? Buffer.concat([Buffer.from(source), Buffer.from('\n/* tampered */')])
          : source)
      })
      const codecFile = [...productionFiles.keys()].find(file => productionCodec.test(file))
      const bindingFile = [...productionFiles.keys()].find(file => codecUrl.test('/' + file))
      const markedFile = [...productionFiles.keys()].find(file => markedUrl.test('/' + file))
      const expectedUpgrades = failure ? [[path, offers], [path, undefined]] : [[path, offered]]
      try {
        for (const shared of [false, true]) {
          const context = await browser.newContext()
          try {
            const externalRequests: string[] = []
            context.on('request', request => {
              if (new URL(request.url()).origin !== server.origin) externalRequests.push(request.url())
            })
            // Make the test fail if the SharedWorker silently uses a direct socket.
            await context.addInitScript(({ endpoint, shared, disabled }) => {
              Object.defineProperty(window, shared ? 'WebSocket' : 'SharedWorker', { value: undefined })
              localStorage.setItem('codex-webui.v2.endpoint', endpoint)
              if (disabled) {
                localStorage.setItem(`codex-webui.v2.endpoint:${encodeURIComponent(endpoint)}:websocket-compression`, 'disabled')
              }
              document.addEventListener('error', event => {
                if (event.target instanceof HTMLScriptElement && event.target.src.includes('/assets/marked-')) {
                  document.documentElement.dataset.markedError = 'true'
                }
              }, true)
            }, { endpoint: server.endpoint + path, shared, disabled: offered === undefined })
            const page = await context.newPage()
            const upgradeStart = server.upgrades.length
            const sessionStart = server.sessions.length
            const requestStart = assetRequests.length
            await page.goto(server.origin + productionBase)
            await expect(page.locator('#status .connection-state-label')).toHaveText('Connected')
            const thread = page.locator('#threads [data-thread-id=alpha]')
            await expect(thread).toBeVisible()

            expect(server.upgrades.slice(upgradeStart)).toEqual(expectedUpgrades)
            const expectedAssets = protocol === zstd || failure ? [productionBase + codecFile] : []
            if (protocol === zstd || failure === 'integrity' || failure === 'csp') expectedAssets.push(productionBase + bindingFile)
            expect(assetRequests.slice(requestStart)).toEqual(expectedAssets)
            const sessions = server.sessions.slice(sessionStart)
            expect(sessions.map(session => session.protocol)).toEqual(failure ? [zstd, ''] : [protocol])
            if (failure) expect(sessions[0].methods).toEqual([])
            const connected = sessions.at(-1)!
            expect(connected.methods.slice(0, 2)).toEqual(['initialize', 'initialized'])
            expect(connected.methods).toContain('thread/list')
            expect(connected.types.every(binary => binary === (protocol === zstd))).toBe(true)
            await thread.click()
            const body = page.locator('#timeline .markdown')
            if (failure === 'integrity') {
              await expect(page.locator('html')).toHaveAttribute('data-marked-error', 'true')
              await expect(body).toHaveText('**Bundled Markdown**')
            } else {
              await expect(body.locator('strong')).toHaveText('Bundled Markdown')
            }
            expect(assetRequests.slice(requestStart)).toEqual([...expectedAssets, productionBase + markedFile])
            expect(externalRequests).toEqual([])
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
      if (codecUrl.test(request.url())) codecRequests.push(request.url())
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
