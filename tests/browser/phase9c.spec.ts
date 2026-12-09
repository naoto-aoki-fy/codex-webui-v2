import { iconPath, openSidebarOptions, expect, expectFavicon, test, type Page, type WebSocketRoute } from '../fixtures/browser.ts'

const remote = 'wss://destination-secret.example/codex/ws?token=url-secret'
const thread = { id: 'thread-secret', name: 'Fixture thread', cwd: '/path-secret', createdAt: 1, status: { type: 'idle' } }
const otherThread = { ...thread, id: 'other-thread', name: 'Other fixture thread', cwd: '/other-path' }
const waiting = { ...thread, status: { type: 'active', activeFlags: ['waitingOnApproval'] } }
const waitingForQuestion = { ...thread, status: { type: 'active', activeFlags: ['waitingOnUserInput'] } }
const pageOf = (data: unknown[]) => ({ data, nextCursor: null })
const turn = (id: string, status = 'completed') => ({
  id, status, error: null, items: [{ id: 'item-secret', type: 'agentMessage', text: 'conversation-secret' }],
})
const approval = (id: string, threadId = thread.id) => ({
  id, method: 'item/commandExecution/requestApproval',
  params: { threadId, turnId: 'turn-secret', itemId: 'item-secret', command: 'command-secret' },
})
const fileApproval = (id: string, threadId: string) => ({
  id, method: 'item/fileChange/requestApproval',
  params: { threadId, turnId: 'turn-secret', itemId: 'file-item', reason: 'File change fixture' },
})
const question = (id: string, threadId = thread.id) => ({
  id, method: 'item/tool/requestUserInput',
  params: {
    threadId, turnId: 'turn-secret', itemId: 'item-secret', isBlocking: true,
    questions: [{ id: 'question-secret', header: 'header-secret', question: 'body-secret',
      options: null, isOther: false, isSecret: true }],
  },
})

async function fixture(page: Page, restore: boolean | 'question' = false) {
  const sessions: { socket: WebSocketRoute; methods: string[] }[] = []
  const send = (socket: WebSocketRoute, value: object) => socket.send(JSON.stringify(value))
  const barriers = new Set<string>()
  let nextBarrier = 0
  let holdInitialize = false
  let releaseInitialize: (() => void) | undefined
  let holdRuntime = false
  let releaseRuntime: (() => void) | undefined
  const route = (socket: WebSocketRoute) => {
    const methods: string[] = []
    const isRemote = socket.url() === remote
    let pendingProbe: (() => void) | undefined
    sessions.push({ socket, methods })
    socket.onMessage(raw => {
      const { id, method, params, error } = JSON.parse(String(raw))
      if (!method && error?.code === -32601 && typeof id === 'string' && id.startsWith('fixture-barrier-')) barriers.add(id)
      if (!method) return
      methods.push(method)
      const reply = (result: unknown) => send(socket, { id, result })
      const restoredThread = restore === 'question' ? waitingForQuestion : restore ? waiting : thread
      const requestedThread = () => params?.threadId === otherThread.id ? otherThread : restoredThread
      switch (method) {
        case 'initialize': {
          const respond = () => reply({ userAgent: `codex_cli_rs/${isRemote ? '0.172.0' : '0.171.0'} (user-agent-secret)`,
            codexHome: '/codex-home-secret', account: 'account-secret' })
          if (holdInitialize) releaseInitialize = respond
          else respond()
          return
        }
        case 'thread/list': return reply(pageOf([thread, otherThread]))
        case 'project/list': return reply(pageOf([]))
        case 'thread/loaded/list': return reply(pageOf(restore ? [thread.id] : []))
        case 'thread/read': return reply({ thread: requestedThread() })
        case 'thread/resume': return reply({
          thread: requestedThread(), initialTurnsPage: pageOf([turn('history-secret')]),
        })
        case 'command/exec': {
          expect(params.command[3]).toContain('sys.version_info')
          const body = { version: isRemote ? [3, 12, 4] : [3, 11, 8], platform: 'linux', read: true, upload: true,
            sqlite: '3.40.1', zstd: isRemote, directory: '/runtime-path-secret', id: 'runtime-id-secret' }
          for (const [stream, output] of [['stdout', JSON.stringify(body)], ['stderr', 'command-stderr-secret']]) {
            send(socket, { method: 'command/exec/outputDelta', params: {
              processId: params.processId, stream, capReached: false,
              deltaBase64: Buffer.from(output).toString('base64'),
            } })
          }
          pendingProbe = () => reply({ exitCode: 0, stdout: '', stderr: '' })
          return
        }
        case 'command/exec/write':
          reply({})
          if (params.closeStdin) {
            if (holdRuntime) releaseRuntime = pendingProbe
            else pendingProbe?.()
          }
          return
      }
      if (id !== undefined) send(socket, { id, error: { code: -32601, message: 'error-body-secret' } })
    })
  }
  await page.routeWebSocket('**/codex/ws', route)
  await page.routeWebSocket(remote, route)
  return {
    sessions,
    holdInitialize() { holdInitialize = true },
    releaseInitialize() { holdInitialize = false; releaseInitialize?.() },
    holdRuntime() { holdRuntime = true },
    releaseRuntime() { holdRuntime = false; releaseRuntime?.() },
    send: (value: object) => send(sessions.at(-1)!.socket, value),
    complete(id: string, status?: string, threadId = thread.id) {
      this.send({ method: 'turn/completed', params: { threadId, turn: turn(id, status) } })
    },
    async waitForEvents() {
      // The reply comes after earlier frames on the same socket, even when Standby pauses rendering.
      const id = `fixture-barrier-${++nextBarrier}`
      this.send({ id, method: 'fixture/barrier', params: {} })
      await expect.poll(() => barriers.has(id)).toBe(true)
      barriers.delete(id)
    },
  }
}

