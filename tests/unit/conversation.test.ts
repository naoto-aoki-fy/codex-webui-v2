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

const question: ThreadItem = {
  id: 'question', type: 'userMessage', content: [{ type: 'text', text: 'Question', text_elements: [] }],
}
const intermediate = { ...message('intermediate', 'Intermediate Response'), phase: 'commentary' as const }
const answer = { ...message('answer', 'Final Answer'), phase: 'final_answer' as const }

test('reconciles only unfinished responses and keeps formal completions ahead of the saved final answer', () => {
  const conversation = new Conversation()
  const reasoning: ThreadItem = { id: 'reasoning', type: 'reasoning', summary: ['Saved reasoning'], content: [] }
  const action: ThreadItem = { id: 'action', type: 'contextCompaction' }
  conversation.append('turn', 'orphan', 'agentMessage', 'Unsaved stream')
  conversation.updateItem('turn', message('saved', 'Draft response'), false)
  conversation.updateSummary('turn', reasoning.id, 0, 'Draft reasoning')
  conversation.updateItem('turn', { ...reasoning, id: 'orphan-reasoning' }, false)
  const completed = conversation.updateTurn(turn('turn', 'completed', [intermediate, action, answer]), 'event')
  expect(completed.verifyCompletedItems).toBe(true)
  const late = message('late', 'Formal late response')
  expect(conversation.updateItem('turn', late, false)).toBe(false)
  expect(conversation.updateItem('turn', { ...reasoning, id: 'late-reasoning' }, false)).toBe(false)
  expect(conversation.updateItem('turn', message('orphan', late.text), true)).toBe(true)
  const saved = [question, reasoning, message('saved', 'Saved response'), answer]
  conversation.mergeSavedItems(completed, saved.map(item => ({
    turnId: completed.id, item, startedAtMs: null, completedAtMs: null,
  })), 'completed', undefined, true)

  expect([...completed.items.keys()]).toEqual(['question', 'reasoning', 'saved', 'orphan', 'intermediate', 'action', 'answer'])
  expect(completed.items.get('reasoning')).toMatchObject({ item: reasoning, completed: true, summaryDeltas: undefined })
  expect(completed.items.get('saved')).toMatchObject({ item: { text: 'Saved response' }, completed: true })
  expect(completed.items.get('intermediate')?.item).toEqual(intermediate)
  expect(completed.items.get('action')?.item).toEqual(action)
  expect(completed.items.get('orphan')?.item).toMatchObject({ text: late.text })
  expect(completed.verifyCompletedItems).toBeUndefined()

  conversation.updateItem('turn', late, true)
  expect([...completed.items.keys()].slice(-2)).toEqual(['late', 'answer'])
})

test.each(['interrupted', 'failed'] as const)('retains partial output when the turn is %s', status => {
  const conversation = new Conversation()
  conversation.append('turn', 'partial', 'agentMessage', 'Partial answer')
  conversation.updateSummary('turn', 'reasoning', 0, 'Partial rationale')
  const ended = conversation.updateTurn(turn('turn', status, []), 'event')
  conversation.mergeSavedItems(ended, [], status)
  expect(ended.verifyCompletedItems).toBeUndefined()
  expect(ended.items.get('partial')).toMatchObject({ completed: false, delta: 'Partial answer' })
  expect(ended.items.get('reasoning')?.summaryDeltas?.get(0)).toBe('Partial rationale')
})

test('keeps notification timestamps scoped to an item and supplements them from saved entries', () => {
  const conversation = new Conversation()
  conversation.updateItem('one', answer, false, 100)
  conversation.updateItem('one', answer, true, 120)
  conversation.updateItem('two', answer, false, 200)
  const first = conversation.updateTurn(turn('one', 'completed', [answer]), 'event')
  expect(first.items.get(answer.id)).toMatchObject({ startedAtMs: 100, completedAtMs: 120 })
  expect(conversation.turns.get('two')?.items.get(answer.id)).toMatchObject({ startedAtMs: 200 })
  expect(conversation.turns.get('two')?.items.get(answer.id)?.completedAtMs).toBeUndefined()

  const second = conversation.updateTurn(turn('two', 'completed', [answer]), 'event')
  conversation.mergeSavedItems(second, [{
    turnId: second.id, item: answer, startedAtMs: 200, completedAtMs: 250,
  }], second.status)
  expect(second.items.get(answer.id)?.item).toMatchObject({ startedAtMs: 200, completedAtMs: 250 })
})

