import { openSidebarOptions, expect, test, type Locator, type Page } from '../fixtures/browser.ts'

type Frame = { method: string; id: number; params?: Record<string, unknown> }
type Goal = { threadId: string; objective: string; tokenBudget: number | null; status: string;
  tokensUsed: number; timeUsedSeconds: number; createdAt: number; updatedAt: number }

const phase9 = /^(account\/|memory\/status$|remoteControl\/|thread\/(goal\/|compact\/)|review\/start$)/
const counts = { totalTokens: 30, inputTokens: 20, cachedInputTokens: 5, cacheWriteInputTokens: 0,
  outputTokens: 10, reasoningOutputTokens: 3 }
const turn = (id: string, status = 'inProgress', rootTurnId: string | null = null) => ({ id, status, rootTurnId, items: [] })
const configuration = { sandbox: { type: 'workspaceWrite' }, approvalPolicy: 'on-request',
  activePermissionProfile: { id: ':workspace', extends: null } }

async function fixture(page: Page, {
  supportsGoals = true, delayGoalSave = false, delayGoalClear = false, goalTexts = false, providerIssue = false,
} = {}) {
  const frames: Frame[] = []
  const records = [
    { id: 'alpha', name: 'Alpha', canAcceptDirectInput: true },
    { id: 'readonly', name: 'Read-only', canAcceptDirectInput: false },
    { id: 'archived', name: 'Archived fixture', canAcceptDirectInput: true },
  ].map(thread => ({ ...thread, cwd: '/fixture', status: { type: 'idle' }, modelProvider: 'gateway' }))
  if (goalTexts) records.push({ ...records[0]!, id: 'beta', name: 'Beta' })
  let emit = (_method: string, _params: object) => {}
  let compactComplete = () => {}
  let disconnect = () => {}
  let finishGoalSave = (_outcome: 'saved' | 'rejected' | 'malformed') => {}
  let finishGoalClear = (_outcome: 'cleared' | 'malformed') => {}
  const goals = new Map<string, Goal>()
  const heldGoals = new Map<string, ((code?: number) => void) | undefined>()
  const histories = new Map<string, string>()
  const files = new Map<string, { text: string; revision: string }>()
  let dropFileWrite = false
  let denyFileWrite = false
  let revision = 0
  let failList = false
  const heldReads = new Map<string, (() => void) | undefined>()
  const fileRequests: { action: string; name?: string }[] = []
  const storeFile = (name: string, text: string) => files.set(name, { text, revision: (++revision).toString(16).padStart(64, '0') })

  await page.routeWebSocket('**/codex/ws', socket => {
    const writes = new Map<unknown, { text: string; finish: (text: string) => void }>()
    disconnect = () => { void socket.close({ code: 1011 }) }
    emit = (method, params) => socket.send(JSON.stringify({ method, params }))
    socket.onMessage(raw => {
      const frame = JSON.parse(String(raw)) as Frame
      frames.push(frame)
      const params = frame.params ?? {}
      const threadId = String(params.threadId)
      const thread = records.find(record => record.id === threadId)
      const reply = (result: unknown) => socket.send(JSON.stringify({ id: frame.id, result }))
      const error = (code: number, data?: object) => socket.send(JSON.stringify({ id: frame.id,
        error: { code, message: 'fixture', data } }))
      switch (frame.method) {
        case 'command/exec': {
          const argv = params.command
          if (!goalTexts || !Array.isArray(argv) || !String(argv[3]).includes('reusable Goal texts')) return error(-32601)
          expect(argv.slice(0, 3)).toEqual(['python3', '-I', '-c'])
          expect(params.sandboxPolicy).toBeUndefined()
          expect(params.permissionProfile).toBeUndefined()
          const request = JSON.parse(argv[4])
          const { action, name, revision: expected } = request
          fileRequests.push({ action, name })
          expect(request.text).toBeUndefined()
          const output = (data: string) => emit('command/exec/outputDelta', {
            processId: params.processId, stream: 'stdout', capReached: false,
            deltaBase64: Buffer.from(data).toString('base64'),
          })
          const finish = (text: string) => {
            const current = files.get(name)
            let result: object = {}
            if (action === 'list') result = failList ? { error: 'permission' } : { names: [...files.keys()].sort() }
            else if (action === 'read') result = current ?? { error: 'missing' }
            else if (denyFileWrite) result = { error: 'permission' }
            else if (action === 'create' && current) result = { error: 'exists' }
            else if (action !== 'create' && current?.revision !== expected) result = { error: 'changed' }
            else {
              if (action === 'delete') files.delete(name)
              else storeFile(name, text)
              if (dropFileWrite) {
                dropFileWrite = false
                disconnect()
                return
              }
            }
            output(JSON.stringify(result))
            reply({ exitCode: 0, stdout: '', stderr: '' })
          }
          if (action === 'create' || action === 'update') {
            expect(params.streamStdin).toBe(true)
            writes.set(params.processId, { text: '', finish })
            output('R\n')
          } else if (heldReads.has(name ?? action) && !heldReads.get(name ?? action)) {
            heldReads.set(name ?? action, () => finish(''))
          }
          else finish('')
          return
        }
        case 'command/exec/write': {
          const pending = writes.get(params.processId)
          if (!pending) return error(-32601)
          if (typeof params.deltaBase64 === 'string') {
            pending.text += Buffer.from(params.deltaBase64, 'base64').toString('utf8')
          }
          reply({})
          if (params.closeStdin) {
            writes.delete(params.processId)
            pending.finish(pending.text)
          }
          return
        }
        case 'initialize': return reply({ userAgent: 'fixture/0.171.0' })
        case 'initialized': return
        case 'modelProvider/list':
          return reply({ defaultProviderId: 'gateway', canChangeDefault: false, data: [
            { id: 'gateway', name: 'Fixture gateway', canEdit: true,
              settings: { type: 'customGateway', auth: { mode: 'environmentVariable', envKey: 'SECRET_ENV_KEY' } } },
            { id: 'gcp', name: 'Fixture Google Cloud', canEdit: false,
              settings: { type: 'gcp', credentialFile: '/private/credentials.json' } },
          ] })
        case 'project/list':
        case 'thread/loaded/list':
        case 'threadSection/list':
        case 'collaborationMode/list':
        case 'experimentalFeature/list': return reply({ data: [], nextCursor: null })
        case 'model/list':
          return providerIssue ? error(-32600, { type: 'modelProviderNotConfigured', modelProvider: 'gateway' })
            : reply({ data: [], nextCursor: null })
        case 'thread/list':
          return reply({ nextCursor: null, data: records.filter(record => (record.id === 'archived') === !!params.archived
            && (!Array.isArray(params.includedThreadIds) || params.includedThreadIds.includes(record.id))) })
        case 'thread/read': return reply({ thread })
        case 'thread/resume':
          if (threadId === 'archived') return error(-32600)
          return reply({ thread, ...configuration, initialTurnsPage: {
            data: histories.has(threadId) ? [{ ...turn('saved', 'completed'), itemsView: 'full',
              items: [{ id: 'saved-message', type: 'agentMessage', text: histories.get(threadId) }] }] : [],
            nextCursor: threadId === 'alpha' ? 'past' : null,
          } })
        case 'thread/turns/list':
          return reply({ nextCursor: null, data: [{ ...turn('past', 'completed'), itemsView: 'full',
            items: [{ id: 'past-message', type: 'agentMessage', text: 'Stored response' }] }] })
        case 'account/read': return reply({ account: { type: 'chatgpt', email: '<b>fixture</b>@example.test',
          planType: 'plus', workspaceName: null }, requiresOpenaiAuth: true })
        case 'account/rateLimits/read': return reply({ rateLimits: { limitId: 'codex', limitName: null,
          primary: { usedPercent: 23, windowDurationMins: 300, resetsAt: 1796020000 }, secondary: null } })
        case 'memory/status': return reply({ v2Ready: true, v2ConsolidatedThreads: 14 })
        case 'remoteControl/status/read': return reply({ status: 'connected', environmentId: 'native-environment' })
        case 'remoteControl/client/list': return reply(params.cursor
          ? { data: [{ clientId: 'phone', displayName: 'Fixture phone' }], nextCursor: null }
          : { data: [{ clientId: 'laptop', displayName: 'Fixture laptop' }], nextCursor: 'next-client' })
        case 'thread/goal/get': {
          const goal = goals.get(threadId) ?? null
          if (heldGoals.has(threadId)) {
            heldGoals.set(threadId, code => code === undefined ? reply({ goal }) : error(code))
            return
          }
          return supportsGoals ? reply({ goal }) : error(-32601)
        }
        case 'thread/goal/set': {
          const current = goals.get(threadId)
          const next = { threadId, objective: String(params.objective ?? current?.objective),
            status: String(params.status ?? current?.status ?? 'active'),
            tokenBudget: params.tokenBudget === undefined ? current?.tokenBudget ?? null : params.tokenBudget as number | null,
            tokensUsed: 0, timeUsedSeconds: 0, createdAt: 0, updatedAt: 0 }
          finishGoalSave = outcome => {
            if (outcome === 'rejected') return error(-32602)
            if (outcome === 'malformed') return reply({ goal: null })
            goals.set(threadId, next)
            emit('thread/goal/updated', { threadId, turnId: null, goal: next })
            reply({ goal: next })
          }
          if (!delayGoalSave) finishGoalSave('saved')
          return
        }
        case 'thread/goal/clear':
          finishGoalClear = outcome => {
            if (outcome === 'malformed') return reply({})
            goals.delete(threadId)
            reply({ cleared: true })
          }
          if (!delayGoalClear) finishGoalClear('cleared')
          return
        case 'thread/compact/start': {
          const compact = turn('compact-turn')
          compactComplete = () => {
            emit('item/completed', { threadId, turnId: compact.id, item: { id: 'compaction', type: 'contextCompaction' } })
            emit('turn/completed', { threadId, turn: { ...compact, status: 'completed' } })
          }
          emit('turn/started', { threadId, turn: compact })
          return reply({})
        }
        case 'review/start': {
          const outer = turn('outer-review')
          const delegate = turn('active-review', 'inProgress', outer.id)
          emit('item/started', { threadId, turnId: outer.id,
            item: { id: 'review', type: 'enteredReviewMode', review: 'Review fixture' } })
          emit('turn/started', { threadId, turn: delegate })
          return reply({ reviewThreadId: threadId, turn: outer })
        }
        case 'turn/interrupt':
          emit('turn/completed', { threadId, turn: turn(String(params.turnId) === 'active-review'
            ? 'outer-review' : String(params.turnId), 'interrupted') })
          return reply({})
        default: return error(-32601)
      }
    })
  })
  return { frames, phaseFrames: () => frames.filter(frame => phase9.test(frame.method)),
    emit: (method: string, params: object) => emit(method, params), complete: () => compactComplete(),
    seedGoal: (threadId: string, objective: string, status = 'active') => {
      const goal = { threadId, objective, tokenBudget: 1000, status,
        tokensUsed: 0, timeUsedSeconds: 0, createdAt: 0, updatedAt: 0 }
      goals.set(threadId, goal)
      return goal
    },
    seedHistory: (threadId: string, text: string) => histories.set(threadId, text),
    holdGoal: (threadId: string) => heldGoals.set(threadId, undefined),
    releaseGoal: (threadId: string, code?: number) => {
      const respond = heldGoals.get(threadId)
      expect(respond).toBeDefined()
      heldGoals.delete(threadId)
      respond?.(code)
    },
    disconnect: () => disconnect(),
    dropFileWrite: () => { dropFileWrite = true },
    denyFileWrite: (deny: boolean) => { denyFileWrite = deny },
    storeFile, fileRequests, fileBody: (name: string) => files.get(name)?.text, removeFile: (name: string) => files.delete(name),
    savedGoal: (threadId: string) => goals.get(threadId),
    failList: () => { failList = true },
    holdFile: (key: string) => heldReads.set(key, undefined),
    releaseFile: (key: string) => {
      const respond = heldReads.get(key)
      expect(respond).toBeDefined()
      heldReads.delete(key)
      respond?.()
    },
    finishGoalSave: (outcome: 'saved' | 'rejected' | 'malformed') => finishGoalSave(outcome),
    finishGoalClear: (outcome: 'cleared' | 'malformed') => finishGoalClear(outcome),
  }
}

