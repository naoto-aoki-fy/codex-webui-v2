import { expect, test, type Page } from '@playwright/test'
import { fastModel } from '../fixtures/composer.ts'

type Conversation = {
  id: string; name: string; cwd: string; modelProvider: string; projectId: string; status: { type: string }
  canAcceptDirectInput: boolean
}
type Frame = { id: number; method: string; params: Record<string, unknown> }

async function fixture(page: Page) {
  const threads = new Map<string, Conversation>()
  const frames: Frame[] = []
  const removed = new Set<string>()
  const archived = new Set(['archived'])
  const project = { id: 'team', name: 'Team project', metadata: {}, roots: [{ path: '/team' }] }
  const models = {
    alpha: { ...fastModel, displayName: 'Alpha model', defaultReasoningEffort: 'low',
      supportedReasoningEfforts: [{ reasoningEffort: 'low', description: 'Light' }] },
    beta: { ...fastModel, displayName: 'Beta model', defaultReasoningEffort: 'none', serviceTiers: [],
      supportedReasoningEfforts: [{ reasoningEffort: 'none', description: 'No reasoning' }] },
  }
  const add = (id: string, provider: string, name = id) => {
    const thread = { id, name, cwd: '/team', modelProvider: provider, projectId: project.id,
      status: { type: 'idle' }, canAcceptDirectInput: true }
    threads.set(id, thread)
    return thread
  }
  add('alpha', 'alpha', 'Alpha conversation')
  add('beta', 'beta', 'Beta conversation')
  add('archived', 'beta')
  let defaultProvider = 'alpha'
  let releaseAlpha: (() => void) | undefined
  let holdAlpha = true
  let failProviders = false
  let failBetaCatalog = false
  let close: () => void
  let emit: (method: string, params: object) => void
  let account: object | null = null
  let requiresOpenaiAuth = false
  let failAccount = false
  let rate = 12

  await page.routeWebSocket('**/codex/ws', socket => {
    close = () => socket.close()
    emit = (method, params) => socket.send(JSON.stringify({ method, params }))
    socket.onMessage(raw => {
      const frame = JSON.parse(String(raw)) as Frame
      frames.push(frame)
      const reply = (result: unknown) => socket.send(JSON.stringify({ id: frame.id, result }))
      const pageOf = (data: unknown[]) => reply({ data, nextCursor: null })
      const fail = (code: number, data?: object) => socket.send(JSON.stringify({
        id: frame.id, error: { code, message: 'Fixture private detail', data },
      }))
      const params = frame.params ?? {}
      const thread = threads.get(String(params.threadId))
      const execution = (provider: string) => ({
        modelProvider: provider, model: models[provider as keyof typeof models].model,
        reasoningEffort: models[provider as keyof typeof models].defaultReasoningEffort,
      })
      switch (frame.method) {
        case 'initialize': return reply({ userAgent: 'fixture/0.171.0', platformFamily: 'unix' })
        case 'initialized': return
        case 'modelProvider/list':
          if (failProviders) return fail(-32603)
          return reply({ defaultProviderId: defaultProvider, canChangeDefault: true,
            data: ['alpha', 'beta'].filter(id => !removed.has(id)).map(id => ({
              id, name: 'Same gateway', canEdit: id === 'alpha',
              baseUrl: id === 'alpha' ? 'https://gateway.example.test:8443/private-path?q=query-secret#fragment-secret'
                : 'https://user:credential-secret@private-host.test',
              settings: { type: 'customGateway', auth: id === 'alpha'
                ? { mode: 'none' } : { mode: 'environmentVariable', envKey: 'ENV_SECRET' } },
            })),
          })
        case 'account/read': return failAccount ? fail(-32603) : reply({ account, requiresOpenaiAuth })
        case 'account/rateLimits/read': return reply({ rateLimits: {
          limitId: 'codex', limitName: null, secondary: null,
          primary: { usedPercent: rate, windowDurationMins: null, resetsAt: null },
        } })
        case 'modelProvider/default/set':
          defaultProvider = String(params.providerId)
          return reply({ status: 'ok', version: 'v2', filePath: '/private/config.toml', overriddenMetadata: null })
        case 'model/list': {
          const provider = String(params.modelProvider ?? defaultProvider) as keyof typeof models
          if (removed.has(provider)) return fail(-32600, { type: 'modelProviderNotConfigured', modelProvider: provider })
          if (provider === 'beta' && failBetaCatalog) return fail(-32603)
          if (provider === 'alpha' && holdAlpha) {
            releaseAlpha = () => pageOf([models.alpha])
            return
          }
          return pageOf([models[provider]])
        }
        case 'collaborationMode/list':
        case 'thread/loaded/list':
        case 'threadSection/list': return pageOf([])
        case 'experimentalFeature/list': return pageOf([{ name: 'fast_mode', enabled: true }])
        case 'project/list': return pageOf([project])
        case 'thread/search': return pageOf([])
        case 'thread/list': return pageOf([...threads.values()].filter(thread => {
          const providers = params.modelProviders as string[]
          const included = params.includedThreadIds as string[] | undefined
          return archived.has(thread.id) === !!params.archived
            && (!providers.length || providers.includes(thread.modelProvider))
            && (!included || included.includes(thread.id))
        }))
        case 'fs/getMetadata': return reply({ isDirectory: true, isFile: false, isSymlink: false,
          createdAtMs: 0, modifiedAtMs: 0 })
        case 'thread/read': return reply({ thread })
        case 'thread/resume':
          if (removed.has(thread!.modelProvider)) return fail(-32600, {
            type: 'modelProviderNotConfigured', modelProvider: thread!.modelProvider,
          })
          return reply({ thread, ...execution(thread!.modelProvider), initialTurnsPage: { data: [], nextCursor: null } })
        case 'thread/turns/list': return pageOf([{ id: 'saved', status: 'completed', itemsView: 'full',
          items: [{ id: 'answer', type: 'agentMessage', text: 'Stored provider response' }] }])
        case 'thread/start': {
          const provider = String(params.modelProvider ?? defaultProvider)
          return reply({ thread: add(`new-${provider}`, provider, `New ${provider} conversation`), ...execution(provider) })
        }
        case 'turn/start': return reply({ turn: { id: 'live', items: [], status: 'inProgress' } })
        default: return fail(-32601)
      }
    })
  })
  return {
    frames, removed,
    disconnect() { close() },
    emit(method: string, params: object) { emit(method, params) },
    setAccount(value: object | null, required: boolean) { account = value; requiresOpenaiAuth = required },
    setRate(value: number) { rate = value },
    failAccount(value: boolean) { failAccount = value },
    releaseAlpha() { holdAlpha = false; releaseAlpha?.() },
    failProviders(value: boolean) { failProviders = value },
    failBetaCatalog(value: boolean) { failBetaCatalog = value },
  }
}

