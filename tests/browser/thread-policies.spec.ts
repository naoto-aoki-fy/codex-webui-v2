import { openSidebarOptions, expect, test, type Page } from '../fixtures/browser.ts'

type Frame = { id: number; method: string; params?: Record<string, unknown> }

const detailed = {
  approvalPolicy: { granular: { sandbox_approval: true, rules: false, skill_approval: true,
    request_permissions: false, mcp_elicitations: true } },
  sandbox: { type: 'workspaceWrite', writableRoots: ['/additional'], networkAccess: true, excludeTmpdirEnvVar: true,
    excludeSlashTmp: true },
}

async function mockServer(page: Page) {
  const frames: Frame[] = []
  const thread = (id: string) => ({ id, name: 'Thread ' + id, cwd: '/work', modelProvider: 'fixture',
    status: { type: 'idle' }, canAcceptDirectInput: true })
  const execution = { model: 'fixture-model', modelProvider: 'fixture' }
  const emptyPage = { data: [], nextCursor: null }
  const a = thread('a')
  const b = thread('b')
  let outcome: 'reject' | 'disconnect' | undefined
  let sequence = 0
  let notify: (method: string, params: object) => void
  await page.routeWebSocket('**/codex/ws', socket => {
    notify = (method, params) => socket.send(JSON.stringify({ method, params }))
    socket.onMessage(raw => {
      const frame = JSON.parse(String(raw)) as Frame
      frames.push(frame)
      const reply = (result: unknown) => socket.send(JSON.stringify({ id: frame.id, result }))
      const error = (code: number) => socket.send(JSON.stringify({ id: frame.id, error: { code, message: 'Fixture error' } }))
      const params = frame.params ?? {}
      switch (frame.method) {
        case 'initialize': return reply({ userAgent: 'fixture/0.171.0', platformFamily: 'unix' })
        case 'initialized': return
        case 'modelProvider/list': return reply({ data: [], defaultProviderId: 'fixture', canChangeDefault: false })
        case 'thread/list': return reply({ ...emptyPage, data: [a, b] })
        case 'thread/loaded/list':
        case 'thread/turns/list':
        case 'collaborationMode/list':
        case 'experimentalFeature/list':
        case 'project/list':
        case 'model/list': return reply(emptyPage)
        case 'fs/getMetadata':
          return reply({ isDirectory: true, isFile: false, isSymlink: false, createdAtMs: 0, modifiedAtMs: 0 })
        case 'thread/resume':
          return reply({ thread: thread(String(params.threadId)), ...execution, ...detailed, initialTurnsPage: emptyPage })
        case 'thread/start':
          return reply({ thread: thread('new'), ...execution, approvalPolicy: params.approvalPolicy ?? 'untrusted',
            sandbox: { type: 'readOnly', networkAccess: false } })
        case 'turn/start':
          if (outcome === 'reject') return error(-32602)
          if (outcome === 'disconnect') return void socket.close()
          return reply({ turn: { id: 'turn-' + ++sequence, status: 'completed', items: [] } })
        case 'turn/steer': return reply({ turnId: params.expectedTurnId })
        default: if (frame.id !== undefined) error(-32601)
      }
    })
  })
  return {
    requests: (method: string) => frames.filter(frame => frame.method === method),
    setOutcome(value: typeof outcome) { outcome = value },
    notify: (method: string, params: object) => notify(method, params),
  }
}

async function connected(page: Page) {
  await expect(page.locator('#status .connection-state-label')).toHaveText('Connected')
}

async function openPolicies(page: Page) {
  await page.getByLabel('Attachments', { exact: true }).click()
  await page.getByRole('button', { name: /^Thread policies/ }).click()
  const dialog = page.getByRole('dialog', { name: 'Thread policies' })
  return {
    approval: dialog.getByLabel('Approval policy for next turn'),
    sandbox: dialog.getByLabel('Sandbox policy for next turn'),
    done: () => dialog.getByRole('button', { name: 'Done' }).click(),
  }
}