test('opens Phase 9 connection sections on demand and reads only the selected goal alongside history', { tag: ['@connection', '@goals-skills', '@history', '@providers', '@protocol'] }, async ({ page }) => {
  const server = await fixture(page)
  await page.goto('/#/thread/alpha')
  await expect(page.locator('#title')).toHaveText('Alpha')
  await page.locator('#older').click()
  await expect(page.getByText('Stored response', { exact: true })).toBeVisible()
  const methods = () => server.phaseFrames().map(frame => frame.method)
  expect(methods()).toEqual(['thread/goal/get'])
  await (await openSidebarOptions(page)).getByRole('button', { name: 'Connection Settings', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Connection Settings' })
  await expect(dialog).toContainText('Editable in App Server user configuration')
  await expect(dialog).toContainText('Environment variable authentication · Status unknown')
  const cloud = dialog.getByRole('listitem').filter({ hasText: 'Fixture Google Cloud (gcp)' })
  await expect(cloud).toContainText('Read-only in App Server user configuration')
  await expect(cloud).toContainText('Authentication method not reported · Status unknown')
  await expect(dialog).not.toContainText('SECRET_ENV_KEY')
  await expect(dialog).not.toContainText('/private/credentials.json')
  expect(methods()).toEqual(['thread/goal/get'])

  await dialog.getByRole('region', { name: 'Account', exact: true }).getByText('Account', { exact: true }).click()
  await expect(dialog.getByText('ChatGPT', { exact: true })).toBeVisible()
  await expect(dialog.getByText('Plan · plus', { exact: true })).toBeVisible()
  await expect(dialog.getByText('Authenticated', { exact: true })).toBeVisible()
  await expect(dialog.getByText('<b>fixture</b>@example.test', { exact: true })).toBeVisible()
  expect(server.frames.find(frame => frame.method === 'account/read')?.params).toEqual({ refreshToken: false })
  await dialog.getByText('Rate limits', { exact: true }).click()
  await expect(dialog).toContainText('23% used · resets')
  server.emit('account/rateLimits/updated', { rateLimits: {
    limitId: 'codex', limitName: null, primary: { usedPercent: 42, windowDurationMins: 300, resetsAt: null }, secondary: null,
  } })
  await expect(dialog).toContainText('42% used · resets')
  await dialog.getByText('Memory', { exact: true }).click()
  await expect(dialog).toContainText('Consolidated threads · 14')
  await dialog.getByText('Remote Control', { exact: true }).click()
  await expect(dialog.getByText('Connected', { exact: true })).toBeVisible()
  expect(server.frames.filter(frame => frame.method === 'remoteControl/client/list')).toEqual([])
  await dialog.getByText('Registered clients', { exact: true }).click()
  await expect(dialog.getByText('Fixture laptop')).toBeVisible()
  await dialog.getByRole('button', { name: 'More registered clients' }).click()
  await expect(dialog.getByText('Fixture phone')).toBeVisible()
  expect(methods()).toEqual(['thread/goal/get', 'account/read', 'account/rateLimits/read',
    'memory/status', 'remoteControl/status/read', 'remoteControl/client/list', 'remoteControl/client/list'])
  expect(server.frames.filter(frame => frame.method === 'remoteControl/client/list').map(frame => frame.params))
    .toEqual([{ environmentId: 'native-environment', cursor: null, limit: 25 },
      { environmentId: 'native-environment', cursor: 'next-client', limit: 25 }])
  const storage = await page.evaluate(() => JSON.stringify(localStorage))
  for (const value of ['fixture</b>@example.test', 'SECRET_ENV_KEY', 'native-environment']) expect(storage).not.toContain(value)
})

test('shows configuration and usage and operates on goals, Compact and Review on mobile', { tag: ['@providers', '@goals-skills', '@approvals-subagents', '@mobile', '@protocol'] }, async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 640 })
  const server = await fixture(page, { delayGoalClear: true })
  await page.goto('/#/thread/alpha')
  await expect(page.locator('#title')).toHaveText('Alpha')
  const actions = page.locator('#thread-actions-dialog')
  await page.getByRole('button', { name: 'Conversation actions' }).click()
  await page.getByRole('menuitem', { name: 'Properties', exact: true }).click()
  await expect(actions.locator('#thread-sandbox')).toHaveText('workspaceWrite')
  server.emit('thread/settings/updated', { threadId: 'alpha', threadSettings: {
    sandboxPolicy: { type: 'readOnly' }, approvalPolicy: 'never', activePermissionProfile: { id: ':read-only' },
  } })
  await expect(actions.locator('#thread-permission-profile')).toHaveText(':read-only')
  server.emit('thread/tokenUsage/updated', { threadId: 'alpha', turnId: 'prior',
    tokenUsage: { total: { ...counts, totalTokens: 120 }, last: counts, modelContextWindow: 1000 } })
  await actions.getByText('Token usage', { exact: true }).click()
  await expect(actions).toContainText('Context limit 1,000 tokens')
  await expect(actions.locator('#thread-usage-counts')).toContainText('120')
  expect(server.phaseFrames().map(frame => frame.method)).toEqual(['thread/goal/get'])

  await actions.getByRole('button', { name: 'Thread goal' }).click()
  const goal = page.getByRole('dialog', { name: 'Thread goal' })
  await expect(goal.getByText('No goal saved.')).toBeVisible()
  const status = goal.getByLabel('Status', { exact: true })
  await expect(status).toHaveValue('active')
  await goal.getByLabel('Objective').fill('Complete the mobile fixture')
  await goal.getByLabel('Token budget (optional)').fill('1000')
  await goal.getByRole('button', { name: 'Set goal', exact: true }).click()
  await expect(goal).toContainText('Active · 0 tokens used')
  await status.selectOption('paused')
  await goal.getByRole('button', { name: 'Set goal', exact: true }).click()
  await expect(goal).toContainText('Paused · 0 tokens used')
  await status.selectOption('active')
  await goal.getByRole('button', { name: 'Set goal', exact: true }).click()
  await expect(goal).toContainText('Active · 0 tokens used')
  const clear = goal.getByRole('button', { name: 'Clear goal', exact: true })
  const clearRequests = () => server.frames.filter(frame => frame.method === 'thread/goal/clear').map(frame => frame.params)
  await clear.click()
  await expect.poll(clearRequests).toEqual([{ threadId: 'alpha', origin: 'user' }])
  await expect(clear).toBeDisabled()
  await expect(goal).toContainText('Saving goal change…')
  await clear.evaluate(button => button.click())
  server.finishGoalClear('cleared')
  await expect(goal.getByText('No goal saved.')).toBeVisible()
  await expect(clear).toBeHidden()
  expect(clearRequests()).toEqual([{ threadId: 'alpha', origin: 'user' }])
  await page.keyboard.press('Escape')
  expect(server.frames.filter(frame => /thread\/goal\/(set|clear)/.test(frame.method)).every(
    frame => frame.params?.origin === 'user')).toBe(true)

  const compact = actions.getByRole('button', { name: 'Compact context' })
  await compact.click()
  await expect(actions).toContainText('Compaction accepted. Waiting for completion')
  await expect(compact).toBeDisabled()
  server.complete()
  await expect(actions).toContainText('Context compacted.')
  expect(server.frames.filter(frame => frame.method === 'thread/compact/start')).toHaveLength(1)

  await actions.getByRole('button', { name: 'Code review' }).click()
  const review = page.getByRole('dialog', { name: 'Code review' })
  await expect(review.getByLabel('Base branch')).toBeHidden()
  await review.getByLabel('Review target').selectOption('baseBranch')
  await expect(review.getByLabel('Base branch')).toBeVisible()
  await expect(review.getByRole('button', { name: 'Start review' })).toBeDisabled()
  await review.getByLabel('Review target').selectOption('commit')
  await expect(review.getByLabel('Commit SHA')).toBeVisible()
  await expect(review.getByLabel('Base branch')).toBeHidden()
  await review.getByLabel('Review target').selectOption('custom')
  await review.getByLabel('Review description').fill('Review the fixture')
  await expect(review.getByLabel('Commit SHA')).toBeHidden()
  await review.getByRole('button', { name: 'Start review' }).click()
  await expect(actions).toBeHidden()
  expect(server.frames.find(frame => frame.method === 'review/start')?.params).toEqual({
    threadId: 'alpha', target: { type: 'custom', instructions: 'Review the fixture' }, delivery: 'inline',
  })
  await page.getByRole('button', { name: 'Stop', exact: true }).click()
  expect(server.frames.find(frame => frame.method === 'turn/interrupt')?.params)
    .toEqual({ threadId: 'alpha', turnId: 'active-review' })
  await expect(page.getByRole('button', { name: 'Stop', exact: true })).toBeHidden()
})