test.each([
  { name: 'final answer only', items: [answer] },
  { name: 'question and final answer', items: [question, answer] },
  { name: 'empty', items: [] },
])('preserves live item order and content when completion carries $name', ({ items }) => {
  const conversation = new Conversation()
  conversation.updateItem('turn', question, true)
  conversation.updateItem('turn', intermediate, true)
  conversation.updateItem('turn', answer, !items.length)
  if (items.length) conversation.append('turn', answer.id, 'agentMessage', ' streamed draft')
  const existing = [...conversation.running!.items.values()]
  const completion = turn('turn', 'completed', items)

  for (let i = 0; i < 2; i++) {
    const view = conversation.updateTurn(completion, 'event')
    expect(view.status).toBe('completed')
    expect([...view.items.keys()]).toEqual([question.id, intermediate.id, answer.id])
    expect([...view.items.values()].map(item => item.item)).toEqual([question, intermediate, answer])
    for (const item of existing) expect(view.items.get(item.id)).toBe(item)
    expect(view.items.get(answer.id)).toMatchObject({ completed: true, delta: '' })
    expect(view.itemOrderConfirmed).toBeFalsy()
  }
})

test.each(['completion', 'full history page', 'saved item list'])(
  'appends a new final answer once and takes the confirmed server order from the %s',
  source => {
    const conversation = new Conversation()
    const command: ThreadItem = {
      id: 'command', type: 'commandExecution', command: 'echo saved', cwd: '/work', processId: null,
      source: 'agent', status: 'completed', commandActions: [], aggregatedOutput: 'saved', exitCode: 0, durationMs: 1,
    }
    conversation.updateItem('turn', question, true)
    conversation.updateItem('turn', intermediate, true)
    const partial = turn('turn', 'completed', [answer])
    const view = conversation.updateTurn(partial, 'event')
    const appended = view.items.get(answer.id)
    conversation.updateTurn(partial, 'event')
    expect([...view.items.keys()]).toEqual([question.id, intermediate.id, answer.id])
    expect(view.items.get(answer.id)).toBe(appended)
    expect(view.itemOrderConfirmed).toBeFalsy()

    const items = [question, command, intermediate, answer]
    const full = turn('turn', 'completed', items)
    if (source === 'completion') conversation.updateTurn(full, 'event')
    else if (source === 'full history page') conversation.refreshHistory([full], null)
    else conversation.mergeSavedItems(view, items.map(item => ({
      turnId: view.id, item, startedAtMs: null, completedAtMs: null,
    })), full.status)

    expect([...view.items.values()].map(({ item }) => item?.id)).toEqual(items.map(item => item.id))
    expect(view.items.get(command.id)?.item).toMatchObject(command)
    expect(view.itemOrderConfirmed).toBe(true)
  },
)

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
  const { delta, outputOmitted } = conversation.item('turn', 'command')
  expect(delta).toHaveLength(64 * 1024)
  expect(outputOmitted).toBe(true)
  expect(delta.endsWith('last line')).toBe(true)
})

test('uses native snapshots to replace streamed reasoning, proposed plans and file changes', () => {
  const conversation = new Conversation()
  conversation.updateSummary('turn', 'reasoning', 3, 'Last')
  conversation.updateSummary('turn', 'reasoning', 0)
  conversation.updateSummary('turn', 'reasoning', 0, 'First')
  expect(conversation.item('turn', 'reasoning').summaryDeltas?.get(0)).toBe('First')
  expect(conversation.append('turn', 'reasoning', 'agentMessage', 'Wrong kind')).toBe(false)
  conversation.updateItem('turn', { type: 'reasoning', id: 'reasoning', summary: ['Final'], content: ['Private'] }, true)
  expect(conversation.updateSummary('turn', 'reasoning', 0, 'Late')).toBe(false)
  expect(conversation.item('turn', 'reasoning').summaryDeltas).toBeUndefined()

  conversation.append('turn', 'proposal', 'plan', 'Draft')
  conversation.updateItem('turn', { type: 'plan', id: 'proposal', text: 'Final proposal' }, true)
  expect(conversation.item('turn', 'proposal')).toMatchObject({ item: { text: 'Final proposal' }, delta: '' })

  const changes = [{ path: 'notes', kind: { type: 'add' as const }, diff: '+draft' }]
  conversation.updatePatch('turn', 'patch', changes)
  conversation.updateItem('turn', { type: 'fileChange', id: 'patch', status: 'completed', changes: [] }, true)
  expect(conversation.item('turn', 'patch').changes).toBeUndefined()
  expect(conversation.updatePatch('turn', 'patch', changes)).toBe(false)
})

