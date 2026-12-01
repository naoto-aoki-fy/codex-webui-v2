import { replySqlite, replyToThreadCandidates } from '../fixtures/thread-candidates.ts'
import { expect, test, type Locator } from '@playwright/test'
import { fastModel, modes, otherModel } from '../fixtures/composer.ts'

async function expectFooterPosition(message: Locator, bodySelector: string, singleLine: boolean) {
  await expect(message.locator('.message-footer')).toBeVisible()
  const layout = await message.evaluate((node, bodySelector) => {
    const body = node.querySelector(bodySelector)!
    const footer = node.querySelector('.message-footer')!
    const { left, right, top } = footer.getBoundingClientRect()
    const bounds = body.getBoundingClientRect()
    const controls = [...footer.querySelectorAll('button, :scope > span')].filter(control => control.getClientRects().length)
    return {
      outside: body.nextElementSibling === footer && top >= bounds.bottom,
      leftOffset: left - bounds.left,
      controls: controls.map(control => {
        const rect = control.getBoundingClientRect()
        return { left: rect.left - left, right: right - rect.right, center: (rect.top + rect.bottom) / 2 }
      }),
    }
  }, bodySelector)
  expect(layout.outside).toBe(true)
  expect(layout.leftOffset).toBeCloseTo(0)
  const [copy, ...metadata] = layout.controls
  expect(copy!.left).toBeCloseTo(0)
  expect(metadata.length).toBeGreaterThan(0)
  for (const control of layout.controls) expect(control.right).toBeGreaterThanOrEqual(-1)
  if (singleLine) {
    for (const [index, control] of metadata.entries()) {
      expect(control.center).toBeCloseTo(copy!.center, 0)
      expect(control.left).toBeGreaterThan(layout.controls[index]!.left)
    }
  } else {
    expect(metadata.some(control => control.center > copy!.center + 10)).toBe(true)
  }
}