test('opens the selected thread goal from either entry point and saves from the composer', { tag: ['@goals-skills', '@composer', '@mobile'] }, async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 })
  const server = await fixture(page)
  server.seedGoal('alpha', 'Alpha objective')
  server.seedGoal('readonly', 'Read-only objective', 'budgetLimited')
  await page.goto('/#/thread/alpha')
  await expect(page.locator('#title')).toHaveText('Alpha')
  const tools = page.getByLabel('Attachments', { exact: true })
  const shortcut = page.getByRole('button', { name: 'Thread goal…', exact: true })
  const actions = page.locator('#thread-actions-dialog')
  const goal = page.getByRole('dialog', { name: 'Thread goal' })
  const objective = goal.getByLabel('Objective')
  const budget = goal.getByLabel('Token budget (optional)')
  const close = goal.getByRole('button', { name: 'Close', exact: true })
  const read = (threadId: string) => ({ method: 'thread/goal/get', params: { threadId } })

  await page.getByRole('button', { name: 'Conversation actions' }).click()
  await page.getByRole('menuitem', { name: 'Properties', exact: true }).click()
  const action = actions.getByRole('button', { name: 'Thread goal', exact: true })
  await action.click()
  await expect(objective).toHaveValue('Alpha objective')
  await close.click()
  await expect(action).toBeFocused()
  await actions.getByRole('button', { name: 'Close', exact: true }).click()
  expect(server.phaseFrames()).toMatchObject([read('alpha')])

  await page.goto('/#/thread/readonly')
  await expect(page.locator('#title')).toHaveText('Read-only')
  await tools.click()
  await shortcut.click()
  await expect(objective).toHaveValue('Read-only objective')
  await expect(objective).toBeDisabled()
  await expect(goal.getByLabel('Status', { exact: true })).toHaveValue('budgetLimited')
  await expect(goal.getByLabel('Status', { exact: true })).toBeDisabled()
  await expect(goal.getByRole('button', { name: 'Set goal', exact: true })).toBeDisabled()
  await close.click()
  await expect(tools).toBeFocused()
  expect(server.phaseFrames()).toMatchObject([read('alpha'), read('readonly')])

  await page.goto('/#/thread/alpha')
  const draft = page.getByRole('textbox', { name: 'Message' })
  await draft.fill('Keep this draft')
  await tools.press('Enter')
  await expect(shortcut).toBeInViewport()
  expect((await shortcut.boundingBox())?.height).toBeGreaterThanOrEqual(44)
  for (let i = 0; i < 5 && !(await shortcut.evaluate(node => node === document.activeElement)); i++) {
    await page.keyboard.press('Tab')
  }
  await expect(shortcut).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(goal.getByRole('heading')).toBeFocused()
  await expect(objective).toHaveValue('Alpha objective')
  await expect(budget).toHaveValue('1000')
  await expect(page.locator('#composer-tools[open]')).toHaveCount(0)
  expect(await goal.evaluate(node => node.scrollWidth)).toBeLessThanOrEqual(320)
  await objective.fill('Updated Alpha objective')
  await budget.fill('2000')
  await goal.getByRole('button', { name: 'Set goal', exact: true }).click()
  await expect(objective).toBeEnabled()
  await expect(goal.getByRole('button', { name: 'Set goal', exact: true })).toBeDisabled()
  await expect(goal).toContainText('Active · 0 tokens used')
  await page.keyboard.press('Escape')
  await expect(goal).toBeHidden()
  await expect(tools).toBeFocused()
  await expect(draft).toHaveValue('Keep this draft')
  expect(server.phaseFrames()).toMatchObject([read('alpha'), read('readonly'), read('alpha'),
    { method: 'thread/goal/set', params: { threadId: 'alpha', objective: 'Updated Alpha objective',
      tokenBudget: 2000, origin: 'user' } }])
})

test('saves each goal status explicitly and leaves the stored objective and budget intact', { tag: ['@goals-skills', '@protocol'] }, async ({ page }) => {
  const server = await fixture(page)
  const stored = '  Stored objective  '
  server.seedGoal('alpha', stored, 'paused')
  await page.goto('/#/thread/alpha')
  const summary = page.locator('#thread-goal-summary')
  await summary.click()
  const goal = page.getByRole('dialog', { name: 'Thread goal' })
  const status = goal.getByLabel('Status', { exact: true })
  const save = goal.getByRole('button', { name: 'Set goal', exact: true })
  const statuses = [
    ['active', 'Active'], ['paused', 'Paused'], ['blocked', 'Blocked'], ['complete', 'Complete'],
    ['usageLimited', 'Usage limited'], ['budgetLimited', 'Budget limited'],
  ] as const
  await expect(status.locator('option')).toHaveText(statuses.map(([, label]) => label))
  await expect(status).toHaveValue('paused')
  await expect(save).toBeDisabled()
  let displayed = 'Paused'
  const changes: object[] = []
  for (const [value, label] of statuses) {
    await status.selectOption(value)
    await expect(save).toBeEnabled()
    await expect(summary).toHaveText(`Goal · ${displayed} · Stored objective`)
    expect(goalWrites(server.frames).map(frame => frame.params)).toEqual(changes)
    await save.click()
    changes.push({ threadId: 'alpha', origin: 'user', status: value })
    await expect(summary).toHaveText(`Goal · ${label} · Stored objective`)
    await expect(goal).toContainText(`${label} · 0 tokens used`)
    await expect(goal.getByLabel('Objective')).toHaveValue(stored)
    await expect(goal.getByLabel('Token budget (optional)')).toHaveValue('1000')
    await expect(save).toBeDisabled()
    expect(goalWrites(server.frames).map(frame => frame.params)).toEqual(changes)
    displayed = label
  }
})

test('allows pausing a writable goal when its provider blocks activation', { tag: ['@goals-skills', '@providers', '@protocol'] }, async ({ page }) => {
  const server = await fixture(page, { providerIssue: true })
  server.seedGoal('alpha', 'Stored objective')
  await page.goto('/#/thread/alpha')
  await page.locator('#thread-goal-summary').click()
  const goal = page.getByRole('dialog', { name: 'Thread goal' })
  const status = goal.getByLabel('Status', { exact: true })
  const save = goal.getByRole('button', { name: 'Set goal', exact: true })
  const saveClose = goal.getByRole('button', { name: 'Set goal & Close' })
  await expect(goal).toContainText('Execution is unavailable')
  await expect(status).toBeEnabled()
  await goal.getByLabel('Objective').fill('Updated objective')
  await expect(save).toBeDisabled()
  await expect(saveClose).toBeDisabled()
  await status.selectOption('paused')
  await expect(save).toBeEnabled()
  await save.click()
  await expect(goal).toContainText('Paused · 0 tokens used')
  await status.selectOption('active')
  await expect(goal).toContainText('Execution is unavailable')
  await expect(save).toBeDisabled()
  await expect(saveClose).toBeDisabled()
  expect(goalWrites(server.frames).map(frame => frame.params)).toEqual([
    { threadId: 'alpha', origin: 'user', objective: 'Updated objective', status: 'paused' },
  ])
})

test('adopts notified goal fields until they are edited and saves against the current server values', { tag: ['@goals-skills', '@protocol'] }, async ({ page }) => {
  const server = await fixture(page)
  const threadId = 'alpha'
  const seeded = server.seedGoal(threadId, 'Stored objective', 'paused')
  await page.goto('/#/thread/alpha')
  const summary = page.locator('#thread-goal-summary')
  await summary.click()
  const goal = page.getByRole('dialog', { name: 'Thread goal' })
  const objective = goal.getByLabel('Objective')
  const budget = goal.getByLabel('Token budget (optional)')
  const status = goal.getByLabel('Status', { exact: true })
  const update = (next: Partial<Goal>) => server.emit('thread/goal/updated', {
    threadId, turnId: null, goal: { ...seeded, ...next },
  })

  await budget.fill('1500')
  update({ objective: 'First server objective', status: 'complete', tokenBudget: 2000 })
  await expect(summary).toHaveText('Goal · Complete · First server objective')
  await expect(objective).toHaveValue('First server objective')
  await expect(status).toHaveValue('complete')
  await expect(budget).toHaveValue('1500')

  await objective.fill('Draft objective')
  await status.selectOption('usageLimited')
  const latest = server.seedGoal(threadId, 'Latest server objective', 'blocked')
  update(latest)
  await expect(summary).toHaveText('Goal · Blocked · Latest server objective')
  await expect(objective).toHaveValue('Draft objective')
  await expect(status).toHaveValue('usageLimited')
  await expect(budget).toHaveValue('1500')
  expect(goalWrites(server.frames)).toHaveLength(0)

  await goal.getByRole('button', { name: 'Set goal', exact: true }).click()
  await expect(summary).toHaveText('Goal · Usage limited · Draft objective')
  expect(goalWrites(server.frames).map(frame => frame.params)).toEqual([
    { threadId, origin: 'user', objective: 'Draft objective', status: 'usageLimited', tokenBudget: 1500 },
  ])
})

