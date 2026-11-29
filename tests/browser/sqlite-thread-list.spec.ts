import { expect, test, type Page, type WebSocketRoute } from '@playwright/test'
import type { ThreadListParams } from '../../src/protocol/generated/v2/ThreadListParams.ts'
import { replyToThreadCandidates, type CandidateRequest } from '../fixtures/thread-candidates.ts'

const row = (id: string, updatedAt: number, cwd = '/sqlite/main', name = 'Same title') =>
  ({ id, name, cwd, createdAt: 1, updatedAt })
const sequence = (prefix: string, count: number, updatedAt: number) =>
  Array.from({ length: count }, (_, index) => row(prefix + String(index).padStart(2, '0'), updatedAt))
const regular = [
  ...sequence('excluded-', 40, 300),
  ...sequence('recent-', 39, 200),
  row('excluded-mid', 150),
  ...sequence('older-', 5, 100),
]
const archived = [row('archived', 999, '/sqlite/archive', 'Archived fixture')]
const descendingIds = (prefix: string, count: number) => sequence(prefix, count, 0).map(({ id }) => id).reverse()

async function installFixture(page: Page, ignoresCandidateIds = false) {
  const requests: CandidateRequest[] = []
  const nativeRequests: ThreadListParams[] = []
  const matches: string[][] = []
  const resumed: string[] = []
  const sockets: WebSocketRoute[] = []
  let failure: 'reject' | 'database' | undefined
  let nativeFailure: 'rpc' | 'cursor' | undefined
  let unreadId = 'recent-38'
  let defer = false
  let delayed: (() => void) | undefined
  let rows = regular

  await page.routeWebSocket('**/codex/ws', socket => {
    sockets.push(socket)
    socket.onMessage(raw => {
      const { id, method, params } = JSON.parse(String(raw))
      if (id === undefined) return
      const send = (message: object) => socket.send(JSON.stringify(message))
      const reply = (result: unknown) => send({ id, result })
      const native = (threadId: string) => ({
        id: threadId, name: 'Native ' + threadId, cwd: '/native',
        status: threadId === 'recent-37' ? { type: 'active', activeFlags: [] } : { type: 'idle' },
      })
      switch (method) {
        case 'initialize': return reply({ userAgent: 'fixture', platformOs: 'linux', codexHome: '/codex-home' })
        case 'command/exec': {
          expect(params.command.slice(0, 3)).toEqual(['python3', '-I', '-c'])
          expect(params.sandboxPolicy).toEqual({ type: 'dangerFullAccess' })
          const request = JSON.parse(params.command[4])
          expect(request.codexHome).toBe('/codex-home')
          requests.push(request)
          if (failure === 'reject') return send({ id, error: { code: -32602, message: 'Fixture rejected command' } })
          if (failure === 'database') {
            send({ method: 'command/exec/outputDelta', params: { processId: params.processId, stream: 'stdout',
              capReached: false, deltaBase64: Buffer.from('{"status":"unavailable"}').toString('base64') } })
            return reply({ exitCode: 0, stdout: '', stderr: '' })
          }
          return replyToThreadCandidates(socket, { id, processId: params.processId }, request,
            request.archived ? archived : rows)
        }
        case 'thread/list': {
          nativeRequests.push(params)
          const ids = params.includedThreadIds as string[] | undefined
          expect(params).toMatchObject({ modelProviders: [], archived: expect.any(Boolean) })
          expect(params.sourceKinds).toBeUndefined()
          if (ids) {
            expect(ids.length).toBeLessThanOrEqual(40)
            matches.push(ids)
          }
          let nextCursor: string | null = null
          let threadIds: string[]
          if (ignoresCandidateIds && params.cursor === null) {
            threadIds = ['native-only']
            nextCursor = '0'
          } else if (ignoresCandidateIds) {
            if (nativeFailure === 'rpc') return send({ id, error: { code: -32603, message: 'Native list failed' } })
            const offset = Number(params.cursor)
            const eligible = (params.archived ? archived : rows).map(row => row.id).filter(id => !id.startsWith('excluded-'))
            threadIds = eligible.slice(offset, offset + 40)
            nextCursor = nativeFailure === 'cursor' ? params.cursor : eligible.length > offset + 40 ? String(offset + 40) : null
          } else {
            threadIds = ids!.filter(id => !id.startsWith('excluded-')).reverse()
          }
          const readStates = Object.fromEntries([unreadId, 'native-only'].filter(id => threadIds.includes(id))
            .map(id => [id, { firstUnread: { type: 'threadStart' }, revision: 'receipt' }]))
          const result = { data: threadIds.map(native), nextCursor, readStates }
          if (defer && (!ignoresCandidateIds || (!ids && params.cursor !== null))) {
            defer = false
            delayed = () => reply(result)
          } else reply(result)
          return
        }
        case 'thread/resume':
          resumed.push(params.threadId)
          return reply({ thread: native(params.threadId), initialTurnsPage: { data: [], nextCursor: null } })
        default: return reply({ data: [], nextCursor: null })
      }
    })
  })
  return { requests, nativeRequests, matches, resumed, sockets, setRows: (value: typeof regular) => { rows = value },
    failNativeWith: (value?: typeof nativeFailure) => { nativeFailure = value },
    setUnreadId: (id: string) => { unreadId = id },
    failWith: (value?: typeof failure) => { failure = value },
    deferMatch: () => { defer = true }, hasDelayed: () => !!delayed, release: () => delayed!() }
}

