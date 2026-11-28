import { expect, test, type Page, type WebSocketRoute } from '@playwright/test'

type Frame = { id?: number | string; method?: string; params?: Record<string, unknown>; result?: unknown }

const agent = (text: string) => ({ id: 'response', type: 'agentMessage', text })
const turn = (id: string, status: string, items: object[] = []) => ({ id, status, items, error: null })
const alpha = { id: 'alpha', name: 'Alpha', cwd: '/workspace/alpha', createdAt: 2, status: { type: 'idle' } }
const beta = { ...alpha, id: 'beta', name: 'Beta', cwd: '/workspace/beta', createdAt: 1 }
const awaitingApproval = {
  ...beta, id: 'older-remote', name: 'Older Remote Thread', createdAt: 0,
  status: { type: 'active', activeFlags: ['waitingOnApproval'] },
}
const created = { ...alpha, id: 'new', name: null, cwd: '/workspace/new', createdAt: 3 }
const pageOf = <T>(data: T[], nextCursor: string | null = null) => ({ data, nextCursor })

async function installFixture(page: Page, endpoint: string | RegExp = '**/codex/ws', remote = false) {
  const sockets: WebSocketRoute[] = []
  const closed: WebSocketRoute[] = []
  const frames: Frame[] = []
  const pendingResumes = new Map<string, () => void>()
  const responses = new Map<string, unknown>()
  let deferAlpha = false
  let disconnectSubmit = false
  let mobileThreads: typeof alpha[] | undefined
  let firstThread = remote
    ? { ...alpha, name: 'Remote Alpha' }
    : alpha

  function send(socket: WebSocketRoute, data: object) { socket.send(JSON.stringify(data)) }
  function notify(method: string, params: object) { send(sockets.at(-1)!, { method, params }) }

  await page.routeWebSocket(endpoint, socket => {
    sockets.push(socket)
    socket.onClose(() => closed.push(socket))
    socket.onMessage(raw => {
      const frame = JSON.parse(String(raw)) as Frame
      frames.push(frame)
      const reply = (result: unknown) => send(socket, { id: frame.id, result })
      const threadId = String(frame.params?.threadId)
      switch (frame.method) {
        case 'initialize': reply({ userAgent: 'fixture/0.171.0' }); break
        case 'thread/list':
          reply(mobileThreads ? pageOf(mobileThreads) : frame.params?.cursor === 'more'
            ? pageOf(remote ? [beta, awaitingApproval] : [beta]) : pageOf([firstThread], 'more'))
          break
        case 'thread/loaded/list':
          reply(!remote ? pageOf([]) : frame.params?.cursor === 'loaded-more'
            ? pageOf([awaitingApproval.id]) : pageOf([firstThread.id], 'loaded-more'))
          break
        case 'thread/read':
          reply({ thread: threadId === awaitingApproval.id ? awaitingApproval : firstThread })
          break
        case 'fs/getMetadata': reply({ isDirectory: frame.params?.path === created.cwd }); break
        case 'thread/start': reply({ thread: created }); break
        case 'thread/resume': {
          const respond = () => reply({
            thread: [firstThread, beta, awaitingApproval].find(thread => thread.id === threadId) ?? created,
            initialTurnsPage: threadId === 'alpha'
              ? pageOf([turn('recent', 'completed', [
                agent(mobileThreads ? 'Recent history\n' + 'History line\n'.repeat(120) : 'Recent history'),
              ])], 'older')
              : threadId === 'new' ? pageOf([turn('live', 'interrupted', [agent('Streamed <b>text</b>')])])
                : pageOf([]),
          })
          if (threadId === 'alpha' && deferAlpha) pendingResumes.set(threadId, respond)
          else respond()
          if (remote && threadId === awaitingApproval.id) {
            send(socket, {
              id: 'approval', method: 'item/commandExecution/requestApproval',
              params: {
                threadId, turnId: 'recent', itemId: 'remote-command', command: 'remote pending command',
              },
            })
          }
          break
        }
        case 'thread/turns/list':
          reply(pageOf([turn('old', 'completed', [agent('Older history')])]))
          break
        case 'turn/start':
          if (disconnectSubmit) {
            void socket.close({ code: 1011, reason: 'fixture disconnected during submit' })
            break
          }
          notify('turn/started', { threadId, turn: turn('live', 'inProgress') })
          notify('item/started', {
            threadId, turnId: 'live', item: { id: 'prompt', type: 'userMessage', content: frame.params?.input },
          })
          notify('item/started', { threadId, turnId: 'live', item: agent('') })
          notify('item/agentMessage/delta', {
            threadId, turnId: 'live', itemId: 'response', delta: 'Streamed ',
          })
          reply({ turn: turn('live', 'inProgress') })
          break
        case 'turn/interrupt':
          notify('item/completed', {
            threadId, turnId: 'live', item: agent('Streamed <b>text</b>'),
          })
          notify('turn/completed', { threadId, turn: turn('live', 'interrupted') })
          reply({})
          break
        default:
          if (frame.id !== undefined) responses.set(String(frame.id), frame.result)
      }
    })
  })

  return {
    frames, sockets, closed, responses, notify,
    deferAlpha() { deferAlpha = true },
    releaseAlpha() { pendingResumes.get('alpha')?.() },
    disconnectSubmit() { disconnectSubmit = true },
    populateMobileLayout() {
      firstThread = { ...alpha, name: 'Alpha ' + 'Long conversation title '.repeat(10) }
      mobileThreads = [
        firstThread, beta,
        ...Array.from({ length: 10 }, (_, i) => ({
          ...alpha, id: `thread-${i}`, name: `Thread ${i}`, createdAt: 10 + i,
          cwd: '/workspace/' + 'long-directory-name'.repeat(i * 3),
        })),
      ]
    },
    request(id: string, method: string, params: object) {
      send(sockets.at(-1)!, { id, method, params })
    },
  }
}