type NotificationMock = {
  hidden: boolean
  permission: NotificationPermission
  prompts: number
  messages: string[]
  fail: boolean
  resolve?: (permission: NotificationPermission) => void
}
const mock = () => (window as Window & { notificationMock: NotificationMock }).notificationMock

async function mockNotifications(page: Page, {
  hidden = false, permission = 'default', available = true,
}: { hidden?: boolean; permission?: NotificationPermission; available?: boolean } = {}) {
  await page.addInitScript(({ hidden, permission, available }) => {
    const state: NotificationMock = { hidden, permission, prompts: 0, messages: [], fail: false }
    Object.assign(window, { notificationMock: state })
    Object.defineProperty(document, 'hidden', { get: () => state.hidden })
    Object.defineProperty(document, 'visibilityState', { get: () => state.hidden ? 'hidden' : 'visible' })
    class BrowserNotification {
      static get permission() { return state.permission }
      static requestPermission() {
        state.prompts++
        return new Promise<NotificationPermission>(resolve => {
          state.resolve = permission => { state.permission = permission; resolve(permission) }
        })
      }
      constructor(title: string, options: NotificationOptions) {
        if (state.fail) throw new Error('Mock delivery failure')
        state.messages.push(title + ' ' + options.body)
      }
    }
    if (available) Object.defineProperty(window, 'Notification', { value: BrowserNotification, configurable: true })
    else Reflect.deleteProperty(window, 'Notification')
  }, { hidden, permission, available })
}

async function setHidden(page: Page, hidden: boolean) {
  await page.evaluate(hidden => {
    window.notificationMock.hidden = hidden
    document.dispatchEvent(new Event('visibilitychange'))
  }, hidden)
}

const settings = async (page: Page) => (await openSidebarOptions(page)).locator('#connection-settings').click()
const closeSettings = (page: Page) => page.getByRole('button', { name: 'Cancel', exact: true }).click()
const notifications = (page: Page) => page.locator('#toggle-browser-notifications')
const closeQuestion = (page: Page) => page.locator('#user-input-dialog').getByRole('button', { name: 'Close' }).click()
const closeApproval = (page: Page) => page.locator('#approval-dialog').getByRole('button', { name: 'Close' }).click()

