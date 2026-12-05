import { openSidebarOptions, expect, test, type Page } from '../fixtures/browser.ts'

type Frame = { method: string; id: number; params?: Record<string, unknown> }
type Reply = (result: unknown) => void
const list = 'thread/backgroundTerminals/list'
const stop = 'thread/backgroundTerminals/terminate'
const phase9b = /^(thread\/backgroundTerminals\/|mcpServerStatus\/list$|config\/mcpServer\/reload$|skills\/(list|config\/write)$|plugin\/(installed|read)$|app\/list$|modelProvider\/capabilities\/read$)/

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
  return { frames: () => frames.filter(frame => phase9b.test(frame.method)), allFrames: frames, disconnect: () => disconnect(),
    emit: (method: string, params: object) => emit(method, params) }
}

async function openActions(page: Page) {
  await page.getByRole('button', { name: 'Conversation actions' }).click()
  await page.getByRole('menuitem', { name: 'Properties', exact: true }).click()
  return page.locator('#thread-actions-dialog')
}

const terminal = (processId: string) => ({ processId, command: '<b>sleep 10</b>', cwd: '/fixture/alpha',
  itemId: 'private-item', osPid: 90, cpuPercent: 0, rssKb: 4096 })

test('background processes are lazy, paginated and confirmed once, with no replay after disconnect', { tag: ['@providers', '@connection', '@protocol'] }, async ({ page }) => {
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
  await (await openSidebarOptions(page)).locator('#reconnect').click()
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

test('MCP browses exact registrations and retires inventory on notifications and reload', { tag: ['@providers', '@persistence', '@protocol'] }, async ({ page }) => {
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
  const settingsButton = page.getByRole('button', { name: 'Connection Settings', exact: true }).first()
  const settings = page.locator('#connection-dialog')
  const reload = settings.getByRole('button', { name: 'Reload MCP servers…' })
  await openSidebarOptions(page)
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
  await openSidebarOptions(page)
  await settingsButton.click()
  await expect(reload).toBeEnabled()
  page.once('dialog', message => message.accept())
  await reload.click()
  await expect(settings).toContainText('Could not confirm MCP reload.')
  await page.locator('#cancel-connection').click()
  await (await openSidebarOptions(page)).locator('#reconnect').click()
  await expect(page.locator('#title')).toHaveText('alpha')
  await openSidebarOptions(page)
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

test('Skills, Plugins and Apps load independently and scope notifications and stale pages', { tag: ['@goals-skills', '@providers', '@protocol'] }, async ({ page }) => {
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
  await expect(dialog).toContainText('Scope · repo · Path · /fixture/alpha/SKILL.md · Plugin · sample@market')
  await expect(dialog.getByRole('button', { name: 'Enable sample skill at /fixture/alpha/SKILL.md' })).toBeEnabled()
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
  await page.locator('#threads [data-thread-id=beta]').click()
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

test('Connection Settings fetches one connection-wide provider capability set on demand', { tag: ['@providers', '@connection', '@protocol'] }, async ({ page }) => {
  const method = 'modelProvider/capabilities/read'
  let reads = 0
  const server = await fixture(page, (frame, reply, fail) => {
    if (frame.method !== method) return fail(-32601)
    if (++reads === 1) return reply({ imageGeneration: true, webSearch: false, private: 'fixture-private' })
    fail(-32601)
  })
  await page.goto('/')
  const alpha = page.locator('#threads [data-thread-id=alpha]')
  await expect(alpha).toBeVisible()
  expect(server.frames()).toEqual([])
  await alpha.click()
  await expect(page.locator('#title')).toHaveText('alpha')
  await page.locator('#older').click()
  await expect(page.getByText('Saved response', { exact: true })).toBeVisible()
  expect(server.frames()).toEqual([])
  const settingsButton = page.getByRole('button', { name: 'Connection Settings', exact: true }).first()
  const settings = page.locator('#connection-dialog')
  await openSidebarOptions(page)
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
  await (await openSidebarOptions(page)).locator('#reconnect').click()
  await expect(page.locator('#status .connection-state-label')).toHaveText('Connected')
  await openSidebarOptions(page)
  await settingsButton.click()
  expect(server.frames()).toHaveLength(1)
  await capabilities.click()
  await expect(settings.getByText('This App Server does not support this read.')).toBeVisible()
  expect(server.frames().map(frame => frame.params)).toEqual([{}, {}])
})

const skillWrite = 'skills/config/write'
const firstSkill = '/fixture/alpha/.agents/skills/one/SKILL.md'
const secondSkill = '/fixture/home/.agents/skills/two space/SKILL.md'
const thirdSkill = '/fixture/alpha/.agents/skills/three/SKILL.md'
const skillRow = (path: string, enabled = true, name = 'shared') =>
  ({ name, path, enabled, description: `Description for ${path}`, scope: 'repo', pluginId: 'source@market' })

async function openSkillPicker(page: Page) {
  await page.getByLabel('Attachments', { exact: true }).click()
  await page.getByRole('button', { name: 'Add skills', exact: true }).click()
  return page.getByRole('dialog', { name: 'Add skills', exact: true })
}

test('configures same-name skills by path from Connection Settings before opening a thread', { tag: ['@goals-skills', '@connection', '@protocol'] }, async ({ page }) => {
  let firstEnabled = true
  let secondEnabled = false
  let pending: Reply | undefined
  let pendingRefresh: Reply | undefined
  const server = await fixture(page, (frame, reply, fail) => {
    if (frame.method === skillList) {
      if (pending) pendingRefresh = reply
      else sendList(reply)
    } else if (frame.method === skillWrite) {
      if (frame.params?.path === firstSkill) {
        if (frame.params.enabled === false) pending = reply
        else fail(-32601)
      } else {
        secondEnabled = true
        reply({ effectiveEnabled: true })
      }
    } else fail(-32601)
  })
  function sendList(reply: Reply) {
    reply({ data: [
      { cwd: '/fixture/default', skills: [skillRow(firstSkill, firstEnabled), skillRow(secondSkill, secondEnabled)], errors: [] },
      { cwd: '/fixture/unreadable', skills: [], errors: [{ path: '/fixture/unreadable', message: 'private skill load error' }] },
    ] })
  }

  await page.goto('/#/new')
  await expect(page.locator('#status .connection-state-label')).toHaveText('Connected')
  expect(server.frames()).toEqual([])
  await expect(page.getByRole('button', { name: 'Add skills', exact: true })).toBeHidden()
  await (await openSidebarOptions(page)).getByRole('button', { name: 'Connection Settings', exact: true }).click()
  expect(server.frames()).toEqual([])
  const settings = page.locator('#settings-skills')
  await settings.getByText('Skills', { exact: true }).click()
  await expect(settings).toContainText('Working directory · /fixture/default')
  await expect(settings).toContainText('Working directory · /fixture/unreadable')
  await expect(settings).toContainText('Some skill locations could not be read.')
  await expect(settings).not.toContainText('private skill load error')
  expect(server.frames().map(frame => frame.params)).toEqual([{ cwds: [] }])
  const rows = settings.locator('details[data-skill]')
  await rows.nth(0).locator('summary').click()
  await rows.nth(1).locator('summary').click()
  await expect(rows.nth(0)).toContainText('Plugin · source@market')
  const disableFirst = settings.getByRole('button', { name: `Disable shared at ${firstSkill}` })
  const enableSecond = settings.getByRole('button', { name: `Enable shared at ${secondSkill}` })

  await disableFirst.dblclick()
  await expect.poll(() => !!pending).toBe(true)
  await expect(settings).toContainText('Saving to the connected server…')
  await expect(enableSecond).toBeDisabled()
  server.emit('skills/changed', {})
  await expect(settings).toContainText('Saving to the connected server…')
  firstEnabled = false
  pending?.({ effectiveEnabled: 'invalid' })
  await expect.poll(() => !!pendingRefresh).toBe(true)
  await expect(enableSecond).toBeDisabled()
  expect(server.frames().map(frame => [frame.method, frame.params])).toEqual([
    [skillList, { cwds: [] }], [skillWrite, { path: firstSkill, enabled: false }], [skillList, { cwds: [], forceReload: true }],
  ])
  pending = undefined
  sendList(pendingRefresh!)
  await expect(settings).toContainText('Could not confirm the save.')
  await expect(enableSecond).toBeEnabled()
  await enableSecond.dblclick({ delay: 180 })
  await expect(settings.getByRole('button', { name: `Disable shared at ${secondSkill}` })).toBeEnabled()
  await expect(settings).toContainText('Saved to the connected server.')
  const enableFirst = settings.getByRole('button', { name: `Enable shared at ${firstSkill}` })
  await expect(enableFirst).toBeEnabled()
  await enableFirst.click()
  await expect(settings).toContainText('This App Server does not support changing skill settings.')
  await expect(enableFirst).toBeDisabled()
  await expect(settings.getByRole('button', { name: 'Refresh skills' })).toBeEnabled()
  expect(server.frames().filter(frame => frame.method === skillWrite).map(frame => frame.params)).toEqual([
    { path: firstSkill, enabled: false }, { path: secondSkill, enabled: true }, { path: firstSkill, enabled: true },
  ])
  const reads = server.frames().length
  await page.getByRole('button', { name: 'Close settings' }).click()
  await (await openSidebarOptions(page)).getByRole('button', { name: 'Connection Settings', exact: true }).click()
  await expect(settings.getByRole('button', { name: 'Refresh skills' })).toBeEnabled()
  await expect(settings).toContainText('Working directory · /fixture/default')
  await expect(settings).toContainText('This App Server does not support changing skill settings.')
  expect(server.frames()).toHaveLength(reads)
})

test('thread skill settings retire old reads and refresh the composer candidates after a save or notification', { tag: ['@goals-skills', '@composer', '@protocol'] }, async ({ page }) => {
  let lateAlpha: Reply | undefined
  let loads = 0
  let betaEnabled = true
  const betaPath = '/fixture/beta/SKILL.md'
  const server = await fixture(page, (frame, reply, fail) => {
    if (frame.method === skillList) {
      const [cwd] = frame.params?.cwds as string[]
      if (cwd === '/fixture/alpha' && ++loads === 1) lateAlpha = reply
      else reply({ data: [{ cwd, errors: [],
        skills: cwd === '/fixture/alpha' ? [skillRow(firstSkill)] : [skillRow(betaPath, betaEnabled, 'beta skill')] }] })
    } else if (frame.method === skillWrite) {
      betaEnabled = false
      reply({ effectiveEnabled: false })
    } else fail(-32601)
  })
  await page.goto('/#/thread/alpha')
  let picker = await openSkillPicker(page)
  await expect(picker).toContainText('Loading skills…')
  await expect.poll(() => !!lateAlpha).toBe(true)
  await picker.getByRole('button', { name: 'Close', exact: true }).click()
  await page.locator('#threads [data-thread-id=beta]').click()
  const actions = await openActions(page)
  await actions.getByText('Tools', { exact: true }).click()
  await actions.getByText('Skills', { exact: true }).click()
  await expect(actions).toContainText('Working directory · /fixture/beta')
  await actions.getByText('beta skill', { exact: true }).click()
  await expect(actions).toContainText(betaPath)
  lateAlpha!({ data: [{ cwd: '/fixture/alpha', skills: [skillRow(firstSkill, true, 'stale alpha')], errors: [] }] })
  await expect(actions).not.toContainText('stale alpha')
  await actions.getByRole('button', { name: `Disable beta skill at ${betaPath}` }).click()
  await expect(actions.getByRole('button', { name: `Enable beta skill at ${betaPath}` })).toBeEnabled()
  await actions.getByRole('button', { name: 'Close', exact: true }).click()
  picker = await openSkillPicker(page)
  await picker.getByRole('searchbox', { name: 'Search skills', exact: true }).fill('beta')
  await expect(picker).toContainText('No enabled skills reported.')
  await expect(picker).not.toContainText('No matching skills.')
  betaEnabled = true
  server.emit('skills/changed', {})
  await expect(picker.getByRole('checkbox', { name: `beta skill at ${betaPath}` })).toBeVisible()
  expect(server.frames().map(frame => [frame.method, frame.params])).toEqual([
    [skillList, { cwds: ['/fixture/alpha'] }], [skillList, { cwds: ['/fixture/beta'] }],
    [skillWrite, { path: betaPath, enabled: false }], [skillList, { cwds: ['/fixture/beta'], forceReload: true }],
    [skillList, { cwds: ['/fixture/beta'], forceReload: true }],
  ])
  await picker.getByRole('checkbox', { name: `beta skill at ${betaPath}` }).check()
  betaEnabled = false
  await server.disconnect()
  await expect(picker).toBeHidden()
  await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeDisabled()
  await (await openSidebarOptions(page)).locator('#reconnect').click()
  await expect(page.getByRole('region', { name: 'Draft skills' })).toContainText('Disabled. Remove this skill or re-enable it before sending.')
  expect(server.frames().at(-1)?.params).toEqual({ cwds: ['/fixture/beta'], forceReload: true })
})

test('filters the Add skills picker locally and keeps selections and the active query through refresh', { tag: ['@goals-skills', '@composer'] }, async ({ page }) => {
  const fourthSkill = '/fixture/alpha/.agents/skills/four/SKILL.md'
  const initialSkills = [
    { ...skillRow(secondSkill), description: 'Helps prepare releases' },
    { ...skillRow(thirdSkill, true, 'Coast planning'), description: 'Arrange coastal [QA] reviews' },
    { ...skillRow(firstSkill), description: null },
    skillRow('/fixture/alpha/disabled/SKILL.md', false, 'hidden candidate'),
  ]
  let pending: { reply: Reply; fail: (code: number) => void } | undefined
  const server = await fixture(page, (frame, reply, fail) => {
    if (frame.method === skillList) pending = { reply, fail }
    else fail(-32601)
  })
  function respond(skills = initialSkills) {
    pending!.reply({ data: [
      { cwd: '/fixture/alpha', skills, errors: [] },
      { cwd: '/fixture/beta', skills: [skillRow('/fixture/beta/SKILL.md', true, 'hidden candidate')], errors: [] },
    ] })
    pending = undefined
  }

  await page.goto('/#/thread/alpha')
  const picker = await openSkillPicker(page)
  const search = picker.getByRole('searchbox', { name: 'Search skills', exact: true })
  const status = picker.getByRole('status')
  const choices = picker.getByRole('checkbox')
  const firstChoice = picker.getByRole('checkbox', { name: `shared at ${firstSkill}`, exact: true })
  const close = picker.getByRole('button', { name: 'Close', exact: true })
  async function expectPaths(paths: string[]) {
    await expect.poll(() => choices.evaluateAll(inputs => inputs.map(input => (input as HTMLInputElement).value))).toEqual(paths)
  }

  await expect(search).toBeFocused()
  await expect(search).toHaveValue('')
  await expect(status).toHaveText('Loading skills…')
  await expect.poll(() => !!pending).toBe(true)
  const initialFrames = server.allFrames.length
  await page.keyboard.type('  ShAr  ')
  await expect(search).toHaveValue('  ShAr  ')
  await expect(status).toHaveText('Loading skills…')
  expect(server.allFrames).toHaveLength(initialFrames)
  respond()
  await expectPaths([secondSkill, firstSkill])
  await expect(search).toBeFocused()
  await firstChoice.check()

  await search.fill('TaL [qA')
  await expectPaths([thirdSkill])
  await search.fill('  TwO SpAc  ')
  await expectPaths([secondSkill])
  await search.fill('hidden candidate')
  await expectPaths([])
  await expect(status).toHaveText('No matching skills.')
  await search.fill('   ')
  await expectPaths([secondSkill, thirdSkill, firstSkill])
  await expect(firstChoice).toBeChecked()
  expect(server.allFrames).toHaveLength(initialFrames)

  await search.fill('TwO SpAc')
  server.emit('skills/changed', {})
  await expect(status).toHaveText('Loading skills…')
  await expect(search).toHaveValue('TwO SpAc')
  await expect.poll(() => !!pending).toBe(true)
  pending!.fail(-32603)
  pending = undefined
  await expect(status).toHaveText('Could not retrieve skills. Refresh skills to try again.')

  await picker.getByRole('button', { name: 'Refresh skills', exact: true }).click()
  await expect.poll(() => !!pending).toBe(true)
  respond([{ ...skillRow(fourthSkill, true, 'Coast layout'), description: 'Handles two spaces' }, ...initialSkills])
  await expectPaths([fourthSkill, secondSkill])
  await expect(search).toHaveValue('TwO SpAc')
  await search.clear()
  await expectPaths([fourthSkill, secondSkill, thirdSkill, firstSkill])
  await expect(firstChoice).toBeChecked()

  await search.fill('TwO SpAc')
  await close.click()
  await openSkillPicker(page)
  await expect(search).toBeFocused()
  await expect(search).toHaveValue('')
  await expectPaths([fourthSkill, secondSkill, thirdSkill, firstSkill])
  await expect(firstChoice).toBeChecked()
  expect(server.frames().map(frame => [frame.method, frame.params])).toEqual([
    [skillList, { cwds: ['/fixture/alpha'] }],
    [skillList, { cwds: ['/fixture/alpha'], forceReload: true }],
    [skillList, { cwds: ['/fixture/alpha'], forceReload: true }],
  ])
})

test('selects, deselects, sends and steers with native skills on a narrow screen using the keyboard', { tag: ['@goals-skills', '@composer', '@mobile', '@protocol'] }, async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 760 })
  const nativeTurn = { id: 'live', status: 'inProgress', items: [] }
  const server = await fixture(page, (frame, reply, fail) => {
    if (frame.method === skillList) reply({ data: [{ cwd: '/fixture/alpha', errors: [],
      skills: [skillRow(firstSkill), skillRow(secondSkill), skillRow(thirdSkill, false)] }] })
    else if (frame.method === 'turn/start') {
      server.emit('turn/started', { threadId: 'alpha', turn: nativeTurn })
      server.emit('item/started', { threadId: 'alpha', turnId: 'live',
        item: { id: 'prompt', type: 'userMessage', content: frame.params?.input } })
      reply({ turn: nativeTurn })
    } else if (frame.method === 'turn/steer') reply({ turnId: 'live' })
    else fail(-32601)
  })
  await page.goto('/#/thread/alpha')
  const draft = page.getByRole('textbox', { name: 'Message' })
  const plus = page.getByLabel('Attachments', { exact: true })
  const launch = page.getByRole('button', { name: 'Add skills', exact: true })
  const picker = page.getByRole('dialog', { name: 'Add skills', exact: true })
  const first = picker.getByRole('checkbox', { name: `shared at ${firstSkill}`, exact: true })
  const second = picker.getByRole('checkbox', { name: `shared at ${secondSkill}`, exact: true })
  const close = picker.getByRole('button', { name: 'Close', exact: true })
  const chips = page.getByRole('region', { name: 'Draft skills' })
  async function tabTo(target: ReturnType<Page['locator']>) {
    for (let step = 0; step < 18 && !await target.evaluate(node => node === document.activeElement); step++) {
      await page.keyboard.press('Tab')
    }
    await expect(target).toBeFocused()
  }
  async function openByKeyboard() {
    await tabTo(plus)
    await page.keyboard.press('Enter')
    await tabTo(launch)
    await page.keyboard.press('Enter')
    await expect(picker.getByRole('searchbox', { name: 'Search skills', exact: true })).toBeFocused()
    await expect(first).toBeVisible()
  }
  await expect(page.locator('#status .connection-state-label')).toHaveText('Connected')
  await draft.focus()
  await openByKeyboard()
  await expect(picker.getByRole('checkbox')).toHaveCount(2)
  await tabTo(first)
  await page.keyboard.press('Space')
  await tabTo(second)
  await page.keyboard.press('Space')
  await tabTo(first)
  await page.keyboard.press('Space')
  await expect(first).not.toBeChecked()
  await expect(second).toBeChecked()
  await tabTo(first)
  await page.keyboard.press('Space')
  await tabTo(close)
  await page.keyboard.press('Enter')
  await expect(chips.locator('li')).toHaveCount(2)
  expect(server.allFrames.filter(frame => frame.method.startsWith('turn/'))).toHaveLength(0)
  const send = page.getByRole('button', { name: 'Send', exact: true })
  await tabTo(send)
  await page.keyboard.press('Enter')
  const sent = () => server.allFrames.filter(frame => frame.method === 'turn/start')
  await expect.poll(() => sent().map(frame => frame.params?.input)).toEqual([[
    { type: 'skill', name: 'shared', path: secondSkill }, { type: 'skill', name: 'shared', path: firstSkill },
  ]])
  const sentSkills = page.locator('.item[data-type=userMessage] .user-skills')
  const sentSummary = sentSkills.getByText('Skills (2)', { exact: true })
  await expect(sentSummary).toBeVisible()
  await sentSummary.click()
  await expect(sentSkills.locator('.user-skill-name')).toHaveText(['shared', 'shared'])
  await expect(sentSkills.locator('.user-skill-path')).toHaveText([secondSkill, firstSkill])
  await expect(page.locator('.item[data-type=userMessage] .user-content')).toBeHidden()
  await expect(chips).toBeHidden()
  await tabTo(draft)
  await page.keyboard.type('Review "/fixture/path with spaces.txt"')
  await openByKeyboard()
  await tabTo(second)
  await page.keyboard.press('Space')
  await tabTo(close)
  await page.keyboard.press('Enter')
  await page.locator('#attachment-input').setInputFiles({ name: 'pixel.png', mimeType: 'image/png',
    buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGMQMgkDAAD4AJ3MaiF4AAAAAElFTkSuQmCC', 'base64'),
  })
  await expect(page.getByRole('region', { name: 'Draft attachments' }).getByRole('img')).toBeVisible()
  const steer = page.getByRole('button', { name: 'Steer', exact: true })
  await tabTo(steer)
  await page.keyboard.press('Enter')
  const steered = () => server.allFrames.filter(frame => frame.method === 'turn/steer')
  await expect.poll(() => steered().map(frame => frame.params)).toEqual([{
    threadId: 'alpha', expectedTurnId: 'live',
    input: [
      { type: 'text', text: 'Review "/fixture/path with spaces.txt"', text_elements: [] },
      { type: 'image', url: expect.stringMatching(/^data:image\/png;base64,/) },
      { type: 'skill', name: 'shared', path: secondSkill },
    ],
  }])
  await expect(chips).toBeHidden()
})

for (const choice of ['Insert at top', 'Replace current draft'] as const) {
  test(`recovers an unconfirmed skill draft on reload with ${choice}`, { tag: ['@goals-skills', '@composer', '@persistence', '@protocol'] }, async ({ page }) => {
    let current = [skillRow(firstSkill), skillRow(secondSkill), skillRow(thirdSkill)]
    const server = await fixture(page, (frame, reply, fail) => {
      if (frame.method === skillList) reply({ data: [{ cwd: '/fixture/alpha', skills: current, errors: [] }] })
      else if (frame.method !== 'turn/start') fail(-32601)
    })
    await page.goto('/#/thread/alpha')
    const chips = page.getByRole('region', { name: 'Draft skills' })
    const send = page.getByRole('button', { name: 'Send', exact: true })
    async function pick(...paths: string[]) {
      const picker = await openSkillPicker(page)
      for (const path of paths) await picker.getByRole('checkbox', { name: `shared at ${path}`, exact: true }).check()
      await picker.getByRole('button', { name: 'Close', exact: true }).click()
    }
    await pick(firstSkill, secondSkill)
    await send.click()
    const submissions = () => server.allFrames.filter(frame => frame.method === 'turn/start')
    await expect.poll(() => submissions().length).toBe(1)
    await expect(chips).toBeHidden()
    await pick(secondSkill, thirdSkill)
    await page.reload()
    await expect(chips.locator('li')).toHaveCount(2)
    await expect(chips).toContainText(thirdSkill)
    await expect(chips).not.toContainText(firstSkill)
    const restore = page.getByRole('button', { name: 'Restore to draft', exact: true })
    await restore.click()
    const recovery = page.getByRole('dialog', { name: 'Send unconfirmed' })
    await expect(recovery).toContainText(firstSkill)
    await recovery.getByRole('button', { name: choice, exact: true }).click()
    await expect(chips.locator('li')).toHaveCount(choice === 'Insert at top' ? 3 : 2)
    await expect(chips).toContainText(firstSkill)
    await expect(chips.getByRole('button', { name: `Remove shared at ${secondSkill}`, exact: true })).toHaveCount(1)
    current = [skillRow(firstSkill, false), skillRow(thirdSkill)]
    server.emit('skills/changed', {})
    await expect(chips).toContainText('Disabled. Remove this skill or re-enable it before sending.')
    await expect(chips).toContainText('Deleted or no longer listed.')
    await expect(send).toBeDisabled()
    await page.getByRole('button', { name: 'I reviewed the history' }).click()
    await expect(send).toBeDisabled()
    const remove = (path: string) => chips.getByRole('button', { name: `Remove shared at ${path}`, exact: true }).click()
    await remove(secondSkill)
    current = [skillRow(firstSkill), skillRow(thirdSkill)]
    server.emit('skills/changed', {})
    await expect(send).toBeEnabled()
    expect(submissions()).toHaveLength(1)
    expect(server.frames().some(frame => frame.method === skillList && frame.params?.forceReload === true)).toBe(true)
  })
}

test('revalidates skills restored after rejection on the same connection', { tag: ['@goals-skills', '@composer', '@protocol'] }, async ({ page }) => {
  let refreshed: Reply | undefined
  const server = await fixture(page, (frame, reply, fail) => {
    if (frame.method === skillList) {
      if (frame.params?.forceReload) refreshed = reply
      else reply({ data: [{ cwd: '/fixture/alpha', skills: [skillRow(firstSkill)], errors: [] }] })
    } else if (frame.method === 'turn/start') fail(-32600)
    else fail(-32601)
  })
  await page.goto('/#/thread/alpha')
  const picker = await openSkillPicker(page)
  await picker.getByRole('checkbox', { name: `shared at ${firstSkill}` }).check()
  await picker.getByRole('button', { name: 'Close', exact: true }).click()
  const send = page.getByRole('button', { name: 'Send', exact: true })
  await send.click()
  await expect(page.locator('#thread-status')).toContainText('Send failed')
  await page.getByRole('button', { name: 'Restore to draft', exact: true }).click()
  const chips = page.getByRole('region', { name: 'Draft skills' })
  await expect(chips).toContainText('Checking availability…')
  await expect(send).toBeDisabled()
  await expect.poll(() => !!refreshed).toBe(true)
  refreshed!({ data: [{ cwd: '/fixture/alpha', skills: [skillRow(firstSkill, false)], errors: [] }] })
  await expect(chips).toContainText('Disabled. Remove this skill or re-enable it before sending.')
  await expect(send).toBeDisabled()
  expect(server.allFrames.filter(frame => frame.method === 'turn/start')).toHaveLength(1)
})

test('refreshes skill settings before accepting another write after a disconnect', { tag: ['@goals-skills', '@connection', '@protocol'] }, async ({ page }) => {
  let enabled = true
  const server = await fixture(page, (frame, reply, fail) => {
    if (frame.method === skillList) reply({ data: [{ cwd: '/fixture/default', errors: [], skills: [skillRow(firstSkill, enabled)] }] })
    else if (frame.method === skillWrite) {
      enabled = false
      void server.disconnect()
    } else fail(-32601)
  })
  await page.goto('/#/new')
  await expect(page.locator('#status .connection-state-label')).toHaveText('Connected')
  const settings = page.locator('#settings-skills')
  const connection = page.getByRole('dialog', { name: 'Connection Settings' })
  await (await openSidebarOptions(page)).getByRole('button', { name: 'Connection Settings', exact: true }).click()
  await settings.getByText('Skills', { exact: true }).click()
  await settings.getByText('shared', { exact: true }).click()
  await settings.getByRole('button', { name: `Disable shared at ${firstSkill}` }).click()
  await expect(settings).toContainText('Connect to App Server to view skills.')
  await connection.getByRole('button', { name: 'Save and Connect' }).click()
  await expect(page.locator('#status .connection-state-label')).toHaveText('Connected')
  await (await openSidebarOptions(page)).getByRole('button', { name: 'Connection Settings', exact: true }).click()
  await settings.getByText('shared', { exact: true }).click()
  await expect(settings.getByRole('button', { name: `Enable shared at ${firstSkill}` })).toBeEnabled()
  expect(server.frames().map(frame => [frame.method, frame.params])).toEqual([
    [skillList, { cwds: [] }], [skillWrite, { path: firstSkill, enabled: false }],
    [skillList, { cwds: [], forceReload: true }],
  ])
})
