import { replySqlite, replyToThreadCandidates } from '../fixtures/thread-candidates.ts'
import { openSidebarOptions, expect, test, type Locator } from '../fixtures/browser.ts'
import { fastModel, modes, otherModel } from '../fixtures/composer.ts'
import type { Field } from '../../src/history/metadata.ts'

const noModeRecord = 'Default / Plan: No Record'
const inconsistentModeRecord = 'Default / Plan: Record inconsistency'

async function expectModeNotice(turn: Locator, message?: string) {
  const notice = turn.locator('.turn-mode-notice:visible')
  await expect(notice).toHaveCount(message ? 1 : 0)
  if (message) await expect(turn.locator(':scope > .turn-footer + .turn-mode-notice:visible')).toHaveText(message)
}

async function expectFooterPosition(message: Locator, bodySelector: string, controlCount = 2, rowCount = 1) {
  await expect(message.locator('.message-footer')).toBeVisible()
  const layout = await message.evaluate((node, bodySelector) => {
    const body = node.querySelector(bodySelector)!
    const footer = node.querySelector('.message-footer')!
    const bounds = body.getBoundingClientRect()
    const controls = [...footer.querySelectorAll('button, :scope > span')].filter(control => control.getClientRects().length)
    return {
      outside: body.nextElementSibling === footer && footer.getBoundingClientRect().top >= bounds.bottom,
      rightAligned: node.matches('[data-type="userMessage"]'),
      controls: controls.map(control => {
        const rect = control.getBoundingClientRect()
        return { left: rect.left - bounds.left, right: bounds.right - rect.right, center: (rect.top + rect.bottom) / 2 }
      }),
    }
  }, bodySelector)
  expect(layout.outside).toBe(true)
  expect(layout.controls).toHaveLength(controlCount)
  let rows = 0
  for (const [index, control] of layout.controls.entries()) {
    const previous = layout.controls[index - 1]
    const next = layout.controls[index + 1]
    expect(control.left).toBeGreaterThanOrEqual(-1)
    expect(control.right).toBeGreaterThanOrEqual(-1)
    if (previous && Math.abs(previous.center - control.center) < 0.5) {
      expect(control.left).toBeGreaterThan(previous.left)
    } else {
      if (previous) expect(control.center).toBeGreaterThan(previous.center)
      if (!layout.rightAligned) expect(control.left).toBeCloseTo(0)
      rows++
    }
    if (layout.rightAligned && (!next || Math.abs(next.center - control.center) >= 0.5)) {
      expect(control.right).toBeCloseTo(0)
    }
  }
  expect(rows).toBe(rowCount)
}

