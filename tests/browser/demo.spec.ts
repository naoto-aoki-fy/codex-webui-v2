import { markedBrowserBuild, markedHeaders, markedUrl, openSidebarOptions } from '../fixtures/browser.ts'
import { createServer } from 'node:http'
import { extname } from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import { build } from 'vite'

const home = 'Investigating Test Failures'
const other = 'Drafting Release Notes'
const question = 'Summarize the changes.'
const firstDelta = 'The route filter now shows all trails when the search is blank.'
const secondDelta = 'It also trims whitespace before matching'
const lastDelta = 'The full test suite passed (9 tests).'
const done = 'Scripted response complete. Restart the demo to play it again.'

async function observeIsolation(page: Page, viteDev = false) {
  await page.addInitScript(viteDev => {
    if (new URLSearchParams(location.search).get('demo') !== '1') return
    const counts: Record<string, number> = {}
    Object.defineProperty(window, '__demoCounts', { value: counts })
    for (const key of ['WebSocket', 'SharedWorker'] as const) {
      const constructor = window[key]
      if (typeof constructor !== 'function') throw new Error(`${key} is not available in this Chrome fixture`)
      counts[key] = 0
      Object.defineProperty(window, key, { value: new Proxy(constructor, {
        construct(target, args, newTarget) {
          // Vite tooling opens its own socket on the development server only.
          if (!viteDev || key !== 'WebSocket' || args[1] !== 'vite-hmr') counts[key]++
          return Reflect.construct(target, args, newTarget)
        },
      }) })
    }
    for (const key of ['localStorage', 'sessionStorage'] as const) {
      const storage = window[key]
      counts[key] = 0
      Object.defineProperty(window, key, { get() { counts[key]++; return storage } })
    }
  }, viteDev)
  return async () => expect(await page.evaluate(() => Reflect.get(window, '__demoCounts'))).toEqual({
    WebSocket: 0, SharedWorker: 0, localStorage: 0, sessionStorage: 0,
  })
}

