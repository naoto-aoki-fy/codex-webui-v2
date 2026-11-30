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

  await page.routeWebSocket('**/codex/ws', socket => {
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
              id, name: 'Same gateway', canEdit: true, baseUrl: null, settings: { type: 'customGateway' },
            })),
          })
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
  await expect(effort).toBeHidden()
  server.releaseAlpha()
  await expect(model.locator('option').last()).toHaveText('Beta model')
  await page.getByLabel('Project', { exact: true }).selectOption('team')
  await model.selectOption(fastModel.id)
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
  await provider.selectOption('alpha')
  await expect(model.locator('option').last()).toHaveText('Alpha model')
  await page.getByLabel('Project', { exact: true }).selectOption('team')
  await page.getByRole('button', { name: 'Create thread', exact: true }).click()
  await expect(page.locator('#conversation-provider')).toHaveText('Same gateway (alpha)')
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
  expect(server.frames.findLast(frame => frame.method === 'thread/resume')?.params).not.toHaveProperty('modelProvider')
  await page.getByRole('button', { name: /Connection Settings/ }).first().click()
  await page.getByLabel('New server default').selectOption('beta')
  await page.getByRole('button', { name: 'Review default change' }).click()
  await page.getByRole('dialog', { name: 'Change App Server default provider' }).getByRole('button', { name: 'Cancel' }).click()
  expect(server.frames.some(frame => frame.method === 'modelProvider/default/set')).toBe(false)
  await page.getByRole('button', { name: 'Review default change' }).click()
  await page.getByRole('button', { name: 'Change server default' }).click()
  await expect(page.locator('#server-provider-status')).toContainText('Effective default · Same gateway (beta)')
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
