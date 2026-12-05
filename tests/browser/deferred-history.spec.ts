import { openSidebarOptions, expect, test, type Page } from '../fixtures/browser.ts'

const source = 'source'
const fork = 'fork'
const anchor = 'The paragraph currently being read.'
const paragraphs = 'History paragraph.\n\n'.repeat(30)
const log = 'Retained command log\n' + 'Long log line.\n'.repeat(7_000) + 'End of saved output'
const mcpText = 'Long MCP text. '.repeat(3_000)
const user = (id: string, text: string) => ({ id, type: 'userMessage', content: [{ type: 'text', text }] })
const agent = (id: string, text: string, phase = 'final_answer') => ({ id, type: 'agentMessage', text, phase })
const command = (id: string, output: string | null, exitCode = 0) => ({
  id, type: 'commandExecution', command: `echo ${id}`, status: exitCode ? 'failed' : 'completed',
  exitCode, durationMs: 18, aggregatedOutput: output,
})
const mcp = (id: string, content: string | null, structuredContent: object | null = null) => ({
  id, type: 'mcpToolCall', server: 'fixture', tool: id, status: 'completed',
  result: content == null ? null : { content: [{ type: 'text', text: content }], structuredContent },
})
const head = user('prompt', 'Initial prompt')
const final = agent('reply', `${paragraphs}${anchor}\n\n${paragraphs}Readable final response.`)
const brief = [head, final]
const intermediate = user('steer', 'Intermediate instruction')
const commentary = agent('interim', 'Intermediate response', 'commentary')
const entries = [head, commentary, command('saved-command', null), intermediate, mcp('text', null),
  command('failure', 'Failed output kept inline', 7), mcp('structured', 'Native MCP summary', { count: 42 }), final]
const deferred = new Set(['saved-command', 'text'])
const full = entries.map(item => item.id === 'saved-command' ? command(item.id, log)
  : item.id === 'text' ? mcp(item.id, mcpText) : item)
const makeTurn = (id: string, items: object[], itemsView = 'summary') =>
  ({ id, status: 'completed', error: null, items, itemsView })
const turn = makeTurn('latest', brief)
const offlineTurn = makeTurn('offline', [agent('offline-reply', 'Completed while offline')])
const older = makeTurn('older', [agent('old-reply', 'Archived previous history')])
const makePage = (data: object[], nextCursor: string | null = null) => ({ data, nextCursor })
type Frame = { method: string; params: Record<string, any> }