test('requests permission on enable and delivers only new hidden-page events with fixed text', { tag: ['@notifications', '@persistence', '@approvals-subagents'] }, async ({ page }) => {
  await mockNotifications(page)
  const server = await fixture(page, true)
  await page.goto(`/#/thread/${thread.id}`)
  await expect.poll(() => server.sessions[0]?.methods.includes('thread/resume')).toBe(true)
  await settings(page)
  await expect(notifications(page)).toHaveText('Enable browser notifications')
  expect(await page.evaluate(() => window.Notification.permission)).toBe('default')
  expect((await page.evaluate(mock)).prompts).toBe(0)
  await notifications(page).click()
  await expect.poll(async () => (await page.evaluate(mock)).prompts).toBe(1)
  await page.evaluate(() => window.notificationMock.resolve?.('granted'))
  await expect(notifications(page)).toHaveText('Disable browser notifications')
  expect(server.sessions).toHaveLength(1)
  await closeSettings(page)

  server.complete('foreground')
  server.send(question('foreground-question'))
  await expect(page.getByRole('button', { name: '1 pending question request' })).toBeVisible()
  await page.evaluate(() => { window.notificationMock.hidden = true })
  server.complete('foreground')
  server.send(question('foreground-question'))
  server.send(approval('restored-approval'))
  server.send({ method: 'thread/status/changed', params: { threadId: thread.id, status: thread.status } })
  server.send({ ...question('invalid-question'), params: {} })
  server.complete('background', 'failed')
  server.complete('background', 'failed')
  server.send(approval('new-approval'))
  server.send(approval('new-approval'))
  server.send(question('new-question'))
  server.send(question('new-question'))
  await expect.poll(async () => (await page.evaluate(mock)).messages).toEqual([
    'Codex WebUI A turn failed.', 'Codex WebUI An approval is required.', 'Codex WebUI A question needs your answer.',
  ])
  await expect(page.getByRole('button', { name: '2 pending question requests' })).toBeVisible()

  await setHidden(page, false)
  await expectFavicon(page, 'light')
  await page.evaluate(() => { window.notificationMock.fail = true })
  await setHidden(page, true)
  server.send(question('delivery-failure'))
  await expect(page.getByRole('button', { name: '3 pending question requests' })).toBeVisible()
  await expectFavicon(page, 'light-notification')
  expect((await page.evaluate(mock)).messages).toHaveLength(3)

  await page.evaluate(() => { window.notificationMock.fail = false })
  for (const requestId of ['foreground-question', 'new-question', 'delivery-failure', 'restored-approval', 'new-approval']) {
    server.send({ method: 'serverRequest/resolved', params: { threadId: thread.id, requestId } })
  }
  await expect(page.locator('#user-input-summary')).toBeHidden()
  await expect(page.locator('#approvals')).toBeHidden()
  await expect(page.locator('#user-input-dialog')).toBeHidden()
  if (await page.locator('#approval-dialog').isVisible()) await closeApproval(page)
  await settings(page)
  await page.getByRole('button', { name: 'Save and Connect' }).click()
  await expect.poll(() => server.sessions[1]?.methods.includes('thread/resume')).toBe(true)
  server.send(approval('restored-approval'))
  server.complete('after-reconnect', 'interrupted')
  await expect.poll(async () => (await page.evaluate(mock)).messages.slice(3)).toEqual([
    'Codex WebUI A turn was interrupted.',
  ])
})

test('delivers all eligible event types only for the hidden tab’s selected thread', { tag: ['@notifications', '@approvals-subagents', '@threads', '@protocol'] }, async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.emulateMedia({ colorScheme: 'light' })
  await mockNotifications(page)
  await page.addInitScript(() => localStorage.setItem('codex-webui.v2.browser-notifications', 'enabled'))
  const server = await fixture(page)
  await page.goto('/')
  await expect(page.locator('#status .connection-state-label')).toHaveText('Connected')
  await page.evaluate(() => {
    window.notificationMock.permission = 'granted'
    window.notificationMock.hidden = true
  })

  const pending = page.locator('#user-input-summary')
  const approvals = page.getByRole('region', { name: 'Pending approvals' })
  const messages = async () => (await page.evaluate(mock)).messages
  const select = async ({ id, name }: typeof thread) => {
    await page.locator(`#threads [data-thread-id="${id}"]`).click()
    await expect(page.locator('#title')).toHaveText(name)
    await expect(page.locator('#timeline')).toContainText('conversation-secret')
  }
  const receiveEvents = (threadId: string, key: string) => {
    for (const status of ['completed', 'failed', 'interrupted']) server.complete(`${key}-${status}`, status, threadId)
    server.send(approval(`${key}-command`, threadId))
    server.send(fileApproval(`${key}-file`, threadId))
    server.send(question(`${key}-question`, threadId))
  }
  const expected = [
    'Codex WebUI A turn completed.',
    'Codex WebUI A turn failed.',
    'Codex WebUI A turn was interrupted.',
    'Codex WebUI An approval is required.',
    'Codex WebUI An approval is required.',
    'Codex WebUI A question needs your answer.',
  ]

  receiveEvents(thread.id, 'no-selection')
  await server.waitForEvents()
  await expectFavicon(page, 'light')
  await expect(approvals.getByRole('article')).toHaveCount(2)
  await expect(pending).toBeHidden()
  expect(await messages()).toEqual([])

  await select(thread)
  await expectFavicon(page, 'light')
  // Replayed events received with no selection stay silent after selecting their thread.
  receiveEvents(thread.id, 'no-selection')
  await server.waitForEvents()
  await expectFavicon(page, 'light')
  receiveEvents(thread.id, 'selected-first')
  await expectFavicon(page, 'light-notification')
  const otherRow = page.locator(`#threads [data-thread-id="${otherThread.id}"]`)
  server.send({ method: 'turn/started', params: {
    threadId: otherThread.id, turn: turn('unselected-running', 'inProgress'),
  } })
  await expect(otherRow.getByAltText('Running', { exact: true })).toBeVisible()
  server.complete('unselected-running', 'completed', otherThread.id)
  await expect(otherRow.getByAltText('Running', { exact: true })).toHaveCount(0)
  receiveEvents(otherThread.id, 'unselected-first')
  await expect(pending).toHaveText('2 pending question requests')
  expect(await messages()).toEqual(expected)
  await expect(approvals.getByRole('button', { name: `Open thread · ${otherThread.name}` })).toHaveCount(2)

  for (let index = 0; index < 2; index++) await closeQuestion(page)
  for (let index = 0; index < 4; index++) await closeApproval(page)
  await select(otherThread)
  await expectFavicon(page, 'light-notification')
  const dialog = page.getByRole('dialog', { name: 'Pending questions' })
  await expect(dialog.getByRole('heading', { name: `${otherThread.name} · Waiting for answers` })).toBeVisible()
  await dialog.getByRole('button', { name: 'Close', exact: true }).click()
  expect(await messages()).toEqual(expected)
  receiveEvents(otherThread.id, 'unselected-first')
  receiveEvents(thread.id, 'unselected-second')
  receiveEvents(otherThread.id, 'selected-second')
  await expect(pending).toHaveText('2 pending question requests')
  await expect(approvals.getByRole('article')).toHaveCount(10)
  expect(await messages()).toEqual([...expected, ...expected])

  await page.evaluate(() => { window.notificationMock.hidden = false })
  receiveEvents(otherThread.id, 'visible')
  await expect(pending).toHaveText('3 pending question requests')
  expect(await messages()).toEqual([...expected, ...expected])
})