test('creates and continues provider-scoped conversations and changes the default only after confirmation', async ({ page }) => {
  const server = await fixture(page)
  await page.goto('/')
  const newThread = page.getByRole('button', { name: 'New thread', exact: true }).first()
  await newThread.click()
  const creation = page.getByRole('dialog', { name: 'New thread' })
  const provider = creation.getByLabel('Model provider', { exact: true })
  const model = creation.getByLabel('Model', { exact: true })
  const effort = creation.getByLabel('Reasoning effort')
  const filter = page.getByLabel('Filter threads by provider')
  await expect(provider.locator('option').first()).toHaveText('Server default · Same gateway (alpha)')
  await provider.selectOption('beta')
  await expect(model.locator('option').last()).toHaveText('Beta model')
  await expect(creation.getByText('Catalog default · Beta model')).toBeVisible()
  await expect(creation.getByText('Automatic · App Server resolves the model')).toBeVisible()
  await expect(effort).toBeHidden()
  server.releaseAlpha()
  await expect(model.locator('option').last()).toHaveText('Beta model')
  await page.getByLabel('Project', { exact: true }).selectOption('team')
  await model.selectOption(fastModel.id)
  await expect(creation.getByText('Explicit model', { exact: true })).toBeVisible()
  await effort.selectOption('none')
  await page.getByRole('button', { name: 'Create thread', exact: true }).click()
  await expect(page.locator('#conversation-provider')).toHaveText('Same gateway (beta)')
  expect(server.frames.findLast(frame => frame.method === 'thread/start')?.params).toMatchObject({
    modelProvider: 'beta', model: fastModel.model, config: { model_reasoning_effort: 'none' },
    cwd: '/team', projectId: 'team',
  })
  await newThread.click()
  await expect(provider).toHaveValue('beta')
  await expect(model).toHaveValue(fastModel.id)
  await expect(creation.getByText('Explicit model · Remembered by this browser')).toBeVisible()
  await provider.selectOption('alpha')
  await expect(model.locator('option').last()).toHaveText('Alpha model')
  await page.getByLabel('Project', { exact: true }).selectOption('team')
  await page.getByRole('button', { name: 'Create thread', exact: true }).click()
  await expect(page.locator('#conversation-provider')).toHaveText('Same gateway (alpha)')
  await page.getByRole('button', { name: 'Search and filters', exact: true }).click()
  await filter.selectOption('beta')
  await expect(page.getByText('Beta conversation', { exact: true })).toBeVisible()
  await expect(page.getByText('Alpha conversation', { exact: true })).toBeHidden()
  await expect(page.locator('#conversation-provider')).toHaveText('Same gateway (alpha)')
  await page.getByRole('button', { name: 'Archived conversations' }).click()
  await expect(page.getByText('archived', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Back to threads' }).click()
  await page.getByText('Beta conversation', { exact: true }).click()
  await expect(page.locator('#conversation-provider')).toHaveText('Same gateway (beta)')
  await page.getByRole('textbox', { name: 'Message' }).fill('Provider beta input')
  await page.getByRole('button', { name: 'Send', exact: true }).click()
  await expect.poll(() => server.frames.some(frame => frame.method === 'turn/start')).toBe(true)
  server.emit('error', { threadId: 'beta', turnId: 'live', willRetry: false,
    error: { message: 'private-turn-message', additionalDetails: 'private-response-body',
      codexErrorInfo: { responseStreamConnectionFailed: { httpStatusCode: 403 } } },
  })
  await expect(page.getByText('Provider permissions are insufficient.')).toBeVisible()
  server.emit('turn/completed', { threadId: 'beta', turn: { id: 'live', status: 'failed', items: [],
    error: { message: 'private-turn-message', additionalDetails: 'private-response-body', codexErrorInfo: null },
  } })
  await expect(page.getByRole('heading', { name: 'Failed', exact: true })).toBeVisible()
  await expect(page.getByText('Provider permissions are insufficient.')).toBeVisible()
  expect(await page.locator('body').innerText()).not.toMatch(/private-turn-message|private-response-body/)
  await page.getByRole('textbox', { name: 'Message' }).fill('Keep the beta draft')
  await expect(page.locator('#composer-model option:checked')).toContainText('Beta model')
  expect(server.frames.findLast(frame => frame.method === 'thread/resume')?.params).not.toHaveProperty('modelProvider')
  await page.getByRole('button', { name: /Connection Settings/ }).first().click()
  await page.getByLabel('New server default').selectOption('beta')
  await page.getByRole('button', { name: 'Review default change' }).click()
  const preview = page.getByRole('dialog', { name: 'Change App Server default provider' })
  await expect(preview.locator('dt')).toHaveText(['Current', 'After change'])
  await expect(preview.locator('dd')).toHaveText(['Same gateway (alpha)', 'Same gateway (beta)'])
  await preview.getByRole('button', { name: 'Cancel' }).click()
  expect(server.frames.some(frame => frame.method === 'modelProvider/default/set')).toBe(false)
  await page.getByRole('button', { name: 'Review default change' }).click()
  await page.getByRole('button', { name: 'Change server default' }).click()
  await expect(page.locator('#server-provider-status')).toContainText('Effective default · Same gateway (beta)')
  expect(server.frames.slice(server.frames.findIndex(frame => frame.method === 'modelProvider/default/set') + 1)
    .some(frame => frame.method === 'modelProvider/list')).toBe(true)
  await page.locator('#cancel-connection').click()
  await expect(page.locator('#conversation-provider')).toHaveText('Same gateway (beta)')
  await expect(page.locator('#composer-model option:checked')).toContainText('Beta model')
  await expect(page.getByRole('textbox', { name: 'Message' })).toHaveValue('Keep the beta draft')
  await page.reload()
  await expect(page.locator('#conversation-provider')).toHaveText('Same gateway (beta)')
  await newThread.click()
  await expect(provider).toHaveValue('alpha')
})

test('recovers provider discovery and catalog failures and opens unavailable-provider history on mobile', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 600 })
  const server = await fixture(page)
  server.failProviders(true)
  await page.goto('/')
  const trigger = page.getByRole('button', { name: 'New thread', exact: true }).first()
  await trigger.click()
  await expect(page.locator('#new-thread-provider-status')).toContainText('discovery is unavailable')
  server.failProviders(false)
  await page.getByRole('button', { name: 'Refresh providers' }).click()
  server.failBetaCatalog(true)
  await page.getByLabel('Model provider', { exact: true }).selectOption('beta')
  await expect(page.locator('#new-thread-model-status')).toContainText('Model catalog unavailable')
  server.failBetaCatalog(false)
  await page.getByRole('button', { name: 'Retry model catalog' }).click()
  await expect(page.getByLabel('Model', { exact: true }).locator('option').last()).toHaveText('Beta model')
  await page.keyboard.press('Escape')
  await expect(trigger).toBeFocused()
  server.removed.add('beta')
  await page.getByText('Beta conversation', { exact: true }).click()
  await expect(page.getByText('Stored provider response')).toBeVisible()
  await expect(page.locator('#conversation-provider')).toContainText('beta')
  await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeDisabled()
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320)
})

