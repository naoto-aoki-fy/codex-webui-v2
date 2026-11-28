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
