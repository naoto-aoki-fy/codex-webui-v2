import { expect, test, type WebSocketRoute } from '../fixtures/browser.ts'

const parentId = 'subagent-parent'
const alphaId = 'subagent-alpha'
const betaId = 'subagent-beta'
const oldId = 'subagent-archive'
const path = (id: string) => `#/thread/${id}`

const status = (active = false) => active ? { type: 'active', activeFlags: [] } : { type: 'idle' }
const thread = (id: string, name: string) => ({ id, name, cwd: '/work', status: status(), modelProvider: 'fixture' })
const spawn = (id: string, name: string, extras: object) => ({
  ...thread(id, name), parentThreadId: parentId, ...extras,
})
const parent = { ...thread(parentId, 'Delegating conversation'), path: '/work/parent.jsonl', canAcceptDirectInput: true }
const alpha = spawn(alphaId, 'Alpha history', { canAcceptDirectInput: false, agentNickname: 'Alpha', agentRole: 'worker' })
const beta = spawn(betaId, 'Beta history', {
  status: status(true),
  source: { subAgent: { thread_spawn: { agent_path: '/root/beta' } } },
})
const archived = spawn(oldId, 'Archived child history', { canAcceptDirectInput: false })
const records = new Map([parent, alpha, beta, archived].map(row => [row.id, row]))
const message = (id: string, text: string) => ({ id, type: 'agentMessage', text, phase: 'final_answer' })
const turn = (id: string, items: object[], status = 'completed') => ({ id, items, status, itemsView: 'full' })
const history = (data: object[], nextCursor: string | null = null) => ({ data, nextCursor })
const delegation = (id: string, tool: string, receiverThreadIds: string[], agentsStates = {}, status = 'completed') => ({
  id, type: 'collabAgentToolCall', tool, status, receiverThreadIds, agentsStates,
})
const launches = [
  delegation('launch-a', 'spawnAgent', [alphaId], { [alphaId]: { status: 'pendingInit' } }),
  delegation('launch-b', 'spawnAgent', [betaId], { [betaId]: { status: 'running' } }),
]
const waitResult = { [alphaId]: { status: 'completed', message: 'Alpha result <strong>as text</strong>' } }
const wait = delegation('wait', 'wait', [alphaId, betaId], waitResult)
const activity = { id: 'activity', type: 'subAgentActivity', agentThreadId: betaId, agentPath: '/root/beta', kind: 'started' }
const oldEvent = delegation('past', 'spawnAgent', [oldId])
const oldWithoutIds = { id: 'legacy', type: 'subAgentActivity', kind: 'completed', agentPath: '/old/name' }
const entries = [turn('primer', Array.from({ length: 26 }, (_, index) =>
  message(`primer-${index}`, `Reading position paragraph ${index}\n\nText for the scrollable parent history.`)))]
const childHistory = new Map([
  [alphaId, turn('alpha-turn', [message('alpha-answer', 'Alpha conversation result')])],
  [betaId, turn('beta-turn', [message('beta-answer', 'Beta conversation result')], 'inProgress')],
  [oldId, turn('archived-turn', [message('archived-answer', 'Archived conversation result')])],
])