test('uses each hidden tab’s selection independently, including when both select the same thread', { tag: ['@notifications', '@threads', '@approvals-subagents'] }, async ({ page, context }) => {
  const second = await context.newPage()
  await context.addInitScript(() => localStorage.setItem('codex-webui.v2.browser-notifications', 'enabled'))
  const tabs = [{ page, initial: thread }, { page: second, initial: otherThread }]
  const sessions = await Promise.all(tabs.map(async ({ page, initial }) => {
    await mockNotifications(page)
    const server = await fixture(page)
    await page.goto(`/#/thread/${initial.id}`)
    await expect(page.locator('#title')).toHaveText(initial.name)
    await expect(page.locator('#status .connection-state-label')).toHaveText('Connected')
    await page.evaluate(() => {
      window.notificationMock.permission = 'granted'
      window.notificationMock.hidden = true
    })
    return { page, server }
  }))

  for (const { server } of sessions) {
    server.complete('first', 'completed')
    server.complete('second', 'interrupted', otherThread.id)
    server.send(question('processed', otherThread.id))
  }
  await expect(page.locator('#user-input-summary')).toBeHidden()
  await expect(second.locator('#user-input-summary')).toHaveText('1 pending question request')
  const firstCompletion = 'Codex WebUI A turn completed.'
  const secondCompletion = 'Codex WebUI A turn was interrupted.'
  expect((await page.evaluate(mock)).messages).toEqual([firstCompletion])
  expect((await second.evaluate(mock)).messages).toEqual([
    secondCompletion, 'Codex WebUI A question needs your answer.',
  ])

  await closeQuestion(second)
  await second.locator(`#threads [data-thread-id="${thread.id}"]`).click()
  await expect(second.locator('#title')).toHaveText(thread.name)
  for (const { server } of sessions) server.complete('same-selection', 'failed')
  const failure = 'Codex WebUI A turn failed.'
  await expect.poll(async () => (await page.evaluate(mock)).messages).toEqual([firstCompletion, failure])
  await expect.poll(async () => (await second.evaluate(mock)).messages).toEqual([
    secondCompletion, 'Codex WebUI A question needs your answer.', failure,
  ])
})