async function install(page: Page, { archive = false, compatibility = false, short = false, differential = false, additions = false } = {}) {
  const frames: Frame[] = []
  const incoming: string[] = []
  const pendingItems = new Map<string, (errorCode?: number) => void>()
  let pendingOutput: (() => void) | undefined
  let disconnect: (() => Promise<void>) | undefined
  let sendRequest: ((request: object) => void) | undefined
  const thread = {
    id: source, name: 'Saved conversation', cwd: '/work', modelProvider: 'fixture', path: '/work/rollout.jsonl',
    ephemeral: false, projectId: null, canAcceptDirectInput: true, status: { type: 'idle' },
  }
  const child = { ...thread, id: fork, name: 'Forked conversation', forkedFromId: source }
  await page.routeWebSocket('**/codex/ws', socket => {
    sendRequest = request => socket.send(JSON.stringify(request))
    disconnect = () => socket.close({ code: 1011, reason: 'fixture drop' })
    socket.onMessage(raw => {
      const frame = JSON.parse(String(raw))
      frames.push(frame)
      if (frame.id === undefined) return
      const reply = (result: unknown) => {
        const raw = JSON.stringify({ id: frame.id, result })
        incoming.push(raw)
        socket.send(raw)
      }
      const reject = (code: number) => socket.send(JSON.stringify({ id: frame.id, error: { code, message: 'fixture' } }))
      const { threadId, turnId, cursor, itemsView, sortDirection, itemIds, deferOutput, lastTurnId } = frame.params ?? {}
      const current = threadId === fork ? child : thread
      const itemPage = (items: typeof entries, next: string | null = null) => makePage(items.map(item => ({
        turnId, item, outputDeferred: deferred.has(item.id), startedAtMs: null, completedAtMs: null,
      })), next)
      switch (frame.method) {
        case 'initialize': return reply({ userAgent: 'fixture' })
        case 'project/list':
        case 'thread/loaded/list':
        case 'threadSection/list':
        case 'model/list':
        case 'experimentalFeature/list':
        case 'collaborationMode/list': return reply(makePage([]))
        case 'thread/list': return reply(makePage(frame.params.archived === archive ? [thread] : []))
        case 'thread/read': return reply({ thread: current, readState: null })
        case 'thread/resume':
          if (differential) {
            const reconnecting = frames.filter(frame => frame.method === 'thread/resume').length > 1
            expect(frame.params).toMatchObject({ excludeTurns: true,
              initialTurnsPage: { limit: reconnecting ? 1 : 25, sortDirection: 'desc', itemsView: 'summary' } })
            const newest = reconnecting && additions ? offlineTurn : turn
            return reply({ thread: current,
              initialTurnsPage: { ...makePage([newest], 'previous'), backwardsCursor: newest.id } })
          }
          expect(frame.params.initialTurnsPage).toEqual({ limit: 25, sortDirection: 'desc', itemsView: 'summary' })
          if (archive) return reject(-32600)
          return reply({ thread: current, initialTurnsPage: makePage(short
            ? ['fourth', 'third', 'second', 'first'].map(id => makeTurn(id, [agent(id, `Reply ${id}`)]))
            : [turn], 'previous') })
        case 'thread/turns/list': {
          expect(frame.params.limit).toBe(25)
          if (additions && sortDirection === 'asc') {
            expect({ cursor, itemsView }).toEqual({ cursor: 'latest', itemsView: 'summary' })
            return reply(makePage([turn, offlineTurn]))
          }
          if (itemsView === 'full') {
            expect(compatibility).toBe(true)
            return reply(cursor ? makePage([makeTurn('older', older.items, 'full')])
              : makePage([makeTurn('latest', full, 'full')], 'previous'))
          }
          expect(itemsView).toBe('summary')
          return reply(cursor ? makePage([older]) : makePage([turn], threadId === fork ? null : 'previous'))
        }
        case 'thread/items/list': {
          expect(deferOutput).toEqual({ commandExecution: true, mcpToolCall: true })
          expect(sortDirection).toBe('asc')
          if (compatibility) return reject(-32601)
          if (cursor === 'items-next') return reply(itemPage(entries.slice(4)))
          const respond = () => turnId === 'latest' ? reply(itemPage(entries.slice(0, 4), 'items-next'))
            : turnId === 'older' ? reply(itemPage(older.items))
              : turnId === 'offline' ? reply(itemPage(offlineTurn.items))
                : reply(itemPage([agent(turnId, `Reply ${turnId}`)]))
          pendingItems.set(`${threadId}:${turnId}`, errorCode => errorCode ? reject(errorCode) : respond())
          break
        }
        case 'thread/items/read': {
          expect(itemIds).toHaveLength(1)
          const item = full.find(item => item.id === itemIds[0])
          expect(item).toBeDefined()
          pendingOutput = () => reply(makePage([{ turnId, item, startedAtMs: null, completedAtMs: null }]))
          break
        }
        case 'thread/fork':
          expect(lastTurnId).toBe('latest')
          return reply({ thread: child, model: 'fixture', modelProvider: 'fixture' })
        case 'thread/name/set':
          expect(threadId).toBe(fork)
          child.name = frame.params.name
          return reply({})
        default: return reject(-32601)
      }
    })
  })
  return {
    frames, incoming, pendingItems,
    request(request: object) { sendRequest!(request) },
    runs: (method: string) => frames.filter(frame => frame.method === method),
    releaseItems(threadId = source, turnId = 'latest', errorCode?: number) {
      const key = `${threadId}:${turnId}`
      const respond = pendingItems.get(key)
      expect(respond).toBeDefined()
      pendingItems.delete(key)
      respond!(errorCode)
    },
    releaseOutput() {
      expect(pendingOutput).toBeDefined()
      pendingOutput!()
      pendingOutput = undefined
    },
    disconnect() { return disconnect!() },
  }
}

