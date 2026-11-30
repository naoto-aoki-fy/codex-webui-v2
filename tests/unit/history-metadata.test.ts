import { expect, test, vi } from 'vitest'
import { CodexClient } from '../../src/codex/client.ts'
import { parseMetadata, recoverMetadata, type Target } from '../../src/history/metadata.ts'
import { historicalTimestamp } from '../../src/ui/response-metadata.ts'
import { HistoryLoading, metadataBatches } from '../../src/history/loading.ts'
import { Conversation, type ItemView } from '../../src/state/conversation.ts'
import { MockTransport } from './mock-transport.ts'

const id = '00000000-0000-4000-a000-000000000001'
const thread = { id, historyMode: 'paginated', path: '/history/rollout.jsonl', status: { type: 'idle' } }
const targets: Target[] = [{ id: 'turn', items: { response: 'agentMessage', user: 'userMessage' } }]
const reply = {
  version: 1, threadId: id, status: 'ok', source: '0'.repeat(64), indexUsed: true,
  turns: [{ id: 'turn', ownerId: id, inherited: false, items: [{
    id: 'response', timestamp: null, model: { status: 'recorded', value: 'historical' },
    effort: { status: 'recorded', value: 'none' },
  }] }],
}

test('validates exact identifiers and independent field statuses', () => {
  expect(parseMetadata(reply, id, targets).turns.get('turn')?.items.get('response')?.effort)
    .toEqual({ status: 'recorded', value: 'none' })
  for (const invalid of [
    { ...reply, threadId: 'other' },
    { ...reply, source: '' },
    { ...reply, turns: [{ ...reply.turns[0], id: 'other' }] },
    { ...reply, turns: [{ ...reply.turns[0], inherited: true }] },
    { ...reply, turns: [{ ...reply.turns[0], items: [{ ...reply.turns[0].items[0], id: 'user' }] }] },
    { ...reply, turns: [{ ...reply.turns[0], items: [{ ...reply.turns[0].items[0], id: 'constructor' }] }] },
  ]) expect(() => parseMetadata(invalid, id, targets)).toThrow('invalid historical metadata')
})

test('keeps native item timestamps independent and suppresses migrated completion estimates', () => {
  const ms = 1_795_916_535_492
  const view = (type: string, startedAtMs?: number, completedAtMs?: number) => ({
    item: { type, startedAtMs, completedAtMs },
  }) as ItemView
  expect(historicalTimestamp(view('userMessage', ms, ms + 1), { timestamp: ms + 2 })).toBe(ms)
  expect(historicalTimestamp(view('agentMessage', ms + 2, ms + 3), { timestamp: ms })).toBe(ms + 3)
  expect(historicalTimestamp(view('agentMessage', undefined, ms))).toBeUndefined()
  expect(historicalTimestamp(view('agentMessage', ms, NaN), { timestamp: ms + 4 })).toBe(ms + 4)
})

async function prepared() {
  const transport = new MockTransport()
  const client = new CodexClient(transport, {
    notification() {}, request() {}, warning() {}, disconnected() {},
  })
  const connected = client.connect(() => {})
  await vi.waitFor(() => expect(transport.sent[0]?.method).toBe('initialize'))
  transport.reply('initialize', { userAgent: 'fixture' })
  await connected
  const last = (method: string) => transport.sent.findLast(frame => frame.method === method)
  return { transport, client, last }
}

test('requests full access only for fixed metadata recovery and retires an aborted process', async () => {
  const { client, transport, last } = await prepared()
  const controller = new AbortController()
  const metadata = recoverMetadata(client, '/history', '/sqlite', id, [targets], controller.signal)
  const outcome = expect(metadata).rejects.toThrow()
  expect(last('thread/read')?.params).toEqual({ threadId: id, includeTurns: false })
  transport.reply('thread/read', { thread })
  await vi.waitFor(() => expect(last('command/exec')).toBeDefined())
  const params = last('command/exec')!.params as { command: string[]; processId: string }
  expect(params).toMatchObject({ sandboxPolicy: { type: 'dangerFullAccess' }, streamStdoutStderr: true })
  expect(params).not.toHaveProperty('permissionProfile')
  expect(params.command.slice(0, 3)).toEqual(['python3', '-I', '-c'])
  expect(JSON.parse(params.command[4])).toMatchObject({ threadId: id, sqliteHome: '/sqlite', turns: targets })
  expect(params.command[3]).not.toContain(thread.path)
  controller.abort()
  await outcome
  expect(last('command/exec/terminate')?.params).toEqual({ processId: params.processId })
  transport.reply('command/exec/terminate', {})
  client.close()
})

test('reports a server policy rejection without trying another command', async () => {
  const { client, transport, last } = await prepared()
  const result = recoverMetadata(client, '/history', '', id, [targets], new AbortController().signal)
  const checked = expect(result).rejects.toThrow('rejected the outside-sandbox metadata command')
  transport.reply('thread/read', { thread })
  await vi.waitFor(() => expect(last('command/exec')).toBeDefined())
  transport.receive({ id: last('command/exec')!.id, error: { code: -32602, message: 'fixture policy' } })
  await checked
  expect(transport.sent.filter(frame => frame.method === 'command/exec')).toHaveLength(1)
  client.close()
})


test('prioritizes newly paginated turns beyond the bounded newest window', () => {
  const conversation = new Conversation()
  for (let index = 0; index < 125; index++) {
    const turn = conversation.getOrCreateTurn(String(index))
    turn.status = 'completed'
    turn.items.set('response', {
      id: 'response', item: { id: 'response', type: 'agentMessage', text: '', phase: null,
        moderation: null, memoryCitation: null, delivery: null, questions: null },
      delta: '', live: false, completed: true,
    })
  }
  const older = Array.from({ length: 25 }, (_, index) => String(24 - index))
  const batches = metadataBatches(conversation, older)
  expect(batches).toHaveLength(4)
  expect(batches[0].map(turn => turn.id)).toEqual(older)
  expect(new Set(batches.flat().map(turn => turn.id)).size).toBe(100)
})


test('clears the visible recovery state immediately when switching history', async () => {
  const { client, last } = await prepared()
  const conversation = new Conversation()
  const turn = conversation.getOrCreateTurn('turn')
  turn.status = 'completed'
  turn.items.set('response', {
    id: 'response', item: { id: 'response', type: 'agentMessage', text: '', phase: null,
      moderation: null, memoryCitation: null, delivery: null, questions: null },
    delta: '', live: false, completed: true,
  })
  const loading = new HistoryLoading(client, '/history', () => {})
  try {
    loading.request(id, conversation, '')
    await vi.waitFor(() => expect(last('thread/read')).toBeDefined())
    expect(loading.loading).toBe(true)
    loading.clear()
    expect(loading.loading).toBe(false)
    expect(loading.status).toBe('')
  } finally {
    loading.clear()
    client.close()
  }
})
