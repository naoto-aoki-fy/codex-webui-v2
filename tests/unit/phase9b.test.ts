import { expect, test } from 'vitest'
import { CodexClient } from '../../src/codex/client.ts'
import { ConnectionDetails } from '../../src/state/connection-details.ts'
import { ThreadCatalogs } from '../../src/state/thread-catalogs.ts'
import { SkillCatalogs } from '../../src/state/skills.ts'
import type { AppInfo } from '../../src/protocol/generated/v2/AppInfo.ts'
import { ThreadMcp } from '../../src/state/thread-mcp.ts'
import { BackgroundTerminals } from '../../src/state/background-terminals.ts'
import { MockTransport } from './mock-transport.ts'

const listMethod = 'thread/backgroundTerminals/list'
const stopMethod = 'thread/backgroundTerminals/terminate'
const row = (processId: string) => ({ processId, command: '<b>sleep</b>', cwd: '/fixture', osPid: 22,
  cpuPercent: 0, rssKb: 1234, itemId: 'private-item' })

async function connect() {
  const transport = new MockTransport()
  const client = new CodexClient(transport, {
    notification: () => {}, request: () => {}, disconnected: () => {}, warning: () => {},
  })
  const opening = client.connect(() => {})
  await Promise.resolve()
  await Promise.resolve()
  transport.reply('initialize', { userAgent: 'fixture' })
  await opening
  return { client, transport }
}

test('terminal pages retain rows on errors, reject cursor loops, and discard retired reads', async () => {
  const { client, transport } = await connect()
  const terminals = new BackgroundTerminals('alpha', client, new Set(), () => true, () => {})
  const first = terminals.read()
  expect(transport.sent.at(-1)?.params).toEqual({ threadId: 'alpha', cursor: null, limit: 25 })
  transport.reply(listMethod, { data: [row('1')], nextCursor: 'next' })
  await first
  expect(terminals.list.value?.data[0]).not.toHaveProperty('itemId')
  const bad = terminals.read(true)
  transport.receive({ id: transport.sent.at(-1)?.id, error: { code: -32603, message: 'fixture' } })
  await bad
  expect(terminals.list.value?.data.map(entry => entry.processId)).toEqual(['1'])
  const repeated = terminals.read(true)
  expect(transport.sent.at(-1)?.params).toEqual({ threadId: 'alpha', cursor: 'next', limit: 25 })
  transport.reply(listMethod, { data: [row('2')], nextCursor: 'next' })
  await repeated
  expect(terminals.list.state).toBe('error')
  expect(terminals.list.value).toMatchObject({ data: [{ processId: '1' }], nextCursor: null })
  expect(terminals.read(true)).toBeUndefined()
  const late = terminals.read()
  terminals.list.reset()
  transport.reply(listMethod, { data: [row('3')], nextCursor: null })
  await late
  expect(terminals.list.value).toBeUndefined()
})

test('terminal stop sends once, refreshes after a natural exit, and retires on disconnect', async () => {
  const { client, transport } = await connect()
  let current = true
  const terminals = new BackgroundTerminals('alpha', client, new Set(), () => current, () => {})
  const initial = terminals.read()
  transport.reply(listMethod, { data: [row('1')], nextCursor: null })
  await initial
  const entry = terminals.list.value!.data[0]
  const stopped = terminals.stop(entry, () => true)
  await terminals.stop(entry, () => true)
  expect(transport.sent.filter(frame => frame.method === stopMethod).map(frame => frame.params))
    .toEqual([{ threadId: 'alpha', processId: '1' }])
  transport.reply(stopMethod, { terminated: false })
  await stopped
  expect(terminals.feedback).toBe('Could not confirm termination.')
  expect(transport.sent.at(-1)?.method).toBe(listMethod)
  transport.reply(listMethod, { data: [row('2')], nextCursor: null })
  await expect.poll(() => terminals.list.state).toBe('ready')
  const disconnected = terminals.stop(terminals.list.value!.data[0], () => true)
  current = false
  transport.disconnect()
  await disconnected
  expect(terminals.feedback).toBe('Could not confirm termination.')
  expect(transport.sent.at(-1)?.method).toBe(stopMethod)
})

