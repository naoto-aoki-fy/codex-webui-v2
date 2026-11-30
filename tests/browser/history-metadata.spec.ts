import { replySqlite, replyToThreadCandidates } from '../fixtures/thread-candidates.ts'
import { expect, test } from '@playwright/test'
import { fastModel, modes, otherModel } from '../fixtures/composer.ts'

test('shows native item times while recovery runs and keeps historical attribution separate', async ({ page }) => {
  const id = '00000000-0000-4000-a000-000000000001'
  const sourceId = '00000000-0000-4000-a000-000000000002'
  const ms = 1795916535492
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
                  id, timestamp: null, model: { status: 'recorded', value: '<historical-model>' },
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

  await page.setViewportSize({ width: 400, height: 800 })
  await page.goto('/')
  await page.getByRole('button', { name: /^Metadata fixture/ }).click()
  await expect(page.getByText('Recovering historical metadata…')).toBeVisible()
  const draft = page.getByRole('textbox', { name: 'Message' })
  await draft.fill('Draft while recovering')
  await expect(draft).toBeFocused()
  const user = page.locator('[data-type=userMessage] time')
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
  const timeButton = replies.nth(1).locator('.response-metadata button')
  await timeButton.click()
  await expect(timeButton).toHaveAttribute('aria-pressed', 'true')
  await page.getByRole('button', { name: 'Load older turns' }).click()
  await expect(page.getByText('Older reply')).toBeVisible()
  await expect.poll(() => requests.at(-1)).toEqual(['older'])
  await expect(page.locator('[data-type=agentMessage]').last().locator('.response-metadata button')).toHaveAttribute('aria-pressed', 'true')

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