test.describe('', { tag: ['@history', '@protocol'] }, () => {
  test('restores ordered history around the visible mobile paragraph and reads only opened outputs', { tag: '@mobile' }, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 760 })
    const fixture = await install(page)
    await page.goto(`/#/thread/${source}`)
    const reading = page.getByText(anchor, { exact: true })
    await reading.evaluate(node => node.scrollIntoView({ block: 'center' }))
    await expect(reading).toBeInViewport({ ratio: 1 })
    const y = (await reading.boundingBox())!.y
    const forkHere = page.locator('[data-turn-id=latest]').getByRole('button', { name: 'Fork' })
    await expect(forkHere).toBeVisible()
    await expect.poll(() => fixture.pendingItems.has('source:latest')).toBe(true)
    expect(fixture.incoming.some(raw => raw.includes('End of saved output') || raw.includes(mcpText.slice(-100)))).toBe(false)
    fixture.releaseItems()
    expect(fixture.incoming.some(raw => raw.includes('End of saved output') || raw.includes(mcpText.slice(-100)))).toBe(false)
    expect(Math.abs((await reading.boundingBox())!.y - y)).toBeLessThan(3)
    const items = page.locator('[data-turn-id=latest] .turn-items article')
    await expect(items).toHaveText([
      /Initial prompt/, /Intermediate response/, /echo saved-command/, /Intermediate instruction/,
      /fixture · text · Completed/, /Exit code 7/, /fixture · structured · Completed/, /Readable final response/,
    ])
    expect(fixture.runs('thread/items/list').map(frame => frame.params.cursor)).toEqual([null, 'items-next'])
    expect(fixture.runs('thread/items/read')).toHaveLength(0)
    const success = items.nth(2)
    await expect(success).toContainText('Exit code 0')
    await expect(success).toContainText('Duration 18 ms')
    await expect(success.locator('summary')).toContainText('Show details')
    await success.locator('summary').click()
    await expect.poll(() => fixture.runs('thread/items/read').map(frame => frame.params.itemIds)).toEqual([['saved-command']])
    fixture.releaseOutput()
    await expect(success.getByLabel('Command output', { exact: true })).toContainText('End of saved output')
    await success.locator('summary').click()
    await success.locator('summary').click()
    const group = page.locator('[data-turn-id=latest] .operation-group')
    await expect(group.locator(':scope > summary')).toHaveText('3 operations')
    await expect(group).not.toHaveAttribute('open')
    await group.locator(':scope > summary').click()
    expect(fixture.runs('thread/items/read')).toHaveLength(1)
    await items.nth(5).locator('summary').click()
    await expect(items.nth(5).getByLabel('Command output', { exact: true })).toHaveText('Failed output kept inline')
    await items.nth(6).locator('summary').click()
    await expect(items.nth(6).getByLabel('MCP result', { exact: true })).toContainText('"count": 42')
    expect(fixture.runs('thread/items/read')).toHaveLength(1)

    await page.getByRole('button', { name: 'Load older turns' }).click()
    await expect(page.getByText('Archived previous history')).toBeAttached()
    await page.getByText('Archived previous history').scrollIntoViewIfNeeded()
    await expect.poll(() => fixture.pendingItems.has('source:older')).toBe(true)
    expect(fixture.runs('thread/items/list').filter(frame => frame.params.turnId === 'older')).toHaveLength(1)
    fixture.releaseItems(source, 'older')
    await expect(group).toHaveAttribute('open')
    await expect(items.nth(5).locator('details')).toHaveAttribute('open')

    await forkHere.click()
    const draft = page.getByRole('textbox', { name: 'Message' })
    await expect(page.locator('#title')).toHaveText('Fork: Saved conversation')
    await expect(draft).toBeDisabled()
    await expect.poll(() => fixture.pendingItems.has('fork:latest')).toBe(true)
    fixture.releaseItems(fork, 'latest', -32602)
    const retryForkItems = page.getByRole('button', { name: 'Retry saved items' })
    await expect(retryForkItems).toBeVisible()
    await expect(draft).toBeDisabled()
    const destinationPages = fixture.runs('thread/turns/list').filter(frame => frame.params.threadId === fork).length
    await retryForkItems.click()
    await expect.poll(() => fixture.pendingItems.has('fork:latest')).toBe(true)
    fixture.releaseItems(fork)
    await expect(draft).toBeEnabled()
    expect(fixture.runs('thread/turns/list').filter(frame => frame.params.threadId === fork)).toHaveLength(destinationPages + 1)
    expect(fixture.runs('thread/items/read')).toHaveLength(1)
    expect(fixture.runs('thread/fork')).toHaveLength(1)
  })

  test('prioritizes the newest visible turn and limits item list reads to two turns', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 950 })
    const fixture = await install(page, { short: true })
    await page.goto(`/#/thread/${source}`)
    const reads = () => fixture.runs('thread/items/list').map(frame => frame.params.turnId)
    await expect.poll(reads).toEqual(['fourth', 'third'])
    const fourth = page.locator('[data-turn-id=fourth]')
    const response = fourth.locator('[data-type=agentMessage]')
    const turnFooter = fourth.locator('.turn-footer')
    await expect(turnFooter).toBeVisible()
    await expect(fourth.getByText('Loading saved items…')).toBeVisible()
    await expect(response).toHaveCSS('padding-block-end', '10.4px')
    fixture.releaseItems(source, 'third')
    await expect.poll(reads).toEqual(['fourth', 'third', 'second'])
    fixture.releaseItems(source, 'fourth', -32602)
    await expect.poll(reads).toEqual(['fourth', 'third', 'second', 'first'])
    await expect(fourth.getByRole('button', { name: 'Retry saved items' })).toBeVisible()
    await expect(response).toHaveCSS('padding-block-end', '10.4px')
    await fourth.getByRole('button', { name: 'Retry saved items' }).click()
    await expect(fourth.getByText('Loading saved items…')).toBeVisible()
    expect(reads()).toHaveLength(4)

    await page.setViewportSize({ width: 1280, height: 400 })
    await page.locator('#scroll').evaluate(node => { node.scrollTop = 0 })
    await expect(fourth).not.toBeInViewport()
    fixture.releaseItems(source, 'second')
    await expect.poll(reads).toEqual(['fourth', 'third', 'second', 'first', 'fourth'])
    fixture.releaseItems(source, 'first')
    fixture.releaseItems(source, 'fourth')
  })

  test('retries only the affected read after reconnecting or timing out', { tag: '@connection' }, async ({ page }) => {
    await page.clock.install()
    const fixture = await install(page)
    await page.goto(`/#/thread/${source}`)
    await expect.poll(() => fixture.pendingItems.has('source:latest')).toBe(true)
    await fixture.disconnect()
    const retry = page.getByRole('button', { name: 'Retry saved items' })
    await expect(retry).toBeAttached()
    await (await openSidebarOptions(page)).getByRole('button', { name: 'Reconnect', exact: true }).click()
    await expect(page.locator('#status .connection-state-label')).toHaveText('Connected')
    await expect(retry).toBeVisible()
    expect(fixture.runs('thread/items/list')).toHaveLength(1)
    await retry.click()
    await expect.poll(() => fixture.runs('thread/items/list')).toHaveLength(2)
    fixture.releaseItems()
    const tool = page.locator('[data-type=mcpToolCall]').first()
    const group = page.locator('.operation-group')
    await group.locator(':scope > summary').click()
    await tool.locator('summary').click()
    await expect.poll(() => fixture.runs('thread/items/read')).toHaveLength(1)
    await page.clock.fastForward(31_000)
    const retryDetails = tool.getByRole('button', { name: 'Retry details' })
    await expect(retryDetails).toBeVisible()
    expect(fixture.runs('thread/turns/list')).toHaveLength(0)
    await retryDetails.click()
    await expect.poll(() => fixture.runs('thread/items/read')).toHaveLength(2)
    fixture.releaseOutput()
    await expect(tool.getByLabel('MCP result', { exact: true })).toContainText(mcpText.slice(0, 100))
    await fixture.disconnect()
    await (await openSidebarOptions(page)).getByRole('button', { name: 'Reconnect', exact: true }).click()
    await expect.poll(() => fixture.pendingItems.has('source:latest')).toBe(true)
    fixture.releaseItems()
    await group.locator(':scope > summary').click()
    await tool.locator('summary').click()
    await expect(tool.getByLabel('MCP result', { exact: true })).toBeVisible()
    expect(fixture.runs('thread/items/read')).toHaveLength(2)
  })

  test('opens archived summary history and uses full pages only after method-not-found', { tag: '@threads' }, async ({ page }) => {
    const fixture = await install(page, { archive: true, compatibility: true })
    await page.goto(`/#/thread/${source}`)
    await expect(page.getByText('Intermediate instruction')).toBeAttached()
    expect(fixture.runs('thread/turns/list').map(frame => frame.params.itemsView)).toEqual(['summary', 'full'])
    expect(fixture.runs('thread/items/list')).toHaveLength(1)
    await expect(page.getByRole('button', { name: 'Send' })).toBeDisabled()
    await page.getByRole('button', { name: 'Load older turns' }).click()
    await expect(page.getByText('Archived previous history')).toBeAttached()
    expect(fixture.runs('thread/turns/list').map(frame => frame.params.itemsView)).toEqual(['summary', 'full', 'full'])
    expect(fixture.runs('thread/items/list')).toHaveLength(1)
  })


  test('hydrates an archived turn from its summary and keeps the composer read-only', { tag: ['@threads', '@composer'] }, async ({ page }) => {
    const fixture = await install(page, { archive: true })
    await page.goto(`/#/thread/${source}`)
    await expect(page.getByText('Readable final response.', { exact: true })).toBeInViewport()
    await expect(page.getByText('Intermediate instruction')).toHaveCount(0)
    await expect.poll(() => fixture.pendingItems.has('source:latest')).toBe(true)
    fixture.releaseItems()
    await expect(page.getByText('Intermediate instruction')).toBeAttached()
    await expect(page.getByRole('button', { name: 'Send' })).toBeDisabled()
    expect(fixture.runs('thread/turns/list').map(frame => frame.params.itemsView)).toEqual(['summary'])
    expect(fixture.runs('thread/items/read')).toHaveLength(0)
  })


  test('enables a pending mobile approval after deferred history reveals the command', { tag: ['@approvals-subagents', '@mobile'] }, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 760 })
    const fixture = await install(page)
    await page.goto('/#/thread/source')
    await expect.poll(() => fixture.pendingItems.has('source:latest')).toBe(true)
    fixture.request({
      id: 'deferred-approval', method: 'item/commandExecution/requestApproval',
      params: { threadId: source, turnId: 'latest', itemId: 'saved-command', availableDecisions: ['accept'] },
    })
    const dialog = page.getByRole('dialog', { name: 'Command approval' })
    const approve = dialog.getByRole('radio', { name: 'Approve once' })
    const confirm = dialog.getByRole('button', { name: 'Confirm decision' })
    await expect(approve).toBeHidden()
    await expect(confirm).toBeDisabled()

    fixture.releaseItems()
    await expect(dialog.getByLabel('Approval details')).toContainText('echo saved-command')
    await expect(approve).toBeVisible()
    await expect(approve).not.toBeChecked()
    await expect(confirm).toBeDisabled()
    await approve.check()
    await confirm.click()
    await expect.poll(() => fixture.frames.filter(frame => 'id' in frame && frame.id === 'deferred-approval'))
      .toEqual([{ id: 'deferred-approval', result: { decision: 'accept' } }])
  })

  for (const additions of [false, true]) {
    test(`keeps reading position and open output on reconnect ${additions ? 'with additional turns' : 'with unchanged history'}`, { tag: '@connection' }, async ({ page }) => {
      const fixture = await install(page, { differential: true, additions })
      await page.goto(`/#/thread/${source}`)
      await expect.poll(() => fixture.pendingItems.has('source:latest')).toBe(true)
      fixture.releaseItems()
      const command = page.locator('[data-type=commandExecution]').first()
      await command.locator('summary').click()
      await expect.poll(() => fixture.runs('thread/items/read')).toHaveLength(1)
      fixture.releaseOutput()
      const output = command.getByLabel('Command output', { exact: true })
      await expect(output).toContainText('End of saved output')
      await output.evaluate(node => { node.scrollTop = 140 })

      const loadOlder = page.getByRole('button', { name: 'Load older turns' })
      await loadOlder.click()
      const older = page.getByText('Archived previous history', { exact: true })
      await older.evaluate(node => node.scrollIntoView({ block: 'center' }))
      await expect.poll(() => fixture.pendingItems.has('source:older')).toBe(true)
      fixture.releaseItems(source, 'older')
      await expect(older).toBeInViewport()
      const checkpoints = () => page.evaluate(() => ({
        top: document.querySelector('#scroll')!.scrollTop,
        outputTop: document.querySelector('[data-type=commandExecution] [aria-label="Command output"]')!.scrollTop,
      }))
      const before = await checkpoints()
      const conversationCalls = () => fixture.frames.filter(({ method }) =>
        method === 'thread/resume' || method.startsWith('thread/turns/') || method.startsWith('thread/items/'))
      const count = conversationCalls().length
      const oldNode = await older.elementHandle()
      const outputNode = await output.elementHandle()
      await fixture.disconnect()
      await expect(older).toBeInViewport()
      await (await openSidebarOptions(page)).getByRole('button', { name: 'Reconnect', exact: true }).click()
      await expect(page.locator('#status .connection-state-label')).toHaveText('Connected')
      await expect(older).toBeInViewport()
      expect(await oldNode!.evaluate(node => node.isConnected)).toBe(true)
      expect(await outputNode!.evaluate(node => node.isConnected)).toBe(true)
      await expect(command.locator('details')).toHaveAttribute('open')
      await expect(output).toContainText('End of saved output')
      expect(await checkpoints()).toEqual(before)
      await expect(page.getByText('Completed while offline', { exact: true })).toHaveCount(additions ? 1 : 0)
      expect(conversationCalls().slice(count)).toMatchObject([
        { method: 'thread/resume', params: { threadId: source, excludeTurns: true, initialTurnsPage: { limit: 1 } } },
        ...(additions ? [{ method: 'thread/turns/list', params: { threadId: source, cursor: 'latest', sortDirection: 'asc' } }] : []),
      ])
    })
  }

  test('follows a new summary and lazy Items when reconnect starts at the end', { tag: '@connection' }, async ({ page }) => {
    const fixture = await install(page, { differential: true, additions: true })
    await page.goto(`/#/thread/${source}`)
    await expect.poll(() => fixture.pendingItems.has('source:latest')).toBe(true)
    fixture.releaseItems()
    const scroll = page.locator('#scroll')
    await expect(page.getByText('Intermediate instruction')).toBeAttached()
    await scroll.evaluate(node => { node.scrollTop = node.scrollHeight })
    await fixture.disconnect()
    await (await openSidebarOptions(page)).getByRole('button', { name: 'Reconnect', exact: true }).click()
    await expect(page.locator('#status .connection-state-label')).toHaveText('Connected')
    const reply = page.getByText('Completed while offline', { exact: true })
    await expect(reply).toBeInViewport()
    await expect.poll(() => fixture.pendingItems.has('source:offline')).toBe(true)
    fixture.releaseItems(source, 'offline')
    await expect.poll(() => scroll.evaluate(node => node.scrollHeight - node.scrollTop - node.clientHeight)).toBeLessThan(2)
    await expect(reply).toBeInViewport()
    expect(fixture.runs('thread/items/list').map(frame => frame.params.turnId)).toEqual(['latest', 'latest', 'offline'])
  })
})