test.describe('', { tag: ['@approvals-subagents', '@history', '@threads', '@protocol'] }, () => {
  for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 760 }]) {
    const mobile = viewport.width === 390
    const viewportTest = test.extend({ viewport, hasTouch: mobile, isMobile: mobile })
    viewportTest(`opens the correct delegation targets and restores parent state at ${viewport.width}px`, { tag: ['@composer', '@persistence', '@connection', ...(viewport.width < 768 ? ['@mobile'] : [])] }, async ({ page }) => {
      let socket: WebSocketRoute | undefined
      let connections = 0
      let firstList: (() => void) | undefined
      let listRequests = 0
      let savedEvents = false
      const resumes: string[] = []
      const submitted: string[] = []
      await page.routeWebSocket('**/codex/ws', route => {
        socket = route
        connections++
        route.onMessage(raw => {
          const { method, id, params } = JSON.parse(String(raw))
          if (id === undefined) return
          const reply = (result: object) => route.send(JSON.stringify({ id, result }))
          const reject = (code: number) => route.send(JSON.stringify({ id, error: { code, message: 'Fixture' } }))
          const threadId: string = params?.threadId
          switch (method) {
            case 'initialize': return reply({ userAgent: 'fixture' })
            case 'thread/list':
              if (params.ancestorThreadId === parentId) {
                listRequests++
                if (listRequests === 1) {
                  firstList = () => reject(-32603)
                  return
                }
                // A stale active row for Alpha must not supersede the wait result.
                return params.cursor === null
                  ? reply(history([{ ...alpha, status: status(true) }], 'next-child'))
                  : reply(history([beta]))
              }
              if (params.ancestorThreadId === betaId) return reply(history([]))
              return reply(history(params.includedThreadIds?.includes(oldId) && params.archived ? [archived] : [parent]))
            case 'thread/resume':
              resumes.push(threadId)
              if (threadId === oldId) return reject(-32600)
              return reply({ thread: records.get(threadId), modelProvider: 'fixture',
                initialTurnsPage: threadId === parentId
                  ? history(savedEvents ? [turn('delegation', [...launches, wait, activity, oldEvent, oldWithoutIds]), ...entries] : entries)
                  : history([childHistory.get(threadId)!]),
              })
            case 'thread/read': return reply({ thread: records.get(threadId) })
            case 'thread/turns/list':
              return reply(history(threadId === parentId ? entries : [childHistory.get(threadId)!]))
            case 'thread/loaded/list': return reply(history([]))
            case 'modelProvider/list': return reply({ data: [], defaultProviderId: 'fixture', canChangeDefault: false })
            case 'turn/start':
              submitted.push(threadId)
              return reject(-32600)
            default: return reject(-32601)
          }
        })
      })

      const emit = (method: string, params: object) => socket!.send(JSON.stringify({ method, params }))
      const event = (item: object, method = 'item/completed') => emit(method, { threadId: parentId, turnId: 'delegation', item })
      await page.goto(`/${path(parentId)}`)
      const toggle = page.locator('#show-subagents')
      const icon = toggle.locator('.ui-icon[aria-hidden=true]')
      const count = toggle.locator('#subagents-count')
      const fork = page.locator('#fork-thread')
      const panel = page.getByRole('region', { name: 'Subagents' })
      const input = page.locator('#draft')
      const scroll = page.locator('#scroll')
      const back = page.getByRole('link', { name: 'Back to parent' })
      const expectToggle = async (open: boolean, result?: number) => {
        const countText = result === undefined ? '' : `(${result})`
        await expect(toggle).toHaveAttribute('title', 'Subagents')
        await expect(toggle).toHaveAccessibleName(countText ? `Subagents ${countText}` : 'Subagents')
        await expect(toggle).toHaveAttribute('aria-expanded', String(open))
        await expect(icon).toBeVisible()
        await expect(toggle).toHaveText(countText)
        if (result === undefined) {
          await expect(count).toBeHidden()
          return
        }
        await expect(count).toHaveText(countText)
        await expect(count).toBeVisible()
        const [buttonBox, iconBox, countBox] = await Promise.all([toggle.boundingBox(), icon.boundingBox(), count.boundingBox()])
        expect(iconBox!.x).toBeGreaterThanOrEqual(buttonBox!.x)
        expect(countBox!.x).toBeGreaterThan(iconBox!.x + iconBox!.width)
        expect(countBox!.x + countBox!.width).toBeLessThanOrEqual(buttonBox!.x + buttonBox!.width)
        expect(buttonBox!.x + buttonBox!.width).toBeLessThanOrEqual(viewport.width)
        expect(Math.abs(iconBox!.y + iconBox!.height / 2 - countBox!.y - countBox!.height / 2)).toBeLessThanOrEqual(1)
      }
      await expect(toggle).toBeEnabled()
      await expectToggle(false)
      await expect(panel).toBeHidden()
      await expect(icon).toHaveCSS('mask-image', /\/icons\/ai-agents\.svg"\)$/)
      if (viewport.width >= 768) await expect(fork).toBeVisible()
      const forkIcon = fork.locator('.ui-icon')
      for (const property of ['width', 'height', 'background-color']) {
        await expect(icon).toHaveCSS(property, await forkIcon.evaluate((node, key) => getComputedStyle(node).getPropertyValue(key), property))
      }
      await input.fill('Preserve the parent draft')
      for (const item of launches) event(item)
      event(delegation('wait', 'wait', [alphaId, betaId], {}, 'inProgress'), 'item/started')
      event(delegation('wait', 'wait', [alphaId], waitResult))
      event(activity)
      event(oldEvent)
      event(oldWithoutIds)
      savedEvents = true

      await toggle.click()
      await expect(panel.getByRole('status')).toHaveText('Loading subagents…')
      await expectToggle(true)
      firstList!()
      await expect(panel.getByRole('status')).toHaveText('Could not load subagents.')
      await panel.getByRole('button', { name: 'Retry loading subagents' }).click()
      await expectToggle(true, 2)
      const alphaLink = panel.getByRole('link', { name: 'Alpha · worker' })
      const betaLink = panel.getByRole('link', { name: '/root/beta' })
      const assertStates = async (excerpt: string) => {
        await expect(panel.getByRole('listitem').filter({ has: page.getByRole('link', { name: 'Alpha · worker' }) })).toContainText('Completed')
        await expect(panel.getByRole('listitem').filter({ has: page.getByRole('link', { name: '/root/beta' }) })).toContainText('Running')
        await expect(panel.getByText(excerpt, { exact: true })).toBeVisible()
        await expect(panel.locator('strong')).toHaveCount(0)
      }
      await assertStates('Alpha result <strong>as text</strong>')
      expect(resumes).toEqual([parentId])
      const group = page.locator('.operation-group').filter({ has: page.locator('[data-type=collabAgentToolCall]') })
      await group.locator('summary').click()
      const waitLinks = group.locator('article').filter({ hasText: 'wait' }).getByRole('link')
      await expect(waitLinks).toHaveText(['Alpha · worker', '/root/beta'])
      const legacyEvent = group.locator('article').filter({ hasText: '/old/name' })
      await expect(legacyEvent).toBeVisible()
      await expect(legacyEvent.getByRole('link')).toHaveCount(0)
      const setPosition = async () => {
        await scroll.evaluate(node => { node.scrollTop = 230 })
        await expect.poll(() => scroll.evaluate(node => node.scrollTop)).toBe(230)
      }
      const assertParent = async () => {
        await expect(page).toHaveURL(new RegExp(`${path(parentId)}$`))
        await expect(input).toHaveValue('Preserve the parent draft')
        await expect.poll(() => scroll.evaluate(node => node.scrollTop)).toBe(230)
      }
      const assertChild = async (id: string, content: string) => {
        await expect(page).toHaveURL(new RegExp(`${path(id)}$`))
        await expect(page.getByText(content, { exact: true })).toBeVisible()
        await expect(back).toHaveAttribute('href', path(parentId))
        await expect(input).toBeDisabled()
      }

      await setPosition()
      if (viewport.width < 768) await page.getByRole('button', { name: 'Threads', exact: true }).click()
      const before = listRequests
      await page.getByRole('button', { name: 'Reconnect', exact: true }).click()
      if (viewport.width < 768) await page.getByRole('button', { name: 'Close threads' }).click()
      await expect.poll(() => connections).toBe(2)
      await expect.poll(() => listRequests).toBeGreaterThan(before)
      await assertStates('Alpha conversation result')
      await toggle.click()
      await expectToggle(false, 2)
      await expect(panel).toBeHidden()
      await toggle.click()
      await expectToggle(true, 2)
      await setPosition()
      await alphaLink.click()
      await assertChild(alphaId, 'Alpha conversation result')
      if (mobile) {
        const context = page.locator('.conversation-context')
        expect((await context.boundingBox())?.height).toBe(24)
        expect((await back.boundingBox())?.height).toBe(24)
        await expect(back).toHaveCSS('align-items', 'center')
        await back.tap()
      } else {
        await back.click()
      }
      await assertParent()

      // Back retraces the most recent explicit navigation to the parent.
      await page.goBack()
      await assertChild(alphaId, 'Alpha conversation result')
      await page.goBack()
      await assertParent()
      await toggle.click()
      await betaLink.click()
      await assertChild(betaId, 'Beta conversation result')
      await back.click()
      await assertParent()

      async function openEvent(tool: string, id: string) {
        if (!await group.evaluate((element: HTMLDetailsElement) => element.open)) await group.locator('summary').click()
        const event = group.locator('article').filter({ hasText: tool })
          .locator(`a[href="${path(id)}"]`)
        await expect(event).toHaveCount(1)
        await setPosition()
        // Activate a visible event at its natural scroll position and record it.
        await event.scrollIntoViewIfNeeded()
        const eventTop = await scroll.evaluate(node => node.scrollTop)
        await event.click()
        return eventTop
      }
      for (const [tool, id, content] of [
        ['spawnAgent', alphaId, 'Alpha conversation result'],
        ['wait', betaId, 'Beta conversation result'],
        ['started', betaId, 'Beta conversation result'],
        ['spawnAgent', oldId, 'Archived conversation result'],
      ]) {
        const top = await openEvent(tool, id)
        await assertChild(id, content)
        await back.click()
        await expect(input).toHaveValue('Preserve the parent draft')
        await expect.poll(() => scroll.evaluate(node => node.scrollTop)).toBe(top)
      }
      expect(submitted).toEqual([])
      await page.goto(`/${path(betaId)}`)
      await page.reload()
      await assertChild(betaId, 'Beta conversation result')
      await expectToggle(false)
      await toggle.click()
      await expect(panel.getByRole('status')).toHaveText('No subagents.')
      await expectToggle(true, 0)
      await toggle.click()
      await expectToggle(false, 0)
      await expect(panel).toBeHidden()
      if (mobile) {
        await page.addStyleTag({ content: '#back-to-parent { font-size: 32px; }' })
        expect((await back.boundingBox())?.height).toBeGreaterThan(24)
      }
    })
  }
})