for (const [width, height] of [[1440, 900], [390, 760], [320, 568]]) {
  test(`fits composer feedback and actions to the input width at ${width} px`, async ({ page }) => {
    await page.setViewportSize({ width, height })
    const server = await fixture(page)
    server.removed.add('beta')
    await page.goto('/#/thread/beta')

    const composer = page.locator('#composer')
    const feedback = composer.locator('.composer-feedback')
    const actions = composer.locator('.composer-actions')
    const status = feedback.getByRole('status')
    const retry = feedback.getByRole('button', { name: 'Retry opening thread' })
    const draft = composer.getByRole('textbox', { name: 'Message' })
    const send = actions.getByRole('button', { name: 'Send' })
    const show = actions.getByRole('button', { name: 'Show message input' })
    const expand = composer.getByRole('button', { name: 'Expand message input' })
    const collapse = composer.getByRole('button', { name: 'Hide message input' })

    async function checkLayout(expected: 'inline' | 'stacked' | 'hidden') {
      const collapsed = await show.isVisible()
      const rightmost = collapsed ? show : send
      await expect(rightmost).toBeInViewport({ ratio: 1 })
      const actionBox = (await actions.boundingBox())!
      const rightmostBox = (await rightmost.boundingBox())!
      const inputBox = (await (collapsed ? composer : draft).boundingBox())!
      expect(actionBox.x + actionBox.width).toBeCloseTo(inputBox.x + inputBox.width)
      expect(rightmostBox.x + rightmostBox.width).toBeCloseTo(inputBox.x + inputBox.width)

      if (expected === 'hidden') {
        await expect(feedback).toBeHidden()
        expect(actionBox.x).toBeCloseTo(inputBox.x)
      } else {
        await expect(status).toContainText('Execution is unavailable because App Server no longer has this provider configured.')
        await expect(retry).toBeInViewport({ ratio: 1 })
        const feedbackBox = (await feedback.boundingBox())!
        expect(feedbackBox.x).toBeCloseTo(inputBox.x)
        if (expected === 'inline') {
          expect(actionBox.x).toBeGreaterThan(feedbackBox.x + feedbackBox.width)
          expect(actionBox.y + actionBox.height / 2).toBeCloseTo(feedbackBox.y + feedbackBox.height / 2, 0)
        } else {
          expect(actionBox.y).toBeGreaterThan(feedbackBox.y + feedbackBox.height)
          expect(actionBox.x).toBeCloseTo(inputBox.x)
        }

        for (const [element, wraps] of [[status, true], [retry, false]] as const) {
          const textFits = await element.evaluate((node, wraps) => {
            const range = document.createRange()
            range.selectNodeContents(node)
            const lines = Array.from(range.getClientRects())
            const bounds = node.getBoundingClientRect()
            return (wraps ? lines.length > 1 : lines.length > 0)
              && lines.every(line => line.left >= bounds.left && line.right <= bounds.right
                && line.top >= bounds.top && line.bottom <= bounds.bottom)
          }, wraps)
          expect(textFits).toBe(true)
        }
      }

      const overflowing = await page.locator('html, body, .layout, main, #composer, #draft, .composer-footer, .composer-feedback, .composer-actions')
        .evaluateAll(nodes => nodes.filter(node => node.scrollWidth > node.clientWidth + 1).map(node => node.id || node.className || node.tagName))
      expect(overflowing).toEqual([])
    }

    await expect(retry).toBeVisible()
    const layout = width === 1440 ? 'inline' : 'stacked'
    await checkLayout(layout)
    await expand.press('Enter')
    await checkLayout(layout)
    await page.keyboard.press('Escape')
    await collapse.press('Enter')
    await checkLayout(layout)
    await show.press('Enter')

    if (width === 1440) {
      await page.setViewportSize({ width: 850, height })
      await checkLayout('stacked')
      await page.getByRole('button', { name: 'Close threads' }).click()
      await checkLayout('inline')
      const tools = actions.locator('#composer-tools > summary')
      await tools.press('Enter')
      await expect(actions.locator('.attachment-menu')).toBeInViewport({ ratio: 1 })
      await page.keyboard.press('Escape')
      await page.getByRole('button', { name: 'Threads', exact: true }).click()
      await checkLayout('stacked')
      await page.setViewportSize({ width, height })
    }

    server.removed.delete('beta')
    await retry.press('Enter')
    await draft.fill('Ready to send')
    await expect(send).toBeEnabled()
    await expect(feedback).toBeHidden()
    await checkLayout('hidden')
    await expand.press('Enter')
    await checkLayout('hidden')
    await page.keyboard.press('Escape')
    await collapse.press('Enter')
    await checkLayout('hidden')
  })
}