test('ignores late permission results across destination switches and keeps settings per destination', { tag: ['@notifications', '@connection', '@persistence', '@approvals-subagents'] }, async ({ page }) => {
  await mockNotifications(page)
  const server = await fixture(page)
  await page.goto('/')
  await settings(page)
  await notifications(page).click()
  await expect.poll(async () => (await page.evaluate(mock)).prompts).toBe(1)
  await page.getByLabel('WebSocket URL').fill(remote)
  await page.getByRole('button', { name: 'Save and Connect' }).click()
  await expect(page.locator('#status .connection-state-label')).toHaveText('Connected')
  await page.evaluate(() => window.notificationMock.resolve?.('granted'))
  await settings(page)
  await expect(notifications(page)).toHaveText('Enable browser notifications')
  await notifications(page).click()
  await expect(notifications(page)).toHaveText('Disable browser notifications')
  await page.getByLabel('WebSocket URL').fill('')
  await page.getByRole('button', { name: 'Save and Connect' }).click()
  await expect(page.locator('#status .connection-state-label')).toHaveText('Connected')
  await settings(page)
  await expect(notifications(page)).toHaveText('Enable browser notifications')
  expect(server.sessions).toHaveLength(3)

  await page.evaluate(() => { window.notificationMock.permission = 'default' })
  await notifications(page).click()
  await expect.poll(async () => (await page.evaluate(mock)).prompts).toBe(2)
  await page.evaluate(() => window.notificationMock.resolve?.('denied'))
  await expect(page.locator('#browser-notification-status')).toContainText('permission is blocked')
  await closeSettings(page)
  await page.locator(`#threads [data-thread-id="${thread.id}"]`).click()
  await expect(page.locator('#title')).toHaveText(thread.name)
  await expect(page.locator('#timeline')).toContainText('conversation-secret')
  await page.evaluate(() => { window.notificationMock.hidden = true })
  server.send(question('after-denial'))
  await expect(page.getByRole('button', { name: '1 pending question request' })).toBeVisible()
  expect((await page.evaluate(mock)).messages).toEqual([])
  await closeQuestion(page)

  await settings(page)
  await page.getByLabel('WebSocket URL').fill(remote)
  await page.getByRole('button', { name: 'Save and Connect' }).click()
  await expect(page.locator('#status .connection-state-label')).toHaveText('Connected')
  await settings(page)
  await expect(notifications(page)).toHaveText('Disable browser notifications')
  await notifications(page).click()
  await expect(notifications(page)).toHaveText('Enable browser notifications')
  expect(server.sessions).toHaveLength(4)
  await closeSettings(page)
  await page.evaluate(() => { Reflect.deleteProperty(window, 'Notification') })
  await settings(page)
  await expect(notifications(page)).toBeDisabled()
  await expect(page.locator('#browser-notification-status')).toHaveText('Browser notifications are unavailable.')
  await closeSettings(page)
  server.send(question('without-api'))
  const pendingThread = page.locator(`#threads [data-thread-id="${thread.id}"]`)
  await expect(pendingThread.getByAltText('Waiting for input')).toBeVisible()
  await expect(page.locator('#user-input-summary')).toBeHidden()
  await pendingThread.click()
  await expect(page.getByRole('button', { name: '1 pending question request' })).toBeVisible()
})

for (const scenario of [
  { name: 'desktop notifications disabled', enabled: false, permission: 'granted', available: true },
  { name: 'desktop permission denied', enabled: true, permission: 'denied', available: true },
  { name: 'the Notification API unavailable', enabled: true, permission: 'default', available: false },
] as const) {
  test(`lights the favicon for every eligible event with ${scenario.name}`, { tag: ['@notifications', '@approvals-subagents'] }, async ({ page }) => {
    await page.emulateMedia({ colorScheme: 'light' })
    await mockNotifications(page, scenario)
    if (scenario.enabled) {
      await page.addInitScript(() => localStorage.setItem('codex-webui.v2.browser-notifications', 'enabled'))
    }
    const server = await fixture(page)
    await page.goto(`/#/thread/${thread.id}`)
    await expect(page.locator('#timeline')).toContainText('conversation-secret')
    const normal = 'light'
    const lit = 'light-notification'
    await expectFavicon(page, normal)
    if (!scenario.available) expect(await page.evaluate(() => typeof Notification)).toBe('undefined')

    server.complete('foreground')
    server.send(question('foreground-question'))
    await expect(page.locator('#user-input-summary')).toHaveText('1 pending question request')
    await expectFavicon(page, normal)

    for (const [event, deliver] of [
      ['completed', (id, threadId) => server.complete(id, 'completed', threadId)],
      ['failed', (id, threadId) => server.complete(id, 'failed', threadId)],
      ['interrupted', (id, threadId) => server.complete(id, 'interrupted', threadId)],
      ['command', (id, threadId) => server.send(approval(id, threadId))],
      ['file', (id, threadId) => server.send(fileApproval(id, threadId))],
      ['question', (id, threadId) => server.send(question(id, threadId))],
    ] satisfies [string, (id: string, threadId: string) => void][]) {
      await setHidden(page, true)
      deliver(`other-${event}`, otherThread.id)
      await server.waitForEvents()
      await expectFavicon(page, normal)
      deliver(`live-${event}`, thread.id)
      await expectFavicon(page, lit)
      await setHidden(page, false)
      await expectFavicon(page, normal)
    }
    await setHidden(page, true)
    server.complete('foreground')
    server.send(question('foreground-question'))
    server.complete('live-completed')
    server.send(approval('live-command'))
    server.send(fileApproval('live-file', thread.id))
    server.send(question('live-question'))
    server.send({ method: 'thread/name/updated', params: { threadId: thread.id, threadName: 'Processed duplicates' } })
    await expect(page.locator('#title')).toHaveText('Processed duplicates')
    await expectFavicon(page, normal)
    expect(await page.evaluate(() => window.notificationMock.messages)).toEqual([])
  })
}