for (const mobile of [false, true]) {
  test.describe(mobile ? 'mobile' : 'desktop', () => {
    test.use({ viewport: mobile ? { width: 390, height: 760 } : { width: 1280, height: 650 },
      isMobile: mobile, hasTouch: mobile })

    for (const failed of [false, true]) {
      test(`returns from another demo sample to the original conversation after ${failed ? 'failed' : 'successful'} connection`, {
        tag: ['@demo', '@connection', '@threads', '@persistence', ...(mobile ? ['@mobile'] : [])],
      }, async ({ page, context }) => {
        const endpoint = 'ws://saved.example.test/codex/ws'
        const thread = { id: 'normal-thread', name: 'Normal conversation', cwd: '/home/work', status: { type: 'idle' } }
        let failConnection = failed
        const connections: string[] = []
        await page.addInitScript(() => {
          if (new URLSearchParams(location.search).get('demo') !== '1') {
            Object.defineProperty(window, 'SharedWorker', { value: undefined })
          }
        })
        await page.routeWebSocket('**/codex/ws', socket => {
          connections.push(socket.url())
          socket.onMessage(raw => {
            const { id, method } = JSON.parse(String(raw))
            if (id === undefined) return
            if (method === 'initialize' && failConnection) {
              socket.send(JSON.stringify({ id, error: { code: -32603, message: 'Fixture connection failed.' } }))
              return
            }
            const results: Record<string, object> = {
              initialize: { userAgent: 'fixture' },
              'thread/list': { data: [thread], nextCursor: null },
              'thread/resume': { thread, initialTurnsPage: { data: [], nextCursor: null } },
              'thread/read': { thread },
              'thread/goal/get': { goal: null },
            }
            socket.send(JSON.stringify({ id, result: results[method] ?? { data: [], nextCursor: null } }))
          })
        })
        await page.goto('/')
        await page.evaluate(endpoint => {
          localStorage.setItem('codex-webui.v2.endpoint', endpoint)
          localStorage.setItem(`codex-webui.v2.endpoint:${encodeURIComponent(endpoint)}:selected`, 'normal-thread')
        }, endpoint)
        const original = new URL('/?source=settings&filter=one%2Ftwo#/thread/normal-thread', page.url())
        await page.goto(original.href)
        await expect(page.locator('#status .connection-state-label')).toHaveText(failed ? 'Disconnected' : 'Connected')
        if (failed) await expect(page.locator('#error')).toContainText('App Server initialization failed.')
        else await expect(page.locator('#title')).toHaveText(thread.name)
        if (mobile) await page.getByRole('button', { name: 'Threads', exact: true }).click()
        await (await openSidebarOptions(page)).getByRole('button', { name: 'Connection Settings', exact: true }).click()
        const dialog = page.getByRole('dialog', { name: 'Connection Settings' })
        const enter = dialog.getByRole('button', { name: 'Try demo', exact: true })
        await expect(enter).toHaveAttribute('type', 'button')
        await expect(enter).toBeEnabled()
        const headingBox = await dialog.getByRole('heading', { name: 'Connection Settings' }).boundingBox()
        const enterBox = await enter.boundingBox()
        expect(enterBox!.y).toBeGreaterThanOrEqual(headingBox!.y + headingBox!.height)
        if (mobile) {
          const categories = await dialog.getByRole('group', { name: 'Settings categories' }).boundingBox()
          expect(categories!.y).toBeGreaterThanOrEqual(enterBox!.y + enterBox!.height)
        }
        await dialog.getByLabel('WebSocket URL').fill('ws://unsaved.example.test/codex/ws')
        await dialog.getByLabel('Use zstd compression when available').uncheck()
        const saved = await page.evaluate(() => ({ ...localStorage }))
        const count = connections.length
        const assertIsolated = await observeIsolation(page, true)
        const demoUrl = new URL(original)
        demoUrl.searchParams.set('demo', '1')
        await enter.click()
        await expect(page).toHaveURL(demoUrl.href)
        await expect(page.locator('#title')).toHaveText(home)
        await expect(page.getByRole('button', { name: 'Exit demo', exact: true })).toBeVisible()
        if (mobile) await page.getByRole('button', { name: 'Threads', exact: true }).click()
        await page.getByRole('link', { name: new RegExp(other) }).click()
        await expect(page.locator('#title')).toHaveText(other)
        await expect(page).toHaveURL(demoUrl.href)
        const exit = page.getByRole('button', { name: 'Exit demo', exact: true })
        await expect(exit).toHaveAttribute('type', 'button')
        await expect(exit).toBeVisible()
        await assertIsolated()
        expect(connections).toHaveLength(count)
        failConnection = false
        await exit.click()
        await expect(page).toHaveURL(original.href)
        await expect(page.locator('#status .connection-state-label')).toHaveText('Connected')
        await expect(page.locator('#title')).toHaveText(thread.name)
        expect(context.pages()).toEqual([page])
        expect(connections.slice(count)).toEqual([endpoint])
        expect(await page.evaluate(() => ({ ...localStorage }))).toEqual(saved)
        if (mobile) await page.getByRole('button', { name: 'Threads', exact: true }).click()
        await (await openSidebarOptions(page)).getByRole('button', { name: 'Connection Settings', exact: true }).click()
        await expect(dialog.getByLabel('WebSocket URL')).toHaveValue(endpoint)
        await expect(dialog.getByLabel('Use zstd compression when available')).toBeChecked()
      })
    }

    test('browses sample history and keeps one scripted exchange across navigation', {
      tag: ['@demo', '@threads', '@history', '@composer', ...(mobile ? ['@mobile'] : [])],
    }, async ({ page }) => {
      const assertIsolated = await observeIsolation(page, true)
      const now = Date.now()
      await page.clock.install({ time: now })
      await page.clock.pauseAt(now + 1_000)

      // Even a pre-existing new-thread route cannot select normal history or open a new draft.
      await page.goto('/?demo=1#/new')
      const heading = page.locator('#title')
      const prompt = page.getByRole('textbox', { name: 'Message' })
      const send = page.getByRole('button', { name: 'Send', exact: true })
      const timeline = page.locator('#timeline')
      const history = page.locator('#scroll')
      const message = (body: string) => timeline.getByText(body, { exact: true })
      const status = page.locator('#demo-status')
      const select = async (title: string) => {
        if (mobile) await page.getByRole('button', { name: 'Threads', exact: true }).tap()
        const link = page.getByRole('link', { name: new RegExp(title) })
        if (mobile) await link.tap()
        else await link.click()
        await expect(heading).toHaveText(title)
      }

      await expect(heading).toHaveText(home)
      await expect(page.getByRole('region', { name: 'Scripted response demo' })).toBeVisible()
      await expect(prompt).toHaveValue(question)
      await expect(prompt).not.toBeEditable()
      await expect(send).toBeEnabled()
      await prompt.press('Enter')
      await expect(message(question)).toHaveCount(0)
      await expect(timeline).toContainText('The filter treats an empty search')
      await expect(timeline).toContainText('The rerun passed all 9 tests')
      await expect(page.getByRole('button', { name: 'Connection Settings', exact: true })).toHaveCount(0)
      await expect(page.getByRole('link', { name: 'New thread' })).toHaveCount(0)
      await expect(page.getByLabel('Attachments', { exact: true })).toBeHidden()

      const failed = timeline.locator('[data-type=commandExecution]').filter({ hasText: 'Exit code 1' })
      const output = failed.getByLabel('Command output', { exact: true })
      await expect(output).toBeHidden()
      await failed.locator('summary').click()
      await expect(output).toContainText('AssertionError: expected 3 trails, received 0')
      await failed.locator('summary').click()
      await expect(output).toBeHidden()
      await failed.locator('summary').click()
      const passed = timeline.locator('[data-type=commandExecution]').filter({ hasText: 'Exit code 0' })
      await passed.locator('summary').click()
      await expect(passed.getByLabel('Command output', { exact: true })).toContainText('Tests: 9 passed, 0 failed')
      await history.evaluate(node => { node.scrollTop = 0 })
      await expect.poll(() => history.evaluate(node => node.scrollTop)).toBe(0)
      await history.evaluate(node => { node.scrollTop = node.scrollHeight })
      await expect.poll(() => history.evaluate(node => node.scrollTop)).toBeGreaterThan(0)

      await select(other)
      await expect(timeline.getByRole('heading', { name: 'Trail Notes 0.4' })).toBeVisible()
      await expect(status).toHaveText('This sample conversation is view-only.')
      await expect(send).toBeHidden()
      await select(home)
      await expect(timeline).toContainText('The rerun passed all 9 tests')

      if (mobile) await send.tap()
      else await send.click()
      await page.locator('#send').evaluate((button: HTMLButtonElement) => { button.click(); button.click() })
      await expect(send).toBeDisabled()
      await expect(status).toHaveText('Playing the scripted response…')
      await expect(message(question)).toHaveCount(1)
      await page.clock.runFor(600)
      await expect(message(firstDelta)).toBeVisible()
      await expect(timeline).not.toContainText(secondDelta)

      await select(other)
      await page.clock.runFor(550)
      await select(home)
      await expect(message(firstDelta)).toHaveCount(1)
      await expect(timeline).toContainText(secondDelta)
      await expect(timeline).not.toContainText(lastDelta)

      await select(other)
      await page.clock.runFor(1_100)
      await select(home)
      await expect(status).toHaveText(done)
      await expect(send).toBeDisabled()
      await expect(message(question)).toHaveCount(1)
      await expect(message(firstDelta)).toHaveCount(1)
      await expect(timeline.getByText(lastDelta, { exact: false })).toHaveCount(1)
      await assertIsolated()

      await page.getByRole('button', { name: 'Restart demo' }).click()
      await expect(heading).toHaveText(home)
      await expect(prompt).toHaveValue(question)
      await expect(send).toBeEnabled()
      await expect(message(question)).toHaveCount(0)
      await expect(message(firstDelta)).toHaveCount(0)
      await expect(output).toBeHidden()
      await assertIsolated()
    })
  })
}

