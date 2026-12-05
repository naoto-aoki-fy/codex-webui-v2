import { expect, test } from '../fixtures/browser.ts'
import { replySqlite, replyToThreadCandidates } from '../fixtures/thread-candidates.ts'

const threadId = '00000000-0000-4000-a000-000000000044'
const turnId = 'second'
const time = 1795916535492
const thread = { id: threadId, name: 'Completed turn fixture', cwd: '/work', status: { type: 'idle' },
  path: '/history/fixture.jsonl', historyMode: 'paginated' }
const message = (id: string, text: string, phase = 'commentary') => ({ id, text, type: 'agentMessage', phase })
const reasoning = (id: string, text: string) => ({ id, type: 'reasoning', summary: [text], content: [] })
const prompt = { id: 'prompt', type: 'userMessage', content: [{ type: 'text', text: 'Second prompt' }] }
const commentary = message('commentary', 'Intermediate response')
const answer = message('answer', 'Final answer', 'final_answer')
const actions = Array.from({ length: 40 }, (_, index) => ({
  id: `action-${index}`, type: 'commandExecution', command: `echo step-${String(index).padStart(2, '0')}`,
  status: 'completed', exitCode: 0, durationMs: 1, aggregatedOutput: '',
}))
const saved = [prompt, commentary, ...actions, reasoning('reasoning', 'Saved reasoning'), answer]
const summary = { id: turnId, status: 'completed', itemsView: 'summary', items: [prompt, commentary, answer] }
const first = { id: 'first', status: 'completed', itemsView: 'full', items: [] }
const model = { status: 'recorded', value: 'fixture-model' }
const effort = { status: 'recorded', value: 'medium' }

test.describe('', { tag: ['@history', '@protocol'] }, () => {
  for (const arrival of ['before the final answer', 'after the final answer', 'after turn completion'] as const) {
    test(`keeps all 44 saved items in order when fragments arrive ${arrival}`, async ({ page }) => {
      let savedOnServer = false
      let send: (method: string, params: object) => void
      let releaseItems: (() => void) | undefined
      const reads: string[] = []
      await page.routeWebSocket('**/codex/ws', socket => {
        send = (method, params) => socket.send(JSON.stringify({ method, params }))
        socket.onMessage(raw => {
          const { id, method, params } = JSON.parse(String(raw))
          if (id === undefined) return
          const reply = (result: unknown) => socket.send(JSON.stringify({ id, result }))
          switch (method) {
            case 'initialize': return reply({ userAgent: 'fixture', codexHome: '/history', platformFamily: 'unix', platformOs: 'linux' })
            case 'thread/list': return reply({ data: [thread], nextCursor: null })
            case 'thread/read': return reply({ thread })
            case 'thread/resume': return reply({ thread,
              initialTurnsPage: { data: savedOnServer ? [summary, first] : [first], nextCursor: null } })
            case 'thread/items/list':
              reads.push(params.turnId)
              releaseItems = () => reply({ data: saved.map(item => ({ turnId, item, startedAtMs: null, completedAtMs: null })), nextCursor: null })
              return
            case 'command/exec': {
              const args = JSON.parse(params.command[4])
              const request = { id, processId: params.processId }
              if (typeof args.archived === 'boolean') return replyToThreadCandidates(socket, request, args, [thread])
              if (args.feature) return replySqlite(socket, request, { status: 'unsupported' })
              const value = {
                version: 1, status: 'ok', threadId, indexUsed: false, source: 'd'.repeat(64),
                turns: args.turns.map(({ id }: { id: string }) => ({
                  id, ownerId: threadId, inherited: false, attribution: { model, effort },
                  items: id === turnId ? [commentary, answer].map(({ id }) => ({ id, timestamp: time, model, effort })) : [],
                })),
              }
              send('command/exec/outputDelta', { processId: params.processId, stream: 'stdout', capReached: false,
                deltaBase64: Buffer.from(JSON.stringify(value)).toString('base64') })
              return reply({ exitCode: 0, stdout: '', stderr: '' })
            }
            default: return socket.send(JSON.stringify({ id, error: { code: -32601, message: 'fixture' } }))
          }
        })
      })
      await page.goto(`/#/thread/${threadId}`)
      await expect(page.locator('[data-turn-id=first]')).toBeAttached()
      const turn = page.locator('[data-turn-id=second]')
      const rows = turn.locator('.turn-items article')
      const started = rows.locator('[aria-label^="Started "]')
      const responses = turn.locator('.turn-footer li')
      const lateStart = arrival === 'after turn completion'
      const fragments = () => {
        send('item/started', { threadId, turnId, item: message('fragment', '') })
        send('item/agentMessage/delta', { threadId, turnId, itemId: 'fragment', delta: 'Unsaved response' })
        send('item/started', { threadId, turnId, item: reasoning('fragment-reasoning', 'Unsaved reasoning'), startedAtMs: time })
      }
      const complete = (item: object) => send('item/completed', { threadId, turnId, item })
      send('turn/started', { threadId, turn: { id: turnId, status: 'inProgress', items: [] } })
      for (const item of saved.slice(0, -1)) complete(item)
      if (arrival === 'before the final answer') fragments()
      const liveAnswer = lateStart ? { ...answer, text: 'Provisional answer' } : answer
      complete(liveAnswer)
      if (arrival === 'after the final answer') fragments()
      send('turn/completed', { threadId, turn: { ...summary, items: [liveAnswer], itemsView: 'full' } })
      await expect(turn).toHaveAttribute('data-status', 'completed')

      if (lateStart) {
        fragments()
        complete(answer)
      } else {
        await expect.poll(() => releaseItems !== undefined).toBe(true)
        await expect(rows).toHaveCount(46)
        await expect(started).toHaveCount(1)
        await expect(turn.locator('.turn-footer .turn-attribution-field > span:last-child').first()).toHaveText(model.value)
        await expect(responses).toHaveCount(3)
        releaseItems!()
        releaseItems = undefined
      }

      const expectSavedOrder = async () => {
        await expect(rows).toHaveCount(44)
        await expect(rows).toHaveText([/Second prompt/, /Intermediate response/,
          ...actions.map(({ command }) => new RegExp(command)), /Saved reasoning/, /Final answer/])
        await expect(started).toHaveCount(0)
        await expect(responses).toHaveCount(0)
      }
      await expectSavedOrder()
      expect(reads).toEqual(lateStart ? [] : [turnId])

      savedOnServer = true
      await page.reload()
      await expect.poll(() => releaseItems !== undefined).toBe(true)
      releaseItems!()
      await expectSavedOrder()
      expect(reads).toEqual(lateStart ? [turnId] : [turnId, turnId])
    })
  }
})