test('switches servers, restores endpoint-specific drafts and recovers from a failed URL', async ({ page, baseURL }) => {
  const defaultEndpoint = new URL('/codex/ws', baseURL!.replace(/^http/, 'ws')).href
  const remoteEndpoint = 'wss://pc.example.test/codex/ws'
  const failedEndpoint = 'wss://unreachable.example.test/codex/ws'
  const local = await installFixture(page, defaultEndpoint)
  const remote = await installFixture(page, remoteEndpoint, true)
  await page.routeWebSocket(failedEndpoint, socket => socket.close({ code: 1011 }))
  await page.addInitScript(() => {
    // Seed the preference keys used before Connection Settings existed.
    if (localStorage.getItem('seeded')) return
    localStorage.setItem('seeded', 'true')
    localStorage.setItem('codex-webui.v2.selected', 'alpha')
    localStorage.setItem('codex-webui.v2.draft.alpha', 'Legacy local draft')
  })

  const status = page.locator('#status')
  const draft = page.getByRole('textbox', { name: 'Message' })
  const url = page.getByLabel('WebSocket URL')
  const save = page.getByRole('button', { name: 'Save and Connect' })
  const settings = page.getByRole('button', { name: 'Connection Settings' })
  const destination = page.locator('#connection-endpoint')
  const dialog = page.getByRole('dialog', { name: 'Connection Settings' })
  const approvals = page.getByRole('region', { name: 'Pending approvals' })

  await page.goto('/')
  await expect(status).toHaveText('Connected')
  await expect(page.getByRole('heading', { name: 'Alpha' })).toBeVisible()
  await expect(draft).toHaveValue('Legacy local draft')
  local.request('approval', 'item/commandExecution/requestApproval', {
    threadId: 'alpha', turnId: 'recent', itemId: 'old-command', command: 'local pending command',
  })
  await expect(approvals).toContainText('local pending command')

  await settings.click()
  await expect(destination).toHaveText(defaultEndpoint)
  for (const [invalid, reason] of [
    ['/codex/ws', 'absolute URL'],
    ['https://pc.example.test/codex/ws', 'absolute URL'],
    ['ws:///codex/ws', 'absolute URL'],
    ['ws://pc.example.test:99999/codex/ws', 'invalid hostname, port, or address'],
    ['wss://pc.example.test/codex/ws#', 'cannot contain a fragment'],
    ['wss://user:password@pc.example.test/codex/ws', 'cannot contain a username or password'],
  ]) {
    await url.fill(invalid)
    await save.click()
    await expect(dialog.getByRole('alert')).toContainText(reason)
    await expect(url).toHaveAttribute('aria-invalid', 'true')
    await expect(destination).toHaveText(defaultEndpoint)
  }

  await url.fill(`  ${remoteEndpoint}  `)
  await save.click()
  await expect.poll(() => local.closed.length).toBe(1)
  await expect(approvals).toContainText('remote pending command')
  await expect(approvals).not.toContainText('local pending command')
  expect(remote.frames.some(frame => frame.method === 'thread/list' && frame.params?.cursor === 'more')).toBe(false)
  expect(remote.frames.filter(frame => frame.method === 'thread/resume').map(frame => frame.params?.threadId))
    .toEqual([awaitingApproval.id])
  await expect(page.getByRole('heading', { name: 'Conversation' })).toBeVisible()
  await expect(draft).toBeDisabled()
  await page.getByRole('button', { name: /^Remote Alpha/ }).click()
  await expect(draft).toHaveValue('')
  await draft.fill('Remote draft for the same thread ID')

  await page.reload()
  await expect(status).toHaveText('Connected')
  await expect(page.getByRole('heading', { name: 'Remote Alpha' })).toBeVisible()
  await expect(draft).toHaveValue('Remote draft for the same thread ID')
  expect(remote.sockets).toHaveLength(2)
  expect(local.sockets).toHaveLength(1)

  await page.getByRole('button', { name: 'Reconnect' }).click()
  await expect(status).toHaveText('Connected')
  expect(remote.sockets).toHaveLength(3)

  await settings.click()
  await expect(destination).toHaveText(remoteEndpoint)
  await expect(url).toHaveValue(remoteEndpoint)
  await url.fill(failedEndpoint)
  await save.click()
  await expect(status).toHaveText('Disconnected')
  await settings.click()
  await expect(destination).toHaveText(failedEndpoint)
  await url.fill(remoteEndpoint)
  await save.click()
  await expect(status).toHaveText('Connected')
  await expect(draft).toHaveValue('Remote draft for the same thread ID')

  await settings.click()
  await url.fill('')
  await save.click()
  await expect(status).toHaveText('Connected')
  await expect(page.getByRole('heading', { name: 'Alpha', exact: true })).toBeVisible()
  await expect(draft).toHaveValue('Legacy local draft')
  await page.reload()
  await expect(page.getByRole('heading', { name: 'Alpha', exact: true })).toBeVisible()
  await expect(draft).toHaveValue('Legacy local draft')
  expect(local.sockets).toHaveLength(3)
})