test('fills a regular page past excluded batches and opens same-title rows by ID in the cwd view', async ({ page }) => {
  const fixture = await installFixture(page)
  await page.goto('/')
  await page.getByRole('radio', { name: 'Threads', exact: true }).check()
  const list = page.locator('#threads')
  const openers = list.locator('[data-thread-id]')
  await expect(openers).toHaveCount(40)
  expect(fixture.matches.map(ids => ids.length)).toEqual([40, 40, 5])
  expect(fixture.nativeRequests).toHaveLength(3)
  expect(fixture.requests.map(request => request.cursor)).toEqual([null, [300, 'excluded-00'], [150, 'excluded-mid']])
  await expect(openers.first()).toHaveAttribute('data-thread-id', 'recent-38')
  await expect(openers.first()).toContainText('Unread')

  await page.getByRole('button', { name: 'More threads', exact: true }).click()
  await expect(openers).toHaveCount(44)
  expect(fixture.requests.at(-1)?.cursor).toEqual([100, 'older-04'])
  await expect(page.getByRole('button', { name: 'More threads', exact: true })).toBeHidden()

  await page.getByRole('radio', { name: 'Working directories' }).check()
  const group = list.getByRole('region', { name: '/sqlite/main' })
  const first = group.locator('[data-thread-id=recent-38]')
  const second = group.locator('[data-thread-id=older-00]')
  await expect(first).toContainText('Same title')
  await expect(second).toContainText('Same title')
  await first.click()
  await second.click()
  expect(fixture.resumed).toEqual(['recent-38', 'older-00'])
  await expect(second).toContainText('Same title')

  await page.getByRole('button', { name: 'Archived conversations', exact: true }).click()
  await expect(openers).toHaveCount(1)
  await expect(openers.first()).toContainText('Archived fixture')
  expect(fixture.requests.at(-1)).toMatchObject({ archived: true, sortKey: 'updated_at', sortDirection: 'desc' })
})

test('scans past native-only rows once per SQLite page across the regular, cwd and archive views', async ({ page }) => {
  const fixture = await installFixture(page, true)
  await page.goto('/')
  await page.getByRole('radio', { name: 'Threads', exact: true }).check()
  const list = page.locator('#threads')
  const openers = list.locator('[data-thread-id]')
  const ids = () => openers.evaluateAll(rows => rows.map(row => row.getAttribute('data-thread-id')))
  const recent = descendingIds('recent-', 39)
  const older = descendingIds('older-', 5)
  await expect(openers).toHaveCount(40)
  expect(await ids()).toEqual([...recent, older[0]])
  await expect(list.getByText('Unread', { exact: true })).toHaveCount(1)
  await expect(openers.first()).toContainText('Unread')
  await expect(openers.nth(1)).toContainText('Running')
  expect(fixture.requests.map(request => request.cursor)).toEqual([null, [300, 'excluded-00'], [150, 'excluded-mid']])
  expect(fixture.matches).toEqual([descendingIds('excluded-', 40)])
  const nativeScans = () => fixture.nativeRequests.filter(request => !Object.hasOwn(request, 'includedThreadIds'))
    .map(({ archived, cursor, useStateDbOnly }) => ({ archived, cursor, useStateDbOnly }))
  const regularScan = [null, '0', '40'].map(cursor => ({ archived: false, cursor, useStateDbOnly: true }))
  expect(nativeScans()).toEqual(regularScan)

  fixture.setUnreadId('older-03')
  await page.getByRole('button', { name: 'More threads', exact: true }).click()
  await expect(openers).toHaveCount(44)
  expect(await ids()).toEqual([...recent, ...older])
  await expect(openers.nth(40)).toContainText('Unread')
  await expect(openers.nth(41)).not.toContainText('Unread')
  expect(fixture.requests.at(-1)?.cursor).toEqual([100, 'older-04'])
  expect(fixture.matches.at(-1)).toEqual(older.slice(1))
  expect(nativeScans().slice(3)).toEqual(regularScan)
  await expect(page.getByRole('button', { name: 'More threads', exact: true })).toBeHidden()

  await page.getByRole('radio', { name: 'Working directories' }).check()
  const group = list.getByRole('region', { name: '/sqlite/main' })
  await expect(group.getByRole('button', { name: /^Same title/ })).toHaveCount(44)
  await expect(list.getByRole('region', { name: '/native' })).toHaveCount(0)

  fixture.setUnreadId('archived')
  await page.getByRole('button', { name: 'Archived conversations', exact: true }).click()
  await expect(openers).toHaveCount(1)
  await expect(openers.first()).toHaveAttribute('data-thread-id', 'archived')
  await expect(openers.first()).toContainText('Archived fixture')
  await expect(openers.first()).toContainText('Unread')
  expect(fixture.requests.at(-1)?.archived).toBe(true)
  expect(fixture.nativeRequests.at(-3)).toMatchObject({ archived: true, includedThreadIds: ['archived'], cursor: null })
  expect(nativeScans().slice(6)).toEqual([
    { archived: true, cursor: null, useStateDbOnly: true },
    { archived: true, cursor: '0', useStateDbOnly: true },
  ])
})