test('shows the goal after saved messages at 320px, truncates its text and preserves reading position', { tag: ['@goals-skills', '@history', '@mobile'] }, async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 })
  const server = await fixture(page)
  const threadId = 'alpha'
  const objective = 'First line\r\nSecond line\n' + '長い目標'.repeat(150)
  const seeded = server.seedGoal(threadId, objective)
  server.seedHistory(threadId, Array.from({ length: 50 }, (_, index) => `Saved paragraph ${index + 1}`).join('\n\n'))
  server.holdGoal(threadId)
  await page.goto('/#/thread/alpha')
  const history = page.locator('#scroll')
  const summary = page.locator('#thread-goal-summary')
  await expect(page.getByText('Saved paragraph 50', { exact: true })).toBeVisible()
  await expect(summary).toBeHidden()
  await history.evaluate(node => { node.scrollTop = node.scrollHeight })
  await expect.poll(() => server.frames.filter(frame => frame.method === 'thread/goal/get')).toHaveLength(1)
  server.releaseGoal(threadId)
  await expect(summary).toBeInViewport()
  await expect(summary).toHaveText('Goal · Active · ' + objective.replace(/\s+/g, ' '))
  expect(await summary.evaluate(button => {
    const style = getComputedStyle(button)
    return button.scrollWidth > button.clientWidth && button.getBoundingClientRect().right <= innerWidth
      && style.textOverflow === 'ellipsis' && style.whiteSpace === 'nowrap'
      && button.previousElementSibling?.id === 'timeline'
  })).toBe(true)

  await summary.focus()
  await page.keyboard.press('Enter')
  const dialog = page.getByRole('dialog', { name: 'Thread goal' })
  await expect(dialog.getByRole('heading')).toBeFocused()
  await expect(dialog.getByLabel('Objective')).toHaveValue(objective.replace(/\r\n/g, '\n'))
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
  await expect(summary).toBeFocused()
  expect(server.frames.filter(frame => frame.method === 'thread/goal/get')).toHaveLength(1)

  const top = await history.evaluate(node => {
    node.scrollTop = Math.floor((node.scrollHeight - node.clientHeight) / 2)
    return node.scrollTop
  })
  expect(top).toBeGreaterThan(0)
  for (const [status, label] of [['paused', 'Paused'], ['complete', 'Complete']]) {
    server.emit('thread/goal/updated', { threadId, turnId: null, goal: { ...seeded, status, objective: 'Updated objective' } })
    await expect(summary).toHaveText(`Goal · ${label} · Updated objective`)
    expect(await history.evaluate(node => node.scrollTop)).toBe(top)
  }
  server.emit('thread/goal/cleared', { threadId })
  await expect(summary).toBeHidden()
  expect(await history.evaluate(node => node.scrollTop)).toBe(top)
  server.emit('thread/goal/updated', { threadId, turnId: null, goal: seeded })
  await expect(summary).toBeVisible()
  expect(await history.evaluate(node => node.scrollTop)).toBe(top)
})