test.describe('', { tag: '@history' }, () => {
  test('shows a response breakdown only when it differs from the turn footer', { tag: '@providers' }, async ({ page }) => {
    const id = '00000000-0000-4000-a000-000000000006'
    const thread = { id, name: 'Attribution fixture', cwd: '/workspace', createdAt: 1, status: { type: 'idle' },
      path: '/history/attribution.jsonl', historyMode: 'paginated' }
    const recorded = (value: string): Field => ({ status: 'recorded', value })
    const model = recorded('qwen-fixture')
    const missing = { status: 'unavailable' } as const
    const unspecified = { status: 'unspecified' } as const
    const conflict = { status: 'conflict' } as const
    const cases = [
      { id: 'same', attribution: { model, effort: missing }, responses: [{ model, effort: missing }, { model, effort: missing }],
        footer: ['qwen-fixture', 'unavailable'] },
      { id: 'high', attribution: { model, effort: recorded('high') },
        responses: [{ model, effort: recorded('high') }, { model, effort: missing }],
        footer: ['qwen-fixture', 'high'],
        breakdown: ['Model: qwen-fixture · Effort: high', 'Model: qwen-fixture · Effort: unavailable'] },
      { id: 'absent-fields', attribution: { model: missing, effort: missing }, responses: [{}],
        footer: ['unavailable', 'unavailable'] },
      { id: 'unspecified', attribution: { model, effort: unspecified }, responses: [{ model, effort: recorded('none') }],
        footer: ['qwen-fixture', 'unspecified'], breakdown: ['Model: qwen-fixture · Effort: none'] },
      { id: 'conflict', attribution: { model, effort: recorded('none') }, responses: [{ model, effort: conflict }],
        footer: ['qwen-fixture', 'none'], breakdown: ['Model: qwen-fixture · Effort: conflicting evidence'] },
      { id: 'different-model', attribution: { model: conflict, effort: recorded('none') },
        responses: [{ model, effort: recorded('none') }],
        footer: ['conflicting evidence', 'none'], breakdown: ['Model: qwen-fixture · Effort: none'] },
    ]
    const responseId = (turn: string, index: number) => `${turn}-response-${index}`
    const turns = cases.map(({ id, responses }) => ({ id, status: 'completed', itemsView: 'full',
      items: responses.map((_, index) => ({ id: responseId(id, index), type: 'agentMessage', text: '' })) }))
    const time = 1795916535492
    await page.routeWebSocket('**/codex/ws', socket => {
      socket.onMessage(raw => {
        const { id: requestId, method, params } = JSON.parse(String(raw))
        if (requestId === undefined) return
        const reply = (result: unknown) => socket.send(JSON.stringify({ id: requestId, result }))
        switch (method) {
          case 'initialize': return reply({ userAgent: 'fixture', codexHome: '/history', platformFamily: 'unix', platformOs: 'linux' })
          case 'thread/read': return reply({ thread })
          case 'thread/resume': return reply({ thread, initialTurnsPage: { data: turns, nextCursor: null } })
          case 'thread/list': return reply({ data: [thread], nextCursor: null })
          case 'command/exec': {
            const args = JSON.parse(params.command[4])
            const request = { id: requestId, processId: params.processId }
            if (typeof args.archived === 'boolean') return replyToThreadCandidates(socket, request, args, [thread])
            if (args.feature) return replySqlite(socket, request, { status: 'unsupported' })
            const targets = new Set(args.turns.map((turn: { id: string }) => turn.id))
            const value = {
              version: 1, status: 'ok', threadId: id, indexUsed: false, source: 'd'.repeat(64),
              turns: cases.filter(entry => targets.has(entry.id)).map(entry => ({
                id: entry.id, ownerId: id, inherited: false, attribution: entry.attribution,
                items: entry.responses.map((fields, index) => ({ id: responseId(entry.id, index), timestamp: time, ...fields })),
              })),
            }
            socket.send(JSON.stringify({ method: 'command/exec/outputDelta', params: {
              processId: params.processId, stream: 'stdout', capReached: false,
              deltaBase64: Buffer.from(JSON.stringify(value)).toString('base64'),
            } }))
            return reply({ exitCode: 0, stdout: '', stderr: '' })
          }
          default: return socket.send(JSON.stringify({ id: requestId, error: { code: -32601, message: 'fixture' } }))
        }
      })
    })
    await page.goto(`/#/thread/${id}`)
    for (const entry of cases) {
      const turn = page.locator(`[data-turn-id="${entry.id}"]`)
      // Wait for recovered metadata even when the footer already displays unavailable.
      await expect(turn.locator('[data-type=agentMessage] time').first()).toHaveAttribute('datetime', new Date(time).toISOString())
      await expectModeNotice(turn)
      const footer = turn.locator('.turn-footer')
      await expect(footer.locator('.turn-attribution-field > span:last-child')).toHaveText(entry.footer)
      const disclosure = footer.getByText('Model and effort by response', { exact: true })
      if (entry.breakdown) {
        await disclosure.click()
        await expect(footer.locator('li')).toHaveText(entry.breakdown)
      } else await expect(disclosure).toBeHidden()
    }
  })

  test('shows native item times while recovery runs and keeps historical attribution separate', { tag: ['@providers', '@protocol', '@mobile'] }, async ({ page }) => {
    const id = '00000000-0000-4000-a000-000000000001'
    const sourceId = '00000000-0000-4000-a000-000000000002'
    const ms = 1795916535492
    const longModel = 'very-long-historical-model-'.repeat(4)
    const thread = { id, name: 'Metadata fixture', cwd: '/workspace', status: { type: 'idle' },
      path: '/history/rollout.jsonl', historyMode: 'paginated', forkedFromId: sourceId, modelProvider: 'fixture-provider' }
    const visit = (id: string, text: string, start: number) =>
      ({ id, type: 'agentMessage', text, startedAtMs: start, completedAtMs: start + 1 })
    const turn = {
      id: 'recent', status: 'completed', itemsView: 'full', error: null, items: [
        { id: 'user', type: 'userMessage', startedAtMs: ms, content: [
          { type: 'text', text: 'Original prompt' },
          { type: 'text', text: 'First detail' },
          { type: 'text', text: 'Second detail' },
          { type: 'text', text: 'Third detail' },
        ] },
        visit('intermediate', 'Intermediate reply', ms + 1),
        visit('reply', 'Final reply', ms + 3),
      ],
    }
    const older = { ...turn, id: 'older', items: [
      { id: 'older-user', type: 'userMessage', startedAtMs: ms - 9, content: [{ type: 'text', text: 'Older prompt' }] },
      visit('archived-reply', 'Older reply', ms - 8),
    ] }
    let release: (() => void) | undefined
    let reject = false
    let hold = true
    let requests: string[][] = []
    const forkRequests: unknown[] = []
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
          case 'thread/fork':
            forkRequests.push(frame.params)
            return fail()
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
                  mode: turn.id === 'older' ? { status: 'recorded', value: 'plan' } : undefined,
                  attribution: {
                    model: turn.id === 'recent' ? { status: 'conflict' } : { status: 'recorded', value: '<historical-model>' },
                    effort: { status: 'recorded', value: 'none' },
                  },
                  items: Object.keys(turn.items).filter(id => turn.items[id] === 'agentMessage').map(id => ({
                    id, timestamp: null, model: { status: 'recorded', value: id === 'intermediate' ? longModel : '<historical-model>' },
                    effort: id !== 'intermediate' ? { status: 'recorded', value: 'none' } : { status: 'unavailable' },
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
    const userMessage = page.locator('[data-turn-id=recent] [data-type=userMessage]')
    const user = userMessage.locator('time')
    await expect(user).toHaveAttribute('datetime', new Date(ms).toISOString())
    const replies = page.locator('[data-type=agentMessage]')
    await expect(replies.nth(0).locator('time')).toHaveAttribute('datetime', new Date(ms + 2).toISOString())
    await expect(replies.nth(1).locator('time')).toHaveAttribute('datetime', new Date(ms + 4).toISOString())
    await expect.poll(() => !!release).toBe(true)
    hold = false
    release!()
    const footer = page.locator('[data-turn-id=recent] > .turn-footer')
    const breakdown = footer.locator('.response-attribution')
    await expect(footer).toContainText('Turn model: conflicting evidence')
    await expect(footer).toContainText('Effort: none')
    const fields = footer.locator('.turn-attribution-field')
    await expect(fields).toHaveText(['Turn model: conflicting evidence', 'Effort: none'])
    for (const [index, icon] of ['brain-ai', 'gauge'].entries()) {
      const marker = fields.nth(index).locator('.ui-icon[aria-hidden=true]')
      await expect(marker).toHaveAttribute('title', index ? 'Effort' : 'Model')
      await expect(marker).toHaveCSS('mask-image', new RegExp('/icons/' + icon + '\\.svg"\\)$'))
      await expect(fields.nth(index).locator('.visually-hidden')).toHaveText(index ? 'Effort:' : 'Turn model:')
    }
    await expect(footer).toContainText('Inherited')
    const fork = footer.getByRole('button', { name: 'Fork', exact: true })
    await expect(fork).toBeVisible()
    const layout = () => fork.evaluate(button => {
      const node = button.closest('.turn-footer')!
      const bounds = node.getBoundingClientRect()
      const copyRow = node.parentElement!.querySelector('.turn-items > [data-type="agentMessage"]:last-child > .message-footer')!
      const copyBounds = copyRow.querySelector('button[aria-label="Copy response"]')!.getBoundingClientRect()
      const forkBounds = button.getBoundingClientRect()
      const controls = [button, ...node.querySelectorAll('.turn-attribution > span')]
        .map(control => control.getBoundingClientRect())
      return {
        rowGap: bounds.top - copyRow.getBoundingClientRect().bottom,
        rem: parseFloat(getComputedStyle(document.documentElement).fontSize),
        tapSizes: [copyBounds.width, copyBounds.height, forkBounds.width, forkBounds.height],
        positions: controls.map(rect => ({ left: rect.left, center: (rect.top + rect.bottom) / 2 })),
        fits: controls.every(rect => rect.left >= bounds.left && rect.right <= bounds.right
          && rect.top >= bounds.top && rect.bottom <= bounds.bottom),
        detailsBelow: node.querySelector('.response-attribution')!.getBoundingClientRect().top
          >= Math.max(...controls.map(rect => rect.bottom)),
      }
    })
    const desktop = await layout()
    expect(desktop.rowGap).toBeCloseTo(0.4 * desktop.rem, 1)
    expect(desktop.tapSizes).toEqual([24, 24, 24, 24])
    await expect(replies.first()).toHaveCSS('padding-block-end', '10.4px')
    expect(desktop.fits).toBe(true)
    expect(desktop.detailsBelow).toBe(true)
    for (const [index, control] of desktop.positions.entries()) {
      expect(control.center).toBeCloseTo(desktop.positions[0]!.center)
      if (index) expect(control.left).toBeGreaterThan(desktop.positions[index - 1]!.left)
    }
    await expect(replies.filter({ hasText: 'Effort:' })).toHaveCount(0)
    await expect(breakdown).toBeVisible()
    await expect(breakdown.locator('li').first()).toBeHidden()
    await expectFooterPosition(userMessage, '.user-content', 5)
    await expectFooterPosition(replies.nth(1), ':scope > .markdown')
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
    await expect(footer).toContainText('Turn model: conflicting evidence')
    await expect(footer).toContainText('Effort: none')
    const timeButton = replies.nth(1).locator('.message-time')
    await timeButton.click()
    await expect(timeButton).toHaveAttribute('aria-pressed', 'true')
    await page.getByRole('button', { name: 'Load older turns' }).click()
    await expect(page.getByText('Older reply')).toBeVisible()
    await expect.poll(() => requests.at(-1)).toEqual(['older'])
    await expect(page.locator('[data-turn-id=older] .message-plan-mode')).toBeVisible()
    await expect(userMessage.locator('.message-plan-mode')).toBeHidden()
    await expect(page.locator('[data-type=agentMessage]').last().locator('.message-time')).toHaveAttribute('aria-pressed', 'true')

    await page.setViewportSize({ width: 320, height: 800 })
    const mobile = await layout()
    expect(mobile.rowGap).toBeCloseTo(0.4 * mobile.rem, 1)
    expect(mobile.tapSizes).toEqual([24, 24, 24, 24])
    expect(mobile.fits).toBe(true)
    expect(mobile.detailsBelow).toBe(true)
    await fork.press('Enter')
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await expect(page.locator('main .fork-feedback')).toContainText('Could not fork the conversation.')
    expect(forkRequests).toEqual([{ threadId: id, lastTurnId: turn.id, modelProvider: 'fixture-provider', excludeTurns: true }])
    await expect(fork).toBeFocused()
    await page.setViewportSize({ width: 360, height: 800 })
    const intermediate = replies.filter({ hasText: 'Intermediate reply' })
    await breakdown.getByText('Model and effort by response').click()
    await expect(breakdown.locator('li')).toHaveText([
      `Model: ${longModel} · Effort: unavailable`, 'Model: <historical-model> · Effort: none',
    ])
    await expect(page.locator('[data-turn-id=older] .response-attribution')).toBeHidden()
    for (const message of [userMessage, intermediate]) {
      const time = message.locator('.message-time')
      const clock = await time.innerText()
      await time.click()
      await expect(time).toHaveAttribute('aria-pressed', 'true')
      await expect(time).toHaveText((await time.getAttribute('aria-label'))!)
      await expect(time).not.toHaveText(clock)
    }
    await expectFooterPosition(userMessage, '.user-content', 5, 2)
    await expectFooterPosition(intermediate, ':scope > .markdown')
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
    await expect(footer).toContainText('Turn model: unavailable')
    expect(requests).toHaveLength(1)

    reject = false
    await page.reload()
    await expect(draft).toHaveValue('Draft while recovering')
    await expect(footer).toContainText('Effort: none')
    await expect(footer).toContainText('Turn model: conflicting evidence')
    await expect(footer).toContainText('Inherited')
  })

  test('shares live turn evidence across streaming responses and retires it on navigation and completion', { tag: ['@threads', '@providers', '@protocol', '@mobile'] }, async ({ page }) => {
    const ids = ['00000000-0000-4000-a000-000000000001', '00000000-0000-4000-a000-000000000002']
    const threads = ids.map((id, index) => ({ id, name: index ? 'Other conversation' : 'Live conversation',
      cwd: '/workspace', path: `/history/${id}.jsonl`, historyMode: 'paginated', status: { type: 'idle' } }))
    const turnId = 'same-turn-id'
    const completedModel = 'provider-name/gpt-long-context-reasoning-model-2026'
    const inProgress = { id: turnId, status: 'inProgress', itemsView: 'full', error: null, items: [] }
    const post = { id: 'user', type: 'userMessage', startedAtMs: 1795916535492,
      content: [{ type: 'text', text: 'Original user post', text_elements: [] }] }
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
              const selected = args.threadId === ids[0]
              value.inProgress = selected && attempt === 1 ? { id: turnId, mode: recorded('plan'),
                model: { status: 'unavailable' }, effort: { status: 'unavailable' } } : { id: turnId,
                model: recorded(selected ? 'gpt-6.2-astra' : 'other-thread-model'), effort: recorded('high'),
                mode: recorded(selected ? 'plan' : 'default') }
            } else {
              value.turns.push({ id: turnId, ownerId: args.threadId, inherited: false,
                attribution: { model: recorded(completedModel), effort: recorded('low') }, mode: recorded('plan'),
                items: [{ id: 'first', timestamp: null, model: recorded(completedModel), effort: recorded('low') }] })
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
    turns.set(ids[0]!, { ...inProgress, items: [post, first, second] })
    notify!('turn/started', { threadId: ids[0], turn: { ...inProgress, items: [post] } })
    await expect.poll(() => attempts.get(ids[0]!)).toBe(1)
    const replies = page.locator('[data-type=agentMessage]')
    const footer = page.locator('.turn-footer')
    await expect(replies).toHaveCount(0)
    notify!('item/agentMessage/delta', { threadId: ids[0], turnId, itemId: first.id, delta: first.text })
    await expect(replies.first()).toContainText(first.text)
    await expect(footer.locator('.turn-attribution')).toBeHidden()
    hold = false
    held!()
    held = undefined
    const badge = page.locator('.message-plan-mode')
    await expect(badge).toBeVisible()
    await expect(footer).toContainText('Turn model: gpt-6.2-astra')
    await expect(footer).toContainText('Effort: high')
    const fields = footer.locator('.turn-attribution-field')
    await expect(fields.locator(':scope > span:last-child')).toHaveText(['gpt-6.2-astra', 'high'])
    notify!('item/agentMessage/delta', { threadId: ids[0], turnId, itemId: second.id, delta: second.text })
    await expect(replies.nth(1)).toContainText(second.text)
    await expect(footer.getByText('Turn model: gpt-6.2-astra', { exact: true })).toHaveCount(1)
    await expect(replies.nth(1).locator('time')).not.toBeVisible()
    expect(attempts.get(ids[0]!)).toBe(2)

    const completedFirst = { ...first, completedAtMs: first.startedAtMs + 1 }
    notify!('item/completed', { threadId: ids[0], turnId, item: first, completedAtMs: completedFirst.completedAtMs })
    await expect(replies.first().locator('time')).toHaveAttribute('datetime', new Date(completedFirst.completedAtMs).toISOString())
    await expect(footer).toContainText('Effort: high')

    notify!('model/rerouted', { threadId: ids[0], turnId, fromModel: 'gpt-6.2-astra', toModel: 'reroute' })
    await expect(footer).toContainText('Turn model: conflicting evidence')
    await expect(footer).toContainText('Effort: high')

    hold = true
    await page.locator('#history-metadata-summary').click()
    await page.getByRole('button', { name: 'Refresh historical metadata' }).click()
    await expect.poll(() => !!held).toBe(true)
    await expect(footer.locator('.turn-attribution')).toBeHidden()
    turns.set(ids[1]!, { ...inProgress, items: [post, { ...first, text: 'Other conversation reply' }] })
    await page.getByRole('link', { name: /^Other conversation/ }).click()
    await expect(footer).toContainText('Turn model: other-thread-model')
    held!()
    await expect(footer).not.toContainText('gpt-6.2-astra')
    await expect(badge).toBeHidden()

    hold = false
    await page.getByRole('link', { name: /^Running Live conversation/ }).click()
    await expect(footer).toContainText('Turn model: conflicting evidence')
    await page.reload()
    await expect(footer).toContainText('Turn model: gpt-6.2-astra')
    await expect(footer).toContainText('Effort: high')
    await expect(badge).toBeVisible()

    hold = true
    held = undefined
    await page.locator('#history-metadata-summary').click()
    await page.getByRole('button', { name: 'Refresh historical metadata' }).click()
    await expect.poll(() => !!held).toBe(true)
    const finished = { ...inProgress, status: 'completed', items: [post, completedFirst, second] }
    turns.set(ids[0]!, finished)
    notify!('turn/completed', { threadId: ids[0], turn: finished })
    await expect(footer).toContainText(`Turn model: ${completedModel}`)
    held!()
    await expect(footer).toContainText('Effort: low')
    await expect(fields.locator(':scope > span:last-child')).toHaveText([completedModel, 'low'])
    await page.setViewportSize({ width: 320, height: 800 })
    const positions = await fields.evaluateAll(pairs => pairs.map(pair => {
      const bounds = pair.closest('.turn-footer')!.getBoundingClientRect()
      const field = pair.getBoundingClientRect()
      const icon = pair.querySelector('.ui-icon')!.getBoundingClientRect()
      const value = pair.lastElementChild!.getBoundingClientRect()
      return {
        top: field.top,
        aligned: Math.abs(icon.top + icon.height / 2 - value.top - value.height / 2) <= 1,
        fits: field.left >= bounds.left && field.right <= bounds.right,
        valueFollowsIcon: value.left > icon.right,
      }
    }))
    expect(positions.map(({ aligned, fits, valueFollowsIcon }) => [aligned, fits, valueFollowsIcon]))
      .toEqual([[true, true, true], [true, true, true]])
    expect(positions[1]!.top).toBeGreaterThan(positions[0]!.top)
    await expect(replies.first().locator('time')).toHaveAttribute('datetime', new Date(first.startedAtMs + 1).toISOString())
    await footer.getByText('Model and effort by response').click()
    await expect(footer.locator('li').nth(1)).toHaveText('Model: unavailable · Effort: unavailable')
    await expect(replies.nth(1).locator('time')).not.toBeVisible()
    for (const label of ['Turn model:', 'Effort:', 'gpt-6.2-astra']) {
      await expect(replies.filter({ hasText: label })).toHaveCount(0)
    }
  })

  test('retains metadata on a matching reconnect and recovers stable saved turns after a history source change', { tag: ['@connection', '@persistence', '@providers', '@protocol'] }, async ({ page }) => {
    await page.clock.install()
    const id = '00000000-0000-4000-a000-000000000018'
    const turnId = 'stable-turn'
    const turn = { id: turnId, status: 'completed', itemsView: 'full', error: null, items: [
      { id: 'prompt', type: 'userMessage', startedAtMs: 1795916535492, content: [{ type: 'text', text: 'Retained post' }] },
      { id: 'reply', type: 'agentMessage', text: 'Retained answer' },
    ] }
    let codexHome = '/history-a'
    let platformOs = 'linux'
    let sockets = 0
    let drop: (() => Promise<void>) | undefined
    let releaseResume: (() => void) | undefined
    let releaseOld: (() => void) | undefined
    let releaseNew: (() => void) | undefined
    let holdOld = false
    const reads: { home: string; path: string; turns: string[] }[] = []
    await page.routeWebSocket('**/codex/ws', socket => {
      const connection = ++sockets
      const home = codexHome
      const os = platformOs
      const thread = { id, name: 'Retained history mode', cwd: '/workspace', path: `${home}/rollout.jsonl`,
        historyMode: 'paginated', status: { type: 'idle' } }
      drop = () => socket.close({ code: 1011, reason: 'fixture drop' })
      socket.onMessage(raw => {
        const frame = JSON.parse(String(raw))
        if (frame.id === undefined) return
        const reply = (result: unknown) => socket.send(JSON.stringify({ id: frame.id, result }))
        const fail = () => socket.send(JSON.stringify({ id: frame.id, error: { code: -32601, message: 'fixture' } }))
        switch (frame.method) {
          case 'initialize': return reply({ userAgent: 'fixture', codexHome: home, platformFamily: 'unix', platformOs: os })
          case 'thread/list': return reply({ data: [thread], nextCursor: null })
          case 'thread/read': return reply({ thread })
          case 'thread/resume': {
            expect(frame.params).toMatchObject({ initialTurnsPage: { limit: connection === 1 ? 25 : 1 } })
            const send = () => reply({ thread, model: fastModel.model, reasoningEffort: 'medium',
              initialTurnsPage: { data: [turn], nextCursor: null, backwardsCursor: turnId } })
            if (connection === 3) releaseResume = send
            else send()
            return
          }
          case 'command/exec/terminate': return reply({})
          case 'command/exec': {
            const args = JSON.parse(frame.params.command[4])
            const command = { id: frame.id, processId: frame.params.processId }
            if (typeof args.archived === 'boolean') return replyToThreadCandidates(socket, command, args, [{ ...thread, createdAt: 1 }])
            if (args.feature) return replySqlite(socket, command, { status: 'unsupported' })
            reads.push({ home: args.codexHome, path: args.rolloutPath, turns: args.turns.map(({ id }: { id: string }) => id) })
            const value = home === '/history-a' ? 'plan' : 'default'
            const send = () => replySqlite(socket, command, {
              version: 1, threadId: id, status: 'ok', source: 'a'.repeat(64), indexUsed: false,
              turns: [{ id: turnId, ownerId: id, inherited: false, items: [], mode: { status: 'recorded', value } }],
            })
            if (connection === 3) releaseNew = send
            else if (holdOld) releaseOld = send
            else send()
            return
          }
          default: return fail()
        }
      })
    })

    await page.goto(`/#/thread/${id}`)
    const retained = page.locator(`[data-turn-id=${turnId}]`)
    const post = retained.locator('[data-type=userMessage]')
    const postNode = await post.elementHandle()
    const badge = post.locator('.message-plan-mode')
    const connected = page.locator('#status .connection-state-label')
    const reconnect = async () => (await openSidebarOptions(page)).getByRole('button', { name: 'Reconnect', exact: true }).click()
    await expect(badge).toBeVisible()
    await expectModeNotice(retained)
    const oldRead = { home: '/history-a', path: '/history-a/rollout.jsonl', turns: [turnId] }
    expect(reads).toEqual([oldRead])

    await drop!()
    await reconnect()
    await expect(connected).toHaveText('Connected')
    await page.clock.runFor(250)
    expect(reads).toEqual([oldRead])
    await expect(badge).toBeVisible()
    await expectModeNotice(retained)

    holdOld = true
    await page.locator('#history-metadata-summary').click()
    await page.getByRole('button', { name: 'Refresh historical metadata' }).click()
    await expect.poll(() => !!releaseOld).toBe(true)
    await expect(badge).toBeVisible()
    await expectModeNotice(retained)
    await drop!()
    codexHome = '/history-b'
    await reconnect()
    await expect.poll(() => !!releaseResume).toBe(true)
    await expect(badge).toBeHidden()
    await expectModeNotice(retained, noModeRecord)
    await page.clock.runFor(250)
    expect(reads).toEqual([oldRead, oldRead])
    expect(await postNode!.evaluate(node => node.isConnected)).toBe(true)

    releaseResume!()
    await expect.poll(() => !!releaseNew).toBe(true)
    expect(reads).toEqual([oldRead, oldRead, { home: '/history-b', path: '/history-b/rollout.jsonl', turns: [turnId] }])
    releaseOld!()
    await page.clock.runFor(250)
    await expect(badge).toBeHidden()
    await expectModeNotice(retained, noModeRecord)
    releaseNew!()
    await expectModeNotice(retained)
    await expect(badge).toBeHidden()

    await drop!()
    platformOs = 'unsupported'
    await reconnect()
    await expect(connected).toHaveText('Connected')
    await expectModeNotice(retained, noModeRecord)
    await expect(badge).toBeHidden()
    await page.clock.runFor(250)
    expect(reads).toHaveLength(3)
  })

  test('refresh replaces mode evidence only for verified saved history targets', { tag: ['@providers', '@protocol'] }, async ({ page }) => {
    const id = '00000000-0000-4000-a000-000000000017'
    const thread = { id, name: 'Refreshed execution mode', cwd: '/workspace', path: '/history/refresh-mode.jsonl',
      historyMode: 'paginated', status: { type: 'idle' } }
    const turn = (turnId: string) => ({ id: turnId, status: 'completed', itemsView: 'full', error: null,
      items: [{ id: `${turnId}-post`, type: 'userMessage', startedAtMs: 1795916535492,
        content: [{ type: 'text', text: `Post from ${turnId}`, text_elements: [] }] }] })
    let recentMode = true
    let policyFailure = false
    let omitRecent = false
    const requests: string[][] = []
    const field = (value: string) => ({ status: 'recorded', value })
    await page.routeWebSocket('**/codex/ws', socket => {
      socket.onMessage(raw => {
        const frame = JSON.parse(String(raw))
        if (frame.id === undefined) return
        const reply = (result: unknown) => socket.send(JSON.stringify({ id: frame.id, result }))
        const fail = (code: number) => socket.send(JSON.stringify({ id: frame.id, error: { code, message: 'fixture' } }))
        switch (frame.method) {
          case 'initialize': return reply({ userAgent: 'fixture', codexHome: '/history', platformFamily: 'unix', platformOs: 'linux' })
          case 'thread/list': return reply({ data: [thread], nextCursor: null })
          case 'thread/read': return reply({ thread })
          case 'thread/resume': return reply({ thread, initialTurnsPage: { data: [turn('recent')], nextCursor: 'older' } })
          case 'thread/turns/list': return reply({ data: [turn('older')], nextCursor: null })
          case 'command/exec': {
            const args = JSON.parse(frame.params.command[4])
            const command = { id: frame.id, processId: frame.params.processId }
            if (typeof args.archived === 'boolean') return replyToThreadCandidates(socket, command, args, [{ ...thread, createdAt: 1 }])
            if (args.feature) return replySqlite(socket, command, { status: 'unsupported' })
            const ids = args.turns.map((target: { id: string }) => target.id) as string[]
            requests.push(ids)
            if (policyFailure) return fail(-32602)
            return replySqlite(socket, command, {
              version: 1, threadId: id, status: 'ok', source: 'a'.repeat(64), indexUsed: false,
              turns: ids.filter(turnId => !omitRecent || turnId !== 'recent').map(turnId => ({
                id: turnId, ownerId: id, inherited: false, items: [],
                mode: turnId === 'older' ? field('default') : recentMode ? field('plan') : undefined,
                attribution: { model: field(recentMode ? 'original-model' : 'updated-model'), effort: field('low') },
              })),
            })
          }
          default: return fail(-32601)
        }
      })
    })

    await page.goto(`/#/thread/${id}`)
    const recent = page.locator('[data-turn-id=recent]')
    const older = page.locator('[data-turn-id=older]')
    const badge = recent.locator('.message-plan-mode')
    const refresh = page.getByRole('button', { name: 'Refresh historical metadata' })
    await expect(badge).toBeVisible()
    await expectModeNotice(recent)

    recentMode = false
    await page.getByRole('button', { name: 'Load older turns' }).click()
    await expect(older.locator('.turn-attribution')).toContainText('updated-model')
    await expect(older.locator('.message-plan-mode')).toBeHidden()
    await expectModeNotice(older)
    expect(requests.at(-1)).toEqual(['older'])
    await expect(badge).toBeVisible()
    await expectModeNotice(recent)

    policyFailure = true
    await page.locator('#history-metadata-summary').click()
    await refresh.click()
    await expect(page.getByText(/App Server rejected the outside-sandbox/)).toBeVisible()
    await expect(badge).toBeVisible()
    await expectModeNotice(recent)

    policyFailure = false
    await refresh.click()
    await expect(recent.locator('.turn-attribution')).toContainText('updated-model')
    await expectModeNotice(recent, noModeRecord)
    await expect(badge).toBeHidden()

    recentMode = true
    await refresh.click()
    await expect(badge).toBeVisible()
    await expectModeNotice(recent)
    omitRecent = true
    await refresh.click()
    await expectModeNotice(recent, noModeRecord)
    await expect(badge).toBeHidden()
  })

  for (const recordedMode of ['default', 'conflict', 'missing', 'before-ack'] as const) {
    test(`corrects acknowledged Plan posts from rollout ${recordedMode} evidence`, { tag: ['@providers', '@protocol', '@composer'] }, async ({ page }) => {
      const id = '00000000-0000-4000-a000-000000000016'
      const thread = { id, name: 'Plan evidence', cwd: '/workspace', path: '/history/plan-evidence.jsonl',
        historyMode: 'paginated', status: { type: 'idle' } }
      const turnId = 'mode-evidence'
      const datetime = 1795916535492
      const post = (id: string, text: string) => ({ id, type: 'userMessage', startedAtMs: datetime,
        content: [{ type: 'text', text, text_elements: [] }] })
      const original = post('original', 'Original Plan submission')
      const supplement = { ...post('supplement', 'Supplementary input'),
        startedAtMs: recordedMode === 'conflict' ? undefined : datetime }
      const followup = post('followup', 'Another supplementary input')
      const turn = { id: turnId, status: 'inProgress', itemsView: 'full', error: null, items: [original] }
      const posts = [original]
      let saved: object[] = []
      let reject = true
      let holdLive = true
      let liveRequests = 0
      let acknowledge: (() => void) | undefined
      let evidence: (() => void) | undefined
      let complete: (() => void) | undefined
      const field = (value: string) => ({ status: 'recorded', value })
      const mode = recordedMode === 'conflict' || recordedMode === 'before-ack' ? { status: 'conflict' } : field('default')
      let liveMode = recordedMode === 'missing' ? undefined : mode
      let savedMode: typeof mode | undefined = mode
      await page.routeWebSocket('**/codex/ws', socket => {
        const notify = (method: string, params: object) => socket.send(JSON.stringify({ method, params }))
        socket.onMessage(raw => {
          const frame = JSON.parse(String(raw))
          if (frame.id === undefined) return
          const reply = (result: unknown) => socket.send(JSON.stringify({ id: frame.id, result }))
          const fail = (code: number) => socket.send(JSON.stringify({ id: frame.id, error: { code, message: 'fixture' } }))
          switch (frame.method) {
            case 'initialize': return reply({ userAgent: 'fixture', codexHome: '/history', platformFamily: 'unix', platformOs: 'linux' })
            case 'thread/list': return reply({ data: [thread], nextCursor: null })
            case 'thread/read': return reply({ thread })
            case 'thread/resume': return reply({ thread, model: fastModel.model, reasoningEffort: 'medium',
              initialTurnsPage: { data: saved, nextCursor: null } })
            case 'model/list': return reply({ data: [fastModel], nextCursor: null })
            case 'collaborationMode/list': return reply({ data: modes })
            case 'turn/start': {
              expect(frame.params.collaborationMode.mode).toBe('plan')
              if (reject) return fail(-32602)
              notify('turn/started', { threadId: id, turn })
              acknowledge = () => reply({ turn })
              complete = () => {
                const finished = { ...turn, status: 'completed', items: posts }
                saved = [finished]
                notify('turn/completed', { threadId: id, turn: finished })
              }
              return
            }
            case 'turn/steer': {
              expect(frame.params.expectedTurnId).toBe(turnId)
              const item = posts.length === 1 ? supplement : followup
              expect(frame.params.input[0].text).toBe(item.content[0]!.text)
              posts.push(item)
              notify('item/completed', { threadId: id, turnId, item,
                startedAtMs: item.startedAtMs, completedAtMs: datetime })
              return reply({ turnId })
            }
            case 'command/exec/terminate': return reply({})
            case 'command/exec': {
              const args = JSON.parse(frame.params.command[4])
              const command = { id: frame.id, processId: frame.params.processId }
              if (typeof args.archived === 'boolean') return replyToThreadCandidates(socket, command, args, [{ ...thread, createdAt: 1 }])
              if (args.feature) return replySqlite(socket, command, { status: 'unsupported' })
              if (args.inProgressTurnId) liveRequests++
              const result = { version: 1, threadId: id, status: 'ok', source: 'a'.repeat(64), indexUsed: false,
                turns: args.inProgressTurnId ? [] : [{ id: turnId, ownerId: id, inherited: false, items: [], mode: savedMode }],
                inProgress: args.inProgressTurnId ? { id: turnId, model: field('test-model'), effort: field('low'),
                  mode: liveMode } : undefined }
              const send = () => replySqlite(socket, command, result)
              if (holdLive && args.inProgressTurnId) evidence = send
              else send()
              return
            }
            default: return fail(-32601)
          }
        })
      })

      await page.goto(`/#/thread/${id}`)
      const draft = page.getByRole('textbox', { name: 'Message' })
      const send = page.getByRole('button', { name: 'Send', exact: true })
      const tools = page.getByLabel('Attachments', { exact: true })
      await tools.click()
      await page.getByRole('button', { name: 'Plan mode', exact: true }).click()
      await draft.fill('Original Plan submission')
      await send.click()
      await page.getByRole('button', { name: 'Review stashed message' }).click()
      await page.getByRole('dialog', { name: 'Send failed' }).getByRole('button', { name: 'Restore to draft' }).click()
      await expect(draft).toHaveValue('Original Plan submission')
      const renderedTurn = page.locator(`[data-turn-id=${turnId}]`)
      const renderedPosts = renderedTurn.locator('[data-type=userMessage]')
      const badges = renderedPosts.locator(':scope > .message-footer > .message-time + .message-plan-mode')
      const visibleBadges = badges.filter({ visible: true })
      const steer = page.getByRole('button', { name: 'Steer', exact: true })
      await expect(badges).toHaveCount(0)
      reject = false
      await send.click()
      await expect(renderedPosts.getByText('Original Plan submission', { exact: true })).toBeVisible()
      await expect(visibleBadges).toHaveCount(0)
      await expect.poll(() => !!acknowledge && !!evidence).toBe(true)
      await expect(page.getByText('Turn details', { exact: true })).toHaveCount(0)
      await expectModeNotice(renderedTurn, noModeRecord)
      if (recordedMode === 'before-ack') {
        holdLive = false
        evidence!()
        await expectModeNotice(renderedTurn, inconsistentModeRecord)
        await expect(visibleBadges).toHaveCount(0)
        liveMode = undefined
        await page.locator('#history-metadata-summary').click()
        await page.getByRole('button', { name: 'Refresh historical metadata' }).click()
        await expectModeNotice(renderedTurn, noModeRecord)
        acknowledge!()
        await draft.fill('Input possible after acknowledgment')
        await expect(steer).toBeEnabled()
        await expect(visibleBadges).toHaveCount(0)
        await expectModeNotice(renderedTurn, noModeRecord)
        return
      }
      acknowledge!()
      await expect(visibleBadges).toHaveText(['Plan'])
      await expectModeNotice(renderedTurn)
      await expectFooterPosition(renderedPosts.first(), '.user-content', 3)

      await tools.click()
      await page.getByRole('button', { name: 'Plan mode', exact: true }).click()
      await expect(page.locator('#composer-plan-label')).toBeHidden()
      await expect(visibleBadges).toHaveText(['Plan'])
      await draft.fill('Supplementary input')
      await steer.click()
      const supplementPost = renderedPosts.filter({ hasText: 'Supplementary input' })
      await expect(supplementPost.locator('.message-plan-mode:visible')).toHaveText('Plan')
      await expect(visibleBadges).toHaveText(['Plan', 'Plan'])
      if (recordedMode === 'conflict') await expect(supplementPost.locator('time')).toBeHidden()
      await expectModeNotice(renderedTurn)
      holdLive = false
      evidence!()
      if (recordedMode === 'missing') {
        await expect.poll(() => liveRequests).toBe(3)
        await expect(visibleBadges).toHaveText(['Plan', 'Plan'])
        await expectModeNotice(renderedTurn)
      } else {
        await expect(visibleBadges).toHaveCount(0)
        if (recordedMode === 'conflict') {
          await expectModeNotice(renderedTurn, inconsistentModeRecord)
          await draft.fill('Another supplementary input')
          await steer.click()
          await expect(renderedPosts).toHaveCount(3)
          await expect(visibleBadges).toHaveCount(0)
          await expectModeNotice(renderedTurn, inconsistentModeRecord)
        } else await expectModeNotice(renderedTurn)
        savedMode = undefined
      }
      complete!()
      await expect(renderedTurn).toHaveAttribute('data-status', 'completed')
      await expect(visibleBadges).toHaveCount(0)
      const savedNotice = recordedMode === 'missing' ? undefined : noModeRecord
      await expectModeNotice(renderedTurn, savedNotice)
      if (recordedMode === 'default') {
        await page.locator('#history-metadata-summary').click()
        const refresh = page.getByRole('button', { name: 'Refresh historical metadata' })
        savedMode = field('plan')
        await refresh.click()
        await expect(visibleBadges).toHaveText(['Plan', 'Plan'])
        await expectModeNotice(renderedTurn)
        savedMode = undefined
        await refresh.click()
        await expectModeNotice(renderedTurn, noModeRecord)
        await expect(visibleBadges).toHaveCount(0)
      }
      await page.reload()
      await expect(badges).toHaveCount(recordedMode === 'conflict' ? 3 : 2)
      await expectModeNotice(renderedTurn, savedNotice)
      await expect(visibleBadges).toHaveCount(0)
    })
  }

  test('timestamps live plans and operations and restores their turn footers after interruption and reload', { tag: ['@connection', '@persistence', '@providers', '@protocol', '@mobile'] }, async ({ page }) => {
    const id = '00000000-0000-4000-a000-000000000005'
    const thread = { id, name: 'Plan and operations', cwd: '/workspace', status: { type: 'idle' },
      path: '/history/plan.jsonl', historyMode: 'paginated' }
    const ms = 1795916535492
    const user = { id: 'prompt', type: 'userMessage', content: [{ type: 'text', text: 'Plan the change' }] }
    const plan = { id: 'proposal', type: 'plan', text: '# Proposed design' }
    const reasoning = { id: 'inference', type: 'reasoning', summary: ['Checking context'], content: [] }
    const command = { id: 'command', type: 'commandExecution', command: 'pwd', status: 'inProgress', aggregatedOutput: null }
    const old = { ...command, id: 'old', status: 'completed' }
    const turn = (id: string, status: string, items: object[] = []) => ({ id, status, error: null, itemsView: 'full', items })
    const saved = [turn('old-turn', 'completed', [old])]
    const field = (value: string) => ({ status: 'recorded', value })
    let notify: (method: string, params: object) => void
    await page.routeWebSocket('**/codex/ws', socket => {
      notify = (method, params) => socket.send(JSON.stringify({ method, params }))
      socket.onMessage(raw => {
        const frame = JSON.parse(String(raw))
        if (frame.id === undefined) return
        const reply = (result: unknown) => socket.send(JSON.stringify({ id: frame.id, result }))
        switch (frame.method) {
          case 'initialize': return reply({ userAgent: 'fixture', codexHome: '/history', platformOs: 'linux' })
          case 'thread/list': return reply({ data: [thread], nextCursor: null })
          case 'thread/read': return reply({ thread })
          case 'thread/resume': return reply({ thread, initialTurnsPage: { data: saved, nextCursor: null } })
          case 'command/exec/terminate': return reply({})
          case 'command/exec': {
            const args = JSON.parse(frame.params.command[4])
            const command = { id: frame.id, processId: frame.params.processId }
            if (typeof args.archived === 'boolean') return replyToThreadCandidates(socket, command, args, [thread])
            if (args.feature) return replySqlite(socket, command, { status: 'unsupported' })
            const value = { version: 1, threadId: id, status: 'ok', indexUsed: false, source: 'f'.repeat(64),
              turns: args.turns.filter((turn: { id: string }) => turn.id !== 'old-turn')
                .map((turn: { id: string; items: object }) => {
                  if (turn.id === 'operations') expect(turn.items).toEqual({})
                  return { id: turn.id, ownerId: id, inherited: false, items: [],
                    attribution: { model: field('saved-model'), effort: { status: 'unspecified' } } }
                }),
              inProgress: args.inProgressTurnId
                ? { id: args.inProgressTurnId, model: field('live-model'), effort: field('low') } : undefined,
            }
            notify('command/exec/outputDelta', { processId: command.processId, stream: 'stdout',
              capReached: false, deltaBase64: Buffer.from(JSON.stringify(value)).toString('base64') })
            return reply({ exitCode: 0, stdout: '', stderr: '' })
          }
          default: return socket.send(JSON.stringify({ id: frame.id, error: { code: -32601, message: 'fixture' } }))
        }
      })
    })
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'clipboard', { value: {
        writeText: (text: string) => { document.documentElement.dataset.clipboard = text },
      } })
    })
    await page.setViewportSize({ width: 1280, height: 780 })
    await page.goto(`/#/thread/${id}`)
    const oldTurn = page.locator('[data-turn-id=old-turn]')
    const proposal = page.locator('[data-turn-id=proposal-turn]')
    const operations = page.locator('[data-turn-id=operations]')
    const planMessage = proposal.locator('[data-type=plan]')
    const copyPlan = planMessage.getByRole('button', { name: 'Copy proposed plan' })
    const stamp = (scope: Locator, type: string) => scope.locator(`[data-type=${type}] .message-time`)
    const expectTime = (scope: Locator, type: string, offset: number) =>
      expect(stamp(scope, type).locator('time')).toHaveAttribute('datetime', new Date(ms + offset).toISOString())
    const notifyTurn = (method: string, snapshot: object) => notify(method, { threadId: id, turn: snapshot })
    await expect(oldTurn.locator('[data-type=commandExecution]')).toBeVisible()
    await expect(stamp(oldTurn, 'commandExecution')).toBeHidden()

    notifyTurn('turn/started', turn('proposal-turn', 'inProgress'))
    const start = (turnId: string, item: object, offset: number) =>
      notify('item/started', { threadId: id, turnId, item, startedAtMs: ms + offset })
    const complete = (turnId: string, item: object, offset: number) =>
      notify('item/completed', { threadId: id, turnId, item, completedAtMs: ms + offset })
    const proposedFooter = proposal.locator(':scope > .turn-footer')
    await expect(proposedFooter).toContainText('Turn model: live-model')
    await expect(proposedFooter).toContainText('Effort: low')
    await expect(proposedFooter.getByRole('button', { name: 'Fork' })).toBeHidden()
    start('proposal-turn', user, 1)
    complete('proposal-turn', user, 2)
    await expectTime(proposal, 'userMessage', 1)
    notify('turn/plan/updated', { threadId: id, turnId: 'proposal-turn', explanation: null,
      plan: [{ step: 'Progress step', status: 'inProgress' }] })
    await expect(proposal.getByText('Progress step')).toBeVisible()
    await expect(proposal.locator('.execution-plan time')).toHaveCount(0)
    start('proposal-turn', plan, 3)
    await expect(proposal.getByText('Proposed design')).toBeVisible()
    await expect(stamp(proposal, 'plan')).toBeHidden()
    await expectFooterPosition(planMessage, ':scope > .markdown', 1)
    await page.setViewportSize({ width: 320, height: 780 })
    await expectFooterPosition(planMessage, ':scope > .markdown', 1)
    await copyPlan.click()
    await expect(page.locator('html')).toHaveAttribute('data-clipboard', plan.text)
    await page.setViewportSize({ width: 1280, height: 780 })
    complete('proposal-turn', plan, 4)
    await expectTime(proposal, 'plan', 4)
    await expectFooterPosition(planMessage, ':scope > .markdown')
    saved.unshift(turn('proposal-turn', 'completed', [
      { ...user, startedAtMs: ms + 1, completedAtMs: ms + 2 },
      { ...plan, startedAtMs: ms + 3, completedAtMs: ms + 4 },
    ]))
    notifyTurn('turn/completed', turn('proposal-turn', 'completed', [user, plan]))
    await expectTime(proposal, 'plan', 4)
    await expect(proposedFooter).toContainText('Turn model: saved-model')
    await expect(proposedFooter).toContainText('Effort: unspecified')
    await expect(proposal.locator('[data-type=agentMessage]')).toHaveCount(0)
    await page.setViewportSize({ width: 320, height: 780 })
    await expectFooterPosition(planMessage, ':scope > .markdown')
    await page.setViewportSize({ width: 1280, height: 780 })

    notifyTurn('turn/started', turn('operations', 'inProgress'))
    start('operations', reasoning, 5)
    start('operations', command, 6)
    const group = operations.locator('.operation-group')
    const summary = group.locator('summary').first()
    await expect(group).toBeVisible()
    await expect(stamp(operations, 'reasoning')).toBeHidden()
    await summary.click()
    await expect(stamp(operations, 'reasoning')).toContainText('Started')
    await expect(stamp(operations, 'commandExecution')).toContainText('Started')
    await expectTime(operations, 'reasoning', 5)
    await expectTime(operations, 'commandExecution', 6)
    complete('operations', reasoning, 7)
    await expect(stamp(operations, 'reasoning')).toContainText('Completed')
    await expectTime(operations, 'reasoning', 7)
    await stamp(operations, 'reasoning').click()
    await expect(stamp(operations, 'reasoning')).toHaveAttribute('aria-pressed', 'true')

    saved.unshift(turn('operations', 'interrupted', [
      { ...reasoning, startedAtMs: ms + 5, completedAtMs: ms + 7 },
      { ...command, startedAtMs: ms + 6, status: 'failed' },
    ]))
    notifyTurn('turn/completed', turn('operations', 'interrupted', [reasoning, { ...command, status: 'failed' }]))
    await expect(operations.getByRole('heading', { name: 'Interrupted' })).toBeVisible()
    await expect(stamp(operations, 'commandExecution')).toBeHidden()
    await expect(operations.locator('.turn-attribution')).toContainText('Turn model: saved-model')
    await expect(group).toHaveAttribute('open', '')

    await page.reload()
    await expectTime(proposal, 'userMessage', 1)
    await expectTime(proposal, 'plan', 4)
    await expectFooterPosition(planMessage, ':scope > .markdown')
    await page.setViewportSize({ width: 320, height: 780 })
    await expectFooterPosition(planMessage, ':scope > .markdown')
    await copyPlan.press('Enter')
    await expect(page.locator('html')).toHaveAttribute('data-clipboard', plan.text)
    const planTime = stamp(proposal, 'plan')
    const clock = await planTime.innerText()
    await planTime.click()
    await expect(planTime).toHaveAttribute('aria-pressed', 'true')
    await expect(planTime).toHaveText((await planTime.getAttribute('aria-label'))!)
    expect(await planMessage.evaluate(node => node.scrollWidth - node.clientWidth)).toBe(0)
    await planTime.press('Enter')
    await expect(planTime).toHaveText(clock)
    await expect(proposedFooter).toContainText('Turn model: saved-model')
    await expect(operations.locator('.turn-attribution')).toContainText('Effort: unspecified')
    await expect(stamp(operations, 'reasoning')).toBeHidden()
    await summary.click()
    await expect(stamp(operations, 'reasoning')).toContainText('Completed')
    await expectTime(operations, 'reasoning', 7)
    await expect(stamp(operations, 'commandExecution')).toBeHidden()
    await expect(stamp(oldTurn, 'commandExecution')).toBeHidden()
  })

  test('shares the verified Windows Python launcher while SQLite fallback leaves metadata available', { tag: ['@threads', '@connection', '@protocol'] }, async ({ page }) => {
    const id = '00000000-0000-4000-a000-000000000019'
    const destination = 'wss://windows.example.test/codex/ws'
    const home = String.raw`C:\Users\日本語\Codex Home`
    const sqlite = String.raw`D:\SQLite 日本語`
    const interpreter = String.raw`C:\Users\日本語\Python\python.exe`
    const thread = {
      id, name: 'Windows fixture', cwd: home, status: { type: 'idle' }, historyMode: 'paginated',
      path: home + String.raw`\sessions\2026\12\04\rollout.jsonl.zst`,
    }
    const turn = { id: 'windows-turn', status: 'completed', itemsView: 'full',
      items: [{ id: 'windows-reply', type: 'agentMessage', text: 'Windows history' }] }
    const launchers: string[][] = []
    const calls: string[] = []
    const sqliteHomes: string[] = []
    await page.routeWebSocket('**/codex/ws', socket => {
      const windows = socket.url() === destination
      const input = new Map<string, { id: number; chunks: Buffer[] }>()
      const send = (id: number, result: unknown) => socket.send(JSON.stringify({ id, result }))
      const output = (processId: string, value: string) => socket.send(JSON.stringify({
        method: 'command/exec/outputDelta', params: { processId, stream: 'stdout', capReached: false,
          deltaBase64: Buffer.from(value).toString('base64') },
      }))
      const exit = { exitCode: 0, stdout: '', stderr: '' }
      socket.onMessage(raw => {
        const { id: requestId, method, params } = JSON.parse(String(raw))
        if (requestId === undefined) return
        if (windows) calls.push(method)
        switch (method) {
          case 'initialize': return send(requestId, { userAgent: 'fixture',
            ...(windows && { codexHome: home, platformOs: 'windows', platformFamily: 'windows' }) })
          case 'thread/list': return send(requestId, { data: windows ? [thread] : [], nextCursor: null })
          case 'thread/read': return send(requestId, { thread })
          case 'thread/resume': return send(requestId, { thread, initialTurnsPage: { data: [turn], nextCursor: null } })
          case 'command/exec': {
            expect(windows).toBe(true)
            const { command, processId } = params
            if (!params.streamStdin) {
              launchers.push(command.slice(0, command.indexOf('-I')))
              if (command[0] === 'python.exe') {
                return socket.send(JSON.stringify({ id: requestId,
                  error: { code: -32603, message: 'failed to spawn command: fixture' } }))
              }
              output(processId, JSON.stringify(interpreter) + '\r\n')
              return send(requestId, exit)
            }
            expect(command.slice(0, 3)).toEqual([interpreter, '-I', '-c'])
            expect(command).toHaveLength(4)
            input.set(processId, { id: requestId, chunks: [] })
            output(processId, 'ready\r\n')
            return
          }
          case 'command/exec/write': {
            const { processId, deltaBase64, closeStdin } = params
            const job = input.get(processId)!
            if (deltaBase64) job.chunks.push(Buffer.from(deltaBase64, 'base64'))
            send(requestId, {})
            if (closeStdin) {
              const [script, args] = JSON.parse(Buffer.concat(job.chunks).toString('utf8'))
              const request = JSON.parse(args)
              expect(request.codexHome).toBe(home)
              sqliteHomes.push(request.sqliteHome)
              if (request.feature) {
                expect(script).toContain('def sidebar_list(')
                output(processId, JSON.stringify({ status: 'unsupported' }))
              } else {
                expect(script).toContain('class Reader:')
                expect(request.rolloutPath).toBe(thread.path)
                const field = (value: string) => ({ status: 'recorded', value })
                output(processId, JSON.stringify({
                  version: 1, status: 'ok', threadId: id, indexUsed: false, source: 'a'.repeat(64),
                  turns: [{ id: turn.id, ownerId: id, inherited: false, items: [],
                    attribution: { model: field('windows-model'), effort: field('high') } }],
                }))
              }
              input.delete(processId)
              return send(job.id, exit)
            }
            return
          }
          default: return socket.send(JSON.stringify({ id: requestId, error: { code: -32601, message: 'fixture' } }))
        }
      })
    })
    await page.goto('/')
    await (await openSidebarOptions(page)).getByRole('button', { name: 'Connection Settings', exact: true }).click()
    await page.getByLabel('WebSocket URL').fill(destination)
    await page.getByLabel('SQLite history directory on App Server').fill(sqlite)
    await page.getByRole('button', { name: 'Save and Connect' }).click()
    await page.locator(`[data-thread-id="${id}"]`).click()
    await expect(page.locator('[data-turn-id="windows-turn"] .turn-footer')).toContainText('windows-model')
    await expect(page.locator('[data-turn-id="windows-turn"] .turn-footer')).toContainText('high')
    expect(launchers).toEqual([['python.exe'], ['py.exe', '-3']])
    expect(sqliteHomes.length).toBeGreaterThan(1)
    expect(new Set(sqliteHomes)).toEqual(new Set([sqlite]))
    expect(calls).toContain('thread/list')
    expect(calls).not.toContain('config/read')
    await (await openSidebarOptions(page)).getByRole('button', { name: 'Connection Settings', exact: true }).click()
    await expect(page.getByLabel('SQLite history directory on App Server')).toHaveValue(sqlite)
    await expect(page.getByLabel('SQLite history directory on App Server')).not.toHaveAttribute('aria-invalid')
  })

  test('falls back to native lists and timestamps when Mac Python cannot start', { tag: ['@threads', '@connection', '@protocol'] }, async ({ page }) => {
    const id = '00000000-0000-4000-a000-000000000029'
    const thread = { id, name: 'Mac fixture', cwd: '/Users/fixture', status: { type: 'idle' },
      historyMode: 'legacy', path: '/Users/fixture/.codex/sessions/rollout.jsonl' }
    const stamp = 1795916535492
    let commands = 0
    await page.routeWebSocket('**/codex/ws', socket => {
      socket.onMessage(raw => {
        const { id: requestId, method, params } = JSON.parse(String(raw))
        if (requestId === undefined) return
        const send = (result: unknown) => socket.send(JSON.stringify({ id: requestId, result }))
        switch (method) {
          case 'initialize': return send({ userAgent: 'fixture', codexHome: '/Users/fixture/.codex', platformOs: 'macos' })
          case 'thread/list': return send({ data: [thread], nextCursor: null })
          case 'thread/read': return send({ thread })
          case 'thread/resume': return send({ thread, initialTurnsPage: { nextCursor: null, data: [
            { id: 'mac-turn', status: 'completed', itemsView: 'full', items: [
              { id: 'mac-reply', type: 'agentMessage', text: 'Native Mac history', startedAtMs: stamp, completedAtMs: stamp + 1 },
            ] },
          ] } })
          case 'command/exec':
            commands++
            expect(params.command.slice(0, 3)).toEqual(['python3', '-I', '-c'])
            return socket.send(JSON.stringify({ id: requestId,
              error: { code: -32603, message: 'failed to spawn command: fixture' } }))
          default: return socket.send(JSON.stringify({ id: requestId, error: { code: -32601, message: 'fixture' } }))
        }
      })
    })
    await page.goto('/')
    await page.locator(`[data-thread-id="${id}"]`).click()
    await expect(page.getByText('Native Mac history')).toBeVisible()
    await expect(page.locator('[data-turn-id="mac-turn"] [data-type=agentMessage] time'))
      .toHaveAttribute('datetime', new Date(stamp + 1).toISOString())
    await page.locator('#history-metadata-summary').click()
    await expect(page.getByText('The metadata helper could not run. Check Python 3.8 or newer on App Server.')).toBeVisible()
    expect(commands).toBe(1)
  })
})
