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
        case 'modelProvider/list': return reply({ defaultProviderId: 'fixture', canChangeDefault: false,
          data: ['fixture', 'secondary'].map(id => ({ id, name: id, canEdit: false, settings: { type: 'customGateway' } })) })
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
  await expect(reopened).toContainText('Could not confirm previous termination.')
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

const skillList = 'skills/list'
const installed = 'plugin/installed'
const pluginRead = 'plugin/read'
const appsList = 'app/list'
const sampleSkill = { name: 'sample skill', description: '<i>skill description</i>', path: '/fixture/alpha/SKILL.md',
  scope: 'repo', enabled: false, pluginId: 'sample@market' }
const samplePlugin = { id: 'sample@market', name: 'sample', enabled: true, installed: true,
  interface: { displayName: 'Sample plugin', shortDescription: 'Plugin summary', logoUrl: 'https://invalid.test/plugin.png' } }
const sampleApp = (id: string, isEnabled: boolean, isAccessible: boolean) => ({
  id, name: id, description: '<img src=x> App description', pluginDisplayNames: ['Sample plugin'], isEnabled, isAccessible,
  logoUrl: 'https://invalid.test/app.png', installUrl: 'https://invalid.test/install',
})

test('Skills, Plugins and Apps load independently and scope notifications and stale pages', async ({ page }) => {
  let lateSkill: Reply | undefined
  let lateApp: Reply | undefined
  let skillsReads = 0
  const server = await fixture(page, (frame, reply, fail) => {
    if (frame.method === skillList) {
      if (++skillsReads === 2) {
        lateSkill = reply
        return
      }
      return reply({ data: [{ cwd: '/fixture/alpha', skills: [sampleSkill], errors: [{ message: 'private' }] }] })
    }
    if (frame.method === installed) return reply({ marketplaces: [
      { name: 'local', path: '/fixture/market.json', plugins: [samplePlugin] },
      { name: 'remote', path: null, plugins: [{ ...samplePlugin, id: 'sample@remote', enabled: false }] },
    ], marketplaceLoadErrors: [] })
    if (frame.method === pluginRead) {
      const local = !!frame.params?.marketplacePath
      return reply({ plugin: { marketplaceName: local ? 'local' : 'remote', marketplacePath: frame.params?.marketplacePath ?? null,
        summary: samplePlugin, description: local ? 'Local detail' : 'Remote detail',
        apps: [], skills: [], mcpServers: [] } })
    }
    if (frame.method === appsList) {
      if (frame.params?.cursor === 'page-two') return reply({ data: [sampleApp('Next app', true, true)], nextCursor: 'page-three' })
      if (frame.params?.cursor) {
        lateApp = reply
        return
      }
      if (frame.params?.threadId === 'beta') return reply({ data: [sampleApp('Beta app', true, true)], nextCursor: null })
      return reply({ data: [sampleApp('Alpha app', false, true), sampleApp('Other app', true, false)], nextCursor: 'page-two' })
    }
    fail(-32601)
  })
  await page.goto('/#/thread/alpha')
  await expect(page.locator('#title')).toHaveText('alpha')
  const dialog = await openActions(page)
  await dialog.getByText('Tools', { exact: true }).click()
  expect(server.frames()).toEqual([])
  await dialog.getByText('Skills', { exact: true }).click()
  await expect(dialog.getByText('Some skill locations could not be read.')).toBeVisible()
  await dialog.getByText('sample skill', { exact: true }).click()
  await expect(dialog.getByText('<i>skill description</i>', { exact: true })).toBeVisible()
  await expect(dialog).toContainText('Disabled · Scope · repo · Path · /fixture/alpha/SKILL.md · Plugin · sample@market')
  expect(server.frames().map(frame => frame.method)).toEqual([skillList])
  expect(server.frames()[0].params).toEqual({ cwds: ['/fixture/alpha'] })
  server.emit('skills/changed', {})
  await expect.poll(() => !!lateSkill).toBe(true)
  server.emit('skills/changed', {})
  await expect.poll(() => skillsReads).toBe(3)
  lateSkill?.({ data: [{ cwd: '/fixture/alpha', skills: [{ ...sampleSkill, name: 'Stale skill' }], errors: [] }] })
  await expect(dialog.getByText('sample skill', { exact: true })).toBeVisible()
  await expect(dialog).not.toContainText('Stale skill')

  await dialog.getByText('Plugins', { exact: true }).click()
  await expect(dialog.getByText('Sample plugin · /fixture/market.json', { exact: true })).toBeVisible()
  expect(server.frames().filter(frame => frame.method === pluginRead)).toEqual([])
  expect(server.frames().find(frame => frame.method === installed)?.params).toEqual({ cwds: ['/fixture/alpha'] })
  await dialog.getByText('Sample plugin · /fixture/market.json', { exact: true }).click()
  await expect(dialog.getByText('Local detail', { exact: true })).toBeVisible()
  await dialog.getByText('Sample plugin · remote', { exact: true }).click()
  await expect(dialog.getByText('Remote detail', { exact: true })).toBeVisible()
  expect(server.frames().filter(frame => frame.method === pluginRead).map(frame => frame.params)).toEqual([
    { pluginName: 'sample', marketplacePath: '/fixture/market.json' },
    { pluginName: 'sample', remoteMarketplaceName: 'remote' },
  ])

  await dialog.locator('summary').getByText('Apps', { exact: true }).click()
  await dialog.getByText('Alpha app · Disabled · Accessible', { exact: true }).click()
  await expect(dialog.locator('details:has(> summary:text-is("Alpha app · Disabled · Accessible"))').getByText('<img src=x> App description', { exact: true })).toBeVisible()
  await expect(dialog.locator('details:has(> summary:text-is("Alpha app · Disabled · Accessible"))').getByText('Plugins · Sample plugin', { exact: true })).toBeVisible()
  await expect(dialog.getByText('Other app · Enabled · Inaccessible', { exact: true })).toBeVisible()
  const moreApps = dialog.getByRole('button', { name: 'More apps' })
  await moreApps.click()
  await expect(dialog.getByText('Next app · Enabled · Accessible')).toBeVisible()
  await expect(dialog.getByText('Alpha app · Disabled · Accessible')).toBeVisible()
  await moreApps.click()
  await expect.poll(() => !!lateApp).toBe(true)
  await dialog.getByRole('button', { name: 'Close', exact: true }).click()
  await page.getByRole('button', { name: /^beta \/fixture\/beta/ }).click()
  await expect(page.locator('#title')).toHaveText('beta')
  const previousRequests = server.frames().length
  lateApp?.({ data: [sampleApp('Stale app', true, true)], nextCursor: null })
  server.emit('app/list/updated', { data: [sampleApp('Other thread update', true, true)] })
  server.emit('skills/changed', {})
  await openActions(page)
  await dialog.getByText('Tools', { exact: true }).click()
  expect(server.frames()).toHaveLength(previousRequests)
  await dialog.locator('summary').getByText('Apps', { exact: true }).click()
  await expect(dialog.getByText('Beta app · Enabled · Accessible')).toBeVisible()
  await expect(dialog).not.toContainText('Stale app')
  await expect(dialog).not.toContainText('Other thread update')
  expect(server.frames().filter(frame => frame.method === appsList).map(frame => frame.params)).toEqual([
    { threadId: 'alpha', cursor: null, limit: 25 },
    { threadId: 'alpha', cursor: 'page-two', limit: 25 },
    { threadId: 'alpha', cursor: 'page-three', limit: 25 },
    { threadId: 'beta', cursor: null, limit: 25 },
  ])
})