test('discards an earlier thread goal response and hides a goal when retrieval fails', { tag: ['@goals-skills', '@threads'] }, async ({ page }) => {
  const server = await fixture(page)
  server.seedGoal('alpha', 'First goal')
  server.seedGoal('readonly', 'Second goal', 'paused')
  server.holdGoal('alpha')
  await page.goto('/#/thread/alpha')
  const reads = () => server.frames.filter(frame => frame.method === 'thread/goal/get').map(frame => frame.params?.threadId)
  const summary = page.locator('#thread-goal-summary')
  await expect.poll(reads).toEqual(['alpha'])
  await page.goto('/#/thread/readonly')
  await expect(summary).toHaveText('Goal · Paused · Second goal')
  server.releaseGoal('alpha')
  server.emit('thread/goal/updated', { threadId: 'readonly', turnId: null,
    goal: server.seedGoal('readonly', 'Updated second goal', 'paused') })
  await expect(summary).toHaveText('Goal · Paused · Updated second goal')

  server.holdGoal('alpha')
  await page.goto('/#/thread/alpha')
  await expect.poll(reads).toEqual(['alpha', 'readonly', 'alpha'])
  await expect(summary).toBeHidden()
  await page.getByLabel('Attachments', { exact: true }).click()
  await page.getByRole('button', { name: 'Thread goal…', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Thread goal' })
  await expect(dialog).toContainText('Loading goal…')
  server.releaseGoal('alpha', -32603)
  await expect(dialog).toContainText('Could not retrieve the goal.')
  await expect(summary).toBeHidden()
})

test('retrieves the restored thread goal without holding up reconnect', { tag: ['@goals-skills', '@connection', '@persistence'] }, async ({ page }) => {
  const server = await fixture(page)
  const threadId = 'alpha'
  server.seedGoal(threadId, 'Original goal')
  await page.goto('/#/thread/alpha')
  const summary = page.locator('#thread-goal-summary')
  await expect(summary).toHaveText('Goal · Active · Original goal')
  server.seedGoal(threadId, 'Restored goal', 'complete')
  server.holdGoal(threadId)
  await (await openSidebarOptions(page)).getByRole('button', { name: 'Reconnect', exact: true }).click()
  await expect.poll(() => server.frames.filter(frame => frame.method === 'thread/goal/get')).toHaveLength(2)
  await expect(page.locator('#status .connection-state-label')).toHaveText('Connected')
  await expect(summary).toBeHidden()
  server.releaseGoal(threadId)
  await expect(summary).toHaveText('Goal · Complete · Restored goal')
})

async function expectGoalActionOrder(buttons: Locator[], wraps: boolean) {
  const boxes = await Promise.all(buttons.map(async button => (await button.boundingBox())!))
  for (let i = 1; i < boxes.length; i++) {
    const previous = boxes[i - 1]!
    const current = boxes[i]!
    if (current.y === previous.y) expect(current.x).toBeGreaterThanOrEqual(previous.x + previous.width)
    else expect(current.y).toBeGreaterThanOrEqual(previous.y + previous.height)
  }
  expect(boxes.at(-1)!.y > boxes[0]!.y).toBe(wraps)
}

for (const width of [1280, 320]) {
  test(`saves and closes the goal once and restores focus at ${width}px`, { tag: ['@goals-skills', ...(width < 768 ? ['@mobile'] : [])] }, async ({ page }) => {
    await page.setViewportSize({ width, height: width === 320 ? 568 : 720 })
    const server = await fixture(page, { delayGoalSave: true })
    server.seedGoal('alpha', 'Stored objective')
    await page.goto('/#/thread/alpha')
    const caller = width === 320
      ? page.getByLabel('Attachments', { exact: true })
      : page.getByRole('button', { name: 'Thread goal', exact: true })
    if (width === 320) {
      await caller.click()
      await page.getByRole('button', { name: 'Thread goal…', exact: true }).click()
    } else {
      await page.getByRole('button', { name: 'Conversation actions' }).click()
      await page.getByRole('menuitem', { name: 'Properties', exact: true }).click()
      await caller.click()
    }
    const goal = page.getByRole('dialog', { name: 'Thread goal' })
    const objective = goal.getByLabel('Objective')
    const budget = goal.getByLabel('Token budget (optional)')
    const status = goal.getByLabel('Status', { exact: true })
    const save = goal.getByRole('button', { name: 'Set goal', exact: true })
    const saveClose = goal.getByRole('button', { name: 'Set goal & Close', exact: true })
    const close = goal.getByRole('button', { name: 'Close', exact: true })
    const clear = goal.getByRole('button', { name: 'Clear goal', exact: true })
    await expect(objective).toHaveValue('Stored objective')
    await expect(save).toBeDisabled()
    await expect(saveClose).toBeDisabled()

    const buttons = [saveClose, save, clear, close]
    // On narrow screens the inline file controls add a scroll area. Tab must bring each Goal action into view.
    if (width === 1280) for (const button of buttons) await expect(button).toBeInViewport({ ratio: 1 })
    await expectGoalActionOrder(buttons, width === 320)
    expect(await goal.evaluate(node => node.scrollWidth)).toBeLessThanOrEqual(width)

    await objective.fill('Updated objective')
    await budget.fill('0')
    await expect(save).toBeDisabled()
    await expect(saveClose).toBeDisabled()
    await budget.fill('2000')
    await status.selectOption('blocked')
    await expect(save).toBeEnabled()
    await status.focus()
    for (const button of buttons) {
      await page.keyboard.press('Tab')
      await expect(button).toBeFocused()
      await expect(button).toBeInViewport({ ratio: 1 })
    }
    await saveClose.press('Enter')
    await expect(goal).toContainText('Saving goal change…')
    await expect(objective).toHaveValue('Updated objective')
    await expect(budget).toHaveValue('2000')
    await expect(save).toBeDisabled()
    await expect(saveClose).toBeDisabled()
    await expect(close).toBeEnabled()
    await save.evaluate(button => button.click())
    await saveClose.evaluate(button => button.click())
    const writes = () => server.frames.filter(frame => frame.method === 'thread/goal/set')
    await expect.poll(writes).toMatchObject([{ params: {
      threadId: 'alpha', objective: 'Updated objective', tokenBudget: 2000, status: 'blocked', origin: 'user',
    } }])
    server.finishGoalSave('saved')
    await expect(goal).toBeHidden()
    await expect(caller).toBeFocused()
    expect(writes()).toHaveLength(1)
  })

  test(`skips the hidden Clear action and saves with Enter in Token budget at ${width}px`, { tag: ['@goals-skills', ...(width < 768 ? ['@mobile'] : [])] }, async ({ page }) => {
    await page.setViewportSize({ width, height: width === 320 ? 568 : 720 })
    const server = await fixture(page)
    await page.goto('/#/thread/alpha')
    await page.getByLabel('Attachments', { exact: true }).click()
    await page.getByRole('button', { name: 'Thread goal…', exact: true }).click()
    const goal = page.getByRole('dialog', { name: 'Thread goal' })
    const budget = goal.getByLabel('Token budget (optional)')
    const status = goal.getByLabel('Status', { exact: true })
    const buttons = [
      goal.getByRole('button', { name: 'Set goal & Close', exact: true }),
      goal.getByRole('button', { name: 'Set goal', exact: true }),
      goal.getByRole('button', { name: 'Close', exact: true }),
    ]
    await expect(goal).toContainText('No goal saved.')
    await expect(goal.getByRole('button', { name: 'Clear goal', exact: true })).toBeHidden()
    await expectGoalActionOrder(buttons, width === 320)
    await goal.getByLabel('Objective').fill('Save with Enter')
    await budget.fill('2000')
    await status.focus()
    for (const button of buttons) {
      await page.keyboard.press('Tab')
      await expect(button).toBeFocused()
    }
    expect(goalWrites(server.frames)).toHaveLength(0)
    await budget.press('Enter')
    await expect(goal).toContainText('Active · 0 tokens used')
    await expect(goal).toBeVisible()
    expect(goalWrites(server.frames).map(frame => frame.params)).toEqual([
      { threadId: 'alpha', origin: 'user', objective: 'Save with Enter', tokenBudget: 2000 },
    ])
  })
}

test('keeps the pause and resume shortcut below the main actions and applies it only on save', { tag: ['@goals-skills', '@protocol'] }, async ({ page }) => {
  const server = await fixture(page)
  server.seedGoal('alpha', 'Stored objective')
  await page.goto('/#/thread/alpha')
  await page.locator('#thread-goal-summary').click()
  const goal = page.getByRole('dialog', { name: 'Thread goal' })
  const status = goal.getByLabel('Status', { exact: true })
  const close = goal.getByRole('button', { name: 'Close', exact: true })
  const pause = goal.getByRole('button', { name: 'Pause goal', exact: true })
  const resume = goal.getByRole('button', { name: 'Resume goal', exact: true })
  const closeBox = (await close.boundingBox())!
  expect((await pause.boundingBox())!.y).toBeGreaterThanOrEqual(closeBox.y + closeBox.height)
  await close.focus()
  await page.keyboard.press('Tab')
  await expect(pause).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(status).toHaveValue('paused')
  await resume.click()
  await expect(status).toHaveValue('active')
  await pause.click()
  expect(goalWrites(server.frames)).toHaveLength(0)
  await goal.getByRole('button', { name: 'Set goal', exact: true }).click()
  await expect(goal).toContainText('Paused · 0 tokens used')
  expect(goalWrites(server.frames).map(frame => frame.params)).toEqual([
    { threadId: 'alpha', origin: 'user', status: 'paused' },
  ])
})

for (const { outcome, feedback } of [
  { outcome: 'rejected', feedback: 'App Server rejected the goal change.' },
  { outcome: 'malformed', feedback: 'Goal change unconfirmed. Refresh the goal before trying again.' },
  { outcome: 'disconnected', feedback: 'Goal change unconfirmed. Reconnect and refresh the goal before trying again.' },
] as const) {
  test(`keeps the goal editor and input after a ${outcome} save-and-close request`, { tag: ['@goals-skills', '@protocol', ...(outcome === 'disconnected' ? ['@connection'] : [])] }, async ({ page }) => {
    const server = await fixture(page, { delayGoalSave: true })
    server.seedGoal('alpha', 'Stored objective')
    await page.goto('/#/thread/alpha')
    await page.getByRole('button', { name: 'Conversation actions' }).click()
    await page.getByRole('menuitem', { name: 'Properties', exact: true }).click()
    await page.getByRole('button', { name: 'Thread goal', exact: true }).click()
    const goal = page.getByRole('dialog', { name: 'Thread goal' })
    const objective = goal.getByLabel('Objective')
    const budget = goal.getByLabel('Token budget (optional)')
    const status = goal.getByLabel('Status', { exact: true })
    const save = goal.getByRole('button', { name: 'Set goal', exact: true })
    const saveClose = goal.getByRole('button', { name: 'Set goal & Close', exact: true })
    await expect(objective).toHaveValue('Stored objective')
    await objective.fill('Draft objective')
    await budget.fill('2000')
    await status.selectOption('paused')
    await saveClose.click()
    const writes = () => server.frames.filter(frame => frame.method === 'thread/goal/set')
    await expect.poll(writes).toHaveLength(1)
    const update = (tokensUsed: number) => server.emit('thread/goal/updated', { threadId: 'alpha', turnId: null, goal: {
      threadId: 'alpha', objective: 'Server objective', status: 'active', tokenBudget: 3000,
      tokensUsed, timeUsedSeconds: 0, createdAt: 0, updatedAt: 1,
    } })
    update(1)
    await expect(goal).toContainText('Active · 1 tokens used')
    await expect(goal).toContainText('Saving goal change…')
    await expect(objective).toHaveValue('Draft objective')
    await expect(budget).toHaveValue('2000')
    await expect(status).toHaveValue('paused')
    if (outcome === 'disconnected') server.disconnect()
    else server.finishGoalSave(outcome)
    await expect(goal).toContainText(feedback)
    if (outcome === 'rejected') {
      update(2)
      await expect(goal).toContainText('Active · 2 tokens used')
      await expect(goal).toContainText(feedback)
      await expect(save).toBeEnabled()
      await expect(saveClose).toBeEnabled()
    } else {
      await expect(save).toBeDisabled()
      await expect(saveClose).toBeDisabled()
    }
    await expect(objective).toHaveValue('Draft objective')
    await expect(budget).toHaveValue('2000')
    await expect(status).toHaveValue('paused')
    if (outcome === 'disconnected') {
      await goal.getByRole('button', { name: 'Reconnect' }).click()
      await expect(goal.getByRole('button', { name: 'Reconnect' })).toBeHidden()
      const readCount = () => server.frames.filter(frame => frame.method === 'thread/goal/get').length
      expect(readCount()).toBe(2)
      await expect(save).toBeDisabled()
      await goal.getByRole('button', { name: 'Refresh goal' }).click()
      await expect(save).toBeEnabled()
      expect(readCount()).toBe(3)
      await expect(objective).toHaveValue('Draft objective')
      await expect(budget).toHaveValue('2000')
      await expect(status).toHaveValue('paused')
    }
    expect(writes()).toHaveLength(1)
  })
}

test('requires Refresh goal before another clear after an unconfirmed response', { tag: ['@goals-skills', '@protocol'] }, async ({ page }) => {
  const server = await fixture(page, { delayGoalClear: true })
  server.seedGoal('alpha', 'Stored objective')
  await page.goto('/#/thread/alpha')
  await page.locator('#thread-goal-summary').click()
  const goal = page.getByRole('dialog', { name: 'Thread goal' })
  const clear = goal.getByRole('button', { name: 'Clear goal', exact: true })
  const refresh = goal.getByRole('button', { name: 'Refresh goal' })
  const methods = () => server.phaseFrames().map(frame => frame.method)

  await clear.click()
  await expect.poll(methods).toEqual(['thread/goal/get', 'thread/goal/clear'])
  await expect(refresh).toBeDisabled()
  server.finishGoalClear('malformed')
  await expect(goal).toContainText('Goal change unconfirmed. Refresh the goal before trying again.')
  await expect(clear).toBeDisabled()
  await expect(goal.getByLabel('Objective')).toHaveValue('Stored objective')
  expect(methods()).toEqual(['thread/goal/get', 'thread/goal/clear'])

  await refresh.click()
  await expect(clear).toBeEnabled()
  await expect(goal.locator('#thread-goal-feedback')).toBeHidden()
  expect(methods()).toEqual(['thread/goal/get', 'thread/goal/clear', 'thread/goal/get'])
})

test('a late save acknowledgment leaves a reopened goal editor open', { tag: ['@goals-skills', '@protocol'] }, async ({ page }) => {
  const server = await fixture(page, { delayGoalSave: true })
  await page.goto('/#/thread/alpha')
  await page.getByRole('button', { name: 'Conversation actions' }).click()
  await page.getByRole('menuitem', { name: 'Properties', exact: true }).click()
  const caller = page.getByRole('button', { name: 'Thread goal', exact: true })
  await caller.click()
  const goal = page.getByRole('dialog', { name: 'Thread goal' })
  const objective = goal.getByLabel('Objective')
  const close = goal.getByRole('button', { name: 'Close', exact: true })
  await objective.fill('Saved objective')
  await goal.getByRole('button', { name: 'Set goal & Close', exact: true }).click()
  const writes = () => server.frames.filter(frame => frame.method === 'thread/goal/set')
  await expect.poll(writes).toHaveLength(1)
  await close.click()
  await expect(caller).toBeFocused()
  await caller.click()
  await expect(goal).toContainText('Saving goal change…')
  server.finishGoalSave('saved')
  await expect(objective).toHaveValue('Saved objective')
  await expect(objective).toBeEnabled()
  await objective.fill('Discard this change')
  await close.click()
  await expect(caller).toBeFocused()
  await caller.click()
  await expect(objective).toHaveValue('Saved objective')
  expect(writes()).toHaveLength(1)
})

test('keeps the composer goal shortcut available on an unsupported server until disconnect', { tag: ['@goals-skills', '@composer', '@connection'] }, async ({ page }) => {
  const server = await fixture(page, { supportsGoals: false })
  await page.goto('/')
  await expect(page.locator('#status .connection-state-label')).toHaveText('Connected')
  const tools = page.getByLabel('Attachments', { exact: true })
  const shortcut = page.getByRole('button', { name: 'Thread goal…', exact: true })
  await tools.click()
  await expect(shortcut).toBeDisabled()
  expect(server.phaseFrames()).toEqual([])
  await tools.click()

  await page.goto('/#/thread/alpha')
  await expect(page.locator('#title')).toHaveText('Alpha')
  await tools.click()
  await shortcut.click()
  const goal = page.getByRole('dialog', { name: 'Thread goal' })
  await expect(goal).toContainText('This App Server does not support thread goals.')
  await expect(page.locator('#thread-goal-summary')).toBeHidden()
  await expect(goal.getByRole('button', { name: 'Set goal', exact: true })).toBeDisabled()
  await page.keyboard.press('Escape')
  await expect(tools).toBeFocused()
  await tools.click()
  await expect(shortcut).toBeEnabled()
  server.disconnect()
  await expect(page.locator('#status .connection-state-label')).toHaveText('Disconnected')
  await expect(shortcut).toBeVisible()
  await expect(shortcut).toBeDisabled()
  expect(server.phaseFrames()).toMatchObject([{ method: 'thread/goal/get', params: { threadId: 'alpha' } }])
})

test('keeps Phase 9 execution controls disabled on archived and read-only threads', { tag: ['@goals-skills', '@providers', '@approvals-subagents', '@threads'] }, async ({ page }) => {
  const server = await fixture(page)
  for (const id of ['readonly', 'archived']) {
    await page.goto(`/#/thread/${id}`)
    await expect(page.locator('#title')).toHaveText(id === 'readonly' ? 'Read-only' : 'Archived fixture')
    await page.getByRole('button', { name: 'Conversation actions' }).click()
    await page.getByRole('menuitem', { name: 'Properties', exact: true }).click()
    await expect(page.getByRole('button', { name: 'Compact context' })).toBeDisabled()
    await expect(page.getByRole('button', { name: 'Code review' })).toBeDisabled()
    await page.getByRole('button', { name: 'Thread goal' }).click()
    await expect(page.getByText('No goal saved.', { exact: true })).toBeVisible()
    await expect(page.getByLabel('Objective')).toBeDisabled()
    await expect(page.getByRole('button', { name: 'Set goal', exact: true })).toBeDisabled()
    await page.keyboard.press('Escape')
    await page.keyboard.press('Escape')
  }
  expect(server.phaseFrames().map(frame => frame.method)).toEqual(['thread/goal/get', 'thread/goal/get'])
})

test('sends the selected native uncommitted, branch and commit review targets', { tag: ['@providers', '@approvals-subagents', '@protocol'] }, async ({ page }) => {
  const server = await fixture(page)
  const choices = [
    { target: { type: 'uncommittedChanges' } },
    { target: { type: 'baseBranch', branch: 'main' }, field: 'Base branch', input: ' main ' },
    { target: { type: 'commit', sha: 'abcdef123', title: null }, field: 'Commit SHA', input: ' abcdef123 ' },
  ]
  await page.goto('/#/thread/alpha')
  for (const { target, field, input } of choices) {
    await page.getByRole('button', { name: 'Conversation actions' }).click()
    await page.getByRole('menuitem', { name: 'Properties', exact: true }).click()
    await page.locator('#open-code-review').click()
    const review = page.getByRole('dialog', { name: 'Code review' })
    await review.getByLabel('Review target').selectOption(target.type)
    if (field && input) await review.getByLabel(field, { exact: true }).fill(input)
    else await expect(review.getByRole('textbox')).toHaveCount(0)
    await review.getByRole('button', { name: 'Start review' }).click()
    await expect(review).toBeHidden()
    expect(server.frames.findLast(frame => frame.method === 'review/start')?.params)
      .toEqual({ threadId: 'alpha', target, delivery: 'inline' })
    await page.getByRole('button', { name: 'Stop', exact: true }).click()
    await expect(page.getByRole('button', { name: 'Stop', exact: true })).toBeHidden()
    if (target !== choices.at(-1)?.target) await page.reload()
  }
})

async function openGoal(page: Page, thread = 'alpha') {
  await page.locator(`[data-action-thread="${thread}"]`).click()
  await page.getByRole('menuitem', { name: 'Properties', exact: true }).click()
  await page.getByRole('button', { name: 'Thread goal', exact: true }).click()
  return page.getByRole('dialog', { name: 'Thread goal', exact: true })
}

const goalWrites = (frames: Frame[]) => frames.filter(frame => /^thread\/goal\/(set|clear)$/.test(frame.method))

test('accepts free input while the parallel saved-text list is pending and after it fails', { tag: ['@goals-skills', '@protocol'] }, async ({ page }) => {
  const server = await fixture(page, { goalTexts: true })
  server.holdFile('list')
  server.failList()
  server.seedGoal('alpha', 'Existing goal')
  await page.goto('/#/thread/alpha')
  const goal = await openGoal(page)
  const picker = goal.getByLabel('Saved Goal text (optional)')
  const objective = goal.getByRole('textbox', { name: 'Objective', exact: true })
  const budget = goal.getByLabel('Token budget (optional)')
  await expect(picker.locator('option:checked')).toHaveText('Choose a saved text…')
  await expect(picker).toHaveAccessibleDescription('Loading saved texts…')
  await expect(picker).toBeDisabled()
  await expect(objective).toHaveValue('Existing goal')
  await expect(budget).toHaveValue('1000')
  await objective.fill('Free input while waiting')
  server.releaseFile('list')
  await expect(picker).toHaveAccessibleDescription('App Server permissions do not allow this file operation.')
  await expect(objective).toHaveValue('Free input while waiting')
  await objective.fill('Free input after failure')
  expect(goalWrites(server.frames)).toHaveLength(0)
  await goal.getByRole('button', { name: 'Set goal', exact: true }).click()
  await expect.poll(() => goalWrites(server.frames)).toMatchObject([{ params: {
    threadId: 'alpha', objective: 'Free input after failure', origin: 'user',
  } }])
  expect(goalWrites(server.frames)[0]?.params).not.toHaveProperty('tokenBudget')
  await expect(budget).toHaveValue('1000')
})

test('ignores late saved-text reads after reselection, Objective input, reopening or switching threads', { tag: ['@goals-skills', '@threads', '@protocol'] }, async ({ page }) => {
  const server = await fixture(page, { goalTexts: true })
  server.storeFile('slow.md', 'Stale text')
  server.storeFile('fast.md', 'Current text')
  server.seedGoal('alpha', 'Existing objective')
  server.seedGoal('beta', 'Existing objective')
  await page.goto('/#/thread/alpha')
  const goal = await openGoal(page)
  const picker = goal.getByLabel('Saved Goal text (optional)')
  const objective = goal.getByRole('textbox', { name: 'Objective', exact: true })
  const budget = goal.getByLabel('Token budget (optional)')
  const use = goal.getByRole('button', { name: 'Use text' })
  const edit = goal.getByRole('button', { name: 'Edit file' })
  const close = goal.getByRole('button', { name: 'Close', exact: true })
  await budget.fill('500')

  async function startRead(action = use) {
    const previous = server.fileRequests.length
    server.holdFile('slow.md')
    await picker.selectOption('slow.md')
    await action.click()
    await expect.poll(() => server.fileRequests.slice(previous)).toContainEqual({ action: 'read', name: 'slow.md' })
  }
  async function finishRead(threadId: string, tokensUsed: number) {
    server.releaseFile('slow.md')
    // The notification follows the held response on the same socket.
    server.emit('thread/goal/updated', { threadId, turnId: null, goal: {
      threadId, status: 'active', objective: 'Existing objective', tokenBudget: 1000, tokensUsed,
      timeUsedSeconds: 0, createdAt: 1, updatedAt: tokensUsed,
    } })
    await expect(goal.locator('#thread-goal-status')).toContainText(`${tokensUsed} tokens used`)
  }

  await startRead(edit)
  await picker.selectOption('fast.md')
  await edit.click()
  const editor = goal.getByRole('textbox', { name: 'Editing fast.md' })
  await expect(editor).toHaveValue('Current text')
  await finishRead('alpha', 1)
  await expect(editor).toHaveValue('Current text')
  await expect(objective).toHaveValue('Existing objective')

  await startRead()
  await picker.selectOption('fast.md')
  await use.click()
  await expect(objective).toHaveValue('Current text')
  await finishRead('alpha', 2)
  await expect(objective).toHaveValue('Current text')
  await expect(picker).toHaveValue('fast.md')
  await expect(budget).toHaveValue('500')

  await startRead()
  await objective.fill('Typed during read')
  await finishRead('alpha', 3)
  await expect(objective).toHaveValue('Typed during read')
  await expect(picker).toHaveValue('slow.md')
  await expect(use).toBeEnabled()

  await startRead()
  await close.click()
  await page.getByRole('button', { name: 'Thread goal', exact: true }).click()
  await expect(objective).toBeEnabled()
  await finishRead('alpha', 4)
  await expect(objective).toHaveValue('Existing objective')
  await expect(picker).toHaveValue('')

  await startRead()
  await page.evaluate(() => { location.hash = '/thread/beta' })
  await expect(goal).toBeHidden()
  await expect(page.locator('#title')).toHaveText('Beta')
  await page.getByRole('dialog', { name: 'Alpha', exact: true }).getByRole('button', { name: 'Close', exact: true }).click()
  await openGoal(page, 'beta')
  await expect(objective).toBeEnabled()
  await finishRead('beta', 5)
  await expect(objective).toHaveValue('Existing objective')
  await expect(picker).toHaveValue('')
  expect(goalWrites(server.frames)).toHaveLength(0)
})

test('reports oversized or missing saved text beside the picker without changing the Objective', { tag: ['@goals-skills', '@composer', '@protocol'] }, async ({ page }) => {
  const server = await fixture(page, { goalTexts: true })
  const oversized = '🎯'.repeat(4001)
  server.storeFile('oversized.md', oversized)
  server.storeFile('missing.md', 'External deletion')
  await page.goto('/#/thread/alpha')
  const goal = await openGoal(page)
  const picker = goal.getByLabel('Saved Goal text (optional)')
  const objective = goal.getByRole('textbox', { name: 'Objective', exact: true })
  const budget = goal.getByLabel('Token budget (optional)')
  const use = goal.getByRole('button', { name: 'Use text' })
  await objective.fill('Objective draft')
  await budget.fill('500')
  await picker.selectOption('oversized.md')
  await use.click()
  await expect(picker).toHaveAccessibleDescription('Saved text must contain 1 to 4,000 characters. Use Edit file to revise it.')
  await expect(picker).toHaveValue('oversized.md')
  await goal.getByRole('button', { name: 'Edit file' }).click()
  await expect(goal.getByRole('textbox', { name: 'Editing oversized.md' })).toHaveValue(oversized)
  await expect(objective).toHaveValue('Objective draft')
  server.removeFile('missing.md')
  await picker.selectOption('missing.md')
  await use.click()
  await expect(picker).toHaveAccessibleDescription('The file is missing. Reload saved texts.')
  await expect(picker).toHaveValue('missing.md')
  await expect(objective).toHaveValue('Objective draft')
  await expect(budget).toHaveValue('500')
  expect(goalWrites(server.frames)).toHaveLength(0)
})

test('edits an existing file and closes by keyboard at 320px without applying the Goal', { tag: ['@goals-skills', '@composer', '@mobile', '@protocol'] }, async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 })
  const server = await fixture(page, { goalTexts: true })
  const applied = server.seedGoal('alpha', 'Existing\r\nobjective', 'paused')
  server.storeFile('goal.md', 'Reusable objective')
  await page.goto('/#/thread/alpha')
  const tools = page.getByLabel('Attachments', { exact: true })
  await tools.focus()
  await page.keyboard.press('Enter')
  const shortcut = page.getByRole('button', { name: 'Thread goal…', exact: true })
  for (let i = 0; i < 12 && !(await shortcut.evaluate(node => document.activeElement === node)); i++) {
    await page.keyboard.press('Tab')
  }
  await expect(shortcut).toBeFocused()
  await page.keyboard.press('Enter')
  const goal = page.getByRole('dialog', { name: 'Thread goal', exact: true })
  const picker = goal.getByLabel('Saved Goal text (optional)')
  const objective = goal.getByRole('textbox', { name: 'Objective', exact: true })
  const use = goal.getByRole('button', { name: 'Use text' })
  const edit = goal.getByRole('button', { name: 'Edit file' })
  const editor = goal.getByRole('textbox', { name: 'Editing goal.md' })
  const save = goal.getByRole('button', { name: 'Save file', exact: true })
  const close = goal.getByRole('button', { name: 'Close', exact: true })
  await expect(objective).toHaveValue('Existing\nobjective')
  await objective.fill('Independent Objective draft')
  await expect(goal.getByRole('button', { name: 'Set goal', exact: true })).toBeEnabled()
  await page.keyboard.press('Shift+Tab')
  await expect(goal.getByRole('button', { name: 'Reload saved texts' })).toBeFocused()
  await page.keyboard.press('Shift+Tab')
  await expect(picker).toBeFocused()
  await page.keyboard.press('ArrowDown')
  await expect(picker).toHaveValue('goal.md')
  await expect(objective).toHaveValue('Independent Objective draft')
  expect(server.fileRequests.map(request => request.action)).toEqual(['list'])
  await page.keyboard.press('Tab')
  await expect(use).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(edit).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(editor).toBeFocused()
  await expect(editor).toHaveValue('Reusable objective')
  expect(await goal.evaluate(node => node.scrollWidth)).toBeLessThanOrEqual(320)
  await expect(objective).toBeVisible()
  await page.keyboard.press('End')
  await page.keyboard.press('Enter')
  await page.keyboard.type('Keyboard revision')
  await expect(use).toBeDisabled()
  await page.keyboard.press('Tab')
  await expect(save).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(goal.getByText('Saved goal.md.', { exact: true })).toBeVisible()
  await expect(picker).toHaveValue('goal.md')
  await expect(objective).toHaveValue('Independent Objective draft')
  await expect(goal.getByLabel('Token budget (optional)')).toHaveValue('1000')
  await expect(goal.getByLabel('Status', { exact: true })).toHaveValue('paused')
  for (let i = 0; i < 16 && !(await close.evaluate(node => document.activeElement === node)); i++) {
    await page.keyboard.press('Tab')
  }
  await expect(close).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(goal).toBeHidden()
  await expect(tools).toBeFocused()
  expect(server.fileBody('goal.md')).toBe('Reusable objective\nKeyboard revision')
  expect(server.savedGoal('alpha')).toEqual(applied)
  expect(goalWrites(server.frames)).toHaveLength(0)
})