test('creates, streams, handles both approvals, interrupts and restores the thread', async ({ page }) => {
  const fixture = await installFixture(page)
  await page.goto('/')
  await expect(page.locator('#status')).toHaveText('Connected')
  await page.getByRole('button', { name: 'New thread' }).click()
  await page.getByLabel('Working directory on the App Server host').fill(created.cwd)
  await page.getByRole('button', { name: 'Create thread' }).click()
  await expect(page.locator('#cwd')).toHaveText(created.cwd)
  const draft = page.getByRole('textbox', { name: 'Message' })
  await draft.fill('Hello from the browser')
  await page.getByRole('button', { name: 'Send' }).click()
  await expect(page.locator('[data-type=userMessage] pre')).toHaveText('Hello from the browser')
  const message = page.locator('[data-type=agentMessage] pre')
  await expect(message).toHaveText('Streamed')
  await message.evaluate(node => node.dataset.sameNode = 'yes')
  fixture.notify('item/agentMessage/delta', {
    threadId: 'new', turnId: 'live', itemId: 'response', delta: '<b>text</b>',
  })
  await expect(message).toHaveText('Streamed <b>text</b>')
  await expect(message).toHaveAttribute('data-same-node', 'yes')
  await expect(message.locator('b')).toHaveCount(0)

  const base = { threadId: 'new', turnId: 'live' }
  fixture.request('command', 'item/commandExecution/requestApproval', {
    ...base, itemId: 'cmd', kind: 'command', command: 'echo fixture',
    availableDecisions: ['accept', 'decline'],
  })
  await expect(page.getByText('echo fixture')).toBeVisible()
  expect(fixture.responses.size).toBe(0)
  await page.getByRole('button', { name: 'Approve once' }).click()
  await expect.poll(() => fixture.responses.get('command')).toEqual({ decision: 'accept' })

  const command = { id: 'cmd', type: 'commandExecution', command: 'echo fixture', status: 'inProgress' }
  fixture.notify('item/started', { ...base, item: command })
  fixture.notify('item/commandExecution/outputDelta', { ...base, itemId: 'cmd', delta: 'fixture output' })
  await expect(page.locator('[data-type=commandExecution] pre')).toContainText('fixture output')
  fixture.notify('item/completed', {
    ...base, item: { ...command, status: 'completed', aggregatedOutput: 'fixture output', exitCode: 0 },
  })
  await expect(page.locator('[data-type=commandExecution] pre')).toContainText('Exit code 0')

  fixture.notify('item/started', {
    ...base, item: {
      id: 'edit', type: 'fileChange', status: 'inProgress',
      changes: [{ path: '/workspace/new/note.txt', kind: { type: 'add' }, diff: '+hello' }],
    },
  })
  fixture.request('file', 'item/fileChange/requestApproval', { ...base, itemId: 'edit' })
  await expect(page.getByRole('region', { name: 'Pending approvals' }).getByText('/workspace/new/note.txt')).toBeVisible()
  await page.getByRole('button', { name: 'Decline' }).click()
  await expect.poll(() => fixture.responses.get('file')).toEqual({ decision: 'decline' })

  await page.getByRole('button', { name: 'Stop', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Interrupted' })).toBeVisible()
  await draft.fill('Draft after interruption')
  await page.reload()
  await expect(message).toHaveText('Streamed <b>text</b>')
  await expect(draft).toHaveValue('Draft after interruption')
  expect(fixture.frames.filter(frame => frame.method === 'turn/start')).toHaveLength(1)
})

test('paginates native history and ignores a delayed resume after switching threads', async ({ page }) => {
  const fixture = await installFixture(page)
  fixture.deferAlpha()
  await page.goto('/')
  await page.getByRole('button', { name: 'More threads' }).click()
  await page.getByRole('button', { name: /Alpha/ }).click()
  await expect.poll(() => fixture.frames.some(frame => frame.method === 'thread/resume')).toBe(true)
  await page.getByRole('button', { name: /Beta/ }).click()
  await expect(page.getByRole('heading', { name: 'Beta' })).toBeVisible()
  fixture.releaseAlpha()
  await expect(page.getByText('Recent history')).toHaveCount(0)
  await page.getByRole('button', { name: /Alpha/ }).click()
  await expect(page.getByText('Recent history')).toBeVisible()
  await page.getByRole('button', { name: 'Load older turns' }).click()
  await expect(page.locator('[data-type=agentMessage] pre')).toHaveText(['Older history', 'Recent history'])
})

test('keeps a failed submission draft and reconnects without replay on mobile', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 760 })
  const fixture = await installFixture(page)
  fixture.disconnectSubmit()
  await page.goto('/')
  await page.getByRole('button', { name: /Alpha/ }).click()
  await expect(page.getByText('Recent history')).toBeVisible()
  const draft = page.getByRole('textbox', { name: 'Message' })
  const text = 'Recover this draft\n'.repeat(20)
  await draft.fill(text)
  const expandedHeight = await draft.evaluate(node => node.clientHeight)
  await page.getByRole('button', { name: 'Send' }).click()
  const status = page.locator('main .mobile-only [data-connection-status]')
  await expect(status).toHaveText('Disconnected')
  await expect(draft).toHaveValue(text)
  expect(await draft.evaluate(node => node.clientHeight)).toBe(expandedHeight)
  await page.getByRole('button', { name: 'Reconnect' }).click()
  await expect(status).toHaveText('Connected')
  await expect(page.getByText('Recent history')).toBeVisible()
  await expect(draft).toHaveValue(text)
  expect(await draft.evaluate(node => node.clientHeight)).toBe(expandedHeight)
  await expect(page.getByRole('button', { name: 'Send' })).toBeDisabled()
  await page.reload()
  await expect(page.getByText('Recent history')).toBeVisible()
  await expect(draft).toHaveValue(text)
  await expect(page.getByRole('button', { name: 'Send' })).toBeDisabled()
  await page.getByRole('button', { name: 'I reviewed the history' }).click()
  await expect(page.getByRole('button', { name: 'Send' })).toBeEnabled()
  expect(fixture.frames.filter(frame => frame.method === 'turn/start')).toHaveLength(1)
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390)
})

