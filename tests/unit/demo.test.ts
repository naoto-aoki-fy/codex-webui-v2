import { afterEach, expect, test, vi } from 'vitest'
import { CodexClient } from '../../src/codex/client.ts'
import { answerDeltas, answerId, question, scriptedTurnId, threadIds } from '../../src/demo/scenario.ts'
import { DemoTransport } from '../../src/demo/transport.ts'
import type { ServerNotification } from '../../src/protocol/generated/mvp.ts'

afterEach(() => vi.useRealTimers())

test('streams one native turn and returns its completed content in saved history', async () => {
  vi.useFakeTimers()
  const notification = vi.fn<(event: ServerNotification) => void>()
  const warning = vi.fn()
  const client = new CodexClient(new DemoTransport(), { notification, warning, disconnected: vi.fn(), request: vi.fn() })
  const [first, second] = threadIds
  try {
    await client.connect(() => {})
    await expect(client.startTurn(second, question, {})).rejects.toMatchObject({ code: -32602 })
    await expect(client.startTurn(first, 'A different question', {})).rejects.toMatchObject({ code: -32602 })
    const { turn } = await client.startTurn(first, question, {})
    expect(turn).toMatchObject({ id: scriptedTurnId, status: 'inProgress' })
    expect(notification.mock.calls[0][0]).toMatchObject({
      method: 'turn/started', params: { threadId: first, turn: { id: turn.id } },
    })
    await expect(client.startTurn(first, question, {})).rejects.toMatchObject({ code: -32602 })
    await expect(client.interrupt(first, turn.id)).rejects.toMatchObject({ code: -32601 })

    await vi.advanceTimersToNextTimerAsync()
    expect(notification.mock.lastCall?.[0]).toMatchObject({
      method: 'item/agentMessage/delta', params: { threadId: first, turnId: turn.id, itemId: answerId, delta: answerDeltas[0] },
    })
    const during = await client.listTurns(first, null)
    expect(during.data[0]).toMatchObject({ id: turn.id, status: 'inProgress',
      items: [{ type: 'userMessage' }, { id: answerId, text: answerDeltas[0] }] })

    await vi.runAllTimersAsync()
    const { data: [completed] } = await client.listTurns(first, null)
    expect(completed).toMatchObject({ id: turn.id, status: 'completed', items: [
      { type: 'userMessage', content: [{ type: 'text', text: question }] },
      { type: 'agentMessage', id: answerId, text: answerDeltas.join('') },
    ] })
    expect(notification.mock.lastCall?.[0]).toEqual({ method: 'turn/completed', params: { threadId: first, turn: completed } })
    expect((await client.resumeThread(first)).initialTurnsPage?.data[0]).toEqual(completed)
    await expect(client.startTurn(first, question, {})).rejects.toMatchObject({ code: -32602 })
    expect(warning).not.toHaveBeenCalled()
  } finally {
    client.close()
  }
})