test('creates a Markdown file from Objective and closes without applying the Goal', { tag: ['@goals-skills', '@protocol'] }, async ({ page }) => {
  const server = await fixture(page, { goalTexts: true })
  const applied = server.seedGoal('alpha', 'Applied objective', 'paused')
  const body = '# 日本語の目標\n\n保存する'
  await page.goto('/#/thread/alpha')
  const goal = await openGoal(page)
  const objective = goal.getByRole('textbox', { name: 'Objective', exact: true })
  const picker = goal.getByLabel('Saved Goal text (optional)')
  const filename = goal.getByLabel('New Markdown file name')
  await expect(filename).toBeHidden()
  await objective.fill(body)
  await expect(goal.getByRole('button', { name: 'Set goal', exact: true })).toBeEnabled()
  await goal.getByRole('button', { name: 'Save objective as new file…' }).click()
  await expect(filename).toBeFocused()
  await filename.fill('目標')
  await filename.press('Enter')
  await expect(goal.getByText('Created 目標.md.', { exact: true })).toBeVisible()
  await expect(filename).toBeHidden()
  await expect(picker).toHaveValue('目標.md')
  await expect(objective).toHaveValue(body)
  await goal.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(goal).toBeHidden()
  expect(server.fileBody('目標.md')).toBe(body)
  expect(server.savedGoal('alpha')).toEqual(applied)
  expect(goalWrites(server.frames)).toHaveLength(0)
})