test('leaves the connection, draft, sidebar width and navigation scope of a normal tab untouched', {
  tag: ['@demo', '@connection', '@persistence', '@composer'],
}, async ({ context }) => {
  const endpoint = 'ws://saved.example.test/codex/ws'
  const normal = await context.newPage()
  // The normal tab uses the direct RPC connection to the mock, while the demo
  // tab retains the real constructors so its zero counts are meaningful.
  await normal.addInitScript(() => { Object.defineProperty(window, 'SharedWorker', { value: undefined }) })
  const thread = { id: 'normal-thread', name: 'Normal conversation', cwd: '/home/work', status: { type: 'idle' } }
  await normal.routeWebSocket(endpoint, socket => socket.onMessage(raw => {
    const { id, method } = JSON.parse(String(raw))
    if (id === undefined) return
    const results: Record<string, object> = {
      initialize: { userAgent: 'fixture' },
      'thread/list': { data: [thread], nextCursor: null },
      'thread/resume': { thread, initialTurnsPage: { data: [], nextCursor: null } },
      'thread/read': { thread },
      'thread/goal/get': { goal: null },
    }
    socket.send(JSON.stringify({ id, result: results[method] ?? { data: [], nextCursor: null } }))
  }))
  await normal.goto('/?demo=0')
  await normal.evaluate(endpoint => {
    localStorage.setItem('codex-webui.v2.endpoint', endpoint)
    localStorage.setItem('codex-webui.v2.display.sidebar-width', '444')
  }, endpoint)
  await normal.reload()
  await normal.getByRole('link', { name: /Normal conversation/ }).click()
  const draft = normal.getByRole('textbox', { name: 'Message' })
  await draft.fill('Unsaved normal draft')
  const snapshot = () => normal.evaluate(() => ({
    local: { ...localStorage },
    session: { ...sessionStorage },
  }))
  const before = await snapshot()
  expect(before.local['codex-webui.v2.endpoint']).toBe(endpoint)
  expect(before.session['codex-webui.v2.navigation-scope']).toBeTruthy()

  const demo = await context.newPage()
  const assertIsolated = await observeIsolation(demo, true)
  await demo.goto('/?demo=1')
  const separator = demo.getByRole('separator', { name: 'Resize sidebar' })
  await expect(separator).toHaveAttribute('aria-valuenow', '320')
  await separator.press('ArrowRight')
  await expect(separator).toHaveAttribute('aria-valuenow', '336')
  await expect(demo.getByRole('textbox', { name: 'Message' })).toHaveValue(question)
  await demo.getByRole('button', { name: 'Send', exact: true }).click()
  await demo.getByRole('link', { name: /Drafting Release Notes/ }).click()
  await assertIsolated()
  await demo.close()

  expect(await snapshot()).toEqual(before)
  await normal.reload()
  await expect(normal.locator('#status .connection-state-label')).toHaveText('Connected')
  await expect(draft).toHaveValue('Unsaved normal draft')
  await expect(normal.getByRole('separator', { name: 'Resize sidebar' })).toHaveAttribute('aria-valuenow', '444')
  await (await openSidebarOptions(normal)).getByRole('button', { name: 'Connection Settings', exact: true }).click()
  await expect(normal.locator('#endpoint')).toHaveValue(endpoint)
})