test('coalesces streaming DOM updates and preserves the composer selection', async ({ page }) => {
  const fixture = await installFixture(page)
  await page.goto('/')
  await page.getByRole('button', { name: /Alpha/ }).click()
  await expect(page.getByText('Recent history')).toBeVisible()
  const draft = page.getByRole('textbox', { name: 'Message' })
  await draft.fill('A draft for later')
  await draft.evaluate(node => node.setSelectionRange(2, 7))
  const command = { threadId: 'alpha', turnId: 'running', itemId: 'command' }
  fixture.notify('item/started', {
    ...command, item: { id: 'command', type: 'commandExecution', command: 'fixture', status: 'inProgress' },
  })
  const output = page.locator('[data-type=commandExecution] pre')
  await expect(output).toHaveText('fixture')
  await output.evaluate(node => {
    node.dataset.updates = '0'
    new MutationObserver(records => {
      node.dataset.updates = String(Number(node.dataset.updates) + records.length)
    }).observe(node, { childList: true })
  })
  for (let i = 0; i < 120; i++) fixture.notify('item/commandExecution/outputDelta', { ...command, delta: 'a'.repeat(1024) })
  fixture.notify('item/commandExecution/outputDelta', { ...command, delta: 'last line' })
  await expect(output).toContainText('last line')
  await expect(output).toContainText('Earlier command output omitted')
  expect(Number(await output.getAttribute('data-updates'))).toBeLessThan(121)
  expect((await output.textContent())!.length).toBeLessThan(66_000)
  await expect(draft).toBeFocused()
  expect(await draft.evaluate(node => [node.selectionStart, node.selectionEnd])).toEqual([2, 7])
})