test('invalidates default confirmation when discovery changes or the connection drops at mobile width', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 })
  const server = await fixture(page)
  await page.goto('/')
  await page.getByRole('button', { name: /Connection Settings/ }).first().click()
  await page.getByLabel('New server default').selectOption('beta')
  await page.getByRole('button', { name: 'Review default change' }).click()
  const preview = page.getByRole('dialog', { name: 'Change App Server default provider' })
  const columns = await preview.locator('dt').evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().top))
  expect(columns[0]).toBe(columns[1])
  const apply = preview.getByRole('button', { name: 'Change server default' })
  const cancel = preview.getByRole('button', { name: 'Cancel' })
  await page.locator('#refresh-providers').evaluate((button: HTMLButtonElement) => button.click())
  await expect(apply).toBeDisabled()
  await cancel.click()
  await page.getByRole('button', { name: 'Review default change' }).click()
  await expect(apply).toBeEnabled()
  server.disconnect()
  await expect(apply).toBeDisabled()
  await cancel.click()
  expect(server.frames.some(frame => frame.method === 'modelProvider/default/set')).toBe(false)
})

test('distinguishes an implicit effective provider, an empty explicit list and failed discovery', async ({ page }) => {
  const server = await fixture(page)
  server.removed.add('alpha')
  await page.goto('/')
  await page.getByRole('button', { name: /Connection Settings/ }).first().click()
  const status = page.locator('#server-provider-status')
  const refresh = page.locator('#refresh-providers')
  await expect(status).toContainText('Effective default · alpha')
  await expect(status).toContainText('The effective default has no explicit list entry.')
  server.removed.add('beta')
  await refresh.click()
  await expect(status).toContainText('No explicit providers were returned.')
  server.failProviders(true)
  await refresh.click()
  await expect(status).toContainText('Provider discovery failed.')
})