test('shows native item times while recovery runs and keeps historical attribution separate', async ({ page }) => {
  const id = '00000000-0000-4000-a000-000000000001'
  const sourceId = '00000000-0000-4000-a000-000000000002'
  const ms = 1795916535492
  const longModel = 'very-long-historical-model-'.repeat(4)
  const thread = { id, name: 'Metadata fixture', cwd: '/workspace', status: { type: 'idle' },
    path: '/history/rollout.jsonl', historyMode: 'paginated', forkedFromId: sourceId }
  const visit = (id: string, text: string, start: number) =>
    ({ id, type: 'agentMessage', text, startedAtMs: start, completedAtMs: start + 1 })
  const turn = {
    id: 'recent', status: 'completed', itemsView: 'full', error: null, items: [
      { id: 'user', type: 'userMessage', startedAtMs: ms, content: [{ type: 'text', text: 'Original prompt' }] },
      visit('intermediate', 'Intermediate reply', ms + 1),
      visit('reply', 'Final reply', ms + 3),
    ],
  }
  const older = { ...turn, id: 'older', items: [visit('archived-reply', 'Older reply', ms - 8)] }
  let release: (() => void) | undefined
  let reject = false
  let hold = true
  let requests: string[][] = []
  const route = '**/codex/ws'
  await page.routeWebSocket(route, socket => {
    socket.onMessage(raw => {
      const frame = JSON.parse(String(raw))
      if (frame.id === undefined) return
      const reply = (result: unknown) => socket.send(JSON.stringify({ id: frame.id, result }))
      const fail = () => socket.send(JSON.stringify({ id: frame.id, error: { code: -32602, message: 'fixture' } }))
      switch (frame.method) {
        case 'initialize': return reply({ userAgent: 'fixture', codexHome: '/history', platformFamily: 'unix', platformOs: 'linux' })
        case 'thread/list': return reply({ data: [thread], nextCursor: null })
        case 'thread/resume': return reply({ thread, model: fastModel.model,
          reasoningEffort: 'medium', initialTurnsPage: { data: [turn], nextCursor: 'older' } })
        case 'thread/read': return reply({ thread })
        case 'thread/turns/list': return reply({ data: [older], nextCursor: null })
        case 'model/list': return reply({ data: [fastModel, otherModel], nextCursor: null })
        case 'collaborationMode/list': return reply({ data: modes })
        case 'command/exec': {
          expect(frame.params.sandboxPolicy).toEqual({ type: 'dangerFullAccess' })
          const args = JSON.parse(frame.params.command[4])
          if (typeof args.archived === 'boolean') {
            return replyToThreadCandidates(socket, { id: frame.id, processId: frame.params.processId },
              args, [{ ...thread, createdAt: 1 }])
          }
          if (args.feature) {
            return replySqlite(socket, { id: frame.id, processId: frame.params.processId }, { status: 'unsupported' })
          }
          requests.push(args.turns.map((turn: { id: string }) => turn.id))
          const send = () => {
            if (reject) return fail()
            const value = { version: 1, threadId: id, status: 'ok', indexUsed: false, source: 'a'.repeat(64),
              incompleteLineage: true,
              turns: args.turns.map((turn: { id: string; items: Record<string, string> }) => ({
                id: turn.id, ownerId: sourceId, inherited: true,
                items: Object.keys(turn.items).filter(id => id !== 'user').map(id => ({
                  id, timestamp: null, model: { status: 'recorded', value: id === 'intermediate' ? longModel : '<historical-model>' },
                  effort: id === 'reply' ? { status: 'recorded', value: 'none' } : { status: 'unavailable' },
                })),
              })) }
            socket.send(JSON.stringify({ method: 'command/exec/outputDelta', params: {
              processId: frame.params.processId, stream: 'stdout', capReached: false,
              deltaBase64: Buffer.from(JSON.stringify(value)).toString('base64'),
            } }))
            reply({ exitCode: 0, stdout: '', stderr: '' })
          }
          if (hold) release = send
          else send()
          return
        }
        default: return fail()
      }
    })
  })

  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto('/')
  await page.getByRole('link', { name: /^Metadata fixture/ }).click()
  await expect(page.getByText('Recovering historical metadata…')).toBeVisible()
  const draft = page.getByRole('textbox', { name: 'Message' })
  await draft.fill('Draft while recovering')
  await expect(draft).toBeFocused()
  const userMessage = page.locator('[data-type=userMessage]')
  const user = userMessage.locator('time')
  await expect(user).toHaveAttribute('datetime', new Date(ms).toISOString())
  const replies = page.locator('[data-type=agentMessage]')
  await expect(replies.nth(0).locator('time')).toHaveAttribute('datetime', new Date(ms + 2).toISOString())
  await expect(replies.nth(1).locator('time')).toHaveAttribute('datetime', new Date(ms + 4).toISOString())
  await expect.poll(() => !!release).toBe(true)
  hold = false
  release!()
  await expect(replies.nth(0)).toContainText('Effort: unavailable')
  await expect(replies.nth(1)).toContainText('Effort: none')
  await expect(replies.nth(1)).toContainText('Recorded model: <historical-model>')
  await expect(replies.nth(1)).toContainText('Inherited')
  await expectFooterPosition(userMessage, '.user-content', true)
  await expectFooterPosition(replies.nth(1), ':scope > .markdown', true)
  const bubble = (await userMessage.locator('.user-content').boundingBox())!
  const lane = (await page.locator('.turn-items').boundingBox())!
  expect(lane.x + lane.width - (bubble.x + bubble.width)).toBeCloseTo(8)
  const metadata = page.locator('#history-metadata-summary')
  await expect(metadata).toHaveText('Historical metadata unavailable')
  await expect(page.getByText('Some inherited history could not be read.')).toBeHidden()
  await expect(draft).toBeFocused()
  await expect(draft).toHaveValue('Draft while recovering')
  await page.getByLabel('Attachments', { exact: true }).click()
  await page.getByRole('button', { name: 'Execution settings', exact: true }).click()
  const settings = page.getByRole('dialog', { name: 'Execution settings' })
  await settings.getByLabel('Model', { exact: true }).selectOption(otherModel.id)
  await settings.getByLabel('Reasoning effort', { exact: true }).selectOption('high')
  await settings.getByRole('button', { name: 'Done' }).click()
  await expect(replies.nth(1)).toContainText('Recorded model: <historical-model>')
  await expect(replies.nth(1)).toContainText('Effort: none')
  const timeButton = replies.nth(1).locator('.message-time')
  await timeButton.click()
  await expect(timeButton).toHaveAttribute('aria-pressed', 'true')
  await page.getByRole('button', { name: 'Load older turns' }).click()
  await expect(page.getByText('Older reply')).toBeVisible()
  await expect.poll(() => requests.at(-1)).toEqual(['older'])
  await expect(page.locator('[data-type=agentMessage]').last().locator('.message-time')).toHaveAttribute('aria-pressed', 'true')

  await page.setViewportSize({ width: 360, height: 800 })
  const intermediate = replies.filter({ hasText: 'Intermediate reply' })
  await expect(intermediate).toContainText(longModel)
  for (const message of [userMessage, intermediate]) {
    const time = message.locator('.message-time')
    const clock = await time.innerText()
    await time.click()
    await expect(time).toHaveAttribute('aria-pressed', 'true')
    await expect(time).toHaveText((await time.getAttribute('aria-label'))!)
    await expect(time).not.toHaveText(clock)
  }
  await expectFooterPosition(userMessage, '.user-content', true)
  await expectFooterPosition(intermediate, ':scope > .markdown', false)
  expect(await page.evaluate(() => {
    const history = document.querySelector('.scroll')!
    return [document.documentElement, history].map(node => node.scrollWidth - node.clientWidth)
  })).toEqual([0, 0])

  reject = true
  requests = []
  await metadata.click()
  await expect(page.getByText('Some inherited history could not be read.')).toBeVisible()
  await page.getByRole('button', { name: 'Refresh historical metadata' }).click()
  await expect(page.getByText(/App Server rejected the outside-sandbox/)).toBeVisible()
  await expect(user).toHaveAttribute('datetime', new Date(ms).toISOString())
  await expect(page.locator('[data-type=agentMessage]').last()).toContainText('Recorded model: unavailable')
  expect(requests).toHaveLength(1)

  reject = false
  await page.reload()
  await expect(draft).toHaveValue('Draft while recovering')
  await expect(page.locator('[data-type=agentMessage]').last()).toContainText('Effort: none')
  await expect(page.locator('[data-type=agentMessage]').last()).toContainText('Recorded model: <historical-model>')
})