for (const replay of ['approvals', 'question'] as const) {
  test(`keeps the hidden favicon clear for history and restored ${replay}`, { tag: ['@notifications', '@approvals-subagents', '@history'] }, async ({ page }) => {
    await page.emulateMedia({ colorScheme: 'light' })
    await mockNotifications(page, { hidden: true })
    const server = await fixture(page, replay === 'question' ? replay : true)
    await page.goto(`/#/thread/${thread.id}`)
    await expect(page.locator('#timeline')).toContainText('conversation-secret')
    await expectFavicon(page, 'light')
    if (replay === 'question') {
      server.send(question('restored-question'))
      await expect(page.locator('#user-input-summary')).toHaveText('1 pending question request')
    } else {
      server.send(approval('restored-command'))
      server.send(fileApproval('restored-file', thread.id))
      await expect(page.getByRole('region', { name: 'Pending approvals' }).getByRole('article')).toHaveCount(2)
    }
    await expectFavicon(page, 'light')
    server.complete('live-result')
    await expectFavicon(page, 'light-notification')
  })
}

test('preserves the lit favicon through theme changes and reconnect and clears it on destination change and reload', { tag: ['@notifications', '@connection', '@persistence', '@history', '@approvals-subagents'] }, async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'light' })
  await mockNotifications(page, { hidden: true })
  const server = await fixture(page)
  await page.goto(`/#/thread/${thread.id}`)
  await expect(page.locator('#timeline')).toContainText('conversation-secret')
  server.complete('before-theme')
  await expectFavicon(page, 'light-notification')
  await page.emulateMedia({ colorScheme: 'dark' })
  await expectFavicon(page, 'dark-notification')
  server.send(question('coalesced'))
  await expect(page.locator('#user-input-summary')).toHaveText('1 pending question request')
  await expect(page.locator('link[rel="apple-touch-icon"]')).toHaveAttribute('href', iconPath('apple-touch-icon', 'png'))
  await expectFavicon(page, 'dark-notification')

  await server.sessions[0].socket.close({ code: 1011 })
  await expect(page.locator('#status .connection-state-label')).toHaveText('Disconnected')
  await expectFavicon(page, 'dark-notification')
  await (await openSidebarOptions(page)).locator('#reconnect').click()
  await expect(page.locator('#status .connection-state-label')).toHaveText('Connected')
  expect(server.sessions).toHaveLength(2)
  await expectFavicon(page, 'dark-notification')

  await settings(page)
  await page.getByLabel('WebSocket URL').fill(remote)
  await page.getByRole('button', { name: 'Save and Connect' }).click()
  await expect(page.locator('#status .connection-state-label')).toHaveText('Connected')
  await expectFavicon(page, 'dark')
  await page.locator(`#threads [data-thread-id="${thread.id}"]`).click()
  await expect(page.locator('#timeline')).toContainText('conversation-secret')
  server.complete('new-connection')
  await expectFavicon(page, 'dark-notification')
  await page.reload()
  await expect(page.locator('#status .connection-state-label')).toHaveText('Connected')
  await expectFavicon(page, 'dark')
})

test('lights only the hidden tab with the matching selection when both receive the same event', { tag: ['@notifications', '@threads', '@approvals-subagents'] }, async ({ page, context }) => {
  const second = await context.newPage()
  const tabs = [{ page, selected: thread }, { page: second, selected: otherThread }]
  const servers = await Promise.all(tabs.map(async ({ page, selected }) => {
    await page.emulateMedia({ colorScheme: 'light' })
    await mockNotifications(page, { hidden: true })
    const server = await fixture(page)
    await page.goto(`/#/thread/${selected.id}`)
    await expect(page.locator('#title')).toHaveText(selected.name)
    await expect(page.locator('#timeline')).toContainText('conversation-secret')
    return server
  }))
  for (const server of servers) server.complete('first-thread-completion')
  await servers[1].waitForEvents()
  await expectFavicon(page, 'light-notification')
  await expectFavicon(second, 'light')

  await setHidden(page, false)
  await expectFavicon(page, 'light')
  await setHidden(page, true)
  for (const server of servers) server.send(question('second-thread-question', otherThread.id))
  await servers[0].waitForEvents()
  await expectFavicon(second, 'light-notification')
  await expectFavicon(page, 'light')
})

