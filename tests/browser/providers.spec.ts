import { openSidebarOptions, expect, test, type Page } from '../fixtures/browser.ts'
import { fastModel, otherModel } from '../fixtures/composer.ts'

type Conversation = {
  id: string; name: string; cwd: string; modelProvider: string; projectId: string; status: { type: string }
  canAcceptDirectInput: boolean
}
type Frame = { id: number; method: string; params: Record<string, unknown> }

async function fixture(page: Page, defaultProvider = 'alpha', extraProviders = 0) {
  const threads = new Map<string, Conversation>()
  const frames: Frame[] = []
  const removed = new Set<string>()
  const archived = new Set(['archived'])
  const project = { id: 'team', name: 'Team project', metadata: {}, roots: [{ path: '/team' }] }
  const models = {
    alpha: { ...fastModel, displayName: 'Alpha model', supportedReasoningEfforts: [
      { reasoningEffort: 'low', description: 'Light' },
      fastModel.supportedReasoningEfforts[0]!,
      otherModel.supportedReasoningEfforts[0]!,
    ] },
    beta: { ...fastModel, displayName: 'Beta model', defaultReasoningEffort: 'none', serviceTiers: [],
      supportedReasoningEfforts: [{ reasoningEffort: 'none', description: 'No reasoning' }] },
    openai: { ...fastModel, displayName: 'OpenAI model' },
  }
  const alternate = { ...otherModel, supportedReasoningEfforts: [
    fastModel.supportedReasoningEfforts[0]!, otherModel.supportedReasoningEfforts[0]!,
  ] }
  const add = (id: string, provider: string, name = id) => {
    const thread = { id, name, cwd: '/team', modelProvider: provider, projectId: project.id,
      status: { type: 'idle' }, canAcceptDirectInput: true }
    threads.set(id, thread)
    return thread
  }
  add('alpha', 'alpha', 'Alpha conversation')
  add('beta', 'beta', 'Beta conversation')
  add('archived', 'beta')
  let releaseAlpha: (() => void) | undefined
  let holdAlpha = true
  let alphaName = 'Same gateway'
  let failProviders = false
  let failBetaCatalog = false
  let close: () => void
  let emit: (method: string, params: object) => void
  let account: object | null = null
  let requiresOpenaiAuth = false
  let failAccount = false
  let rate = 12
  let created = 0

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
            data: [...(defaultProvider === 'openai' ? [{ id: 'openai', name: 'OpenAI', canEdit: false,
              settings: { type: 'openai' } }] : []), ...Array.from({ length: extraProviders }, (_, index) => ({
              id: `extra-${index + 1}`, name: `Extra provider ${index + 1}`, canEdit: false,
              settings: { type: 'customGateway', auth: { mode: 'none' } },
            })), ...['alpha', 'beta'].filter(id => !removed.has(id)).map(id => ({
              id, name: id === 'alpha' ? alphaName : 'Same gateway', canEdit: id === 'alpha',
              baseUrl: id === 'alpha' ? 'https://gateway.example.test:8443/private-path?q=query-secret#fragment-secret'
                : 'https://user:credential-secret@private-host.test',
              settings: { type: 'customGateway', auth: id === 'alpha'
                ? { mode: 'none' } : { mode: 'environmentVariable', envKey: 'ENV_SECRET' } },
            }))],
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
            releaseAlpha = () => pageOf([models.alpha, alternate])
            return
          }
          return pageOf(provider === 'alpha' ? [models.alpha, alternate] : [models[provider]])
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
          const config = params.config as { model_reasoning_effort?: string } | undefined
          return reply({
            thread: add(`new-${provider}-${++created}`, provider, `New ${provider} conversation`),
            ...execution(provider), model: params.model ?? execution(provider).model,
            reasoningEffort: config?.model_reasoning_effort ?? (provider === 'alpha' ? 'low' : 'none'),
          })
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
    setAlphaName(value: string) { alphaName = value },
    failProviders(value: boolean) { failProviders = value },
    failBetaCatalog(value: boolean) { failBetaCatalog = value },
  }
}

async function chooseProvider(page: Page, label: string) {
  await page.locator('#pick-provider').click()
  await page.getByRole('group', { name: 'Model Provider choices' }).getByRole('button', { name: label, exact: true }).click()
}