test('requires file change details before accepting an approval', async ({ page }) => {
  const fixture = await installFixture(page)
  await page.goto('/')
  await page.getByRole('button', { name: /Alpha/ }).click()
  await expect(page.getByText('Recent history')).toBeVisible()
  const params = { threadId: 'alpha', turnId: 'turn', itemId: 'patch' }
  fixture.request('file', 'item/fileChange/requestApproval', params)
  const approvals = page.getByRole('region', { name: 'Pending approvals' })
  await expect(approvals.getByRole('button', { name: 'Decline' })).toBeEnabled()
  await expect(approvals.getByRole('button', { name: 'Approve once' })).toHaveCount(0)
  fixture.notify('item/fileChange/patchUpdated', {
    ...params, changes: [{ path: 'fixture.txt', kind: { type: 'add' }, diff: '+fixture' }],
  })
  await expect(approvals).toContainText('fixture.txt')
  await expect(approvals.getByRole('button', { name: 'Approve once' })).toBeEnabled()
  fixture.notify('serverRequest/resolved', { threadId: 'alpha', requestId: 'file' })
  await expect(approvals).toBeHidden()
  expect(fixture.responses.size).toBe(0)
})

for (const viewport of [{ width: 320, height: 568 }, { width: 390, height: 760 }]) {
  test(`fits a 12-thread list and a compact conversation at ${viewport.width} × ${viewport.height}`, async ({ page }) => {
    await page.setViewportSize(viewport)
    const fixture = await installFixture(page)
    fixture.populateMobileLayout()
    await page.goto('/')
    const list = page.getByRole('navigation', { name: 'Threads' })
    const history = page.getByLabel('Conversation history')
    const draft = page.getByRole('textbox', { name: 'Message' })
    const showThreads = page.getByRole('button', { name: 'Threads', exact: true })
    const alphaButton = list.getByRole('button', { name: /^Alpha / })

    async function expectNoHorizontalScroll(selectors: string) {
      const sizes = await page.locator(selectors).evaluateAll(nodes => nodes.map(
        node => ({ content: node.scrollWidth, width: node.clientWidth }),
      ))
      for (const { content, width } of sizes) expect(content).toBeLessThanOrEqual(width)
    }

    await expect(list.getByRole('button')).toHaveCount(12)
    await expect(history).toBeHidden()
    await expect(alphaButton.getByText(alpha.cwd)).toBeVisible()
    await expectNoHorizontalScroll('html, body, .layout, .sidebar, #threads')
    const listTop = await list.evaluate(node => {
      node.scrollTop = node.scrollHeight
      return node.scrollTop
    })
    expect(listTop).toBeGreaterThan(0)

    await alphaButton.click()
    const title = page.getByRole('heading', { name: /^Alpha / })
    await expect(title).toBeFocused()
    await expect(history).toContainText('Recent history')
    await expect(list).toBeHidden()
    await expect(draft).toHaveValue('')
    const historyHeight = await history.evaluate(node => node.clientHeight)
    test.info().annotations.push({ type: 'history height', description: `${historyHeight}px` })
    expect(historyHeight).toBeGreaterThanOrEqual(284)
    expect(await title.evaluate(node => node.scrollWidth > node.clientWidth)).toBe(true)
    await expectNoHorizontalScroll('html, body, .layout, main, .toolbar, #scroll, #composer')

    const text = 'Draft line\n'.repeat(25)
    await draft.fill(text)
    await history.evaluate(node => { node.scrollTop = 250 })
    await page.setViewportSize({ ...viewport, height: 300 })
    await expect(page.getByRole('button', { name: 'Send' })).toBeInViewport({ ratio: 1 })
    await draft.blur()
    await page.setViewportSize(viewport)
    expect(await history.evaluate(node => node.scrollTop)).toBe(250)
    await showThreads.click()
    await expect(page.getByRole('heading', { name: 'Threads', exact: true })).toBeFocused()
    fixture.notify('thread/name/updated', { threadId: 'thread-0', threadName: 'Updated thread' })
    await expect(list.getByRole('button', { name: /^Updated thread/ })).toBeVisible()
    fixture.notify('item/agentMessage/delta', {
      threadId: 'alpha', turnId: 'recent', itemId: 'live-response', delta: 'While the list is open',
    })
    expect(await list.evaluate(node => node.scrollTop)).toBe(listTop)
    await alphaButton.click()
    await expect(history).toContainText('While the list is open')
    expect(await history.evaluate(node => node.scrollTop)).toBe(250)
    await expect(draft).toHaveValue(text)
    await expect(title).toBeFocused()

    await showThreads.click()
    await list.getByRole('button', { name: /^Beta / }).click()
    await expect(page.getByRole('heading', { name: 'Beta' })).toBeFocused()
    await expect(draft).toHaveValue('')
    await showThreads.click()
    await alphaButton.click()
    expect(await history.evaluate(node => node.scrollTop)).toBe(250)
    await page.reload()
    await expect(title).toBeVisible()
    await expect(list).toBeHidden()
    await expect(draft).toHaveValue(text)
    const { height, overflowing } = await draft.evaluate(node => ({
      height: node.getBoundingClientRect().height,
      overflowing: node.scrollHeight > node.clientHeight,
    }))
    expect(height).toBe(viewport.height / 4)
    expect(overflowing).toBe(true)

    await showThreads.click()
    await page.getByRole('button', { name: 'New thread' }).click()
    const create = page.getByRole('dialog', { name: 'New thread' })
    await expect(create.getByRole('heading')).toBeFocused()
    await create.getByLabel(/Working directory/).fill('/missing-folder')
    await create.getByRole('button', { name: 'Create thread' }).click()
    await expect(create.getByRole('alert')).toBeVisible()
    await create.getByLabel(/Working directory/).fill(created.cwd)
    await create.getByRole('button', { name: 'Create thread' }).click()
    await expect(page.getByRole('heading', { name: 'New thread', exact: true })).toBeFocused()
    await expect(history).toBeVisible()
    await expect(draft).toHaveValue('')
  })
}

