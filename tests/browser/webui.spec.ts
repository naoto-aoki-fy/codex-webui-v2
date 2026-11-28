import { expect, test, type Page, type WebSocketRoute } from '@playwright/test'

type Frame = { id?: number | string; method?: string; params?: Record<string, unknown>; result?: unknown }

const agent = (text: string) => ({ id: 'response', type: 'agentMessage', text })
const turn = (id: string, status: string, items: object[] = []) => ({ id, status, items, error: null })
const alpha = { id: 'alpha', name: 'Alpha', cwd: '/workspace/alpha', createdAt: 2, status: { type: 'idle' } }
const beta = { ...alpha, id: 'beta', name: 'Beta', cwd: '/workspace/beta', createdAt: 1 }
const created = { ...alpha, id: 'new', name: null, cwd: '/workspace/new', createdAt: 3 }
const pageOf = (data: object[], nextCursor: string | null = null) => ({ data, nextCursor })

async function installFixture(page: Page) {
  const sockets: WebSocketRoute[] = []
  const frames: Frame[] = []
  const pendingResumes = new Map<string, () => void>()
  const responses = new Map<string, unknown>()
  let deferAlpha = false
  let disconnectSubmit = false

  function send(socket: WebSocketRoute, data: object) { socket.send(JSON.stringify(data)) }
  function notify(method: string, params: object) { send(sockets.at(-1)!, { method, params }) }

  await page.routeWebSocket('**/codex/ws', socket => {
    sockets.push(socket)
    socket.onMessage(raw => {
      const frame = JSON.parse(String(raw)) as Frame
      frames.push(frame)
      const reply = (result: unknown) => send(socket, { id: frame.id, result })
      const threadId = String(frame.params?.threadId)
      switch (frame.method) {
        case 'initialize': reply({ userAgent: 'fixture/0.171.0' }); break
        case 'thread/list':
          reply(frame.params?.cursor === 'more'
            ? pageOf([beta]) : pageOf([alpha], 'more'))
          break
        case 'fs/getMetadata': reply({ isDirectory: frame.params?.path === created.cwd }); break
        case 'thread/start': reply({ thread: created }); break
        case 'thread/resume': {
          const respond = () => reply({
            thread: threadId === 'alpha' ? alpha : threadId === 'beta' ? beta : created,
            initialTurnsPage: threadId === 'alpha'
              ? pageOf([turn('recent', 'completed', [agent('Recent history')])], 'older')
              : threadId === 'new' ? pageOf([turn('live', 'interrupted', [agent('Streamed <b>text</b>')])])
                : pageOf([]),
          })
          if (threadId === 'alpha' && deferAlpha) pendingResumes.set(threadId, respond)
          else respond()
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
    frames, sockets, responses, notify,
    deferAlpha() { deferAlpha = true },
    releaseAlpha() { pendingResumes.get('alpha')?.() },
    disconnectSubmit() { disconnectSubmit = true },
    request(id: string, method: string, params: object) {
      send(sockets.at(-1)!, { id, method, params })
    },
  }
}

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
  await draft.fill('Recover this draft')
  await page.getByRole('button', { name: 'Send' }).click()
  await expect(page.locator('#status')).toHaveText('Disconnected')
  await expect(draft).toHaveValue('Recover this draft')
  await page.getByRole('button', { name: 'Reconnect' }).click()
  await expect(page.locator('#status')).toHaveText('Connected')
  await expect(page.getByText('Recent history')).toBeVisible()
  await expect(draft).toHaveValue('Recover this draft')
  expect(fixture.frames.filter(frame => frame.method === 'turn/start')).toHaveLength(1)
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390)
})