test('retries native scan failures and repeated cursors from the beginning', async ({ page }) => {
  const fixture = await installFixture(page, true)
  fixture.failNativeWith('rpc')
  await page.goto('/')
  const feedback = page.locator('#thread-list-feedback')
  const retry = page.getByRole('button', { name: 'Retry loading threads' })
  const openers = page.locator('#threads [data-thread-id]')
  await expect(retry).toBeVisible()
  await expect(openers).toHaveCount(0)

  fixture.failNativeWith('cursor')
  await retry.click()
  await expect(feedback).toContainText('App Server repeated a page cursor.')
  await expect(openers).toHaveCount(0)

  fixture.failNativeWith()
  await retry.click()
  await expect(openers).toHaveCount(40)
  expect(fixture.nativeRequests.map(request => request.cursor)).toEqual([null, null, '0', null, null, '0', null, null, '0', '40'])
})

for (const replacement of ['reconnect', 'sort'] as const) {
  test(`discards a pending native scan after ${replacement === 'reconnect' ? 'reconnecting' : 'changing list order'}`, async ({ page }) => {
    const fixture = await installFixture(page, true)
    fixture.deferMatch()
    await page.goto('/')
    await page.getByRole('radio', { name: 'Threads', exact: true }).check()
    await expect.poll(fixture.hasDelayed).toBe(true)
    fixture.setRows([row('fresh', 2, '/sqlite/new', 'Fresh row')])
    if (replacement === 'reconnect') {
      await fixture.sockets[0].close({ code: 1011 })
      await page.getByRole('button', { name: 'Reconnect' }).click()
    } else {
      await page.getByLabel('Thread sort order').selectOption('updated-asc')
    }
    await expect(page.locator('[data-thread-id=fresh]')).toContainText('Fresh row')
    fixture.release()
    fixture.sockets.at(-1)!.send(JSON.stringify({ method: 'thread/name/updated',
      params: { threadId: 'fresh', threadName: 'Renamed fresh row' } }))
    await expect(page.locator('[data-thread-id=fresh]')).toContainText('Renamed fresh row')
    await expect(page.locator('#threads [data-thread-id]')).toHaveCount(1)
    await expect(page.locator('[data-thread-id=recent-38]')).toHaveCount(0)
    expect(fixture.nativeRequests.map(request => request.cursor)).toEqual([null, null, '0', null, null, '0'])
  })
}

test('retries list failures and discards an in-flight match after reconnecting', async ({ page }) => {
  const fixture = await installFixture(page)
  fixture.setRows([row('stale', 1, '/sqlite/old', 'Stale row')])
  fixture.failWith('reject')
  await page.goto('/')
  const feedback = page.locator('#thread-list-feedback')
  const retry = page.getByRole('button', { name: 'Retry loading threads' })
  await expect(feedback).toContainText('App Server rejected the SQLite list command.')
  expect(fixture.matches).toHaveLength(0)
  fixture.failWith('database')
  await retry.click()
  await expect(feedback).toContainText('The read-only SQLite thread database is unavailable')
  expect(fixture.matches).toHaveLength(0)

  fixture.failWith()
  fixture.deferMatch()
  await retry.click()
  await expect.poll(fixture.hasDelayed).toBe(true)
  await fixture.sockets[0].close({ code: 1011 })
  fixture.setRows([row('fresh', 2, '/sqlite/new', 'Fresh row')])
  await page.getByRole('button', { name: 'Reconnect' }).click()
  await expect(page.locator('[data-thread-id=fresh]')).toContainText('Fresh row')
  fixture.release()
  await expect(page.locator('#threads [data-thread-id]')).toHaveCount(1)
  await expect(page.locator('[data-thread-id=stale]')).toHaveCount(0)
  await expect(feedback).toBeHidden()
})