test('uses the saved body immediately after saving and confirms Objective replacement without changing budget or status', { tag: ['@goals-skills', '@protocol'] }, async ({ page }) => {
  const server = await fixture(page, { goalTexts: true })
  server.seedGoal('alpha', 'Applied objective')
  server.storeFile('goal.md', 'File body')
  await page.goto('/#/thread/alpha')
  const goal = await openGoal(page)
  const picker = goal.getByLabel('Saved Goal text (optional)')
  const objective = goal.getByRole('textbox', { name: 'Objective', exact: true })
  const budget = goal.getByLabel('Token budget (optional)')
  const status = goal.getByLabel('Status', { exact: true })
  const use = goal.getByRole('button', { name: 'Use text' })
  await objective.fill('Unsaved Objective')
  await budget.fill('500')
  await status.selectOption('paused')
  await picker.selectOption('goal.md')
  await expect(objective).toHaveValue('Unsaved Objective')
  await goal.getByRole('button', { name: 'Edit file' }).click()
  const editor = goal.getByRole('textbox', { name: 'Editing goal.md' })
  await expect(editor).toHaveValue('File body')
  await editor.fill('Updated Markdown')
  await expect(use).toBeDisabled()
  server.holdFile('goal.md') // Hold the editor revision refresh, not the explicit copy.
  await goal.getByRole('button', { name: 'Save file' }).click()
  await expect(goal.getByText('Saved goal.md.', { exact: true })).toBeVisible()
  await expect.poll(() => server.fileRequests.map(request => request.action)).toEqual(['list', 'read', 'update', 'read'])
  await expect(use).toBeEnabled()
  page.once('dialog', async prompt => {
    expect(prompt.message()).toContain('Replace the unsaved Objective')
    await prompt.dismiss()
  })
  await use.click()
  await expect(use).toBeEnabled()
  await expect(objective).toHaveValue('Unsaved Objective')
  await expect(picker).toHaveValue('goal.md')
  page.once('dialog', prompt => prompt.accept())
  await use.click()
  await expect(objective).toHaveValue('Updated Markdown')
  server.releaseFile('goal.md')
  await expect(editor).toHaveValue('Updated Markdown')
  await expect(budget).toHaveValue('500')
  await expect(status).toHaveValue('paused')
  expect(goalWrites(server.frames)).toHaveLength(0)

  await goal.getByRole('button', { name: 'Set goal', exact: true }).click()
  await expect(goal).toContainText('Paused · 0 tokens used')
  expect(goalWrites(server.frames)).toMatchObject([{ method: 'thread/goal/set', params: {
    threadId: 'alpha', objective: 'Updated Markdown', tokenBudget: 500, status: 'paused',
  } }])
})

