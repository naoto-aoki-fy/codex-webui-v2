import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { openSidebarOptions, expect, expectFavicon, test as base, type Page } from '../fixtures/browser.ts'

// Use the WebSocket server bundled with the existing browser test harness.
const { wsServer: WebSocketServer } = createRequire(import.meta.url)('playwright-core/lib/utilsBundle')

type Frame = {
  id?: string | number; method?: string; params?: Record<string, unknown>; result?: unknown; error?: object
}
type Peer = {
  on(event: 'message', listener: (raw: Buffer) => void): void
  on(event: 'close', listener: () => void): void
  send(raw: string): void
  close(code?: number): void
  terminate(): void
}
type Session = { path: string; peer: Peer; frames: Frame[]; closed: boolean }

const threads = ['alpha', 'beta'].map(id => ({
  id, name: id === 'alpha' ? 'Alpha' : 'Beta', cwd: '/workspace',
  createdAt: 1, status: { type: 'idle' }, canAcceptDirectInput: true,
}))
const empty = { data: [], nextCursor: null }

function send(session: Session, frame: Frame) { session.peer.send(JSON.stringify(frame)) }
function reply(session: Session, frame: Frame, result: unknown) { send(session, { id: frame.id, result }) }

async function loopback() {
  const http = createServer()
  const sockets = new WebSocketServer({ noServer: true })
  const sessions: Session[] = []
  let holdResumes = false
  let resumeReplies: (() => void)[] = []
  http.on('upgrade', (request, socket, head) => {
    sockets.handleUpgrade(request, socket, head, (peer: Peer) => {
      const session: Session = { path: request.url!, peer, frames: [], closed: false }
      sessions.push(session)
      peer.on('close', () => { session.closed = true })
      peer.on('message', raw => {
        const frame = JSON.parse(String(raw)) as Frame
        session.frames.push(frame)
        if (frame.id === undefined || !frame.method) return
        const thread = threads.find(thread => thread.id === frame.params?.threadId)
        switch (frame.method) {
          case 'initialize': return reply(session, frame, { userAgent: 'fixture/0.171.0' })
          case 'thread/list': return reply(session, frame, { ...empty, data: threads })
          case 'project/list':
          case 'thread/loaded/list':
          case 'threadSection/list':
          case 'thread/turns/list': return reply(session, frame, empty)
          case 'thread/read': return reply(session, frame, { thread })
          case 'thread/resume': {
            const result = { thread, initialTurnsPage: empty }
            if (holdResumes) {
              resumeReplies.push(() => reply(session, frame, result))
              return
            }
            return reply(session, frame, result)
          }
          case 'turn/start':
          case 'command/exec': return // The test controls these acknowledgments.
          case 'command/exec/write':
          case 'command/exec/terminate': return reply(session, frame, {})
          default: return send(session, { id: frame.id, error: { code: -32601, message: 'Method unavailable' } })
        }
      })
    })
  })
  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve))
  const address = http.address()
  if (!address || typeof address === 'string') throw new Error('Loopback address unavailable.')
  return {
    endpoint: `ws://127.0.0.1:${address.port}`, sessions,
    holdResumes() { holdResumes = true },
    releaseResumes() {
      holdResumes = false
      for (const respond of resumeReplies.reverse()) respond()
      resumeReplies = []
    },
    async close() {
      for (const peer of sockets.clients) peer.terminate()
      sockets.close()
      await new Promise<void>(resolve => http.close(() => resolve()))
    },
  }
}

const test = base.extend<{ server: Awaited<ReturnType<typeof loopback>> }>({
  server: async ({ context }, use) => {
    const server = await loopback()
    await context.addInitScript(endpoint => {
      if (location.protocol !== 'http:') return
      const key = 'codex-webui.v2.endpoint'
      if (!localStorage.getItem(key)) localStorage.setItem(key, endpoint)
    }, `${server.endpoint}/codex/ws`)
    try { await use(server) } finally { await server.close() }
  },
})
test.use({ sharedWorker: true })

const status = (page: Page) => page.locator('#status .connection-state-label')
const draft = (page: Page) => page.getByRole('textbox', { name: 'Message' })
const reconnect = (page: Page) => page.locator('#reconnect')
const calls = (session: Session, method: string) => session.frames.filter(frame => frame.method === method)