test('MCP ignores another thread and applies pending startup events to the exact registration', async () => {
  const { client, transport } = await connect()
  const mcp = new ThreadMcp('alpha', client, () => true, () => {}, () => {})
  mcp.visible = () => true
  const first = mcp.read()
  const entry = { name: 'test', runtimeStatus: null, authStatus: 'unsupported',
    tools: {}, resources: [], resourceTemplates: [] }
  const startup = { threadId: 'alpha', name: 'test', environmentId: 'remote',
    status: 'ready' as const, error: null, failureReason: null }
  mcp.startup({ ...startup, threadId: 'beta', environmentId: null })
  mcp.startup(startup)
  transport.reply('mcpServerStatus/list', { data: [{ ...entry, environmentId: null },
    { ...entry, environmentId: 'remote' }], nextCursor: null })
  await first
  expect(mcp.list.value?.data.map(row => row.runtimeStatus)).toEqual([null, 'connected'])
  const reading = mcp.readDetail(mcp.list.value!.data[1])
  mcp.visible = () => false
  mcp.startup({ ...startup, threadId: null })
  transport.reply('mcpServerStatus/list', { data: [{ ...entry, environmentId: 'remote' }], nextCursor: null })
  await reading
  expect(mcp.list.state).toBe('unread')
  expect(mcp.details.size).toBe(0)
  expect(transport.sent.filter(frame => frame.method === 'mcpServerStatus/list')).toHaveLength(2)
})

const app = (id: string): AppInfo => ({ id, name: id, description: null, logoUrl: 'https://invalid.test/icon',
  logoUrlDark: null, iconAssets: null, iconDarkAssets: null, distributionChannel: null, branding: null,
  appMetadata: null, labels: null, installUrl: null, isAccessible: true, isEnabled: false, pluginDisplayNames: [] })

test('Apps coalesces matching native broadcasts and rejects a mismatched pending page', async () => {
  const { client, transport } = await connect()
  const catalogs = new ThreadCatalogs('alpha', '/fixture/alpha', client, () => true, () => {})
  catalogs.visible = () => true
  const read = catalogs.readApps()
  catalogs.updateApps({ data: [app('one'), app('two')] })
  transport.reply('app/list', { data: [app('one')], nextCursor: 'next' })
  await read
  expect(catalogs.apps.value?.data[0]).not.toHaveProperty('logoUrl')
  expect(transport.sent.filter(frame => frame.method === 'app/list')).toHaveLength(1)
  const append = catalogs.readApps(true)
  catalogs.updateApps({ data: [app('other-thread')] })
  transport.reply('app/list', { data: [app('stale')], nextCursor: null })
  await expect.poll(() => transport.sent.filter(frame => frame.method === 'app/list')).toHaveLength(3)
  expect(catalogs.apps.value).toBeUndefined()
  catalogs.updateApps({ data: [app('newer-update')] })
  transport.reply('app/list', { data: [app('still-stale')], nextCursor: null })
  await append
  expect(catalogs.apps.state).toBe('error')
  expect(catalogs.apps.value).toBeUndefined()
  expect(transport.sent.filter(frame => frame.method === 'app/list')).toHaveLength(3)
  const refreshed = catalogs.readApps()
  catalogs.updateApps({ data: [app('fresh')] })
  transport.reply('app/list', { data: [app('fresh')], nextCursor: null })
  await refreshed
  expect(catalogs.apps.value?.data.map(row => row.id)).toEqual(['fresh'])
  catalogs.visible = () => false
  catalogs.updateApps({ data: [app('closed')] })
  expect(catalogs.apps.state).toBe('unread')
  expect(transport.sent.filter(frame => frame.method === 'app/list')).toHaveLength(4)
})

test('cwd retirement discards plugin detail', async () => {
  const { client, transport } = await connect()
  let current = true
  const catalogs = new ThreadCatalogs('alpha', '/fixture/alpha', client, () => current, () => {})
  catalogs.visible = () => true
  const load = catalogs.readPlugins()
  const summary = { id: 'p@market', name: 'p', enabled: true, installed: true }
  transport.reply('plugin/installed', { marketplaces: [{ name: 'market', path: '/market', plugins: [summary] }],
    marketplaceLoadErrors: [] })
  await load
  const detail = catalogs.readPlugin(catalogs.plugins.value!.plugins[0])
  current = false
  transport.reply('plugin/read', { plugin: { marketplacePath: '/market', marketplaceName: 'market', summary,
    description: 'Stale', skills: [], apps: [], mcpServers: [] } })
  await detail
  expect([...catalogs.pluginDetails.values()][0]?.value).toBeUndefined()
})

const skillListMethod = 'skills/list'
const skillWriteMethod = 'skills/config/write'
const skill = (path: string, enabled: boolean) => ({ name: 'sample', description: 'Fixture', path, enabled, scope: 'repo', pluginId: 'p@market' })
const skillData = (cwd: string, skills = [skill('/first/SKILL.md', true), skill('/second/SKILL.md', true)], errors: object[] = []) =>
  ({ cwd, skills, errors })