test('recovers a failed initial connection from the list and keeps it open on reconnect', async ({ page, baseURL }) => {
  await page.setViewportSize({ width: 320, height: 568 })
  const remoteEndpoint = 'wss://pc.example.test/codex/ws'
  const defaultEndpoint = new URL('/codex/ws', baseURL!.replace(/^http/, 'ws')).href
  await page.routeWebSocket(defaultEndpoint, socket => socket.close({ code: 1011 }))
  const fixture = await installFixture(page, remoteEndpoint)
  await page.goto('/')
  const sidebar = page.getByRole('complementary', { name: 'Threads' })
  const settings = sidebar.getByRole('button', { name: 'Connection Settings' })
  const reconnect = sidebar.getByRole('button', { name: 'Reconnect' })
  await expect(sidebar.getByRole('alert')).toBeVisible()
  await expect(reconnect).toBeVisible()
  await settings.click()
  const dialog = page.getByRole('dialog', { name: 'Connection Settings' })
  await expect(dialog.getByRole('heading')).toBeFocused()
  await dialog.getByLabel('WebSocket URL').fill(remoteEndpoint)
  await dialog.getByRole('button', { name: 'Save and Connect' }).click()
  const alphaButton = page.getByRole('button', { name: /^Alpha / })
  await alphaButton.click()
  const draft = page.getByRole('textbox', { name: 'Message' })
  await draft.fill('Draft before disconnect')
  const conversationSettings = page.getByRole('main').getByRole('button', { name: 'Connection Settings' })
  await expect(conversationSettings).toHaveText('Connected')
  await conversationSettings.click()
  await expect(dialog.getByLabel('WebSocket URL')).toHaveValue(remoteEndpoint)
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await page.getByRole('button', { name: 'Threads', exact: true }).click()
  await fixture.sockets.at(-1)!.close({ code: 1011 })
  await reconnect.click()
  await expect(settings).toHaveText('Connected')
  await expect(draft).toBeHidden()
  await alphaButton.click()
  await expect(draft).toHaveValue('Draft before disconnect')
})