test('shares live turn evidence across streaming responses and retires it on navigation and completion', async ({ page }) => {
  const ids = ['00000000-0000-4000-a000-000000000001', '00000000-0000-4000-a000-000000000002']
  const threads = ids.map((id, index) => ({ id, name: index ? 'Other conversation' : 'Live conversation',
    cwd: '/workspace', path: `/history/${id}.jsonl`, historyMode: 'paginated', status: { type: 'idle' } }))
  const turnId = 'same-turn-id'
  const inProgress = { id: turnId, status: 'inProgress', itemsView: 'full', error: null, items: [] }
  const first = { id: 'first', type: 'agentMessage', text: 'First streaming reply', startedAtMs: 1795916535492 }
  const second = { ...first, id: 'second', text: 'Second streaming reply' }
  const turns = new Map<string, object>()
  const attempts = new Map<string, number>()
  let hold = true
  let held: (() => void) | undefined
  let notify: (method: string, params: object) => void
  const recorded = (value: string) => ({ status: 'recorded', value })
  await page.routeWebSocket('**/codex/ws', socket => {
    notify = (method, params) => socket.send(JSON.stringify({ method, params }))
    socket.onMessage(raw => {
      const frame = JSON.parse(String(raw))
      if (frame.id === undefined) return
      const reply = (result: unknown) => socket.send(JSON.stringify({ id: frame.id, result }))
      const thread = threads.find(thread => thread.id === frame.params?.threadId) ?? threads[0]!
      switch (frame.method) {
        case 'initialize': return reply({ userAgent: 'fixture', codexHome: '/history', platformFamily: 'unix', platformOs: 'linux' })
        case 'thread/list': return reply({ data: threads, nextCursor: null })
        case 'thread/resume': return reply({ thread, model: fastModel.model, reasoningEffort: 'medium',
          initialTurnsPage: { data: turns.has(thread.id) ? [turns.get(thread.id)] : [], nextCursor: null } })
        case 'thread/read': return reply({ thread })
        case 'model/list': return reply({ data: [fastModel], nextCursor: null })
        case 'collaborationMode/list': return reply({ data: modes })
        case 'command/exec/terminate': return reply({})
        case 'command/exec': {
          const args = JSON.parse(frame.params.command[4])
          const command = { id: frame.id, processId: frame.params.processId }
          if (typeof args.archived === 'boolean') return replyToThreadCandidates(socket, command, args,
            threads.map(thread => ({ ...thread, createdAt: 1 })))
          if (args.feature) return replySqlite(socket, command, { status: 'unsupported' })

          const value = { version: 1, threadId: args.threadId, status: 'ok', source: 'a'.repeat(64),
            indexUsed: false, turns: [] as object[], inProgress: undefined as object | null | undefined }
          if (args.inProgressTurnId) {
            expect(args.inProgressTurnId).toBe(turnId)
            expect(args.turns).toEqual([])
            const attempt = (attempts.get(args.threadId) ?? 0) + 1
            attempts.set(args.threadId, attempt)
            value.inProgress = args.threadId === ids[0] && attempt === 1 ? null : { id: turnId,
              model: recorded(args.threadId === ids[0] ? 'gpt-6.2-astra' : 'other-thread-model'), effort: recorded('high') }
          } else {
            value.turns.push({ id: turnId, ownerId: args.threadId, inherited: false,
              items: [{ id: 'first', timestamp: null, model: recorded('completed-model'), effort: recorded('low') }] })
          }
          const send = () => {
            notify('command/exec/outputDelta', { processId: command.processId, stream: 'stdout', capReached: false,
              deltaBase64: Buffer.from(JSON.stringify(value)).toString('base64') })
            reply({ exitCode: 0, stdout: '', stderr: '' })
          }
          if (hold && args.threadId === ids[0] && args.inProgressTurnId) held = send
          else send()
          return
        }
        default: return socket.send(JSON.stringify({ id: frame.id, error: { code: -32601, message: 'fixture' } }))
      }
    })
  })

  await page.goto('/')
  await page.getByRole('link', { name: /^Live conversation/ }).click()
  await page.getByRole('textbox', { name: 'Message' }).fill('Local draft')
  await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeEnabled()
  turns.set(ids[0]!, { ...inProgress, items: [first, second] })
  notify!('turn/started', { threadId: ids[0], turn: inProgress })
  await expect.poll(() => attempts.get(ids[0]!)).toBe(1)
  const replies = page.locator('[data-type=agentMessage]')
  await expect(replies).toHaveCount(0)
  notify!('item/agentMessage/delta', { threadId: ids[0], turnId, itemId: first.id, delta: first.text })
  await expect(replies.first()).toContainText(first.text)
  await expect(replies.first()).not.toContainText('Turn model:')
  hold = false
  held!()
  held = undefined
  await expect(replies.first()).toContainText('Turn model: gpt-6.2-astra')
  await expect(replies.first()).toContainText('Turn effort: high')
  notify!('item/agentMessage/delta', { threadId: ids[0], turnId, itemId: second.id, delta: second.text })
  await expect(replies.nth(1)).toContainText('Turn model: gpt-6.2-astra')
  await expect(replies.nth(1)).toContainText('Turn effort: high')
  await expect(replies.nth(1).locator('time')).not.toBeVisible()
  expect(attempts.get(ids[0]!)).toBe(2)

  const completedFirst = { ...first, completedAtMs: first.startedAtMs + 1 }
  notify!('item/completed', { threadId: ids[0], turnId, item: completedFirst })
  await expect(replies.first().locator('time')).toBeVisible()
  await expect(replies.first()).toContainText('Turn effort: high')

  notify!('model/rerouted', { threadId: ids[0], turnId, fromModel: 'gpt-6.2-astra', toModel: 'reroute' })
  await expect(replies.nth(1)).toContainText('Turn model: conflicting evidence')
  await expect(replies.nth(1)).toContainText('Turn effort: high')

  hold = true
  await page.locator('#history-metadata-summary').click()
  await page.getByRole('button', { name: 'Refresh historical metadata' }).click()
  await expect.poll(() => !!held).toBe(true)
  await expect(replies.first()).not.toContainText('Turn model:')
  turns.set(ids[1]!, { ...inProgress, items: [{ ...first, text: 'Other conversation reply' }] })
  await page.getByRole('link', { name: /^Other conversation/ }).click()
  await expect(replies.first()).toContainText('Turn model: other-thread-model')
  held!()
  await expect(replies.first()).not.toContainText('gpt-6.2-astra')

  hold = false
  await page.getByRole('link', { name: /^Running Live conversation/ }).click()
  await expect(replies.nth(1)).toContainText('Turn model: conflicting evidence')
  await page.reload()
  await expect(replies.nth(1)).toContainText('Turn model: gpt-6.2-astra')
  await expect(replies.nth(1)).toContainText('Turn effort: high')

  hold = true
  held = undefined
  await page.locator('#history-metadata-summary').click()
  await page.getByRole('button', { name: 'Refresh historical metadata' }).click()
  await expect.poll(() => !!held).toBe(true)
  const finished = { ...inProgress, status: 'completed', items: [completedFirst, second] }
  turns.set(ids[0]!, finished)
  notify!('turn/completed', { threadId: ids[0], turn: finished })
  await expect(replies.first()).toContainText('Recorded model: completed-model')
  held!()
  await expect(replies.first()).toContainText('Effort: low')
  await expect(replies.first().locator('time')).toHaveAttribute('datetime', new Date(first.startedAtMs + 1).toISOString())
  await expect(replies.nth(1)).toContainText('Recorded model: unavailable')
  await expect(replies.nth(1).locator('time')).not.toBeVisible()
  for (const label of ['Turn model:', 'Turn effort:', 'gpt-6.2-astra']) {
    await expect(replies.filter({ hasText: label })).toHaveCount(0)
  }
})