declare global {
  interface Window { notificationMock: NotificationMock }
}

const startup = [
  'initialize', 'initialized', 'project/list', 'thread/list', 'thread/loaded/list',
  'modelProvider/list', 'collaborationMode/list', 'threadSection/list',
]

async function openDiagnostics(page: Page) {
  await settings(page)
  const details = page.locator('#connection-diagnostics')
  if (await details.getAttribute('open') === null) await details.locator('summary').click()
  return details
}

test('opens and copies diagnostics without RPCs, and shares one explicit runtime check', { tag: ['@connection', '@workspace', '@protocol'] }, async ({ page }) => {
  const server = await fixture(page)
  await page.addInitScript(() => {
    Object.assign(window, { clipboardWrites: [] })
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
      writeText: async (text: string) => { window.clipboardWrites.push(text) },
    } })
  })
  await page.goto('/')
  await expect.poll(() => server.sessions[0]?.methods).toEqual(startup)
  await settings(page)
  await page.getByLabel('WebSocket URL').fill(remote)
  await page.getByRole('button', { name: 'Save and Connect' }).click()
  await expect.poll(() => server.sessions[1]?.methods).toEqual(startup)

  const diagnostics = await openDiagnostics(page)
  await expect(diagnostics.locator('#diagnostic-scheme')).toHaveText('wss')
  await expect(diagnostics.locator('#diagnostic-python')).toHaveText('Not checked')
  const history = server.sessions[1]!.methods
  expect(history).toEqual(startup)
  const copy = diagnostics.getByRole('button', { name: 'Copy diagnostics' })
  await copy.click()
  await expect(diagnostics.getByText('Diagnostics copied.')).toBeVisible()
  const [withoutEnvironment] = await page.evaluate(() => window.clipboardWrites)
  expect(withoutEnvironment.split('\n')).toEqual([
    'Connection status: Connected', 'WebSocket scheme: wss', 'Communication method: codex-json',
    expect.stringMatching(/^Latest RPC response time: \d+ ms$/), 'App Server version: 0.172.0',
  ])
  expect(history).toEqual(startup)

  const check = diagnostics.getByRole('button', { name: 'Check runtime environment' })
  await check.click()
  await expect(diagnostics.locator('#diagnostic-python')).toHaveText('3.12.4')
  await expect(diagnostics.locator('#diagnostic-sqlite')).toHaveText('3.40.1')
  await expect(diagnostics.locator('#diagnostic-zstd')).toHaveText('Available')
  await expect(check).toBeHidden()
  const withProbe = [...startup, 'command/exec', 'command/exec/write', 'command/exec/write']
  expect(history).toEqual(withProbe)

  await closeSettings(page)
  await openDiagnostics(page)
  await copy.click()
  await expect(diagnostics.getByText('Diagnostics copied.')).toBeVisible()
  const verified = await page.evaluate(() => window.clipboardWrites[1])
  expect(verified).toContain('Python version: 3.12.4\nSQLite version used by Python: 3.40.1\nServer zstd CLI for history: Available')
  expect(verified).not.toContain('secret')
  expect(history).toEqual(withProbe)

  for (const reject of [true, false]) {
    await page.evaluate(reject => {
      Object.defineProperty(navigator, 'clipboard', { configurable: true,
        value: reject ? { writeText: async () => { throw new Error('clipboard-error-secret') } } : undefined,
      })
    }, reject)
    await copy.click()
    const text = diagnostics.getByRole('textbox', { name: 'Diagnostic text for manual copying' })
    await expect(text).toHaveValue(verified)
    await expect(text).toBeFocused()
    expect(await text.evaluate((node: HTMLTextAreaElement) => [node.selectionStart, node.selectionEnd]))
      .toEqual([0, verified.length])
    expect(history).toEqual(withProbe)
  }
  await closeSettings(page)
  await page.locator('#threads [data-thread-id]').getByText('Fixture thread', { exact: true }).click()
  await page.getByLabel('Attachments', { exact: true }).click()
  await page.getByRole('button', { name: 'Workspace files', exact: true }).click()
  await expect(page.getByRole('dialog', { name: 'Workspace files' })).toContainText('Python 3.12.4 on linux')
  expect(history.filter(method => method === 'command/exec')).toHaveLength(1)
})