test.describe('', { tag: ['@providers', '@protocol'] }, () => {
  test('saves connection defaults and reloads a new thread with independent overrides', { tag: ['@threads', '@composer', '@persistence', '@connection'] }, async ({ page }) => {
    const server = await mockServer(page)
    await page.goto('/#/new?cwd=%2Fwork')
    await connected(page)
    const open = page.getByRole('button', { name: 'Connection Settings', exact: true })
    await openSidebarOptions(page)
    await open.click()
    const dialog = page.getByRole('dialog', { name: 'Connection Settings' })
    const defaultApproval = dialog.getByLabel('Default approval policy')
    const defaultSandbox = dialog.getByLabel('Default sandbox policy')
    await expect(defaultApproval.locator(':checked')).toHaveText('Server default')
    await expect(defaultSandbox.locator(':checked')).toHaveText('Server default')
    await defaultApproval.selectOption('on-request')
    await defaultSandbox.selectOption('workspace-write')
    await dialog.getByRole('button', { name: 'Save and Connect' }).click()
    await connected(page)
    const settings = page.getByRole('region', { name: 'New thread settings' })
    const approval = settings.getByLabel('Approval policy')
    const sandbox = settings.getByLabel('Sandbox policy')
    await expect(approval.locator(':checked')).toHaveText('Connection default (on-request)')
    await expect(sandbox.locator(':checked')).toHaveText('Connection default (workspace-write)')
    await approval.selectOption('never')
    await sandbox.selectOption({ label: 'Server default' })
    await page.getByRole('textbox', { name: 'Message', exact: true }).fill('Keep the creation draft')

    await page.reload()
    await connected(page)
    await openSidebarOptions(page)
    await open.click()
    await expect(defaultApproval).toHaveValue('on-request')
    await expect(defaultSandbox).toHaveValue('workspace-write')
    await dialog.getByRole('button', { name: 'Close settings' }).click()
    await expect(approval).toHaveValue('never')
    await expect(sandbox.locator(':checked')).toHaveText('Server default')
    await page.getByRole('button', { name: 'Create new thread', exact: true }).click()
    await expect(page.getByRole('heading', { name: 'Thread new' })).toBeVisible()
    expect(server.requests('thread/start').map(frame => frame.params)).toEqual([
      { cwd: '/work', historyMode: 'paginated', approvalPolicy: 'never' },
    ])
    await expect(page.getByRole('textbox', { name: 'Message', exact: true })).toHaveValue('Keep the creation draft')
    await openPolicies(page)
    await expect(page.locator('#effective-approval')).toHaveText('never')
    await expect(page.locator('#effective-sandbox')).toHaveText('read-only')
    expect(server.requests('turn/start')).toHaveLength(0)
  })

  test('reverts a preset, carries pending changes through Steer, and renders effective settings from the server', { tag: '@composer' }, async ({ page }) => {
    const server = await mockServer(page)
    await page.goto('/#/thread/a')
    await connected(page)
    const { approval, sandbox, done } = await openPolicies(page)
    await expect(page.locator('#effective-approval')).toHaveText('granular')
    await expect(page.locator('#effective-sandbox')).toHaveText('workspace-write (custom settings)')
    await sandbox.selectOption('read-only')
    await sandbox.selectOption({ label: 'Keep current' })
    await approval.selectOption('on-request')
    await done()

    const running = { id: 'other-client', status: 'inProgress', items: [] }
    server.notify('turn/started', { threadId: 'a', turn: running })
    const message = page.getByRole('textbox', { name: 'Message', exact: true })
    await message.fill('Steer this turn')
    await page.getByRole('button', { name: 'Steer', exact: true }).click()
    await expect(message).toHaveValue('')
    const steering = server.requests('turn/steer')
    expect(steering).toHaveLength(1)
    expect(steering[0]?.params).toEqual({ threadId: 'a', expectedTurnId: 'other-client',
      input: [{ type: 'text', text: 'Steer this turn', text_elements: [] }] })
    await openPolicies(page)
    await expect(approval).toHaveValue('on-request')
    await done()
    server.notify('turn/completed', { threadId: 'a', turn: { ...running, status: 'completed' } })

    const send = page.getByRole('button', { name: 'Send', exact: true })
    await message.fill('Apply the approval change')
    await send.click()
    await openPolicies(page)
    await expect(approval).toHaveValue('')
    await expect(page.locator('#effective-approval')).toHaveText('granular')
    expect(server.requests('turn/start')[0]?.params).toEqual({ threadId: 'a', approvalPolicy: 'on-request',
      input: [{ type: 'text', text: 'Apply the approval change', text_elements: [] }] })
    const { sandbox: sandboxPolicy } = detailed
    server.notify('thread/settings/updated', { threadId: 'a', threadSettings: { approvalPolicy: 'on-request', sandboxPolicy } })
    await expect(page.locator('#effective-approval')).toHaveText('on-request')
    await expect(page.locator('#effective-sandbox')).toHaveText('workspace-write (custom settings)')
    await done()

    await message.fill('Inherit the resulting settings')
    await send.click()
    await expect.poll(() => server.requests('turn/start').length).toBe(2)
    expect(server.requests('turn/start')[1]?.params).toEqual({ threadId: 'a',
      input: [{ type: 'text', text: 'Inherit the resulting settings', text_elements: [] }] })
  })

  for (const outcome of ['reject', 'disconnect'] as const) {
    test(`retains message and policy changes on the target thread after ${outcome}`, { tag: ['@composer', '@persistence', ...(outcome === 'disconnect' ? ['@connection'] : [])] }, async ({ page }) => {
      const server = await mockServer(page)
      server.setOutcome(outcome)
      await page.goto('/#/thread/a')
      await connected(page)
      const { approval, sandbox, done } = await openPolicies(page)
      await sandbox.selectOption('workspace-write')
      await approval.selectOption('never')
      await done()
      const message = page.getByRole('textbox', { name: 'Message', exact: true })
      const send = page.getByRole('button', { name: 'Send', exact: true })
      await message.fill('Keep this body')
      await send.click()
      await expect(page.getByRole('button', { name: 'Review stashed message' })).toBeVisible()
      await expect(page.locator('#thread-status')).toContainText(outcome === 'reject' ? 'Send failed' : 'Send unconfirmed')
      await page.reload()
      await connected(page)
      await openPolicies(page)
      await expect(approval).toHaveValue('never')
      await expect(sandbox).toHaveValue('workspace-write')
      await done()
      await expect(send).toBeDisabled()
      await page.getByRole('button', { name: 'Restore to draft' }).click()
      await expect(message).toHaveValue('Keep this body')
      await openPolicies(page)
      await expect(approval).toHaveValue('never')
      await expect(sandbox).toHaveValue('workspace-write')
      await done()

      await page.goto('/#/thread/b')
      await expect(page.getByRole('heading', { name: 'Thread b' })).toBeVisible()
      await openPolicies(page)
      await expect(approval).toHaveValue('')
      await expect(sandbox).toHaveValue('')
      await expect(message).toHaveValue('')
      expect(server.requests('turn/start')).toHaveLength(1)
      expect(server.requests('thread/resume').every(frame => !('approvalPolicy' in frame.params!)
        && !('sandboxPolicy' in frame.params!))).toBe(true)
    })
  }
})
