import { expect, test, type Page, type WebSocketRoute } from '@playwright/test'

const remote = 'wss://destination-secret.example/codex/ws?token=url-secret'
const thread = { id: 'thread-secret', name: 'Fixture thread', cwd: '/path-secret', createdAt: 1, status: { type: 'idle' } }
const waiting = { ...thread, status: { type: 'active', activeFlags: ['waitingOnApproval'] } }
const pageOf = (data: unknown[]) => ({ data, nextCursor: null })
const turn = (id: string, status = 'completed') => ({
  id, status, error: null, items: [{ id: 'item-secret', type: 'agentMessage', text: 'conversation-secret' }],
})
const approval = (id: string) => ({
  id, method: 'item/commandExecution/requestApproval',
  params: { threadId: thread.id, turnId: 'turn-secret', itemId: 'item-secret', command: 'command-secret' },
})
const question = (id: string) => ({
  id, method: 'item/tool/requestUserInput',
  params: {
    threadId: thread.id, turnId: 'turn-secret', itemId: 'item-secret', isBlocking: true,
    questions: [{ id: 'question-secret', header: 'header-secret', question: 'body-secret',
      options: null, isOther: false, isSecret: true }],
  },
})

async function fixture(page: Page, restore = false) {
  const sessions: { socket: WebSocketRoute; methods: string[] }[] = []
  const send = (socket: WebSocketRoute, value: object) => socket.send(JSON.stringify(value))
  const route = (socket: WebSocketRoute) => {
    const methods: string[] = []
    sessions.push({ socket, methods })
    socket.onMessage(raw => {
      const { id, method } = JSON.parse(String(raw))
      if (!method) return
      methods.push(method)
      const reply = (result: unknown) => send(socket, { id, result })
      switch (method) {
        case 'initialize': return reply({ userAgent: 'codex_cli_rs/0.171.0 (user-agent-secret)',
          codexHome: '/codex-home-secret', account: 'account-secret' })
        case 'thread/list': return reply(pageOf([thread]))
        case 'project/list': return reply(pageOf([]))
        case 'thread/loaded/list': return reply(pageOf(restore ? [thread.id] : []))
        case 'thread/read': return reply({ thread: restore ? waiting : thread })
        case 'thread/resume': return reply({
          thread: restore ? waiting : thread, initialTurnsPage: pageOf([turn('history-secret')]),
        })
      }
      if (id !== undefined) send(socket, { id, error: { code: -32601, message: 'error-body-secret' } })
    })
  }
  await page.routeWebSocket('**/codex/ws', route)
  await page.routeWebSocket(remote, route)
  return {
    sessions,
    send: (value: object) => send(sessions.at(-1)!.socket, value),
    complete(id: string, status?: string) {
      this.send({ method: 'turn/completed', params: { threadId: thread.id, turn: turn(id, status) } })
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

async function mockNotifications(page: Page) {
  await page.addInitScript(() => {
    const state: NotificationMock = { hidden: false, permission: 'default', prompts: 0, messages: [], fail: false }
    Object.assign(window, { notificationMock: state })
    Object.defineProperty(document, 'hidden', { get: () => state.hidden })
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
    Object.defineProperty(window, 'Notification', { value: BrowserNotification, configurable: true })
  })
}

const settings = (page: Page) => page.locator('#connection-settings').click()
const closeSettings = (page: Page) => page.getByRole('button', { name: 'Cancel', exact: true }).click()
const notifications = (page: Page) => page.locator('#toggle-browser-notifications')

test('requests permission on enable and delivers only new hidden-page events with fixed text', async ({ page }) => {
  await mockNotifications(page)
  const server = await fixture(page, true)
  await page.goto('/')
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

  await page.evaluate(() => { window.notificationMock.fail = true })
  server.send(question('delivery-failure'))
  await expect(page.getByRole('button', { name: '3 pending question requests' })).toBeVisible()
  expect((await page.evaluate(mock)).messages).toHaveLength(3)

  await page.evaluate(() => { window.notificationMock.fail = false })
  await settings(page)
  await page.getByRole('button', { name: 'Save and Connect' }).click()
  await expect.poll(() => server.sessions[1]?.methods.includes('thread/resume')).toBe(true)
  server.send(approval('restored-approval'))
  server.complete('after-reconnect', 'interrupted')
  await expect.poll(async () => (await page.evaluate(mock)).messages.slice(3)).toEqual([
    'Codex WebUI A turn was interrupted.',
  ])
})

test('ignores late permission results across destination switches and keeps settings per destination', async ({ page }) => {
  await mockNotifications(page)
  const server = await fixture(page)
  await page.goto('/')
  await settings(page)
  await notifications(page).click()
  await expect.poll(async () => (await page.evaluate(mock)).prompts).toBe(1)
  await page.getByLabel('WebSocket URL').fill(remote)
  await page.getByRole('button', { name: 'Save and Connect' }).click()
  await expect(page.locator('#status')).toHaveText('Connected')
  await page.evaluate(() => window.notificationMock.resolve?.('granted'))
  await settings(page)
  await expect(notifications(page)).toHaveText('Enable browser notifications')
  await notifications(page).click()
  await expect(notifications(page)).toHaveText('Disable browser notifications')
  await page.getByLabel('WebSocket URL').fill('')
  await page.getByRole('button', { name: 'Save and Connect' }).click()
  await expect(page.locator('#status')).toHaveText('Connected')
  await settings(page)
  await expect(notifications(page)).toHaveText('Enable browser notifications')
  expect(server.sessions).toHaveLength(3)

  await page.evaluate(() => { window.notificationMock.permission = 'default' })
  await notifications(page).click()
  await expect.poll(async () => (await page.evaluate(mock)).prompts).toBe(2)
  await page.evaluate(() => window.notificationMock.resolve?.('denied'))
  await expect(page.locator('#browser-notification-status')).toContainText('permission is blocked')
  await closeSettings(page)
  await page.evaluate(() => { window.notificationMock.hidden = true })
  server.send(question('after-denial'))
  await expect(page.getByRole('button', { name: '1 pending question request' })).toBeVisible()
  expect((await page.evaluate(mock)).messages).toEqual([])

  await settings(page)
  await page.getByLabel('WebSocket URL').fill(remote)
  await page.getByRole('button', { name: 'Save and Connect' }).click()
  await expect(page.locator('#status')).toHaveText('Connected')
  await settings(page)
  await expect(notifications(page)).toHaveText('Disable browser notifications')
  await notifications(page).click()
  await expect(notifications(page)).toHaveText('Enable browser notifications')
  expect(server.sessions).toHaveLength(4)
})

declare global {
  interface Window { notificationMock: NotificationMock }
}