test.describe('', { tag: '@providers' }, () => {
  for (const width of [1280, 767, 320]) {
    test(`selects providers in Thread settings and distinguishes default routing at ${width}px`, { tag: ['@threads', ...(width < 768 ? ['@mobile'] : [])] }, async ({ page }) => {
      await page.setViewportSize({ width, height: 720 })
      const server = await fixture(page, 'openai')
      await page.goto('/#/new?cwd=%2Fteam')
      const settings = page.locator('#new-thread-settings')
      const provider = settings.locator('#pick-provider')
      const toggle = settings.getByRole('button', { name: 'Thread settings' })
      const directory = settings.getByLabel('Working directory on the App Server host')
      const composer = page.getByRole('form', { name: 'Composer' })
      const model = composer.locator('#pick-model')
      const effort = composer.locator('#pick-effort')
      const menu = settings.getByRole('group', { name: 'Model Provider choices' })
      const fallback = menu.getByRole('button', { name: 'OpenAI (default)', exact: true })
      const explicit = menu.getByRole('button', { name: 'OpenAI', exact: true })
      const create = page.getByRole('button', { name: 'Create new thread', exact: true })
      const starts = () => server.frames.filter(frame => frame.method === 'thread/start')
      const mobile = width < 768
      const showSettings = async () => {
        await expect(directory).toBeInViewport({ ratio: 1 })
        if (mobile) {
          await expect(toggle).toHaveAttribute('aria-expanded', 'false')
          await expect(provider).toBeHidden()
          await toggle.click()
        }
        await expect(provider).toBeInViewport({ ratio: 1 })
      }
      const checkOpenAI = async (caption: string) => {
        await expect(provider).toHaveText(caption)
        await expect(provider).toHaveAttribute('title', 'Model Provider: OpenAI')
        await expect(provider).toHaveAccessibleName('Model Provider: OpenAI')
      }

      await showSettings()
      await checkOpenAI('OpenAI (default)')
      await expect(composer.locator('#pick-provider')).toHaveCount(0)
      await expect(model).toBeEnabled()
      await expect(model).toBeInViewport({ ratio: 1 })

      await provider.focus()
      await page.keyboard.press('Enter')
      await expect(fallback).toBeFocused()
      expect((await menu.boundingBox())!.y).toBeGreaterThanOrEqual(
        await provider.evaluate(node => node.getBoundingClientRect().bottom),
      )
      await expect(fallback).toHaveAttribute('aria-pressed', 'true')
      await expect(explicit).toHaveAttribute('aria-pressed', 'false')
      await page.keyboard.press('Tab')
      await expect(explicit).toBeFocused()
      await page.keyboard.press('Space')
      await checkOpenAI('OpenAI')
      await expect(provider).toBeFocused()
      if (mobile) {
        await toggle.click()
        await showSettings()
        await checkOpenAI('OpenAI')
      }
      await provider.press('Enter')
      await expect(explicit).toBeFocused()
      await page.keyboard.press('Escape')
      await expect(menu).toBeHidden()
      await expect(provider).toBeFocused()
      await chooseProvider(page, 'OpenAI (default)')
      await checkOpenAI('OpenAI (default)')
      await create.click()
      await expect(page).toHaveURL(/#\/thread\/new-openai-1$/)
      expect(starts()[0]?.params).not.toHaveProperty('modelProvider')
      await expect(provider).toBeHidden()

      await page.evaluate(() => { location.hash = '#/new?cwd=%2Fteam' })
      await showSettings()
      await checkOpenAI('OpenAI (default)')
      await chooseProvider(page, 'OpenAI')
      await checkOpenAI('OpenAI')
      await model.click()
      await composer.getByRole('button', { name: 'OpenAI model (catalog default)', exact: true }).click()
      const draft = composer.getByRole('textbox', { name: 'Message' })
      const send = composer.getByRole('button', { name: 'Send', exact: true })
      await draft.fill('Preserve the new draft')
      await draft.focus()
      for (const control of [create, model, effort, send]) {
        await page.keyboard.press('Tab')
        await expect(control).toBeFocused()
      }
      await create.click()
      await expect(page).toHaveURL(/#\/thread\/new-openai-2$/)
      expect(starts()[1]?.params).toMatchObject({ modelProvider: 'openai' })
      await expect(provider).toBeHidden()

      await page.evaluate(() => { location.hash = '#/new?cwd=%2Fteam' })
      await showSettings()
      await checkOpenAI('OpenAI')
      await provider.click()
      await expect(menu).toBeVisible()
      await page.evaluate(() => { location.hash = '#/thread/alpha' })
      await expect(provider).toBeHidden()
      await expect(provider).toHaveAttribute('aria-expanded', 'false')
      await expect(menu).toBeHidden()
    })
  }

  test('scrolls long provider choices in the settings area and restores keyboard focus on selection', { tag: '@mobile' }, async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 500 })
    await fixture(page, 'alpha', 20)
    await page.goto('/#/new?cwd=%2Fteam')
    const settings = page.getByRole('region', { name: 'New thread settings' })
    const provider = settings.locator('#pick-provider')
    const menu = settings.getByRole('group', { name: 'Model Provider choices' })
    await settings.getByRole('button', { name: 'Thread settings' }).click()
    await expect(provider).toHaveText('Same gateway (alpha) (default)')
    await provider.press('Enter')
    const choices = menu.getByRole('button')
    await expect(choices).toHaveCount(23)
    await expect(choices.first()).toBeFocused()
    for (const choice of (await choices.all()).slice(1)) {
      await page.keyboard.press('Tab')
      await expect(choice).toBeFocused()
    }
    await expect(choices.last()).toBeInViewport({ ratio: 1 })
    expect(await settings.evaluate(node => node.scrollTop)).toBeGreaterThan(0)
    await page.keyboard.press('Enter')
    await expect(provider).toHaveText('Same gateway (beta)')
    await expect(provider).toBeFocused()
    await expect(menu).toBeHidden()
  })

  test('labels new-thread effort choices and submits only explicit overrides', { tag: ['@threads', '@composer', '@protocol'] }, async ({ page }) => {
    const server = await fixture(page)
    server.releaseAlpha()
    await page.goto('/#/new?cwd=%2Fteam')
    const composer = page.getByRole('form', { name: 'Composer' })
    const model = composer.locator('#pick-model')
    const effort = composer.locator('#pick-effort')
    const menu = composer.getByRole('group', { name: 'Reasoning effort choices' })
    const choices = menu.getByRole('button')
    const starts = () => server.frames.filter(frame => frame.method === 'thread/start')
    const replies = () => server.frames.filter(frame => frame.method === 'turn/start')
    const chooseModel = async (name: string) => {
      await model.click()
      await composer.getByRole('button', { name, exact: true }).click()
    }
    const firstSend = async (text: string, index: number, provider = 'alpha') => {
      await composer.getByRole('textbox', { name: 'Message' }).fill(text)
      await composer.getByRole('button', { name: 'Send', exact: true }).click()
      await expect.poll(() => replies().length).toBe(index + 1)
      expect(starts()).toHaveLength(index + 1)
      expect(replies()[index]?.params).toMatchObject({
        threadId: `new-${provider}-${index + 1}`, input: [{ type: 'text', text }],
      })
      expect(replies()[index]?.params).not.toHaveProperty('effort')
    }

    await page.getByRole('region', { name: 'New thread settings' }).getByLabel('Project', { exact: true }).selectOption('team')
    await chooseModel('Alpha model (catalog default)')
    await effort.click()
    await expect(choices).toHaveText(['Automatic', 'low', 'medium (default)', 'high'])
    await menu.getByRole('button', { name: 'medium (default)', exact: true }).click()
    await chooseModel(otherModel.displayName)
    await effort.click()
    await expect(choices).toHaveText(['Automatic', 'medium', 'high (default)'])
    await page.keyboard.press('Escape')
    await chooseModel('Alpha model (catalog default)')
    await effort.click()
    await menu.getByRole('button', { name: 'Automatic', exact: true }).click()
    await firstSend('Delegate effort', 0)
    expect(starts()[0]?.params).toMatchObject({ model: fastModel.model })
    expect(starts()[0]?.params).not.toHaveProperty('config')

    const newThread = page.getByRole('link', { name: 'New thread', exact: true }).first()
    await openSidebarOptions(page)
    await newThread.click()
    await expect(effort).toHaveText('Automatic')
    await effort.click()
    await menu.getByRole('button', { name: 'medium (default)', exact: true }).click()
    await firstSend('Choose the catalog default explicitly', 1)
    expect(starts()[1]?.params).toMatchObject({ model: fastModel.model, config: { model_reasoning_effort: 'medium' } })

    await openSidebarOptions(page)
    await newThread.click()
    await expect(effort).toHaveText('medium')
    await chooseProvider(page, 'Same gateway (beta)')
    await chooseModel('Beta model (catalog default)')
    await effort.click()
    await expect(choices).toHaveText(['Automatic', 'none'])
    await menu.getByRole('button', { name: 'none', exact: true }).click()
    await firstSend('Choose none explicitly', 2, 'beta')
    expect(starts()[2]?.params).toMatchObject({
      modelProvider: 'beta', model: fastModel.model, config: { model_reasoning_effort: 'none' },
    })
  })

  test('creates and continues provider-scoped conversations and changes the default only after confirmation', { tag: ['@threads', '@protocol'] }, async ({ page }) => {
    const server = await fixture(page)
    await page.goto('/')
    const newThread = page.getByRole('link', { name: 'New thread', exact: true }).first()
    await openSidebarOptions(page)
    await newThread.click()
    const creation = page.getByRole('form', { name: 'Composer' })
    const provider = page.getByRole('region', { name: 'New thread settings' }).locator('#pick-provider')
    const model = creation.locator('#pick-model')
    const effort = creation.locator('#pick-effort')
    const betaModel = creation.getByRole('button', { name: /^Beta model/ })
    const createEmpty = creation.getByRole('button', { name: 'Create new thread', exact: true })
    const filter = page.getByLabel('Filter threads by provider')
    await expect(provider).toHaveText('Same gateway (alpha) (default)')
    await expect(provider).toHaveAttribute('title', 'Model Provider: Same gateway (alpha)')
    await chooseProvider(page, 'Same gateway (beta)')
    await expect(provider).toHaveAttribute('title', 'Model Provider: Same gateway (beta)')
    await expect(effort).toBeDisabled()
    await model.click()
    await expect(betaModel).toBeVisible()
    server.releaseAlpha()
    await betaModel.click()
    await page.getByLabel('Project', { exact: true }).selectOption('team')
    await effort.click()
    await creation.getByRole('button', { name: 'none', exact: true }).click()
    await createEmpty.click()
    await expect(page.locator('#conversation-provider')).toHaveText('Same gateway (beta)')
    expect(server.frames.findLast(frame => frame.method === 'thread/start')?.params).toMatchObject({
      modelProvider: 'beta', model: fastModel.model, config: { model_reasoning_effort: 'none' },
      cwd: '/team', projectId: 'team',
    })
    await openSidebarOptions(page)
    await newThread.click()
    await expect(provider).toHaveText('Same gateway (beta)')
    await expect(model).toHaveText('Beta model')
    await expect(effort).toHaveText('none')
    await chooseProvider(page, 'Same gateway (alpha)')
    await model.click()
    await expect(creation.getByRole('button', { name: /^Alpha model/ })).toBeVisible()
    await page.keyboard.press('Escape')
    await chooseProvider(page, 'Same gateway (beta)')
    await expect(model).toHaveText('Beta model')
    await expect(effort).toHaveText('none')
    await chooseProvider(page, 'Same gateway (alpha)')
    await page.getByLabel('Project', { exact: true }).selectOption('team')
    await createEmpty.click()
    await expect(page.locator('#conversation-provider')).toHaveText('Same gateway (alpha)')
    await (await openSidebarOptions(page)).getByRole('button', { name: 'Search and Filters', exact: true }).click()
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
    await (await openSidebarOptions(page)).getByRole('button', { name: 'Connection Settings', exact: true }).click()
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
    await openSidebarOptions(page)
    await newThread.click()
    await expect(provider).toHaveText('Same gateway (alpha)')
  })

  test('recovers provider discovery and catalog failures and opens unavailable-provider history on mobile', { tag: ['@history', '@threads', '@connection', '@mobile'] }, async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 600 })
    const server = await fixture(page)
    server.failProviders(true)
    await page.goto('/')
    const trigger = page.getByRole('link', { name: 'New thread', exact: true }).first()
    await openSidebarOptions(page)
    await trigger.click()
    const settings = page.getByRole('region', { name: 'New thread settings' })
    const toggle = settings.getByRole('button', { name: 'Thread settings' })
    await expect(toggle).toHaveAttribute('aria-expanded', 'false')
    await toggle.click()
    const provider = page.locator('#pick-provider')
    await expect(provider).toHaveText('Server default')
    await expect(provider).toHaveAttribute('title', 'Model Provider: Server default')
    await expect(page.locator('#new-thread-provider-status')).toContainText('discovery is unavailable')
    server.failProviders(false)
    await settings.getByRole('button', { name: 'Refresh providers' }).click()
    server.failBetaCatalog(true)
    await expect(provider).toHaveText('Same gateway (alpha) (default)')
    await chooseProvider(page, 'Same gateway (beta)')
    await expect(page.locator('#new-thread-model-status')).toContainText('Model catalog unavailable')
    server.failBetaCatalog(false)
    await page.getByRole('button', { name: 'Retry model catalog' }).click()
    await page.locator('#pick-model').click()
    await expect(page.getByRole('button', { name: /^Beta model/ })).toBeVisible()
    await page.keyboard.press('Escape')
    await page.getByRole('button', { name: 'Threads', exact: true }).click()
    server.removed.add('beta')
    await page.getByText('Beta conversation', { exact: true }).click()
    await expect(page.getByText('Stored provider response')).toBeVisible()
    await expect(page.locator('#conversation-provider')).toContainText('beta')
    await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeDisabled()
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320)

    const feedback = page.getByLabel('Conversation history', { exact: true }).locator('#thread-feedback')
    const retry = feedback.getByRole('button', { name: 'Retry opening thread' })
    const refresh = feedback.getByRole('button', { name: 'Refresh providers' })
    const resumes = () => server.frames.filter(frame => frame.method === 'thread/resume' && frame.params.threadId === 'beta').length
    const resumeCount = resumes()
    await retry.click()
    await expect.poll(resumes).toBe(resumeCount + 1)
    await expect(refresh).toBeEnabled()
    server.removed.delete('beta')
    const discoveryCount = server.frames.filter(frame => frame.method === 'modelProvider/list').length
    await refresh.click()
    await expect.poll(() => server.frames.filter(frame => frame.method === 'modelProvider/list').length).toBe(discoveryCount + 1)
    await expect(feedback).toBeHidden()
    await page.getByRole('textbox', { name: 'Message' }).fill('Resume with the restored provider')
    await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeEnabled()
  })

  test('uses Server default when the current provider name cannot be confirmed', async ({ page }) => {
    const server = await fixture(page)
    await page.goto('/#/new?cwd=%2Fteam')
    const provider = page.locator('#pick-provider')
    await expect(provider).toHaveText('Same gateway (alpha) (default)')
    await (await openSidebarOptions(page)).getByRole('button', { name: 'Connection Settings', exact: true }).click()
    server.failProviders(true)
    await page.locator('#refresh-providers').click()
    await expect(page.locator('#server-provider-status')).toContainText('Provider discovery failed.')
    await page.locator('#cancel-connection').click()
    await expect(provider).toHaveText('Server default')
    await expect(provider).toHaveAttribute('title', 'Model Provider: Server default')

    server.failProviders(false)
    server.setAlphaName('')
    const retry = page.locator('#new-thread-refresh-providers')
    await retry.click()
    await expect(retry).toBeHidden()
    await expect(provider).toHaveText('Server default')
    await provider.click()
    const choices = page.getByRole('group', { name: 'Model Provider choices' })
    await expect(choices.getByRole('button', { name: 'Server default', exact: true })).toBeFocused()
    await expect(choices.getByRole('button', { name: 'alpha', exact: true })).toBeVisible()
  })

  test('invalidates default confirmation when discovery changes or the connection drops at mobile width', { tag: ['@connection', '@mobile'] }, async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 640 })
    const server = await fixture(page)
    await page.goto('/')
    await (await openSidebarOptions(page)).getByRole('button', { name: 'Connection Settings', exact: true }).click()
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

  test('distinguishes an implicit effective provider, an empty explicit list and failed discovery', { tag: '@protocol' }, async ({ page }) => {
    const server = await fixture(page)
    server.removed.add('alpha')
    await page.goto('/')
    await (await openSidebarOptions(page)).getByRole('button', { name: 'Connection Settings', exact: true }).click()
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

  test('keeps authentication evidence scoped and refreshes only expanded connection details', { tag: ['@connection', '@protocol'] }, async ({ page }) => {
    const server = await fixture(page)
    const logs: string[] = []
    page.on('console', entry => logs.push(entry.text()))
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined })
    })
    await page.goto('/')
    await (await openSidebarOptions(page)).getByRole('button', { name: 'Connection Settings', exact: true }).click()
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
    await (await openSidebarOptions(page)).getByRole('button', { name: 'Connection Settings', exact: true }).click()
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
})