test('Connection Settings fetches one connection-wide provider capability set on demand', async ({ page }) => {
  const method = 'modelProvider/capabilities/read'
  let reads = 0
  const server = await fixture(page, (frame, reply, fail) => {
    if (frame.method !== method) return fail(-32601)
    if (++reads === 1) return reply({ imageGeneration: true, webSearch: false, private: 'fixture-private' })
    fail(-32601)
  })
  await page.goto('/')
  await expect(page.getByRole('button', { name: /^alpha \/fixture\/alpha/ })).toBeVisible()
  expect(server.frames()).toEqual([])
  await page.getByRole('button', { name: /^alpha \/fixture\/alpha/ }).click()
  await expect(page.locator('#title')).toHaveText('alpha')
  await page.locator('#older').click()
  await expect(page.getByText('Saved response', { exact: true })).toBeVisible()
  expect(server.frames()).toEqual([])
  const settingsButton = page.getByRole('button', { name: 'Connection Settings' }).first()
  const settings = page.locator('#connection-dialog')
  await settingsButton.click()
  expect(server.frames()).toEqual([])
  const capabilities = settings.getByText('Provider capabilities', { exact: true })
  await capabilities.click()
  await expect(settings.getByText('Image generation · Supported')).toBeVisible()
  await expect(settings.getByText('Web search · Unavailable')).toBeVisible()
  await expect(settings.locator('#server-provider-list > li')).toHaveCount(2)
  await expect(settings.locator('#server-provider-list')).not.toContainText('Image generation')
  await expect(settings).not.toContainText('fixture-private')
  await capabilities.click()
  await capabilities.click()
  expect(server.frames().map(frame => frame.params)).toEqual([{}])
  await page.locator('#cancel-connection').click()
  await page.locator('#reconnect').click()
  await expect(page.locator('[data-connection-status]').filter({ hasText: /^Connected$/ }).first()).toHaveCount(1)
  await settingsButton.click()
  expect(server.frames()).toHaveLength(1)
  await capabilities.click()
  await expect(settings.getByText('This App Server does not support this read.')).toBeVisible()
  expect(server.frames().map(frame => frame.params)).toEqual([{}, {}])
})