test('loads and reloads the lazy demo from a production build at a Pages subpath', {
  tag: ['@demo', '@connection', '@history', '@markdown'],
}, async ({ page, context }) => {
  const result = await build({ logLevel: 'warn', build: { write: false } })
  if (!('output' in result)) throw new Error('Expected one production build output.')
  const demoEntry = result.output.find(file => file.type === 'chunk' && file.facadeModuleId?.endsWith('/src/demo/start.ts'))
  expect(demoEntry).toBeDefined()
  expect(result.output.flatMap(file => file.type === 'chunk' ? file.moduleIds : []).join('\n')).not.toContain('playwright')
  const base = '/codex-webui-v2/'
  const requested: string[] = []
  const served = new Map<string, string | Uint8Array>()
  for (const prefix of ['/', base]) {
    for (const file of result.output) served.set(prefix + file.fileName, file.type === 'chunk' ? file.code : file.source)
    served.set(prefix, served.get(prefix + 'index.html')!)
  }
  const rendererPath = result.output.map(file => file.fileName)
    .find(name => /^assets\/mermaid-12\.4\.1-[0-9a-f]{16}\/renderer\.html$/.test(name))
  const mathStartup = result.output.map(file => file.fileName)
    .find(name => /^assets\/mathjax-4\.1\.3-[0-9a-f]{16}\/startup\.js$/.test(name))
  if (!rendererPath || !mathStartup) throw new Error('Expected both content-hashed library directories.')
  const mermaidPath = rendererPath.slice(0, -'renderer.html'.length)
  const mathPath = mathStartup.slice(0, -'startup.js'.length)
  const license = served.get('/' + mermaidPath + 'LICENSE')
  expect(String(license && Buffer.from(license).toString())).toContain('MIT License')
  const mime: Record<string, string> = { '': 'text/html', '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.woff2': 'font/woff2' }
  const server = createServer((request, response) => {
    const { pathname } = new URL(request.url!, 'http://localhost')
    requested.push(pathname)
    const content = served.get(pathname)
    if (!content) return response.writeHead(404).end()
    const policy = "script-src 'self' 'sha384-hH4NOxDIQY57RnVrD2fqqLH/RL4DK2iPPnw/nHh2KuepyxA6z62hUUPNnuXf6AMX'; frame-src 'self'; img-src 'self' blob:"
    const headers: Record<string, string> = { 'Content-Type': mime[extname(pathname)] ?? 'application/octet-stream' }
    if (pathname === '/' || pathname === base) headers['Content-Security-Policy'] = policy
    response.writeHead(200, headers).end(content)
  })
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('No production fixture address.')
  const origin = `http://127.0.0.1:${address.port}`
  const url = origin + base
  const external: string[] = []
  await context.route(`**/*`, route => {
    if (new URL(route.request().url()).origin === origin) return route.continue()
    external.push(route.request().url())
    return route.abort()
  })
  try {
    const normal = await context.newPage()
    await normal.emulateMedia({ colorScheme: 'dark' })
    await normal.route(markedUrl, async route => route.fulfill({ headers: markedHeaders, body: await markedBrowserBuild() }))
    await normal.addInitScript(() => { Object.defineProperty(window, 'SharedWorker', { value: undefined }) })
    await normal.routeWebSocket('**/codex/ws', socket => socket.onMessage(raw => {
      const { id, method } = JSON.parse(String(raw))
      if (id === undefined) return
      const thread = { id: 'normal-thread', name: 'Normal conversation', status: { type: 'idle' } }
      const turns = { data: [{ id: 'diagram-turn', status: 'completed', error: null, items: [{
        id: 'diagram', type: 'agentMessage', text: '```mermaid\nflowchart LR\n  A[配信] --> B[完了]\n```\n\n' + String.raw`\(\boldsymbol{M}\)`,
      }] }], nextCursor: null }
      const result = method === 'initialize' ? { userAgent: 'fixture' }
        : method === 'thread/resume' ? { thread, initialTurnsPage: turns }
          : { data: [], nextCursor: null }
      socket.send(JSON.stringify({ id, result }))
    }))
    await normal.goto(url + '?demo=0')
    await expect(normal.locator('#status .connection-state-label')).toHaveText('Connected')
    expect(requested).not.toContain(base + demoEntry!.fileName)
    expect(requested.some(path => path.includes('/' + mermaidPath) || path.includes('/' + mathPath))).toBe(false)
    for (const prefix of ['/', base]) {
      await normal.goto(origin + prefix + '?demo=0#/thread/normal-thread')
      const turn = normal.locator('[data-turn-id=diagram-turn]')
      const image = turn.locator('.diagram-preview img')
      await expect(turn.locator('mjx-container[jax="CHTML"]')).toHaveText('𝑴')
      if (prefix === '/') {
        await expect(turn.getByLabel('mermaid code', { exact: true })).toBeVisible()
        await expect(image).toHaveCount(0)
        expect(requested).not.toContain(prefix + rendererPath)
        await (await openSidebarOptions(normal)).getByRole('button', { name: 'Connection Settings', exact: true }).click()
        await normal.getByRole('checkbox', { name: 'Render Mermaid diagrams in conversations' }).check()
        await normal.getByRole('button', { name: 'Close settings', exact: true }).click()
      }
      await expect(image).toBeVisible()
      await expect.poll(() => image.evaluate((node: HTMLImageElement) => node.naturalWidth)).toBeGreaterThan(0)
      expect(await image.evaluate(async (node: HTMLImageElement) => {
        const svg = await (await fetch(node.src)).text()
        const root = new DOMParser().parseFromString(svg, 'image/svg+xml').documentElement as unknown as SVGSVGElement
        return root.style.backgroundColor
      })).toBe('rgb(0, 0, 0)')
      expect(requested.filter(path => path === prefix + rendererPath)).toHaveLength(1)
      await normal.evaluate(() => document.fonts.ready.then(() => undefined))
      expect(requested.filter(path => path === prefix + mathStartup)).toHaveLength(1)
      expect(requested.filter(path => path === prefix + mathPath + 'input/tex/extensions/boldsymbol.js')).toHaveLength(1)
      expect(requested.some(path => path.startsWith(prefix + mathPath + 'mathjax-newcm/chtml/woff2/')
        && path.endsWith('.woff2'))).toBe(true)
      const frame = normal.frames().find(frame => frame.url() === origin + prefix + rendererPath)!
      expect(await frame.evaluate(async target => ({
        opaque: self.origin === 'null',
        fetchBlocked: await fetch(target).then(() => false, () => true),
        inlineBlocked: (() => {
          const script = document.createElement('script')
          script.textContent = 'document.body.dataset.inlineRan = "yes"'
          document.body.append(script)
          return document.body.dataset.inlineRan === undefined
        })(),
      }), origin + '/csp-probe')).toEqual({ opaque: true, fetchBlocked: true, inlineBlocked: true })
      expect(requested).not.toContain('/csp-probe')
    }
    await normal.close()

    await page.addInitScript(() => {
      if (new URLSearchParams(location.search).get('demo') !== '1') {
        Object.defineProperty(window, 'SharedWorker', { value: undefined })
      }
    })
    await page.routeWebSocket('**/codex/ws', socket => socket.onMessage(raw => {
      const { id, method } = JSON.parse(String(raw))
      if (id === undefined) return
      const thread = { id: 'normal-thread', name: 'Normal conversation', status: { type: 'idle' } }
      const result = method === 'initialize' ? { userAgent: 'fixture' }
        : method === 'thread/resume' ? { thread, initialTurnsPage: { data: [], nextCursor: null } }
          : { data: [], nextCursor: null }
      socket.send(JSON.stringify({ id, result }))
    }))
    const assertIsolated = await observeIsolation(page)
    const errors: string[] = []
    page.on('pageerror', error => errors.push(error.message))
    const firstDemoRequest = requested.length
    const directDemo = url + '?source=direct&demo=1&filter=one%2Ftwo#/thread/normal-thread'
    await page.goto(directDemo)
    await expect(page.locator('#title')).toHaveText(home)
    expect(requested).toContain(base + demoEntry!.fileName)
    await page.getByRole('button', { name: 'Send', exact: true }).click()
    await expect(page.locator('#demo-status')).toHaveText(done)
    const mathBase = base + mathPath
    const demoRequests = () => requested.slice(firstDemoRequest).filter(path => path.startsWith(mathBase))
    expect(demoRequests()).toEqual([])
    await page.getByRole('link', { name: /Drafting Release Notes/ }).click()
    await expect(page.getByRole('heading', { name: 'Trail Notes 0.4' })).toBeVisible()
    await expect(page.locator('#timeline mjx-container[jax="CHTML"]')).toBeVisible()
    await page.evaluate(() => document.fonts.ready.then(() => undefined))
    expect(demoRequests().filter(path => path === base + mathStartup)).toHaveLength(1)
    expect(demoRequests().some(path => path.endsWith('.woff2'))).toBe(true)
    await assertIsolated()

    await page.reload()
    await expect(page).toHaveURL(directDemo)
    await expect(page.locator('#title')).toHaveText(home)
    await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeEnabled()
    await expect(page.locator('#timeline')).not.toContainText(lastDelta)
    await assertIsolated()
    await page.getByRole('button', { name: 'Exit demo', exact: true }).click()
    await expect(page).toHaveURL(url + '?source=direct&filter=one%2Ftwo#/thread/normal-thread')
    await expect(page.locator('#status .connection-state-label')).toHaveText('Connected')
    await expect(page.locator('#title')).toHaveText('Normal conversation')
    await expect(page.getByRole('region', { name: 'Scripted response demo' })).toBeHidden()
    expect(external).toEqual([])
    expect(errors).toEqual([])
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  }
})