test('resizes the mobile draft on newline and paste, and sends only from the button', async ({ page, context }) => {
  await page.setViewportSize({ width: 390, height: 760 })
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  const fixture = await installFixture(page)
  await page.goto('/')
  await page.getByRole('button', { name: /^Alpha / }).click()
  await expect(page.getByText('Recent history')).toBeVisible()
  const draft = page.getByRole('textbox', { name: 'Message' })
  const send = page.getByRole('button', { name: 'Send' })
  const height = () => draft.evaluate(node => node.getBoundingClientRect().height)
  const oneLine = await height()
  await draft.click()
  const chrome = await context.newCDPSession(page)
  await chrome.send('Input.imeSetComposition', { text: 'にほん', selectionStart: 3, selectionEnd: 3 })
  await draft.dispatchEvent('keydown', { key: 'Enter', isComposing: true, keyCode: 229 })
  await chrome.send('Input.insertText', { text: '日本' })
  await expect(draft).toHaveValue('日本')
  await draft.press('Enter')
  await expect(draft).toHaveValue('日本\n')
  expect(await height()).toBeGreaterThan(oneLine)

  const pasted = 'Pasted content\n'.repeat(30)
  await page.evaluate(text => navigator.clipboard.writeText(text), pasted)
  await draft.press('Control+V')
  await expect(draft).toHaveValue('日本\n' + pasted)
  expect(await height()).toBe(760 / 4)
  expect(fixture.frames.filter(frame => frame.method === 'turn/start')).toHaveLength(0)
  const sendBox = (await send.boundingBox())!
  const draftBox = (await draft.boundingBox())!
  expect(sendBox.x).toBeGreaterThanOrEqual(draftBox.x + draftBox.width)
  expect(sendBox.width).toBeGreaterThanOrEqual(44)
  expect(sendBox.height).toBeGreaterThanOrEqual(44)
  await send.click()
  await expect(draft).toHaveValue('')
  expect(await height()).toBe(oneLine)
  const stop = page.getByRole('button', { name: 'Stop', exact: true })
  await expect(stop).toBeEnabled()
  const stopBox = (await stop.boundingBox())!
  expect(stopBox.width).toBeGreaterThanOrEqual(44)
  expect(stopBox.height).toBeGreaterThanOrEqual(44)
  expect(fixture.frames.filter(frame => frame.method === 'turn/start')).toHaveLength(1)
})