function expectHandshake(session: Session) {
  expect(session.frames.slice(0, 2).map(frame => frame.method)).toEqual(['initialize', 'initialized'])
  expect(calls(session, 'initialize')).toHaveLength(1)
  expect(calls(session, 'initialized')).toHaveLength(1)
}

test.describe('', { tag: ['@connection', '@protocol'] }, () => {
  test('shares simultaneous joins, reload, restoration and reconnect until the last tab leaves', { tag: '@persistence' }, async ({ page, context, server }) => {
    const other = await context.newPage()
    server.holdResumes()
    await Promise.all([page.goto('/#/thread/alpha'), other.goto('/#/thread/beta')])
    await expect.poll(() => server.sessions.flatMap(session => calls(session, 'thread/resume')).length).toBe(2)
    expect(server.sessions).toHaveLength(1)
    const initial = server.sessions[0]!
    expectHandshake(initial)
    const resumes = calls(initial, 'thread/resume')
    expect(new Set(resumes.map(frame => frame.id)).size).toBe(2)
    server.releaseResumes()
    await expect(draft(page)).toBeEnabled()
    await expect(draft(other)).toBeEnabled()
    await expect(page.locator('#title')).toHaveText('Alpha')
    await expect(other.locator('#title')).toHaveText('Beta')

    await other.reload()
    await expect(draft(other)).toBeEnabled()
    await other.evaluate(() => {
      window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }))
      window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))
    })
    await expect.poll(() => calls(initial, 'thread/resume').filter(frame => frame.params?.threadId === 'beta').length).toBe(3)
    await expect(draft(other)).toBeEnabled()
    expect(server.sessions).toHaveLength(1)

    await Promise.all([page, other].map(tab => reconnect(tab).evaluate((button: HTMLButtonElement) => button.click())))
    await expect.poll(() => server.sessions.length).toBe(2)
    await expect(draft(page)).toBeEnabled()
    await expect(draft(other)).toBeEnabled()
    const replacement = server.sessions[1]!
    expectHandshake(replacement)
    await expect.poll(() => initial.closed).toBe(true)

    await (await openSidebarOptions(other)).getByRole('button', { name: 'Connection Settings', exact: true }).click()
    await other.getByLabel('WebSocket URL').fill(`${server.endpoint}/other/../codex/ws`)
    await other.getByRole('button', { name: 'Save and Connect' }).click()
    await expect(draft(other)).toBeEnabled()
    expect(server.sessions).toHaveLength(2)
    await (await openSidebarOptions(other)).getByRole('button', { name: 'Connection Settings', exact: true }).click()
    await other.getByLabel('WebSocket URL').fill(`${server.endpoint}/other`)
    await other.getByRole('button', { name: 'Save and Connect' }).click()
    await expect(status(other)).toHaveText('Connected')
    expect(server.sessions.map(session => session.path)).toEqual(['/codex/ws', '/codex/ws', '/other'])
    expect(replacement.closed).toBe(false)
    await other.close()
    await expect.poll(() => server.sessions[2]!.closed).toBe(true)
    await expect(draft(page)).toBeEnabled()

    const leaving = await context.newPage()
    await leaving.addInitScript(endpoint => localStorage.setItem('codex-webui.v2.endpoint', endpoint), `${server.endpoint}/codex/ws`)
    await leaving.goto('/#/thread/alpha')
    await expect(draft(leaving)).toBeEnabled()
    await leaving.close()
    expect(replacement.closed).toBe(false)
    expect(server.sessions).toHaveLength(3)
    await page.close()
    await expect.poll(() => replacement.closed).toBe(true)
  })

  test('shares thread updates and unresolved requests, and keeps a draft across an unconfirmed send', { tag: ['@threads', '@composer', '@approvals-subagents', '@persistence'] }, async ({ page, context, server }) => {
    await page.goto('/#/thread/alpha')
    await expect(draft(page)).toBeEnabled()
    const session = server.sessions[0]!
    const other = await context.newPage()
    await other.emulateMedia({ colorScheme: 'light' })
    const approval = (tab: Page) => tab.locator('#approval-dialog')
    const question = (tab: Page) => tab.locator('#user-input-dialog')
    const requestApproval = (id: string) => send(session, {
      id, method: 'item/commandExecution/requestApproval',
      params: { threadId: 'alpha', turnId: 'approval-turn', itemId: 'command', command: 'echo fixture' },
    })
    requestApproval('approval')
    await expect(approval(page)).toBeVisible()
    await other.addInitScript(() => { Object.defineProperty(document, 'hidden', { configurable: true, value: true }) })
    await other.goto('/#/thread/beta')
    await expect(other.locator('#approvals')).toContainText('echo fixture')
    await expectFavicon(other, 'light')
    await other.evaluate(() => { location.hash = '#/thread/alpha' })
    await expect(approval(other)).toBeVisible()
    await Promise.all([page, other].map(tab => approval(tab).getByRole('radio', { name: 'Decline', exact: true }).check()))
    // Submit two already-displayed decisions before the worker's dismissal reaches both tabs.
    await Promise.all([page, other].map(tab => tab.evaluate(() =>
      document.querySelector<HTMLButtonElement>('#confirm-approval')?.click())))
    await expect(approval(page)).toBeHidden()
    await expect(approval(other)).toBeHidden()
    await expect.poll(() => session.frames.filter(frame => frame.id === 'approval').map(frame => frame.result))
      .toEqual([{ decision: 'decline' }])

    send(session, {
      id: 'question', method: 'item/tool/requestUserInput',
      params: { threadId: 'alpha', turnId: 'question-turn', itemId: 'question', isBlocking: true,
        questions: [{ id: 'answer', header: 'Fixture question', question: 'Continue?', options: null, isOther: false, isSecret: false }] },
    })
    await Promise.all([page, other].map((tab, index) => question(tab).getByLabel('Your answer').fill(`Answer ${index}`)))
    await Promise.all([page, other].map(tab => tab.evaluate(() =>
      document.querySelector<HTMLButtonElement>('#user-input-requests button[type="submit"]')?.click())))
    await expect(question(page)).toBeHidden()
    await expect(question(other)).toBeHidden()
    await expect.poll(() => session.frames.filter(frame => frame.id === 'question').length).toBe(1)

    const turn = { id: 'live', status: 'inProgress', items: [], error: null }
    send(session, { method: 'turn/started', params: { threadId: 'alpha', turn } })
    send(session, { method: 'item/agentMessage/delta',
      params: { threadId: 'alpha', turnId: 'live', itemId: 'message', delta: 'Shared response' } })
    for (const tab of [page, other]) await expect(tab.locator('#timeline')).toContainText('Shared response')
    send(session, { method: 'turn/completed', params: { threadId: 'alpha', turn: { ...turn, status: 'completed' } } })

    await draft(page).fill('Unconfirmed message')
    await page.getByRole('button', { name: 'Send', exact: true }).click()
    await expect.poll(() => calls(session, 'turn/start').length).toBe(1)
    requestApproval('stale')
    await expect(approval(other)).toBeVisible()
    session.peer.close(1011)
    for (const tab of [page, other]) {
      await expect(status(tab)).toHaveText('Disconnected')
      await expect(approval(tab)).toBeHidden()
    }
    await openSidebarOptions(other)
    await reconnect(other).click()
    await expect(status(page)).toHaveText('Connected')
    await expect(status(other)).toHaveText('Connected')
    await expect(draft(page)).toHaveValue('')
    await page.getByRole('button', { name: 'Review stashed message' }).click()
    const recovery = page.getByRole('dialog', { name: 'Send unconfirmed' })
    await expect(recovery).toContainText('Unconfirmed message')
    await recovery.getByRole('button', { name: 'Cancel' }).click()
    await expect(page.getByRole('button', { name: 'I reviewed the history' })).toBeVisible()
    expect(server.sessions).toHaveLength(2)
    expect(calls(server.sessions[1]!, 'turn/start')).toEqual([])
    expect(calls(server.sessions[1]!, 'thread/resume')).toHaveLength(2)
    expect(calls(server.sessions[1]!, 'thread/loaded/list')).toHaveLength(2)
    expect(session.frames.filter(frame => frame.id === 'stale')).toEqual([])
  })

  test('namespaces command execution, output, stdin and termination by port', { tag: ['@workspace', '@providers', '@goals-skills'] }, async ({ page, context, server }) => {
    await context.route('**/command-fixture', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }))
    const other = await context.newPage()
    await Promise.all([page.goto('/command-fixture'), other.goto('/command-fixture')])
    for (const tab of [page, other]) {
      await tab.evaluate(async (endpoint) => {
        const transportModule = '/src/transport/browser-connection.ts'
        const clientModule = '/src/codex/client.ts'
        const { browserConnection } = await import(transportModule)
        const { CodexClient } = await import(clientModule)
        const client = new CodexClient(browserConnection(() => {})(endpoint, true, 'join'), {
          notification() {}, request() {}, warning() {}, disconnected() {},
        })
        await client.connect(() => {})
        Object.assign(window, { commandClient: client, abortCommand: new AbortController() })
      }, `${server.endpoint}/codex/ws`)
    }
    const run = (tab: Page, name: string) => tab.evaluate(label => {
      const { commandClient, abortCommand } = window as unknown as {
        commandClient: import('../../src/codex/client.ts').CodexClient; abortCommand: AbortController
      }
      const output: string[] = []
      const decoder = new TextDecoder()
      return commandClient.commands.run(['fixture', label], {
        timeoutMs: 10_000, stdoutLimit: 100, stderrLimit: 100, signal: abortCommand.signal,
        output: (_stream, bytes) => { output.push(decoder.decode(bytes)) },
        input: write => write(new TextEncoder().encode(label)),
      }).then(() => output, () => ['aborted'])
    }, name)
    const first = run(page, 'first')
    const second = run(other, 'second')
    const results = Promise.all([first, second])
    void results.catch(() => {})
    const session = server.sessions[0]!
    await expect.poll(() => calls(session, 'command/exec').length).toBe(2)
    expect(server.sessions).toHaveLength(1)
    const commands = calls(session, 'command/exec')
    const command = (name: string) => commands.find(frame => (frame.params?.command as string[])[1] === name)!
    const processId = (name: string) => String(command(name).params?.processId)
    expect(processId('first')).not.toBe(processId('second'))
    for (const label of ['second', 'first']) send(session, { method: 'command/exec/outputDelta',
      params: { processId: processId(label), stream: 'stdout', deltaBase64: Buffer.from(label).toString('base64'), capReached: false } })
    await expect.poll(() => calls(session, 'command/exec/write').length).toBe(4)
    for (const label of ['first', 'second']) {
      expect(calls(session, 'command/exec/write').filter(frame => frame.params?.processId === processId(label)).map(frame => frame.params))
        .toEqual([{ processId: processId(label), deltaBase64: Buffer.from(label).toString('base64') },
          { processId: processId(label), closeStdin: true }])
    }
    await page.evaluate(() => (window as unknown as { abortCommand: AbortController }).abortCommand.abort())
    await expect.poll(() => calls(session, 'command/exec/terminate').map(frame => frame.params?.processId))
      .toEqual([processId('first')])
    for (const label of ['second', 'first']) reply(session, command(label), { exitCode: 0, stdout: '', stderr: '' })
    await expect(results).resolves.toEqual([['aborted'], ['second']])
  })

  test('uses direct connections when the SharedWorker API is unavailable', async ({ page, context, server }) => {
    await context.addInitScript(() => {
      Object.defineProperty(window, 'SharedWorker', { configurable: true, value: undefined })
    })
    const other = await context.newPage()
    await Promise.all([page.goto('/#/thread/alpha'), other.goto('/#/thread/beta')])
    await expect(draft(page)).toBeEnabled()
    await expect(draft(other)).toBeEnabled()
    expect(server.sessions).toHaveLength(2)
    for (const session of server.sessions) expectHandshake(session)
  })

  test('falls back when the worker script fails to load', async ({ page, context, server }) => {
    await context.addInitScript(() => {
      const MissingWorker = class extends SharedWorker {
        constructor() { super('/missing-shared-worker.js', { type: 'module' }) }
      }
      Object.defineProperty(window, 'SharedWorker', { configurable: true, value: MissingWorker })
    })
    const other = await context.newPage()
    await Promise.all([page.goto('/#/thread/alpha'), other.goto('/#/thread/beta')])
    await expect(status(page)).toHaveText('Connected', { timeout: 10_000 })
    await expect(status(other)).toHaveText('Connected', { timeout: 10_000 })
    await expect(draft(page)).toBeEnabled()
    expect(server.sessions).toHaveLength(2)
    for (const session of server.sessions) expectHandshake(session)
  })
})