test('retains the last live plan on its turn independently of history items', () => {
  const conversation = new Conversation()
  const plan = {
    threadId: 'thread', turnId: 'turn', explanation: null,
    plan: [{ step: 'Review', status: 'completed' as const }],
  }
  expect(conversation.updatePlan(plan)).toBe(true)
  conversation.updateTurn(turn('turn', 'completed', [{ id: 'proposal', type: 'plan', text: 'Stored plan' }]), 'event')
  expect(conversation.updatePlan({ ...plan, plan: [] })).toBe(false)
  expect(conversation.turns.get('turn')?.plan).toEqual(plan)
  expect(conversation.turns.get('turn')?.items.get('proposal')?.item).toHaveProperty('text', 'Stored plan')
})

test('ignores late streams for unknown items in terminal history turns', () => {
  const conversation = new Conversation()
  conversation.mergePage([turn('stored', 'completed', [message('original', 'Stored reply')])])
  expect(conversation.append('stored', 'late', 'agentMessage', 'Stale reply')).toBe(false)
  expect(conversation.updateSummary('stored', 'late', 0, 'Stale summary')).toBe(false)
  expect([...conversation.turns.get('stored')!.items.keys()]).toEqual(['original'])
})

test('clears provisional stream content when history identifies a different item kind', () => {
  const conversation = new Conversation()
  conversation.append('turn', 'item', 'plan', 'Provisional plan')
  conversation.mergePage([turn('turn', 'inProgress', [message('item', 'Native reply')])])
  expect(conversation.item('turn', 'item')).toMatchObject({
    item: { type: 'agentMessage', text: 'Native reply' }, stream: undefined, delta: '',
  })
})

test('restores saved order while preserving later lifecycle events and deferred output state', () => {
  const conversation = new Conversation()
  const final = { ...message('final', 'Saved response'), phase: 'final_answer' as const }
  const saved = { ...turn('turn', 'completed', [final]), itemsView: 'summary' as const }
  conversation.refreshHistory([saved], null)
  const view = conversation.turns.get('turn')!
  expect(view.itemOrderConfirmed).toBeFalsy()

  const tool = { id: 'cmd', type: 'commandExecution', command: 'echo saved', cwd: '/work', processId: null,
    source: 'agent', status: 'completed', commandActions: [], aggregatedOutput: null, exitCode: 0, durationMs: 1 } as const
  const result = { ...tool, commandActions: [] }
  const entries = [message('intermediate', 'Intermediate response'), result, final].map(item => ({
    turnId: view.id, item, outputDeferred: item.id === result.id, startedAtMs: null, completedAtMs: null,
  }))
  conversation.updateItem(view.id, { ...final, text: 'Authoritative final' }, true)
  conversation.mergeSavedItems(view, entries, saved.status)

  expect([...view.items.keys()]).toEqual(['intermediate', 'cmd', 'final'])
  expect(view.items.get('cmd')?.outputDeferred).toBe(true)
  expect(view.items.get('final')?.item).toMatchObject({ text: 'Authoritative final' })
  expect(view.itemOrderConfirmed).toBe(true)
  conversation.mergePage([saved])
  expect([...view.items.keys()]).toEqual(['intermediate', 'cmd', 'final'])
})

test('a saved item list taken while running leaves new streamed items and deltas intact', () => {
  const conversation = new Conversation()
  const saved = { ...turn('turn', 'inProgress'), itemsView: 'summary' as const }
  conversation.refreshHistory([saved], null)
  conversation.updateItem('turn', message('live', ''), false)
  conversation.append('turn', 'live', 'agentMessage', 'Partial response')
  conversation.append('turn', 'new', 'agentMessage', 'New notification')
  conversation.mergePage([{ ...saved, items: [{ ...message('live', 'Late snapshot'), completedAtMs: 1 }] }])
  const view = conversation.running!
  conversation.mergeSavedItems(view, [
    { turnId: view.id, item: message('earlier', 'Earlier response'), startedAtMs: null, completedAtMs: 1 },
    { turnId: view.id, item: message('live', 'Stale response'), startedAtMs: null, completedAtMs: null },
  ], saved.status)

  expect([...view.items.keys()]).toEqual(['earlier', 'live', 'new'])
  expect(view.items.get('live')).toMatchObject({ delta: 'Partial response', completed: false, item: { text: '' } })
  expect(view.items.get('new')?.delta).toBe('New notification')
  expect(view.itemOrderConfirmed).toBeUndefined()
})

test('a late running summary keeps the saved read eligible to confirm a completed turn', () => {
  const conversation = new Conversation()
  const saved = { ...turn('turn', 'inProgress'), itemsView: 'summary' as const }
  conversation.updateTurn({ ...saved, status: 'completed' }, 'event')
  conversation.refreshHistory([saved], null)
  expect(conversation.turns.get(saved.id)?.savedHistory?.status).toBe('completed')
})