test('skills reads are scoped and keep partial rows while connection and thread owners retire late results', async () => {
  const { client, transport } = await connect()
  let current = true
  const catalogs = new SkillCatalogs(client, () => current, () => {})
  expect(transport.sent.some(frame => frame.method === skillListMethod)).toBe(false)
  const connection = catalogs.connection.open()
  expect(transport.sent.at(-1)?.params).toEqual({ cwds: [] })
  transport.reply(skillListMethod, { data: [skillData('/default'), skillData('/missing', [], [{ message: 'private error' }])] })
  await connection
  expect(catalogs.connection.groups).toMatchObject([{ cwd: '/default', errors: 0 }, { cwd: '/missing', errors: 1 }])
  expect(catalogs.connection.rows.map(row => row.path)).toEqual(['/first/SKILL.md', '/second/SKILL.md'])
  expect(catalogs.connection.groups[1].errors).toBe(1)

  const first = catalogs.forThread('alpha', '/workspace', () => true)
  const old = first.open()
  const oldFrame = transport.sent.at(-1)
  expect(oldFrame?.params).toEqual({ cwds: ['/workspace'] })
  const second = catalogs.forThread('beta', '/workspace', () => true)
  const fresh = second.open()
  transport.receive({ id: oldFrame?.id, result: { data: [skillData('/workspace')] } })
  await old
  expect(first.detail.value).toBeUndefined()
  transport.reply(skillListMethod, { data: [skillData('/workspace', [skill('/second/SKILL.md', false)]), skillData('/other')] })
  await fresh
  expect(second.rows).toMatchObject([{ path: '/second/SKILL.md', enabled: false }])

  const retired = second.read()
  current = false
  transport.reply(skillListMethod, { data: [skillData('/workspace')] })
  await retired
  expect(second.rows).toMatchObject([{ path: '/second/SKILL.md', enabled: false }])
})

test('skill writes lock both lists, reconcile ambiguous acknowledgments and preserve path identity', async () => {
  const { client, transport } = await connect()
  const catalogs = new SkillCatalogs(client, () => true, () => {})
  const connection = catalogs.connection
  const thread = catalogs.forThread('alpha', '/workspace', () => true)
  for (const [scope, cwd] of [[connection, '/default'], [thread, '/workspace']] as const) {
    const loading = scope.open()
    transport.reply(skillListMethod, { data: [skillData(cwd)] })
    await loading
  }
  const requests = () => transport.sent.filter(frame => frame.method === skillWriteMethod)
  const initialReads = transport.sent.filter(frame => frame.method === skillListMethod).length
  const save = catalogs.write(thread, thread.rows[0], false)
  await catalogs.write(connection, connection.rows[1], false)
  expect(requests().map(frame => frame.params)).toEqual([{ path: '/first/SKILL.md', enabled: false }])
  catalogs.invalidate()
  expect(transport.sent.filter(frame => frame.method === skillListMethod)).toHaveLength(initialReads)
  transport.reply(skillWriteMethod, { effectiveEnabled: 'malformed' })
  await expect.poll(() => transport.sent.filter(frame => frame.method === skillListMethod).length).toBe(initialReads + 2)
  const reads = transport.sent.filter(frame => frame.method === skillListMethod).slice(-2)
  expect(reads.map(frame => frame.params)).toEqual([{ cwds: [], forceReload: true }, { cwds: ['/workspace'], forceReload: true }])
  transport.receive({ id: reads[0].id, result: { data: [skillData('/default', [skill('/first/SKILL.md', false)])] } })
  await expect.poll(() => connection.detail.state).toBe('ready')
  expect(catalogs.canChange(connection)).toBe(false)
  transport.receive({ id: reads[1].id, result: { data: [
    skillData('/workspace', [skill('/first/SKILL.md', false), skill('/second/SKILL.md', true)]),
  ] } })
  await save
  expect(thread.feedback).toContain('Could not confirm')
  expect(thread.rows.map(row => row.enabled)).toEqual([false, true])
  expect(catalogs.canChange(thread)).toBe(true)
  expect(requests()).toHaveLength(1)
})

test('provider capabilities are projected, validated, and discarded on retirement', async () => {
  const { client, transport } = await connect()
  const details = new ConnectionDetails(client, () => {})
  const method = 'modelProvider/capabilities/read'
  const read = details.readProviderCapabilities()
  expect(transport.sent.at(-1)?.params).toEqual({})
  transport.reply(method, { imageGeneration: false, webSearch: true, private: 'fixture' })
  await read
  expect(details.providerCapabilities.value).toEqual({ imageGeneration: false, webSearch: true })
  const stale = details.readProviderCapabilities()
  details.providerCapabilities.reset()
  transport.reply(method, { imageGeneration: true, webSearch: true })
  await stale
  expect(details.providerCapabilities.value).toBeUndefined()
  const malformed = details.readProviderCapabilities()
  transport.reply(method, { imageGeneration: 'true', webSearch: false })
  await malformed
  expect(details.providerCapabilities.state).toBe('error')
})
