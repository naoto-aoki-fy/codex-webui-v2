import { expect, test, type Page, type WebSocketRoute } from '@playwright/test'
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

async function installFixture(page: Page) {
  const requests: CandidateRequest[] = []
  const matches: string[][] = []
  const resumed: string[] = []
  const sockets: WebSocketRoute[] = []
  let failure: 'reject' | 'database' | undefined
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
        id: threadId, name: 'Native ' + threadId, cwd: '/native', status: { type: 'idle' },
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
          const ids = params.includedThreadIds as string[]
          expect(params).toMatchObject({ modelProviders: [], archived: expect.any(Boolean) })
          expect(params.sourceKinds).toBeUndefined()
          expect(ids.length).toBeLessThanOrEqual(40)
          matches.push(ids)
          const data = ids.filter(id => !id.startsWith('excluded-')).reverse().map(native)
          const result = { data, nextCursor: null, readStates: {
            'recent-38': { firstUnread: { type: 'threadStart' }, revision: 'receipt' },
          } }
          if (defer) {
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
  return { requests, matches, resumed, sockets, setRows: (value: typeof regular) => { rows = value },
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