test('retains both drafts on file permission errors and conflicts and confirms deleting by name', { tag: ['@goals-skills', '@protocol'] }, async ({ page }) => {
  const server = await fixture(page, { goalTexts: true })
  server.storeFile('goal.md', 'Original text')
  server.storeFile('other.md', 'Other text')
  await page.goto('/#/thread/alpha')
  const goal = await openGoal(page)
  const picker = goal.getByLabel('Saved Goal text (optional)')
  const objective = goal.getByRole('textbox', { name: 'Objective', exact: true })
  const save = goal.getByRole('button', { name: 'Save file' })
  const remove = goal.getByRole('button', { name: 'Delete file…' })
  await objective.fill('Independent Objective draft')
  await picker.selectOption('goal.md')
  await goal.getByRole('button', { name: 'Edit file' }).click()
  const editor = goal.getByRole('textbox', { name: 'Editing goal.md' })
  await expect(editor).toHaveValue('Original text')
  await editor.fill('Draft edit')
  page.once('dialog', async prompt => {
    expect(prompt.message()).toContain('Discard unsaved changes')
    await prompt.dismiss()
  })
  await picker.selectOption('other.md')
  await expect(picker).toHaveValue('goal.md')
  await expect(editor).toHaveValue('Draft edit')

  server.denyFileWrite(true)
  await save.click()
  await expect(goal).toContainText('permissions do not allow')
  await expect(editor).toHaveValue('Draft edit')
  await expect(objective).toHaveValue('Independent Objective draft')
  server.denyFileWrite(false)
  server.storeFile('goal.md', 'External edit')
  await save.click()
  await expect(goal).toContainText('file changed since it was read')
  await expect(editor).toHaveValue('Draft edit')
  await goal.getByRole('button', { name: 'Reload saved texts' }).click()
  await expect(goal.getByLabel('Latest server text')).toHaveValue('External edit')
  await expect(editor).toHaveValue('Draft edit')
  await expect(goal.getByRole('button', { name: 'Use text' })).toBeDisabled()
  page.once('dialog', async prompt => {
    expect(prompt.message()).toContain('goal.md')
    await prompt.dismiss()
  })
  await remove.click()
  expect(server.fileBody('goal.md')).toBe('External edit')
  page.once('dialog', async prompt => {
    expect(prompt.message()).toContain('goal.md')
    await prompt.accept()
  })
  await remove.click()
  await expect(goal.getByText('Deleted goal.md.', { exact: true })).toBeVisible()
  await expect(picker.getByRole('option')).toHaveText(['Choose a saved text…', 'other.md'])
  await expect(editor).toBeHidden()
  await expect(objective).toHaveValue('Independent Objective draft')
  expect(server.fileBody('goal.md')).toBeUndefined()
  expect(goalWrites(server.frames)).toHaveLength(0)
})

test('keeps both drafts through disconnect and verifies an unconfirmed save by reloading', { tag: ['@goals-skills', '@connection', '@persistence', '@protocol'] }, async ({ page }) => {
  const server = await fixture(page, { goalTexts: true })
  server.storeFile('goal.md', 'Original text')
  server.seedGoal('alpha', 'Applied objective')
  await page.goto('/#/thread/alpha')
  const goal = await openGoal(page)
  const objective = goal.getByRole('textbox', { name: 'Objective', exact: true })
  const picker = goal.getByLabel('Saved Goal text (optional)')
  await objective.fill('Separate Objective draft')
  await picker.selectOption('goal.md')
  await goal.getByRole('button', { name: 'Edit file' }).click()
  const editor = goal.getByRole('textbox', { name: 'Editing goal.md' })
  const save = goal.getByRole('button', { name: 'Save file' })
  const reload = goal.getByRole('button', { name: 'Reload saved texts' })
  await expect(editor).toHaveValue('Original text')
  await editor.fill('Saved before acknowledgement')
  server.dropFileWrite()
  await save.click()
  await expect(goal).toContainText('File change unconfirmed for goal.md')
  await expect(editor).toHaveValue('Saved before acknowledgement')
  await expect(objective).toHaveValue('Separate Objective draft')
  await expect(reload).toBeDisabled()
  await goal.getByRole('button', { name: 'Reconnect' }).click()
  await expect(reload).toBeEnabled()
  await expect(save).toBeDisabled()
  await expect(goal.getByRole('button', { name: 'Use text' })).toBeDisabled()
  await reload.click()
  await expect(goal).toContainText('Loaded the current server text for goal.md')
  await expect(save).toBeDisabled()
  await expect(picker).toHaveValue('goal.md')
  await expect(editor).toHaveValue('Saved before acknowledgement')
  await expect(objective).toHaveValue('Separate Objective draft')
  await expect(goal.getByLabel('Token budget (optional)')).toHaveValue('1000')
  await expect(goal.getByRole('button', { name: 'Set goal', exact: true })).toBeEnabled()
  expect(server.fileRequests.map(request => request.action)).toEqual(['list', 'read', 'update', 'list', 'read'])
  expect(goalWrites(server.frames)).toHaveLength(0)
})

test('requires an explicit reload for an unconfirmed file create after reopening', { tag: ['@goals-skills', '@protocol'] }, async ({ page }) => {
  const server = await fixture(page, { goalTexts: true })
  await page.goto('/#/thread/alpha')
  const goal = await openGoal(page)
  const showCreate = goal.getByRole('button', { name: 'Save objective as new file…' })
  const create = goal.getByRole('button', { name: 'Create file' })
  const objective = goal.getByRole('textbox', { name: 'Objective', exact: true })
  const newName = goal.getByLabel('New Markdown file name')
  await objective.fill('File contents')
  await showCreate.click()
  await newName.fill('unconfirmed')
  server.dropFileWrite()
  await create.click()
  await expect(goal).toContainText('File change unconfirmed for unconfirmed.md')
  await goal.getByRole('button', { name: 'Reconnect' }).click()
  await expect(goal.getByRole('button', { name: 'Reconnect' })).toBeHidden()
  await goal.getByRole('button', { name: 'Close', exact: true }).click()
  await openGoal(page)
  await objective.fill('New contents')
  await expect(goal).toContainText('File change unconfirmed for unconfirmed.md')
  await expect(showCreate).toBeDisabled()
  await goal.getByRole('button', { name: 'Reload saved texts' }).click()
  await expect(goal.getByLabel('Saved Goal text (optional)')).toHaveValue('unconfirmed.md')
  await expect(goal).toContainText('Loaded the current server text for unconfirmed.md')
  await expect(objective).toHaveValue('New contents')
  await expect(showCreate).toBeEnabled()
  expect(server.fileRequests.map(request => request.action)).toEqual(['list', 'create', 'list', 'list', 'read'])
  expect(goalWrites(server.frames)).toHaveLength(0)
})

test('confirms discarding file edits before switching or closing and sends no canceled Goal write', { tag: ['@goals-skills', '@protocol'] }, async ({ page }) => {
  const server = await fixture(page, { goalTexts: true, delayGoalSave: true })
  server.storeFile('goal.md', 'Saved text')
  server.storeFile('other.md', 'Other text')
  await page.goto('/#/thread/alpha')
  const goal = await openGoal(page)
  const picker = goal.getByLabel('Saved Goal text (optional)')
  const editor = goal.getByRole('textbox', { name: 'Editing goal.md' })
  const objective = goal.getByRole('textbox', { name: 'Objective', exact: true })
  const close = goal.getByRole('button', { name: 'Close', exact: true })
  const saveClose = goal.getByRole('button', { name: 'Set goal & Close' })
  await objective.fill('Goal draft')
  await picker.selectOption('goal.md')
  await goal.getByRole('button', { name: 'Edit file' }).click()
  await editor.fill('File draft')
  for (const exit of [() => close.click(), () => page.keyboard.press('Escape'), () => saveClose.click()]) {
    page.once('dialog', async prompt => {
      expect(prompt.message()).toContain('Discard unsaved changes to the saved text?')
      await prompt.dismiss()
    })
    await exit()
    await expect(goal).toBeVisible()
    await expect(objective).toHaveValue('Goal draft')
    await expect(editor).toHaveValue('File draft')
    expect(goalWrites(server.frames)).toHaveLength(0)
  }

  page.once('dialog', prompt => prompt.accept())
  await saveClose.click()
  await expect.poll(() => goalWrites(server.frames)).toHaveLength(1)
  server.finishGoalSave('rejected')
  await expect(goal).toContainText('App Server rejected the goal change.')
  await expect(editor).toHaveValue('File draft')
  await expect(objective).toHaveValue('Goal draft')
  page.once('dialog', async prompt => {
    expect(prompt.message()).toContain('Discard unsaved changes to the saved text?')
    await prompt.accept()
  })
  await picker.selectOption('other.md')
  await expect(editor).toBeHidden()
  await expect(objective).toHaveValue('Goal draft')
  await expect(picker).toHaveValue('other.md')
  expect(server.fileBody('goal.md')).toBe('Saved text')
  await close.click()
  await expect(goal).toBeHidden()
  expect(goalWrites(server.frames)).toHaveLength(1)
})

test('remembers the absolute Goal text directory per connection and uses the server default when blank', { tag: ['@goals-skills', '@persistence', '@protocol'] }, async ({ page }) => {
  const server = await fixture(page, { goalTexts: true })
  await page.goto('/#/thread/alpha')
  const openSettings = async () => (await openSidebarOptions(page)).getByRole('button', { name: 'Connection Settings', exact: true }).click()
  const settings = page.getByRole('dialog', { name: 'Connection Settings' })
  const directory = settings.getByLabel('Goal text directory on App Server')
  const endpoint = settings.getByLabel('WebSocket URL')
  const connect = settings.getByRole('button', { name: 'Save and Connect' })
  await openSettings()
  await directory.fill('relative/goals')
  await connect.click()
  await expect(settings.getByRole('alert')).toContainText('Use an absolute Linux path for the Goal text directory.')
  await directory.fill('/srv/目標/')
  await connect.click()
  await expect(settings).toBeHidden()
  const goal = await openGoal(page)
  await expect(goal.locator('#choose-goal-text-status')).toBeHidden()
  await goal.getByRole('button', { name: 'Close', exact: true }).click()

  await page.reload()
  await openSettings()
  await expect(directory).toHaveValue('/srv/目標/')
  const alternate = new URL('/alternate/codex/ws', page.url())
  alternate.protocol = 'ws:'
  await endpoint.fill(alternate.href)
  await expect(directory).toHaveValue('')
  await connect.click()
  await expect(settings).toBeHidden()
  await page.evaluate(() => { location.hash = '/thread/beta' })
  await expect(page.locator('#title')).toHaveText('Beta')
  await openGoal(page, 'beta')
  await expect(goal.locator('#choose-goal-text-status')).toBeHidden()
  const requests = server.frames.filter(frame => frame.method === 'command/exec' && Array.isArray(frame.params?.command)
    && String(frame.params.command[3]).includes('reusable Goal texts'))
  expect(requests.map(frame => JSON.parse((frame.params?.command as string[])[4]))).toEqual([
    { action: 'list', directory: '/srv/目標/' },
    { action: 'list', directory: '' },
  ])
})