test('keeps authentication evidence scoped and refreshes only expanded connection details', async ({ page }) => {
  const server = await fixture(page)
  const logs: string[] = []
  page.on('console', entry => logs.push(entry.text()))
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined })
  })
  await page.goto('/')
  await page.getByRole('button', { name: /Connection Settings/ }).first().click()
  const dialog = page.locator('#connection-dialog')
  const providerRows = dialog.locator('#server-provider-list li')
  const account = dialog.locator('details').filter({ has: page.getByText('Account', { exact: true }) })
  const rates = dialog.locator('details').filter({ has: page.getByText('Rate limits', { exact: true }) })
  const accountRequests = () => server.frames.filter(frame => frame.method === 'account/read').length
  const rateRequests = () => server.frames.filter(frame => frame.method === 'account/rateLimits/read').length
  const updated = () => server.emit('account/updated', { authMode: null, planType: null, reason: null })
  await expect(providerRows.first()).toContainText('https://gateway.example.test:8443')
  await expect(providerRows.first()).toContainText('No authentication required')
  await expect(providerRows.last()).toContainText('Environment variable authentication · Status unknown')
  expect(accountRequests()).toBe(0)
  await account.locator('summary').click()
  await expect(account.getByText('No account reported.')).toBeVisible()
  expect(server.frames.find(frame => frame.method === 'account/read')?.params).toEqual({ refreshToken: false })
  await rates.locator('summary').click()
  await expect(rates.getByText(/12% used/)).toBeVisible()
  await rates.locator('summary').click()
  server.setAccount(null, true)
  server.setRate(26)
  updated()
  server.emit('account/rateLimits/updated', { rateLimits: {
    limitId: 'obsolete', limitName: 'Previous account', primary: null, secondary: null,
  } })
  await expect(account.getByText('Unauthenticated', { exact: true })).toBeVisible()
  expect(rateRequests()).toBe(1)
  await expect(rates).not.toContainText('12% used')
  await expect(rates).not.toContainText('Previous account')
  await rates.locator('summary').click()
  await expect(rates.getByText(/26% used/)).toBeVisible()
  await account.locator('summary').click()
  server.setAccount({ type: 'apiKey' }, true)
  server.setRate(32)
  updated()
  await expect(rates.getByText(/32% used/)).toBeVisible()
  expect(accountRequests()).toBe(2)
  await expect(account).not.toContainText('Unauthenticated')
  await account.locator('summary').click()
  await expect(account.getByText('API key', { exact: true })).toBeVisible()
  await expect(account.getByText('Authenticated', { exact: true })).toBeVisible()
  await expect(providerRows.last()).toContainText('Status unknown')
  server.disconnect()
  await expect(account).not.toContainText('API key')
  await expect(rates).not.toContainText('32% used')
  server.failAccount(true)
  await dialog.getByRole('button', { name: 'Save and Connect' }).click()
  await expect(dialog).toBeHidden()
  await page.getByRole('button', { name: /Connection Settings/ }).first().click()
  await account.locator('summary').click()
  await expect(account.getByText('Could not retrieve this information.')).toBeVisible()
  await expect(account).not.toContainText('API key')
  await page.locator('#connection-diagnostics summary').click()
  await page.locator('#copy-connection-diagnostics').click()
  const content = await page.evaluate(() => JSON.stringify({
    dom: document.documentElement.outerHTML, local: localStorage, session: sessionStorage,
  }))
  const diagnostics = await page.locator('#diagnostic-copy-text').inputValue()
  expect(diagnostics).toContain('Connection')
  expect([content, diagnostics, ...logs].join('\n')).not.toMatch(
    /private-path|query-secret|fragment-secret|credential-secret|private-host\.test|ENV_SECRET|Fixture private detail/,
  )
})
