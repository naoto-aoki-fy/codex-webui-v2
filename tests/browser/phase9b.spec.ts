import { expect, test, type Page } from '@playwright/test'

type Frame = { method: string; id: number; params?: Record<string, unknown> }
type Reply = (result: unknown) => void
const list = 'thread/backgroundTerminals/list'
const stop = 'thread/backgroundTerminals/terminate'
const phase9b = /^(thread\/backgroundTerminals\/|mcpServerStatus\/list$|config\/mcpServer\/reload$|skills\/list$|plugin\/(installed|read)$|app\/list$|modelProvider\/capabilities\/read$)/

async function fixture(page: Page, phase: (frame: Frame, reply: Reply, fail: (code: number) => void) => void) {
  const frames: Frame[] = []
  const records = ['alpha', 'beta'].map(id => ({
    id, name: id, cwd: `/fixture/${id}`, status: { type: 'idle' }, modelProvider: 'fixture', canAcceptDirectInput: true,
  }))
  let disconnect = async () => {}
  let emit = (_method: string, _params: object) => {}
  await page.routeWebSocket('**/codex/ws', socket => {
    disconnect = () => socket.close()
    emit = (method, params) => socket.send(JSON.stringify({ method, params }))
    socket.onMessage(raw => {
      const frame = JSON.parse(String(raw)) as Frame
      frames.push(frame)
      const reply: Reply = result => socket.send(JSON.stringify({ id: frame.id, result }))
      const fail = (code: number) => socket.send(JSON.stringify({ id: frame.id, error: { code, message: 'fixture' } }))
      const thread = records.find(row => row.id === frame.params?.threadId)
      switch (frame.method) {
        case 'initialize': return reply({ userAgent: 'fixture/0.171.0' })
        case 'initialized': return
        case 'modelProvider/list': return reply({ data: [], defaultProviderId: 'fixture', canChangeDefault: false })
        case 'project/list':
        case 'thread/loaded/list':
        case 'threadSection/list':
        case 'collaborationMode/list':
        case 'model/list': return reply({ data: [], nextCursor: null })
        case 'thread/list': return reply({ data: records, nextCursor: null })
        case 'thread/read': return reply({ thread })
        case 'thread/resume': return reply({ thread, initialTurnsPage: { data: [], nextCursor: 'older' } })
        case 'thread/turns/list': return reply({ nextCursor: null, data: [
          { id: 'past', status: 'completed', itemsView: 'full',
            items: [{ id: 'past-message', type: 'agentMessage', text: 'Saved response' }] },
        ] })
        default: return phase(frame, reply, fail)
      }
    })
  })
  return { frames: () => frames.filter(frame => phase9b.test(frame.method)), disconnect: () => disconnect(),
    emit: (method: string, params: object) => emit(method, params) }
}

async function openActions(page: Page) {
  await page.getByRole('button', { name: 'Conversation actions' }).click()
  return page.locator('#thread-actions-dialog')
}

const terminal = (processId: string) => ({ processId, command: '<b>sleep 10</b>', cwd: '/fixture/alpha',
  itemId: 'private-item', osPid: 90, cpuPercent: 0, rssKb: 4096 })

test('background processes are lazy, paginated and confirmed once, with no replay after disconnect', async ({ page }) => {
  let round = 0
  const server = await fixture(page, (frame, reply, fail) => {
    if (frame.method === list) {
      if (frame.params?.cursor) return reply({ data: [terminal('2')], nextCursor: null })
      round++
      return reply({ data: round === 1 ? [terminal('1')] : round === 2 ? [terminal('2')] : [],
        nextCursor: round === 1 ? 'next' : null })
    }
    if (frame.method === stop) {
      if (frame.params?.processId === '1') reply({ terminated: false })
      else void server.disconnect()
      return
    }
    fail(-32601)
  })
  await page.goto('/#/thread/alpha')
  await expect(page.locator('#title')).toHaveText('alpha')
  await page.locator('#older').click()
  await expect(page.getByText('Saved response', { exact: true })).toBeVisible()
  const dialog = await openActions(page)
  expect(server.frames()).toEqual([])
  await dialog.getByText('Background Processes', { exact: true }).click()
  await expect(dialog.getByText('<b>sleep 10</b>', { exact: true })).toBeVisible()
  await expect(dialog).toContainText('OS PID · 90 · CPU · 0% · Resident memory · 4,096 KB')
  await dialog.getByRole('button', { name: 'More background processes' }).click()
  await expect(dialog.getByRole('button', { name: 'Stop process 2…' })).toBeEnabled()
  page.once('dialog', message => message.dismiss())
  await dialog.getByRole('button', { name: 'Stop process 1…' }).click()
  expect(server.frames().filter(frame => frame.method === stop)).toEqual([])
  page.once('dialog', async message => {
    expect(message.message()).toContain('Stop background process 1?')
    await message.accept()
  })
  await dialog.getByRole('button', { name: 'Stop process 1…' }).click()
  await expect(dialog).toContainText('Could not confirm termination.')
  await expect(dialog.getByRole('button', { name: 'Stop process 1…' })).toHaveCount(0)
  page.once('dialog', message => message.accept())
  await dialog.getByRole('button', { name: 'Stop process 2…' }).click()
  await dialog.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(page.locator('#error')).toContainText('Could not confirm termination')
  await page.locator('#reconnect').click()
  await expect(page.locator('#title')).toHaveText('alpha')
  const reopened = await openActions(page)
  await reopened.getByText('Background Processes', { exact: true }).click()
  await expect(reopened).toContainText('No background processes reported.')
  expect(server.frames().map(({ method, params }) => [method, params])).toEqual([
    [list, { threadId: 'alpha', cursor: null, limit: 25 }],
    [list, { threadId: 'alpha', cursor: 'next', limit: 25 }],
    [stop, { threadId: 'alpha', processId: '1' }],
    [list, { threadId: 'alpha', cursor: null, limit: 25 }],
    [stop, { threadId: 'alpha', processId: '2' }],
    [list, { threadId: 'alpha', cursor: null, limit: 25 }],
  ])
})