test('keeps mobile approval details and decision destinations aligned through queue changes', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 })
  const fixture = await installFixture(page)
  fixture.populateMobileLayout()
  await page.goto('/')
  await page.getByRole('button', { name: /^Alpha / }).click()
  const title = page.getByRole('heading', { name: /^Alpha / })
  const base = { threadId: 'beta', turnId: 'other-turn' }
  const requestCommand = (id: string, availableDecisions: string[]) => {
    fixture.request(id, 'item/commandExecution/requestApproval', {
      ...base, itemId: id, command: `Command for ${id}`, availableDecisions,
    })
  }
  requestCommand('first', ['decline'])
  const changes = [{
    path: '/workspace/beta/note.txt', kind: { type: 'add' },
    diff: '+very-long-line'.repeat(75) + '\n' + '+diff line\n'.repeat(120) + '+last diff line',
  }]
  fixture.notify('item/fileChange/patchUpdated', { ...base, itemId: 'file-item', changes })
  fixture.request('file', 'item/fileChange/requestApproval', { ...base, itemId: 'file-item', reason: 'File reason' })
  requestCommand('third', ['decline'])
  const summary = page.getByRole('button', { name: '3 pending · Command approval Beta' })
  const dialog = page.locator('#approval-dialog')
  const details = dialog.getByLabel('Approval details')

  await summary.click()
  await expect(details).toContainText('Command for first')
  await expect(dialog.getByRole('button', { name: 'Approve once' })).toHaveCount(0)
  await dialog.getByRole('button', { name: 'Close' }).click()
  await expect(summary).toBeFocused()
  expect(fixture.responses.size).toBe(0)
  await summary.click()
  await dialog.getByRole('button', { name: 'Next' }).click()
  await dialog.getByRole('button', { name: 'Previous' }).click()
  await expect(details).toContainText('Command for first')
  await dialog.getByRole('button', { name: 'Next' }).click()
  await expect(dialog.getByRole('heading')).toHaveText('File change approval')
  const targetName = 'Beta · A long conversation name with a distinguishing suffix'
  fixture.notify('thread/name/updated', { threadId: 'beta', threadName: targetName })
  const target = dialog.getByText(targetName, { exact: true })
  await expect(target).toBeVisible()
  expect(await target.evaluate(node => node.scrollHeight <= node.clientHeight)).toBe(true)
  await expect(details).toContainText('File reason')
  await expect(details).toContainText('+last diff line')
  expect(await details.evaluate(node => node.scrollWidth)).toBe(await details.evaluate(node => node.clientWidth))
  await details.evaluate(node => { node.scrollTop = node.scrollHeight })
  const detailTop = await details.evaluate(node => node.scrollTop)
  expect(detailTop).toBeGreaterThan(0)
  for (const control of [target, dialog.getByRole('button', { name: 'Approve once' })]) {
    await expect(control).toBeInViewport({ ratio: 1 })
  }

  requestCommand('fourth', ['cancel'])
  fixture.notify('serverRequest/resolved', { requestId: 'first', threadId: 'beta' })
  await expect(dialog.getByRole('status')).toHaveText('1 of 3')
  await expect(details).toContainText('+last diff line')
  expect(await details.evaluate(node => node.scrollTop)).toBe(detailTop)

  await dialog.getByRole('button', { name: 'Approve once' }).focus()
  fixture.notify('item/fileChange/patchUpdated', {
    ...base, itemId: 'file-item', changes: [{ ...changes[0], diff: '+revised diff' }],
  })
  await expect(details).toContainText('+revised diff')
  await expect(dialog.getByRole('heading')).toBeFocused()
  expect(fixture.responses.size).toBe(0)

  fixture.notify('serverRequest/resolved', { requestId: 'file', threadId: 'beta' })
  await expect(details).toHaveText('Command for third')
  await expect(dialog.getByRole('button', { name: 'Approve once' })).toHaveCount(0)
  await dialog.getByRole('button', { name: 'Decline' }).click()
  await expect.poll(() => fixture.responses.get('third')).toEqual({ decision: 'decline' })
  await expect(details).toHaveText('Command for fourth')
  await dialog.getByRole('button', { name: 'Cancel turn' }).click()
  await expect.poll(() => fixture.responses.get('fourth')).toEqual({ decision: 'cancel' })
  expect([...fixture.responses.keys()]).toEqual(['third', 'fourth'])
  await expect(dialog).toBeHidden()
  await expect(title).toBeFocused()
})
