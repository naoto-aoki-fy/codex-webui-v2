import { expect, test } from 'vitest'
import type { ThreadItem } from '../../src/protocol/generated/v2/ThreadItem.ts'
import type { Turn } from '../../src/protocol/generated/v2/Turn.ts'
import { Conversation } from '../../src/state/conversation.ts'

function message(id: string, text: string): ThreadItem {
  return { id, text, type: 'agentMessage', moderation: null, phase: null, memoryCitation: null, delivery: null, questions: null }
}

function turn(id: string, status: Turn['status'], items: ThreadItem[] = []): Turn {
  return {
    id, status, items, itemsView: 'full', error: null,
    rootTurnId: null, startedAt: null, completedAt: null, durationMs: null,
  }
}

test('merges paginated history with streamed items and keeps final lifecycle states', () => {
  const conversation = new Conversation()
  conversation.append('current', 'live', 'agentMessage', 'streaming')
  conversation.updateItem('current', message('live', ''), false)
  conversation.mergePage([
    turn('current', 'inProgress', [message('earlier', 'First'), message('live', 'stale snapshot')]),
    turn('middle', 'completed'),
  ])
  expect([...conversation.turns.keys()]).toEqual(['middle', 'current'])
  expect([...conversation.running!.items.keys()]).toEqual(['earlier', 'live'])
  expect(conversation.running!.items.get('live')?.delta).toBe('streaming')
  expect(conversation.running!.items.get('live')?.item).toEqual(message('live', ''))
  conversation.mergePage([turn('first', 'completed')])
  expect([...conversation.turns.keys()]).toEqual(['first', 'middle', 'current'])
  conversation.updateItem('current', message('live', 'streaming done'), true)
  conversation.updateTurn(turn('current', 'completed'))
  conversation.updateTurn(turn('current', 'inProgress', [message('live', '')]))
  conversation.append('current', 'live', 'agentMessage', 'late')
  expect(conversation.running).toBeUndefined()
  expect(conversation.turns.get('current')?.items.get('live')).toMatchObject({
    completed: true, delta: '', item: message('live', 'streaming done'),
  })
})

test('keeps stable order on overlap and replaces a live item with its final event', () => {
  const conversation = new Conversation()
  conversation.refreshHistory([turn('third', 'inProgress'), turn('second', 'completed')], 'older')
  conversation.updateTurn(turn('third', 'inProgress'), 'event')
  conversation.append('third', 'live', 'agentMessage', 'Live')
  conversation.mergePage([turn('third', 'inProgress', [message('live', 'Stale')]), turn('first', 'completed')])
  expect([...conversation.turns.keys()]).toEqual(['first', 'second', 'third'])
  expect(conversation.running?.items.get('live')?.delta).toBe('Live')
  conversation.updateTurn(turn('third', 'interrupted', [message('live', 'Final')]), 'event')
  expect(conversation.turns.get('third')?.items.get('live')).toMatchObject({
    completed: true, delta: '', item: message('live', 'Final'),
  })
  expect(conversation.running).toBeUndefined()
})

test('recovers a missed completion from full history after observing a turn start', () => {
  const conversation = new Conversation()
  conversation.updateTurn(turn('turn', 'inProgress'), 'event')
  conversation.updateItem('turn', message('message', ''), false)
  conversation.append('turn', 'message', 'agentMessage', 'Partial')
  conversation.refreshHistory([turn('turn', 'completed', [message('message', 'Complete')])], null)
  expect(conversation.running).toBeUndefined()
  expect(conversation.turns.get('turn')?.items.get('message')).toMatchObject({
    completed: true, delta: '', item: message('message', 'Complete'),
  })
  conversation.updateTurn(turn('turn', 'inProgress'), 'ack')
  expect(conversation.running).toBeUndefined()
})

test('bounds temporary command output while keeping its latest text', () => {
  const conversation = new Conversation()
  conversation.append('turn', 'command', 'commandExecution', 'a'.repeat(100_000))
  conversation.append('turn', 'command', 'commandExecution', 'last line')
  const { delta } = conversation.item('turn', 'command')
  expect(delta.length).toBeLessThan(66_000)
  expect(delta).toMatch(/^\[Earlier command output omitted\]\n/)
  expect(delta.endsWith('last line')).toBe(true)
})