test('clears diagnostics on a destination switch during a runtime check and starts a fresh handshake', { tag: ['@connection', '@workspace', '@protocol'] }, async ({ page }) => {
  const server = await fixture(page)
  await page.goto('/')
  await expect.poll(() => server.sessions[0]?.methods).toEqual(startup)
  const diagnostics = await openDiagnostics(page)
  server.holdRuntime()
  const check = diagnostics.getByRole('button', { name: 'Check runtime environment' })
  await check.click()
  await expect(diagnostics.getByText('Checking runtime environment…')).toBeVisible()
  await expect.poll(() => server.sessions[0]?.methods.slice(-2)).toEqual(['command/exec/write', 'command/exec/write'])
  server.holdInitialize()
  await page.getByLabel('WebSocket URL').fill(remote)
  await page.getByRole('button', { name: 'Save and Connect' }).click()
  await expect.poll(() => server.sessions[1]?.methods).toEqual(['initialize'])
  await openDiagnostics(page)
  await expect(diagnostics.locator('#diagnostic-status')).toHaveText('Connecting')
  await expect(diagnostics.locator('#diagnostic-response-time')).toHaveText('Unavailable')
  await expect(diagnostics.locator('#diagnostic-app-server')).toHaveText('Unavailable')
  await expect(diagnostics.locator('#diagnostic-python')).toHaveText('Unavailable')
  await expect(check).toBeDisabled()
  server.releaseRuntime()
  server.releaseInitialize()
  await expect.poll(() => server.sessions[1]?.methods).toEqual(startup)
  await expect(diagnostics.locator('#diagnostic-app-server')).toHaveText('0.172.0')
  await expect(diagnostics.locator('#diagnostic-python')).toHaveText('Not checked')
  await expect(check).toBeEnabled()
})

declare global {
  interface Window { clipboardWrites: string[] }
}

test('uses standby as a notification condition and retains the badge on tab return', { tag: ['@notifications', '@connection', '@history', '@approvals-subagents'] }, async ({ page }) => {
  await mockNotifications(page, { permission: 'granted' })
  const server = await fixture(page)
  await page.goto(`/#/thread/${thread.id}`)
  await expect(page.getByRole('heading', { name: thread.name })).toBeVisible()
  await settings(page)
  await notifications(page).click()
  await closeSettings(page)
  const standby = page.locator('#enter-standby')
  await openSidebarOptions(page)
  await standby.click()
  server.complete('standby-other', 'failed', otherThread.id)
  await server.waitForEvents()
  await expectFavicon(page, 'light')
  expect((await page.evaluate(mock)).messages).toEqual([])
  server.complete('standby-selected')
  await setHidden(page, true)
  server.send(question('standby-question'))
  await expect.poll(async () => (await page.evaluate(mock)).messages).toEqual([
    'Codex WebUI A turn completed.', 'Codex WebUI A question needs your answer.',
  ])
  await setHidden(page, false)
  await expectFavicon(page, 'light-notification')
  await page.getByRole('button', { name: 'Resume' }).click()
  await expectFavicon(page, 'light')
  await closeQuestion(page)

  await settings(page)
  await notifications(page).click()
  await closeSettings(page)
  await openSidebarOptions(page)
  await standby.click()
  server.complete('standby-disabled')
  await expectFavicon(page, 'light-notification')
  expect((await page.evaluate(mock)).messages).toHaveLength(2)
})

test('lights the Standby favicon only for live events from the selected thread', { tag: ['@notifications', '@threads', '@approvals-subagents'] }, async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'light' })
  await mockNotifications(page)
  const server = await fixture(page)
  await page.goto(`/#/thread/${thread.id}`)
  await expect(page.locator('#timeline')).toContainText('conversation-secret')

  const events = [
    { kind: 'completion', send: (id: string, target: string) => server.complete(id, 'completed', target) },
    { kind: 'approval', send: (id: string, target: string) => server.send(approval(id, target)), close: closeApproval },
    { kind: 'question', send: (id: string, target: string) => server.send(question(id, target)), close: closeQuestion },
  ]
  for (const { kind, send, close } of events) {
    await test.step(kind, async () => {
      await (await openSidebarOptions(page)).locator('#enter-standby').click()
      const resume = page.getByRole('button', { name: 'Resume', exact: true })
      await expect(resume).toBeVisible()
      send(`other-${kind}`, otherThread.id)
      await server.waitForEvents()
      await expectFavicon(page, 'light')
      send(`selected-${kind}`, thread.id)
      await expectFavicon(page, 'light-notification')
      await resume.click()
      await expectFavicon(page, 'light')
      await close?.(page)
    })
  }
})