const mcpList = 'mcpServerStatus/list'
const reloadMcp = 'config/mcpServer/reload'
const registration = (environmentId: string | null, fields = {}) => ({
  name: 'same', environmentId, runtimeStatus: null, authStatus: 'notLoggedIn',
  tools: {}, toolsError: null, resources: [], resourceTemplates: [], ...fields,
})

test('MCP browses exact registrations and retires inventory on notifications and reload', async ({ page }) => {
  let late: Reply | undefined
  let reloads = 0
  const server = await fixture(page, (frame, reply, fail) => {
    if (frame.method === reloadMcp) {
      if (++reloads === 1) return fail(-32603)
      void server.disconnect()
      return
    }
    if (frame.method !== mcpList) return fail(-32601)
    if (frame.params?.detail === 'full') {
      if (frame.params.environmentId === 'local') {
        late = reply
        return
      }
      return reply({ data: [registration('remote', {
        toolsError: 'private error', resources: [{ name: 'resource', description: '<b>resource</b>', _meta: 'private' }],
        resourceTemplates: [{ name: 'template', description: 'Template description' }],
      })], nextCursor: null })
    }
    reply({ data: [registration(frame.params?.cursor ? 'remote' : 'local')], nextCursor: frame.params?.cursor ? null : 'next' })
  })
  await page.goto('/#/thread/alpha')
  await expect(page.locator('#title')).toHaveText('alpha')
  const dialog = await openActions(page)
  await dialog.getByText('Tools', { exact: true }).click()
  expect(server.frames()).toEqual([])
  await dialog.getByText('MCP', { exact: true }).click()
  await expect(dialog.getByText('Connection · Unknown')).toBeVisible()
  await expect(dialog.getByText('Authentication · Not logged in')).toBeVisible()
  await dialog.getByRole('button', { name: 'More MCP servers' }).click()
  await dialog.getByText('same · local', { exact: true }).click()
  await expect.poll(() => !!late).toBe(true)
  server.emit('mcpServer/startupStatus/updated', { threadId: 'alpha', name: 'same', environmentId: 'local', status: 'ready' })
  await expect(dialog.getByText('Connection · Connected')).toBeVisible()
  late?.({ data: [registration('local', { tools: { stale: { name: 'Stale tool' } } })], nextCursor: null })
  await dialog.getByText('same · remote', { exact: true }).click()
  await expect(dialog.getByText('Tool discovery failed.')).toBeVisible()
  await expect(dialog.getByText('resource · <b>resource</b>', { exact: true })).toBeVisible()
  await expect(dialog.getByText('template · Template description')).toBeVisible()
  await expect(dialog).not.toContainText('Stale tool')
  await expect(dialog).not.toContainText('private error')
  expect(server.frames().map(frame => frame.params)).toEqual([
    { threadId: 'alpha', cursor: null, limit: 25, detail: 'toolsAndAuthOnly' },
    { threadId: 'alpha', cursor: 'next', limit: 25, detail: 'toolsAndAuthOnly' },
    { threadId: 'alpha', serverName: 'same', environmentId: 'local', detail: 'full' },
    { threadId: 'alpha', serverName: 'same', environmentId: 'remote', detail: 'full' },
  ])

  await dialog.getByRole('button', { name: 'Close', exact: true }).click()
  server.emit('mcpServer/startupStatus/updated', { threadId: null, name: 'same', environmentId: 'local', status: 'starting' })
  const settingsButton = page.getByRole('button', { name: 'Connection Settings' }).first()
  const settings = page.locator('#connection-dialog')
  const reload = settings.getByRole('button', { name: 'Reload MCP servers…' })
  await settingsButton.click()
  expect(server.frames()).toHaveLength(4)
  page.once('dialog', message => message.accept())
  await reload.click()
  await expect(settings).toContainText('Could not confirm MCP reload.')
  await expect(reload).toBeDisabled()
  expect(server.frames().filter(frame => frame.method === reloadMcp).map(frame => frame.params)).toEqual([undefined])
  await page.locator('#cancel-connection').click()
  await openActions(page)
  await dialog.getByText('Tools', { exact: true }).click()
  await dialog.getByText('MCP', { exact: true }).click()
  await expect(dialog.getByText('same · local', { exact: true })).toBeVisible()
  await dialog.getByRole('button', { name: 'Close', exact: true }).click()
  await settingsButton.click()
  await expect(reload).toBeEnabled()
  page.once('dialog', message => message.accept())
  await reload.click()
  await expect(settings).toContainText('Could not confirm MCP reload.')
  await page.locator('#cancel-connection').click()
  await page.locator('#reconnect').click()
  await expect(page.locator('#title')).toHaveText('alpha')
  await settingsButton.click()
  await expect(reload).toBeDisabled()
  expect(server.frames().filter(frame => frame.method === reloadMcp)).toHaveLength(2)
})
