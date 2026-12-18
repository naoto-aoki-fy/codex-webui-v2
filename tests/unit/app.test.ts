import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { AppState } from '../../src/state/app.ts'
import { fastModel, modes, otherModel } from '../fixtures/composer.ts'
import type { UserInputRequest } from '../../src/codex/client.ts'
import { ForkAttempts } from '../../src/storage/fork-attempts.ts'
import { Preferences } from '../../src/storage/preferences.ts'
import { MockTransport } from './mock-transport.ts'

const tick = () => Promise.resolve()
const thread = (id: string) => ({ id, name: id, status: { type: 'idle' }, canAcceptDirectInput: true })
const resume = (id: string) => ({
  thread: thread(id), modelProvider: 'fixture-provider', initialTurnsPage: { data: [], nextCursor: null },
})

beforeEach(() => {
  const saved = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    get length() { return saved.size },
    key: (index: number) => [...saved.keys()][index] ?? null,
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => saved.set(key, value),
    removeItem: (key: string) => saved.delete(key),
  })
})
afterEach(() => vi.unstubAllGlobals())

function setup(preferences?: Preferences) {
  const sockets: MockTransport[] = []
  const app = new AppState(() => {
    const socket = new MockTransport()
    sockets.push(socket)
    return socket
  }, preferences)
  async function initialize({
    endpoint, resumed, deferCatalog = false, deferModes = false, deferProjects = false, loaded: loadedIds = [] as string[],
    demandCatalog = true, listed = [thread('a'), { ...thread('b'), canAcceptDirectInput: null }], nextCursor = null,
    sqlite = false,
  }: {
    endpoint?: string; resumed?: object; deferCatalog?: boolean; deferModes?: boolean; deferProjects?: boolean; loaded?: string[];
    demandCatalog?: boolean; listed?: object[]; nextCursor?: string | null; sqlite?: boolean
  } = {}) {
    if (endpoint !== undefined) app.prepareEndpoint(endpoint).save()
    const connecting = app.connect(endpoint === undefined ? 'join' : 'settings')
    const socket = sockets.at(-1)!
    await tick()
    await tick()
    socket.reply('initialize', { userAgent: 'fixture', ...(sqlite && { platformOs: 'linux', codexHome: '/codex' }) })
    await tick()
    await tick()
    await tick()
    const sent = (method: string) => socket.sent.some(frame => frame.method === method)
    if (!deferProjects && sent('project/list')) socket.reply('project/list', { data: [], nextCursor: null })
    if (sent('thread/list')) socket.reply('thread/list', {
      data: listed, nextCursor, readStates: null,
    })
    if (app.activeId) socket.reply('thread/resume', resumed ?? resume(app.activeId))
    socket.reply('thread/loaded/list', { data: loadedIds, nextCursor: null })
    if (!deferModes) socket.reply('collaborationMode/list', { data: modes })
    socket.reply('modelProvider/list', { data: [], defaultProviderId: 'fixture-provider', canChangeDefault: false })
    await connecting
    if (sockets.at(-1) !== socket || app.connection !== 'connected') return socket
    if (demandCatalog) {
      void app.loadNewThreadCatalog()
      if (!deferCatalog) socket.reply('model/list', { data: [fastModel, otherModel], nextCursor: null })
    }
    if (sent('threadSection/list')) socket.reply('threadSection/list', { data: [], nextCursor: null })
    return socket
  }
  return { app, initialize, sockets }
}

test.each([
  ['normal completion', 'full response', false],
  ['empty completion', '', false],
  ['omitted response followed by a complete item', undefined, true],
  ['empty turn completion followed by a complete item', '', true],
] as const)('diagnoses %s in notification and state order', async (_, body, turnFirst) => {
  const { app, initialize } = setup()
  const socket = await initialize()
  const opening = app.select('a')
  socket.reply('thread/resume', resume('a'))
  await opening
  const threadId = 'a'
  const turnId = 'private-turn'
  const itemId = 'private-response'
  const agent = (text: string) => ({ id: itemId, type: 'agentMessage', text, phase: 'final_answer' })
  const delta = (text: string) => socket.receive({
    method: 'item/agentMessage/delta', params: { threadId, turnId, itemId, delta: text },
  })
  const itemCompleted = (text: string) => socket.receive({
    method: 'item/completed', params: { threadId, turnId, item: agent(text) },
  })
  const turnCompleted = (items: ReturnType<typeof agent>[]) => socket.receive({
    method: 'turn/completed', params: { threadId, turn: {
      id: turnId, status: 'completed', error: null, itemsView: 'full', items,
    } },
  })

  expect(app.responseLog.stop()).toBeUndefined()
  app.responseLog.start()
  delta('first ')
  delta('fragment')
  const itemBody = turnFirst ? 'full response' : body!
  if (turnFirst) {
    turnCompleted(body === undefined ? [] : [agent(body)])
    itemCompleted(itemBody)
  } else {
    itemCompleted(itemBody)
    turnCompleted([agent(itemBody)])
  }
  const { json } = app.responseLog.stop()!
  const { discardedEntries, entries } = JSON.parse(json)
  for (const privateValue of [turnId, itemId, 'first fragment', 'full response']) {
    expect(json).not.toContain(privateValue)
  }
  const counts = { streamReceives: 2, streamCharacters: 14 }
  const payload = (text: string | undefined) => ({
    payload: text === undefined ? 'absent' : text.length ? 'with-body' : 'empty',
    payloadBodyLength: text?.length ?? null, ...counts,
  })
  const firstBody = turnFirst ? body : itemBody
  const firstState = { bodyLength: firstBody?.length ?? 14, completed: firstBody !== undefined }
  expect(discardedEntries).toBe(0)
  expect(entries).toMatchObject([
    { event: 'stream', ...counts },
    { event: turnFirst ? 'turn/completed' : 'item/completed', ...payload(firstBody) },
    { event: 'before-apply', bodyLength: 14, completed: false },
    { event: 'after-apply', ...firstState },
    { event: turnFirst ? 'item/completed' : 'turn/completed', ...payload(itemBody) },
    { event: 'before-apply', ...firstState },
    { event: 'after-apply', bodyLength: itemBody.length, completed: true },
  ].map((entry, index) => ({ ...entry, thread: 1, turn: 1, response: 1, sequence: index + 1 })))
})

test('records history reloads, switches and reconnects in timeline order', async () => {
  const { app, initialize } = setup()
  const socket = await initialize()
  app.responseLog.start()
  const opening = app.select('a')
  socket.reply('thread/resume', resume('a'))
  await opening
  const params = { threadId: 'a', turnId: 'turn', itemId: 'assistant', delta: 'text' }
  socket.receive({ method: 'item/agentMessage/delta', params })
  socket.disconnect()
  const replacement = await initialize()
  replacement.receive({ method: 'item/agentMessage/delta', params })
  const { entries } = JSON.parse(app.responseLog.stop()!.json)
  expect(entries).toMatchObject([
    { event: 'display-reset', reason: 'thread-switch', thread: 1 },
    { event: 'display-reset', reason: 'history-reload', thread: 1 },
    { event: 'stream', thread: 1, turn: 1, response: 1, streamReceives: 1 },
    { event: 'display-reset', reason: 'reconnect', thread: 1 },
    { event: 'display-reset', reason: 'history-reload', thread: 1 },
    { event: 'stream', thread: 1, turn: 1, response: 1, streamReceives: 2 },
  ])
})

test('records a completion that replaces a streamed response with a different item type', async () => {
  const { app, initialize } = setup()
  const socket = await initialize()
  const ids = { threadId: 'a', turnId: 'turn' }
  app.responseLog.start()
  socket.receive({ method: 'item/agentMessage/delta', params: { ...ids, itemId: 'answer', delta: 'text' } })
  for (const id of ['unrelated', 'answer']) {
    socket.receive({ method: 'item/completed', params: { ...ids, item: { type: 'sleep', id, durationMs: 5 } } })
  }
  const { entries } = JSON.parse(app.responseLog.stop()!.json)
  expect(entries).toMatchObject([
    { event: 'stream', response: 1, streamReceives: 1, streamCharacters: 4 },
    { event: 'item/completed', response: 1, payload: 'absent', payloadBodyLength: null },
    { event: 'before-apply', response: 1, bodyLength: 4, completed: false },
    { event: 'after-apply', response: 1, bodyLength: null, completed: null },
  ])
})

test('reconnect restores selection and draft, and drops stale responses and approvals', async () => {
  const { app, initialize } = setup()
  const socket = await initialize()
  const openingA = app.select('a')
  const requestA = socket.sent.findLast(frame => frame.method === 'thread/resume')!
  expect(app.threads.has('b')).toBe(true)
  const openingB = app.select('b')
  socket.reply('thread/resume', resume('b'))
  socket.receive({ id: requestA.id, result: resume('a') })
  await Promise.all([openingA, openingB])
  expect(app.activeId).toBe('b')
  app.draft = 'Keep this prompt'
  const submitting = app.submit()
  socket.receive({
    id: 'approval',
    method: 'item/fileChange/requestApproval',
    params: { threadId: 'b', turnId: 'one', itemId: 'patch' },
  })
  const oldApproval = app.approvals.get('approval')!
  socket.disconnect()
  await submitting
  expect(app.draft).toBe('')
  expect(app.stashedMessage?.body).toBe('Keep this prompt')
  expect(app.approvals.size).toBe(0)

  const replacement = await initialize()
  app.decide(oldApproval, 'accept')
  socket.receive({
    method: 'item/agentMessage/delta',
    params: { threadId: 'b', turnId: 'one', itemId: 'message', delta: 'Old socket' },
  })
  expect(app.activeId).toBe('b')
  expect(app.active?.ready).toBe(true)
  expect(app.active?.turns.size).toBe(0)
  expect(app.draft).toBe('')
  expect(app.stashedMessage?.body).toBe('Keep this prompt')
  expect(replacement.sent.map(frame => frame.method)).toEqual([
    'initialize', 'initialized', 'thread/resume', 'thread/goal/get', 'thread/loaded/list',
    'modelProvider/list', 'collaborationMode/list', 'model/list', 'experimentalFeature/list',
  ])
})

test('shows stored history when resume fails and makes it writable after an explicit retry', async () => {
  const { app, initialize } = setup()
  const socket = await initialize()
  const opening = app.select('a')
  socket.receive({
    id: socket.sent.findLast(frame => frame.method === 'thread/resume')?.id,
    error: { code: -32600, message: 'Model provider mismatch' },
  })
  await vi.waitFor(() => expect(socket.sent.at(-1)?.params).toMatchObject({ archived: true, includedThreadIds: ['a'] }))
  socket.reply('thread/list', { data: [], nextCursor: null })
  await vi.waitFor(() => expect(socket.sent.at(-1)?.method).toBe('thread/turns/list'))
  socket.reply('thread/turns/list', {
    data: [{ id: 'stored', status: 'completed', error: null, items: [] }],
    nextCursor: null,
  })
  await opening
  app.draft = 'A draft'
  expect(app.active?.turns.has('stored')).toBe(true)
  expect(app.error).toBe('Could not resume the thread. App Server rejected thread/resume (RPC code -32600).')
  expect(app.canSend).toBe(false)

  const retrying = app.select('a')
  socket.receive({
    method: 'item/agentMessage/delta',
    params: { threadId: 'a', turnId: 'live', itemId: 'message', delta: 'Streaming' },
  })
  socket.reply('thread/resume', {
    thread: thread('a'),
    initialTurnsPage: {
      data: [{ id: 'newer', status: 'completed', error: null, items: [] }],
      nextCursor: 'new-cursor',
    },
  })
  await retrying
  expect(app.error).toBe('')
  expect([...app.active!.turns.keys()]).toEqual(['newer', 'live'])
  expect(app.active?.cursor).toBe('new-cursor')
  const loading = app.loadOlder()
  expect(socket.sent.at(-1)?.params).toMatchObject({ cursor: 'new-cursor' })
  socket.reply('thread/turns/list', {
    data: [{ id: 'stored', status: 'completed', error: null, items: [] }], nextCursor: null,
  })
  await loading
  expect(app.active?.turns.has('stored')).toBe(true)
  expect(app.active?.ready).toBe(true)
})

test('reports an error before a turn starts without blocking the composer', async () => {
  const { app, initialize } = setup()
  const socket = await initialize()
  const opening = app.select('a')
  socket.reply('thread/resume', resume('a'))
  await opening
  app.draft = 'Keep this draft'
  socket.receive({
    method: 'error',
    params: { threadId: 'a', turnId: 'unstarted', willRetry: false, error: { message: 'Failed to start' } },
  })
  expect(app.error).toBe('App Server reported an execution error before the turn began.')
  expect(app.active?.turns.size).toBe(0)
  expect(app.canSend).toBe(true)
})

test('fences malformed, unsupported, mismatched and duplicate approval frames', async () => {
  const { app, initialize } = setup()
  const socket = await initialize()
  const params = { threadId: 'a', turnId: 'turn', itemId: 'item', command: 'fixture' }
  socket.receive({ id: 'unknown', method: 'item/permissions/requestApproval', params })
  expect(socket.sent.at(-1)).toMatchObject({ id: 'unknown', error: { code: -32601 } })
  socket.receive({
    id: 'bad', method: 'item/commandExecution/requestApproval', params: { ...params, availableDecisions: 'accept' },
  })
  expect(socket.sent.at(-1)).toMatchObject({ id: 'bad', error: { code: -32602 } })
  socket.receive({ method: 'item/completed', params: { threadId: 'a' } })
  expect(app.error).toContain('invalid notification')
  socket.receive({ method: 'future/notification' })
  expect(app.conversation('a').turns.size).toBe(0)
  const request = { id: 7, method: 'item/commandExecution/requestApproval', params }
  socket.receive(request)
  const approval = app.approvals.get(7)!
  socket.receive(request)
  expect(app.approvals.get(7)).toBe(approval)
  socket.receive({ method: 'serverRequest/resolved', params: { requestId: 7, threadId: 'b' } })
  expect(app.approvals.get(7)).toBe(approval)
  app.decide(approval, 'decline')
  socket.receive(request)
  app.decide(approval, 'decline')
  expect(socket.sent.filter(frame => frame.id === 7 && frame.result)).toEqual([{ id: 7, result: { decision: 'decline' } }])
  expect(app.approvals.size).toBe(0)
})

test('requires authoritative state and explicit review after an uncertain prompt', async () => {
  const { app, initialize } = setup()
  const socket = await initialize()
  const opening = app.select('a')
  socket.reply('thread/resume', resume('a'))
  await opening
  app.draft = 'Prompt'
  const submit = app.submit()
  await app.submit()
  const turn = { id: 'accepted', status: 'inProgress', items: [], error: null, itemsView: 'full' }
  socket.receive({ method: 'turn/started', params: { threadId: 'a', turn } })
  socket.reply('turn/start', { turn: {} })
  await submit
  expect(app.draft).toBe('')
  expect(app.stashedMessage?.body).toBe('Prompt')
  expect(app.canSend).toBe(false)
  app.confirmHistoryReview()
  expect(app.uncertainSubmission).toBe(true)
  const refresh = app.select('a')
  socket.receive({ method: 'turn/started', params: { threadId: 'a', turn } })
  socket.reply('thread/resume', {
    ...resume('a'), initialTurnsPage: { data: [{ ...turn, status: 'completed' }], nextCursor: null },
  })
  await refresh
  expect(app.canSend).toBe(false)
  expect(app.canConfirmHistoryReview).toBe(true)
  app.confirmHistoryReview()
  expect(app.canSend).toBe(false)
  expect(app.recoverMessage(app.stashedMessage!.operation, 'restore')).toBe(true)
  expect(app.draft).toBe('Prompt')
  expect(app.canSend).toBe(true)
  expect(socket.sent.filter(frame => frame.method === 'turn/start')).toHaveLength(1)
})

test('keeps a timed-out send separate from the draft and ignores its late acknowledgment', async () => {
  const { app, initialize } = setup()
  const socket = await initialize()
  const opening = app.select('a')
  socket.reply('thread/resume', resume('a'))
  await opening
  vi.useFakeTimers()
  try {
    app.draft = 'Submitted text'
    const sending = app.submit()
    expect(app.draft).toBe('')
    app.draft = 'Next draft'
    await vi.advanceTimersByTimeAsync(30_001)
    await sending
    const stashed = app.stashedMessage
    expect(stashed).toMatchObject({ body: 'Submitted text', failed: false })
    socket.reply('turn/start', { turn: { id: 'late', status: 'inProgress', items: [] } })
    expect(app.stashedMessage).toEqual(stashed)
    expect(app.draft).toBe('Next draft')
    expect(app.canSend).toBe(false)
    expect(socket.sent.filter(frame => frame.method === 'turn/start')).toHaveLength(1)
  } finally {
    vi.useRealTimers()
  }
})

test.each(['true', 'steer'])('keeps the legacy %s marker and its draft readable', async marker => {
  const preferences = new Preferences()
  preferences.set('draft.a', 'Legacy message')
  preferences.set('unconfirmed.a', marker)
  const { app, initialize } = setup(preferences)
  const socket = await initialize()
  const opening = app.select('a')
  socket.reply('thread/resume', resume('a'))
  await opening
  expect(app.draft).toBe('Legacy message')
  expect(app.stashedMessage).toBeUndefined()
  expect(app.canSend).toBe(false)
  app.confirmHistoryReview()
  expect(app.canSend).toBe(true)
  expect(socket.sent.filter(frame => frame.method === 'turn/start')).toHaveLength(0)
})

test('acknowledging a send leaves draft edits saved by another tab', async () => {
  const first = setup()
  const socket = await first.initialize()
  const opening = first.app.select('a')
  socket.reply('thread/resume', resume('a'))
  await opening
  const second = setup()
  await second.initialize()
  second.app.draft = 'Other draft'
  first.app.draft = 'Submitted text'
  const sending = first.app.submit()
  second.app.draft = 'Latest draft'
  expect(second.app.stashedMessage?.body).toBe('Submitted text')
  await second.app.submit()
  expect(second.sockets[0].sent.filter(frame => frame.method === 'turn/start')).toHaveLength(0)
  socket.reply('turn/start', { turn: { id: 'confirmed', status: 'inProgress', items: [] } })
  await sending
  expect(second.app.stashedMessage).toBeUndefined()
  expect(second.app.draft).toBe('Latest draft')
  expect(setup().app.draft).toBe('Latest draft')
})

test('rejects an invalid initialize result and can reconnect cleanly', async () => {
  const { app, initialize, sockets } = setup()
  const connecting = app.connect()
  const socket = sockets.at(-1)!
  await vi.waitFor(() => expect(socket.sent.at(-1)?.method).toBe('initialize'))
  socket.reply('initialize', {})
  await connecting
  expect(socket.sent.map(frame => frame.method)).toEqual(['initialize'])
  expect(app.connection).toBe('disconnected')
  expect(app.error).toContain('initialization failed')
  await initialize()
  expect(app.connection).toBe('connected')
})

test('does not let the turn acknowledgment overwrite earlier completion notifications', async () => {
  const { app, initialize } = setup()
  const socket = await initialize()
  const open = app.select('a')
  socket.reply('thread/resume', resume('a'))
  await open
  app.draft = 'Prompt'
  const submitting = app.submit()
  const turn = { id: 'turn', status: 'inProgress', error: null, items: [] }
  socket.receive({ method: 'turn/started', params: { threadId: 'a', turn } })
  socket.receive({ method: 'turn/completed', params: { threadId: 'a', turn: { ...turn, status: 'completed' } } })
  app.draft = 'Draft typed while the prompt was in flight'
  socket.reply('turn/start', { turn })
  await submitting
  expect(app.active?.turns.get('turn')?.status).toBe('completed')
  expect(app.active?.running).toBeUndefined()
  expect(app.draft).toBe('Draft typed while the prompt was in flight')
})

test('loads pages in server order, rejects repeated cursors and retries independently of conversation', async () => {
  const { app, initialize } = setup()
  const socket = await initialize({ deferCatalog: true })
  const hidden = { ...fastModel, id: 'hidden', hidden: true }
  socket.reply('model/list', { data: [otherModel, hidden], nextCursor: 'second' })
  await vi.waitFor(() => expect(socket.sent.at(-1)?.params).toMatchObject({ cursor: 'second' }))
  socket.reply('model/list', { data: [fastModel, otherModel], nextCursor: 'second' })
  await vi.waitFor(() => expect(app.newThreadCatalog()?.status).toBe('error'))
  const opening = app.select('a')
  socket.reply('thread/resume', resume('a'))
  await opening
  app.draft = 'Use effective defaults'
  expect(app.canSend).toBe(true)
  const retry = app.retryModels()
  socket.reply('model/list', { data: [otherModel, hidden], nextCursor: 'second' })
  await vi.waitFor(() => expect(socket.sent.at(-1)?.params).toMatchObject({ cursor: 'second' }))
  socket.reply('model/list', { data: [otherModel, fastModel], nextCursor: null })
  await retry
  expect(app.catalog?.models.map(model => model.id)).toEqual([otherModel.id, fastModel.id])
})

test('persists settings by endpoint and thread with in-memory storage fallback', async () => {
  const preferences = new Preferences()
  const { app, initialize } = setup(preferences)
  const a = await initialize({ deferCatalog: true })
  const b = await initialize({ endpoint: 'wss://remote.example.test/codex/ws' })
  a.reply('model/list', { data: [], nextCursor: null })
  await vi.waitFor(() => expect(app.newThreadCatalog()?.models.map(model => model.id)).toEqual([fastModel.id, otherModel.id]))
  const opening = app.select('a')
  b.reply('thread/resume', resume('a'))
  await opening
  app.updateComposer({ modelId: otherModel.id, effort: 'high' })
  app.draft = 'Independent draft'
  const switching = app.select('b')
  b.reply('thread/resume', resume('b'))
  await switching
  expect(app.composerSettings.settings).toEqual({})
  await app.select('a')
  expect(app.composerSettings.settings).toEqual({ model: otherModel.model, effort: 'high' })
  const restored = setup(preferences)
  await restored.initialize()
  expect(restored.app.draft).toBe('Independent draft')
  await vi.waitFor(() => expect(restored.app.composerSettings.settings)
    .toEqual({ model: otherModel.model, effort: 'high' }))
  const local = await restored.initialize({ endpoint: 'wss://another.example.test/codex/ws' })
  const select = restored.app.select('a')
  local.reply('thread/resume', resume('a'))
  await select
  expect(restored.app.composerSettings.settings).toEqual({})
  expect(restored.app.draft).toBe('')
})

test('uses the resumed provider and retains newer native settings during resume', async () => {
  const { app, initialize } = setup()
  const socket = await initialize()
  const selecting = app.select('a')
  socket.receive({
    method: 'thread/settings/updated', params: {
      threadId: 'a', threadSettings: { model: otherModel.model, modelProvider: 'retained', effort: 'high' },
    },
  })
  socket.reply('thread/resume', { ...resume('a'), model: fastModel.model, modelProvider: 'older' })
  await selecting
  expect(app.active?.execution).toMatchObject({ model: otherModel.model, modelProvider: 'retained' })
  expect(socket.sent.findLast(frame => frame.method === 'model/list')?.params).toMatchObject({ modelProvider: 'retained' })
  socket.reply('model/list', { data: [otherModel], nextCursor: null })
  await vi.waitFor(() => expect(app.catalog?.models).toEqual([otherModel]))
  app.updateComposer({ mode: 'plan' })
  app.draft = 'Use the retained provider'
  const submitting = app.submit()
  expect(socket.sent.at(-1)?.params).toMatchObject({
    collaborationMode: { mode: 'plan', settings: { model: otherModel.model, reasoning_effort: 'high' } },
  })
  socket.reply('turn/start', { turn: { id: 'one', status: 'inProgress', items: [] } })
  await submitting
})

test('isolates new thread defaults by normalized connection and ignores invalid stored options', async () => {
  const preferences = new Preferences()
  preferences.set('new-thread-policies', JSON.stringify({ approval: 'unknown', sandbox: 'bogus' }))
  const { app, sockets } = setup(preferences)
  expect(app.newThreadPolicies).toEqual({})
  const one = 'wss://one.example.test'
  const two = 'wss://two.example.test/'
  const prepared = app.prepareEndpoint(one, undefined, undefined, undefined, undefined, { approval: 'on-request' })
  expect(prepared.target).toBe(one + '/')
  expect(app.customEndpoint).toBe('')
  expect(app.newThreadPolicies).toEqual({})
  prepared.save()
  expect(app.newThreadPolicies).toEqual({ approval: 'on-request' })
  expect(sockets).toHaveLength(0)
  const first = app.connect('settings')
  sockets[0]!.disconnect()
  await first
  app.prepareEndpoint(two, undefined, undefined, undefined, undefined, { sandbox: 'read-only' }).save()
  const second = app.connect('settings')
  sockets[1]!.disconnect()
  await second
  expect(setup().app.newThreadPolicies).toEqual({ sandbox: 'read-only' })
  expect(app.newThreadPoliciesFor(one + '/')).toEqual({ approval: 'on-request' })
  expect(app.newThreadPoliciesFor('wss://three.example.test')).toEqual({})
})

test.each([
  [{}, {}, {}],
  [{ approval: 'on-request', sandbox: 'read-only' }, {}, { approvalPolicy: 'on-request', sandbox: 'read-only' }],
  [{ approval: 'on-request', sandbox: 'read-only' }, { approval: 'untrusted' }, { approvalPolicy: 'untrusted', sandbox: 'read-only' }],
  [{ approval: 'on-request', sandbox: 'workspace-write' }, { approval: 'server-default', sandbox: 'danger-full-access' },
    { sandbox: 'danger-full-access' }],
  [{ approval: 'never', sandbox: 'read-only' }, { sandbox: 'server-default' }, { approvalPolicy: 'never' }],
  [{}, { sandbox: 'workspace-write' }, { sandbox: 'workspace-write' }],
] as const)('resolves thread/start policy fields from defaults %j and choices %j', async (defaults, policies, expected) => {
  const preferences = new Preferences()
  preferences.set('new-thread-policies', JSON.stringify(defaults))
  const { app, initialize } = setup(preferences)
  const socket = await initialize()
  const creating = app.create('/workspace', undefined, { policies })
  socket.reply('fs/getMetadata', { isDirectory: true, isFile: false, isSymlink: false, createdAtMs: 0, modifiedAtMs: 0 })
  await vi.waitFor(() => expect(socket.sent.at(-1)?.method).toBe('thread/start'))
  expect(socket.sent.at(-1)?.params).toEqual({ cwd: '/workspace', historyMode: 'paginated', ...expected })
  socket.reply('thread/start', { ...resume('new'), thread: { ...thread('new'), cwd: '/workspace' } })
  await creating
})

const granular = {
  granular: { sandbox_approval: true, rules: false, skill_approval: true, request_permissions: false, mcp_elicitations: true },
}
const detailedSandbox = {
  type: 'workspaceWrite', writableRoots: ['/additional'], networkAccess: true, excludeTmpdirEnvVar: true, excludeSlashTmp: true,
}

test.each([
  [undefined, undefined, {}],
  ['untrusted', undefined, { approvalPolicy: 'untrusted' }],
  ['on-request', 'read-only', { approvalPolicy: 'on-request', sandboxPolicy: { type: 'readOnly', networkAccess: false } }],
  [undefined, 'workspace-write', { sandboxPolicy: { type: 'workspaceWrite', writableRoots: [], networkAccess: false,
    excludeTmpdirEnvVar: false, excludeSlashTmp: false } }],
  ['never', 'danger-full-access', { approvalPolicy: 'never', sandboxPolicy: { type: 'dangerFullAccess' } }],
] as const)('submits only changed turn policies (%s, %s) while keeping effective details until notified', async (approval, sandbox, expected) => {
  const { app, initialize } = setup()
  const socket = await initialize()
  const opening = app.select('a')
  socket.reply('thread/resume', { ...resume('a'), approvalPolicy: granular, sandbox: detailedSandbox })
  await opening
  expect(socket.sent.find(frame => frame.method === 'thread/resume')?.params).not.toHaveProperty('approvalPolicy')
  expect(socket.sent.find(frame => frame.method === 'thread/resume')?.params).not.toHaveProperty('sandboxPolicy')
  expect(app.active?.runConfiguration).toMatchObject({ approvalPolicy: granular, sandbox: detailedSandbox })
  app.setThreadPolicy('approval', approval)
  app.setThreadPolicy('sandbox', sandbox)
  app.draft = 'Prompt'
  const sending = app.submit()
  expect(socket.sent.at(-1)).toMatchObject({ method: 'turn/start' })
  expect(socket.sent.at(-1)?.params).toEqual({ threadId: 'a',
    input: [{ type: 'text', text: 'Prompt', text_elements: [] }], ...expected })
  socket.reply('turn/start', { turn: { id: 'one', status: 'completed', items: [] } })
  await sending
  expect(app.pendingPolicies).toEqual({})
  expect(app.active?.runConfiguration).toMatchObject({ approvalPolicy: granular, sandbox: detailedSandbox })
  const accepted = { approvalPolicy: approval ?? granular, sandboxPolicy: 'sandboxPolicy' in expected
    ? expected.sandboxPolicy : detailedSandbox }
  socket.receive({ method: 'thread/settings/updated', params: { threadId: 'a', threadSettings: accepted } })
  expect(app.active?.runConfiguration).toMatchObject({ approvalPolicy: accepted.approvalPolicy, sandbox: accepted.sandboxPolicy })
})

test.each(['model/list', 'collaborationMode/list'])('blocks direct submission while %s is delayed or failed', async method => {
  const preferences = new Preferences()
  preferences.set('composer.a', JSON.stringify({ mode: 'plan', modelProvider: 'fixture-provider' }))
  const { app, initialize } = setup(preferences)
  const resumed = { ...resume('a'), model: fastModel.model }
  const first = await initialize()
  const selecting = app.select('a')
  first.reply('thread/resume', resumed)
  await selecting
  app.draft = 'Plan this'

  const socket = await initialize({
    resumed, deferCatalog: method === 'model/list', deferModes: method === 'collaborationMode/list',
  })
  const count = () => socket.sent.filter(frame => frame.method === 'turn/start').length
  expect(app.composerSettings.selectedMode).toBe('plan')
  expect(app.canSend).toBe(false)
  await app.submit()
  expect(count()).toBe(0)
  socket.receive({ id: socket.sent.findLast(frame => frame.method === method)?.id,
    error: { code: -32603, message: 'Fixture failed' } })
  await vi.waitFor(() => expect(app.composerSettings.planIssue).toMatch(/unavailable|could not be loaded/))
  expect(app.canSend).toBe(false)
  await app.submit()
  expect(count()).toBe(0)
  expect(app.draft).toBe('Plan this')

  const recovered = method === 'model/list' ? socket : await initialize({ resumed })
  if (recovered === socket) {
    const retry = app.retryModels()
    socket.reply('model/list', { data: [fastModel], nextCursor: null })
    await retry
  }
  await vi.waitFor(() => expect(app.canSend).toBe(true))
  expect(recovered.sent.filter(frame => frame.method === 'turn/start')).toHaveLength(0)
  const submitting = app.submit()
  const starts = recovered.sent.filter(frame => frame.method === 'turn/start')
  expect(starts).toHaveLength(1)
  expect(starts[0]?.params).toMatchObject({ collaborationMode: { mode: 'plan' } })
  recovered.reply('turn/start', { turn: { id: 'plan-turn', status: 'inProgress', items: [] } })
  await submitting
})

test.each(['default', undefined])('reserves Plan when the live turn mode is %s', async mode => {
  const { app, initialize } = setup()
  const socket = await initialize()
  const selecting = app.select('a')
  socket.reply('thread/resume', { ...resume('a'), model: fastModel.model,
    collaborationMode: mode ? { mode } : null })
  await selecting
  const turn = { id: 'running', status: 'inProgress', items: [] }
  socket.receive({ method: 'turn/started', params: { threadId: 'a', turn } })
  app.draft = 'Use Plan next'
  app.updateComposer({ mode: 'plan' })
  expect(app.planReservedForNextTurn).toBe(true)
  expect(app.canSteer).toBe(false)
  await app.steer()
  expect(socket.sent.some(frame => frame.method === 'turn/steer')).toBe(false)
  socket.receive({ method: 'turn/completed', params: { threadId: 'a', turn: { ...turn, status: 'completed' } } })
  expect(app.planReservedForNextTurn).toBe(false)
  expect(app.canSend).toBe(true)
  expect(app.draft).toBe('Use Plan next')
  expect(socket.sent.some(frame => frame.method === 'turn/start')).toBe(false)
})

test('guards steering and preserves newer drafts and late-turn rejections', async () => {
  const { app, initialize } = setup()
  const socket = await initialize()
  const selecting = app.select('a')
  socket.reply('thread/resume', { ...resume('a'), collaborationMode: { mode: 'plan' } })
  await selecting
  const turn = { id: 'live', status: 'inProgress', items: [] }
  socket.receive({ method: 'turn/started', params: { threadId: 'a', turn } })
  app.draft = 'Refocus'
  app.updateComposer({ modelId: otherModel.id, effort: 'high', mode: 'plan' })
  const steering = app.steer()
  const sent = socket.sent.at(-1)!
  expect(sent.params).toEqual({
    threadId: 'a', expectedTurnId: 'live', input: [{ type: 'text', text: 'Refocus', text_elements: [] }],
  })
  await app.steer()
  expect(socket.sent.filter(frame => frame.method === 'turn/steer')).toHaveLength(1)
  app.draft = 'New text'
  app.draft = 'Refocus'
  socket.reply('turn/steer', { turnId: 'live' })
  await steering
  expect(app.draft).toBe('Refocus')

  const late = app.steer()
  const request = socket.sent.at(-1)!
  socket.receive({ method: 'turn/completed', params: { threadId: 'a', turn: { ...turn, status: 'completed' } } })
  expect(app.canSend).toBe(false)
  socket.receive({ id: request.id, error: { code: -32600, message: 'Turn finished' } })
  await late
  expect(app.draft).toBe('')
  expect(app.stashedMessage).toMatchObject({ body: 'Refocus', failed: true })
  expect(app.recoverMessage(app.stashedMessage!.operation, 'restore')).toBe(true)
  expect(app.draft).toBe('Refocus')
  expect(app.canSend).toBe(true)
  expect(socket.sent.some(frame => frame.method === 'turn/start')).toBe(false)
})

test('keeps ambiguous steering unconfirmed while allowing the known running turn to be stopped', async () => {
  const { app, initialize } = setup()
  const socket = await initialize()
  const selecting = app.select('a')
  socket.reply('thread/resume', resume('a'))
  await selecting
  socket.receive({
    method: 'turn/started', params: { threadId: 'a', turn: { id: 'active', status: 'inProgress', items: [] } },
  })
  app.draft = 'Keep me after an invalid reply'
  const steering = app.steer()
  socket.reply('turn/steer', { turnId: 'unexpected' })
  await steering
  expect(app.draft).toBe('')
  expect(app.stashedMessage?.body).toBe('Keep me after an invalid reply')
  expect(app.uncertainSubmission).toBe(true)
  expect(app.canSteer).toBe(false)
  expect(app.canStop).toBe(true)
  socket.disconnect()
  await initialize()
  expect(app.uncertainSubmission).toBe(true)
  expect(app.canSend).toBe(false)
  expect(app.canConfirmHistoryReview).toBe(true)
})

const questionRequest: UserInputRequest = {
  id: 4, method: 'item/tool/requestUserInput',
  params: {
    threadId: 'a', turnId: 'turn', itemId: 'questions', isBlocking: true, autoResolutionMs: null,
    questions: [
      { id: '__proto__', header: 'Choice', question: 'Which?', isOther: false, isSecret: false,
        options: [{ label: 'Yes', description: 'Continue' }] },
      { id: 'other', header: 'Other', question: 'Which custom option?', isOther: true, isSecret: false,
        options: [{ label: 'One', description: '' }] },
      { id: 'text', header: 'Text', question: 'Please explain', isOther: false, isSecret: true, options: null },
    ],
  },
}
const answers = new Map([
  ['__proto__', { option: 0 }],
  ['other', { option: 1, text: 'A different choice' }],
  ['text', { text: 'Free text' }],
])

test('verifies structured input and correlates responses using native request and question ids', async () => {
  const { app, initialize } = setup()
  const socket = await initialize()
  socket.receive({ ...questionRequest, params: { ...questionRequest.params, questions: [
    questionRequest.params.questions[0], questionRequest.params.questions[0],
  ] } })
  expect(socket.sent.at(-1)).toMatchObject({ id: questionRequest.id, error: { code: -32602 } })
  socket.receive(questionRequest)
  socket.receive(questionRequest)
  const request = app.requests.get(questionRequest.id) as UserInputRequest
  app.answer(request, new Map([['__proto__', { option: 0 }]]))
  expect(app.requests.size).toBe(1)
  app.answer(request, answers)
  app.answer(request, answers)
  expect(socket.sent.filter(frame => frame.id === request.id && frame.result)).toHaveLength(1)
  const result = socket.sent.at(-1)?.result as { answers: Record<string, { answers: string[] }> }
  expect(Object.hasOwn(result.answers, '__proto__')).toBe(true)
  expect(Object.entries(result.answers)).toEqual([
    ['__proto__', { answers: ['Yes'] }],
    ['other', { answers: ['None of the above', 'user_note: A different choice'] }],
    ['text', { answers: ['user_note: Free text'] }],
  ])
})

test('handles remote resolution, pending replay and retired request objects', async () => {
  const { app, initialize, sockets } = setup()
  const socket = await initialize()
  const resolve = (threadId: string, requestId = questionRequest.id) => ({
    method: 'serverRequest/resolved', params: { threadId, requestId },
  })
  socket.receive(questionRequest)
  socket.receive(resolve('b'))
  expect(app.requests.size).toBe(1)
  socket.receive(resolve('a'))
  socket.receive(questionRequest)
  expect(app.requests.size).toBe(0)
  const pending = { ...questionRequest, id: 7 }
  socket.receive(pending)
  const old = app.requests.get(7) as UserInputRequest
  socket.disconnect()
  expect(app.requests.size).toBe(0)
  const connecting = initialize({ loaded: ['a'] })
  const replacement = sockets.at(-1)!
  await vi.waitFor(() => expect(replacement.sent.some(frame => frame.method === 'thread/read')).toBe(true))
  replacement.reply('thread/read', { thread: {
    ...thread('a'), status: { type: 'active', activeFlags: ['waitingOnUserInput'] },
  } })
  await vi.waitFor(() => expect(replacement.sent.at(-1)?.method).toBe('thread/resume'))
  replacement.receive(pending)
  replacement.reply('thread/resume', resume('a'))
  await connecting
  expect(app.requests.size).toBe(1)
  app.answer(old, answers)
  expect(app.requests.size).toBe(1)
  replacement.receive(resolve('a', 7))
  expect(app.requests.size).toBe(0)
})

test('waits for saved capabilities and falls back to native settings when discovery fails', async () => {
  const saved = new Preferences()
  saved.set('composer.a', JSON.stringify({ modelId: fastModel.id, serviceTier: 'priority' }))
  const { app, initialize } = setup(saved)
  const socket = await initialize({ deferCatalog: true })
  const opening = app.select('a')
  socket.reply('thread/resume', resume('a'))
  await opening
  app.draft = 'Wait for my settings'
  expect(app.checkingComposerSettings).toBe(true)
  expect(app.canSend).toBe(false)
  const request = socket.sent.find(frame => frame.method === 'model/list')
  socket.receive({ id: request?.id, error: { code: -32603, message: 'Unavailable' } })
  await vi.waitFor(() => expect(app.canSend).toBe(true))
  const sending = app.submit()
  expect(socket.sent.at(-1)?.params).toEqual({
    threadId: 'a', input: [{ type: 'text', text: 'Wait for my settings', text_elements: [] }],
  })
  socket.reply('turn/start', { turn: { id: 'live', items: [], status: 'inProgress' } })
  await sending
})

test('connects the selected composer without waiting for an unrelated pending-question resume', async () => {
  const preferences = new Preferences()
  preferences.set('selected', 'a')
  const { app, initialize } = setup(preferences)
  const socket = await initialize({ listed: [
    thread('a'), { ...thread('b'), status: { type: 'active', activeFlags: ['waitingOnUserInput'] } },
  ] })
  try {
    expect(socket.sent).toContainEqual(expect.objectContaining({
      method: 'thread/resume', params: expect.objectContaining({ threadId: 'b' }),
    }))
    expect(app.conversation('b').loading).toBe(true)
    app.draft = 'Ready to send'
    expect(app.canSend).toBe(true)
  } finally {
    socket.disconnect()
  }
})

test('sends one rename, preserves the notification name and reconciles an uncertain outcome', async () => {
  const { app, initialize } = setup()
  const socket = await initialize()
  const pending = app.manageThread('a', 'rename', '  Requested  ')
  expect(socket.sent.at(-1)).toMatchObject({ method: 'thread/name/set', params: { threadId: 'a', name: '  Requested  ' } })
  await app.manageThread('a', 'archive')
  socket.receive({ method: 'thread/name/updated', params: { threadId: 'a', threadName: 'Exact server name' } })
  socket.reply('thread/name/set', {})
  await pending
  expect(app.threads.get('a')?.name).toBe('Exact server name')
  expect(socket.sent.filter(frame => frame.method === 'thread/name/set')).toHaveLength(1)

  const uncertain = app.manageThread('a', 'rename', 'Maybe saved')
  socket.reply('thread/name/set', { malformed: true })
  await vi.waitFor(() => expect(socket.sent.at(-1)?.method).toBe('thread/read'))
  expect(app.pendingThreadActions.has('a')).toBe(true)
  socket.reply('thread/read', { thread: { ...thread('a'), name: 'Maybe saved' }, readState: null })
  await uncertain
  expect(app.threads.get('a')?.name).toBe('Maybe saved')
  expect(app.threadActionError).toContain('Check the refreshed state')
  expect(socket.sent.filter(frame => frame.method === 'thread/name/set')).toHaveLength(2)

  const unconfirmed = app.manageThread('a', 'rename', 'Check later')
  socket.reply('thread/name/set', { malformed: true })
  await vi.waitFor(() => expect(socket.sent.at(-1)?.method).toBe('thread/read'))
  socket.reply('thread/read', { malformed: true })
  await unconfirmed
  expect(app.blockedThreadActions.get('a')).toBe('rename')
  await app.manageThread('a', 'rename', 'Duplicate')
  expect(socket.sent.filter(frame => frame.method === 'thread/name/set')).toHaveLength(3)
})

test('discards retired search responses and leaves other list memberships intact', async () => {
  const { app, initialize } = setup()
  const socket = await initialize()
  app.setSearch('old', 'messages')
  const old = app.listThreads('search')
  const retired = socket.sent.at(-1)!
  expect(retired).toMatchObject({ method: 'thread/search',
    params: { searchTerm: 'old', sortKey: 'updated_at', sortDirection: 'desc' },
  })
  app.setSearch('new', 'titles')
  const current = app.listThreads('search')
  expect(socket.sent.at(-1)).toMatchObject({ method: 'thread/list', params: { searchTerm: 'new', cursor: null } })
  socket.reply('thread/list', { data: [thread('new')], nextCursor: 'search-more' })
  await current
  socket.receive({ id: retired.id, result: { data: [{ thread: thread('stale'), snippet: 'old' }], nextCursor: null } })
  await old
  expect(app.threadLists.ids('search', false)).toEqual(['new'])
  expect(app.threadLists.ids('ordinary', false)).toEqual(['a', 'b'])
  expect(app.threadLists.pages.search.cursor).toBe('search-more')
  expect(app.threads.has('stale')).toBe(false)
})

test('uses the native receipt revision and preserves a newer other-client update', async () => {
  const { app, initialize } = setup()
  const socket = await initialize()
  socket.receive({ method: 'thread/readState/changed', params: { threadId: 'a', readState: {
    firstUnread: { type: 'threadStart' }, revision: 'seen',
  } } })
  const marking = app.manageThread('a', 'read')
  expect(socket.sent.at(-1)).toMatchObject({ method: 'thread/readState/update',
    params: { threadId: 'a', operation: { type: 'read' }, expectedRevision: 'seen' },
  })
  socket.receive({ method: 'thread/readState/changed', params: {
    threadId: 'a', readState: { firstUnread: { type: 'turn', turnId: 'new' }, revision: 'fresh' },
  } })
  socket.reply('thread/readState/update', { readState: { firstUnread: null, revision: 'older' } })
  await marking
  expect(app.threadLists.readState('a')?.revision).toBe('fresh')
})

const unreadReceipt = { firstUnread: { type: 'threadStart' as const }, revision: 'unread-revision' }
const readUpdates = (socket: MockTransport) => socket.sent.filter(frame => frame.method === 'thread/readState/update')

test('reads an unknown receipt after opening history and uses its revision once, even on conflict', async () => {
  const { app, initialize } = setup()
  const socket = await initialize({ listed: [] })
  const opening = app.select('a', true)
  expect(socket.sent.some(frame => frame.method === 'thread/read')).toBe(false)
  socket.reply('thread/resume', resume('a'))
  await opening
  socket.reply('thread/read', { thread: thread('a'), readState: unreadReceipt })
  await vi.waitFor(() => expect(readUpdates(socket)).toHaveLength(1))
  const [update] = readUpdates(socket)
  expect(update.params).toEqual({
    threadId: 'a', operation: { type: 'read' }, expectedRevision: 'unread-revision',
  })
  socket.receive({ id: update.id, error: { code: -32603, message: 'Revision conflict' } })
  await vi.waitFor(() => expect(socket.sent.at(-1)?.method).toBe('thread/read'))
  socket.reply('thread/read', { thread: thread('a'), readState: { ...unreadReceipt, revision: 'new-revision' } })
  await vi.waitFor(() => expect(app.threadLists.readState('a')?.revision).toBe('new-revision'))
  await app.select('a') // Retrying or re-rendering the same selection is not another explicit open.
  expect(readUpdates(socket)).toHaveLength(1)
})

test('retires an explicit open when switching while loading history or reading its receipt', async () => {
  const { app, initialize } = setup()
  const socket = await initialize({ listed: [] })
  const opening = app.select('a', true)
  const firstResume = socket.sent.findLast(frame => frame.method === 'thread/resume')!
  await app.select(null)
  socket.receive({ id: firstResume.id, result: resume('a') })
  await opening
  expect(socket.sent.some(frame => frame.method === 'thread/read')).toBe(false)

  await app.select('a', true)
  await app.select(null)
  socket.reply('thread/read', { thread: thread('a'), readState: unreadReceipt })
  await vi.waitFor(() => expect(app.threadLists.readState('a')).toEqual(unreadReceipt))
  expect(readUpdates(socket)).toHaveLength(0)
})

test('does not use an unread receipt when history failed to load', async () => {
  const { app, initialize } = setup()
  const socket = await initialize()
  app.threadLists.setReadState('a', unreadReceipt)
  const opening = app.select('a', true)
  const request = socket.sent.findLast(frame => frame.method === 'thread/resume')!
  socket.receive({ id: request.id, error: { code: -32603, message: 'Resume failed' } })
  await vi.waitFor(() => expect(socket.sent.at(-1)?.method).toBe('thread/list'))
  socket.reply('thread/list', { data: [], nextCursor: null })
  await vi.waitFor(() => expect(socket.sent.at(-1)?.method).toBe('thread/turns/list'))
  socket.receive({ id: socket.sent.at(-1)?.id, error: { code: -32603, message: 'History failed' } })
  await opening
  expect(app.active?.historyLoaded).toBe(false)
  expect(readUpdates(socket)).toHaveLength(0)
})

test.each([null, { firstUnread: null, revision: 'already-read' }])(
  'skips read updates for an unavailable or already-read receipt (%j)', async receipt => {
    const { app, initialize } = setup()
    const socket = await initialize()
    if (receipt) app.threadLists.setReadState('a', receipt)
    const opening = app.select('a', true)
    socket.reply('thread/resume', resume('a'))
    await opening
    await app.select('a', true)
    expect(readUpdates(socket)).toHaveLength(0)
  },
)

test('retiring an endpoint drops pending management and search state', async () => {
  const { app, initialize } = setup()
  const socket = await initialize()
  app.setSearch('private query', 'messages')
  const pending = app.manageThread('a', 'rename', 'Private name')
  const request = socket.sent.at(-1)!
  const replacement = await initialize({ endpoint: 'ws://remote.example/' })
  socket.receive({ id: request.id, result: {} })
  await pending
  expect(app.threads.get('a')?.name).toBe('a')
  expect(app.pendingThreadActions.size).toBe(0)
  expect(app.search.term).toBe('')
  expect(replacement.sent.some(frame => frame.method === 'thread/search')).toBe(false)
})

test('checks descendant activity and reconciles archive and restore around a concurrent ordinary list read', async () => {
  const { app, initialize } = setup()
  const socket = await initialize()
  const preflight = async (active: boolean) => {
    for (const frame of socket.sent.filter(frame =>
      frame.method === 'thread/list' && (frame.params as { ancestorThreadId?: string }).ancestorThreadId === 'a').slice(-2)) {
      socket.receive({ id: frame.id, result: { nextCursor: null, data: active
        ? [{ ...thread('child'), status: { type: 'active', activeFlags: [] } }] : [] } })
    }
    await vi.waitFor(() => expect(socket.sent.at(-1)?.method).toBe('thread/read'))
    socket.reply('thread/read', { thread: thread('a'), readState: null })
  }

  const blocked = app.manageThread('a', 'archive')
  await preflight(true)
  await blocked
  expect(socket.sent.some(frame => frame.method === 'thread/archive')).toBe(false)
  expect(app.threadActionError).toContain('Wait for active turns')

  const archiving = app.manageThread('a', 'archive')
  await preflight(false)
  await vi.waitFor(() => expect(socket.sent.at(-1)?.method).toBe('thread/archive'))
  const refreshing = app.refreshThreadList('ordinary')
  socket.reply('thread/list', { data: [thread('a'), thread('b')], nextCursor: null })
  await refreshing
  socket.reply('thread/archive', {})
  await archiving
  expect(app.threadLists.ids('ordinary', false)).toEqual(['b'])

  app.setArchivedView(true)
  socket.reply('thread/list', { data: [thread('a')], nextCursor: null })
  await vi.waitFor(() => expect(app.threadLists.ids('archived', true)).toEqual(['a']))
  const restoring = app.manageThread('a', 'restore')
  expect(socket.sent.at(-1)).toMatchObject({ method: 'thread/unarchive', params: { threadId: 'a' } })
  socket.reply('thread/unarchive', { thread: thread('a') })
  await restoring
  expect(app.threadLists.ids('archived', true)).toEqual([])
  expect(app.threadLists.ids('ordinary', false)).toEqual(['a', 'b'])
})

test('lists ordinary, pinned, and archived threads across model providers', async () => {
  const { app, initialize } = setup()
  const socket = await initialize()
  expect(socket.sent.find(frame => frame.method === 'thread/list')?.params)
    .toMatchObject({ archived: false, modelProviders: [] })
  const pins = app.listThreads('pinned')
  expect(socket.sent.at(-1)?.params).toMatchObject({ sortKey: 'section_position', modelProviders: [] })
  socket.reply('thread/list', { data: [], nextCursor: null })
  await pins
  const archive = app.listThreads('archived')
  expect(socket.sent.at(-1)?.params).toMatchObject({ archived: true, modelProviders: [] })
  socket.reply('thread/list', { data: [], nextCursor: null })
  await archive
})

test('blocks new input on a known descendant until its parent archive settles', async () => {
  const { app, initialize } = setup()
  const child = { ...thread('child'), parentThreadId: 'a' }
  const socket = await initialize({ listed: [thread('a'), child] })
  const opening = app.select('child')
  socket.reply('thread/resume', { ...resume('child'), thread: child })
  await opening
  app.draft = 'Keep this draft'
  expect(app.canSend).toBe(true)

  const archiving = app.manageThread('a', 'archive')
  expect(app.canSend).toBe(false)
  await app.submit()
  expect(socket.sent.some(frame => frame.method === 'turn/start')).toBe(false)
  for (const frame of socket.sent.filter(frame =>
    frame.method === 'thread/list' && (frame.params as { ancestorThreadId?: string }).ancestorThreadId === 'a')) {
    socket.receive({ id: frame.id, result: { data: [], nextCursor: null } })
  }
  await vi.waitFor(() => expect(socket.sent.at(-1)?.method).toBe('thread/read'))
  socket.reply('thread/read', { thread: thread('a'), readState: null })
  await vi.waitFor(() => expect(socket.sent.at(-1)?.method).toBe('thread/archive'))
  expect(app.canSend).toBe(false)
  socket.receive({ method: 'thread/archived', params: { threadId: 'child' } })
  socket.reply('thread/archive', {})
  await archiving
  expect(app.canSend).toBe(false)
  expect(app.draft).toBe('Keep this draft')
})

const nativeProject = (id: string, name = 'Duplicate') => ({
  id, name, roots: [{ path: '/same' }], metadata: {}, recencyAt: null,
})

test('loads at most four directory pages concurrently and retires queued and in-flight pages on a provider change', async () => {
  const { app, initialize } = setup()
  const socket = await initialize({ sqlite: true })
  const requests = (feature: string) => socket.sent.filter(frame => frame.method === 'command/exec')
    .map(frame => {
      const { command, processId } = frame.params as { command: string[]; processId: string }
      return { id: frame.id, processId, data: JSON.parse(command[4]) }
    }).filter(({ data }) => data.feature === feature)
  const send = ({ id, processId }: ReturnType<typeof requests>[number], value: unknown) => {
    socket.receive({ method: 'command/exec/outputDelta', params: {
      processId, stream: 'stdout', capReached: false, deltaBase64: btoa(JSON.stringify(value)),
    } })
    socket.receive({ id, result: { exitCode: 0, stdout: '', stderr: '' } })
  }
  const paths = ['/a', '/b', '/c', '/d', '/e', '/f']
  const directoryRequests = () => requests('directoryThreads')
  const groups = () => app.directoryView!.groups(app.cwdOrder, app.threadOrder)
  const page = (cwd: string, ids: string[], cursor: [number, string] | null = null) => ({
    rows: ids.map(id => [id, id, cwd, 2000, 1000, null, null, 'selected']), cursor,
    projects: true, sections: true, receipts: {}, latestUpdate: ids.length ? 2000 : null,
  })

  send(requests('projects')[0], { rows: [], cursor: null })
  send(requests('pinned')[0], { available: false })
  send(requests('directoryPaths')[0], { rows: paths.map((cwd, index) => [cwd, 2000 - index]), cursor: null })
  await vi.waitFor(() => expect(directoryRequests()).toHaveLength(3))
  expect(directoryRequests().map(({ data }) => data.cwd)).toEqual(['/a', '/b', '/c'])
  void app.listDirectoryThreads('/d')
  void app.listDirectoryThreads('/e')
  const previous = directoryRequests()
  expect(previous.map(({ data }) => data.cwd)).toEqual(['/a', '/b', '/c', '/d'])
  app.setProviderFilter('selected')
  expect(groups().map(group => group.cwd)).toEqual(paths)
  expect(directoryRequests()).toHaveLength(4)
  expect(requests('directoryPaths')).toHaveLength(1)
  send(previous[0], page('/a', ['obsolete']))
  await vi.waitFor(() => expect(requests('directoryPaths')).toHaveLength(2))
  const summary = requests('directoryPaths')[1]
  expect(summary.data.modelProviders).toEqual(['selected'])
  send(summary, { rows: paths.map(cwd => [cwd, cwd === '/d' ? 2000 : null]), cursor: null })
  await vi.waitFor(() => expect(directoryRequests()).toHaveLength(5))
  for (const request of previous.slice(1)) send(request, page(request.data.cwd, ['obsolete']))
  await vi.waitFor(() => expect(directoryRequests()).toHaveLength(7))
  expect(app.threadLists.has('obsolete')).toBe(false)
  const current = directoryRequests().slice(4)
  expect(current.map(({ data }) => data.cwd)).toEqual(['/d', '/a', '/b'])
  expect(current.every(({ data }) => data.cursor === null && data.modelProviders[0] === 'selected')).toBe(true)
  send(current[0], page('/d', ['d6', 'd5', 'd4', 'd3', 'd2'], [2000, 'd2']))
  for (const request of current.slice(1)) send(request, page(request.data.cwd, []))
  await vi.waitFor(() => expect(groups().filter(({ page }) => page.loaded).map(({ cwd }) => cwd))
    .toEqual(['/d', '/a', '/b']))
  expect(groups().map(({ ids }) => ids.length)).toEqual([5, 0, 0, 0, 0, 0])

  const more = app.listDirectoryThreads('/d')
  const next = directoryRequests().at(-1)!
  expect(next.data).toMatchObject({ cwd: '/d', cursor: [2000, 'd2'], modelProviders: ['selected'] })
  send(next, { status: 'unavailable' })
  await more
  expect(groups()[0].page.error).toContain('unavailable')
  const retry = app.listDirectoryThreads('/d')
  const last = directoryRequests().at(-1)!
  expect(last.data).toEqual(next.data)
  send(last, page('/d', ['d1']))
  await retry
  expect(groups()[0].ids).toEqual(['d6', 'd5', 'd4', 'd3', 'd2', 'd1'])
  expect(groups()[0].page.cursor).toBe(null)
  expect(directoryRequests()).toHaveLength(9)
  expect(requests('ordinary')).toHaveLength(0)
  expect(socket.sent.some(frame => frame.method === 'thread/list')).toBe(false)
})

test('paginates projects in native order, preserves duplicate labels and retries a repeated cursor', async () => {
  const { app, initialize } = setup()
  expect(app.projects.sortKey).toBe('recencyAt')
  const socket = await initialize({ deferProjects: true })
  const requests = () => socket.sent.filter(frame => frame.method === 'project/list')
  const sort = { sortKey: 'recencyAt', sortDirection: 'desc' }
  expect(requests()[0]?.params).toMatchObject({ cursor: null, ...sort })
  socket.reply('project/list', { data: [nativeProject('b')], nextCursor: 'opaque' })
  await vi.waitFor(() => expect(requests()[1]?.params).toMatchObject({ cursor: 'opaque', ...sort }))
  socket.reply('project/list', { data: [nativeProject('a')], nextCursor: 'opaque' })
  await vi.waitFor(() => expect(app.projects.status).toBe('error'))
  expect(app.projects.error).toContain('repeated')
  expect(app.threadLists.ids('ordinary', false)).toEqual(['a', 'b'])
  const retry = app.loadProjects()
  expect(requests()[2]?.params).toMatchObject({ cursor: null, ...sort })
  socket.reply('project/list', { data: [nativeProject('b'), nativeProject('a')], nextCursor: null })
  await retry
  expect([...app.projects.records.keys()]).toEqual(['b', 'a'])
  expect(app.projects.moveTarget('a', -1)).toBe('b')
  expect(app.projects.moveTarget('b', 1)).toBe(null)
})

test('restores project sorting per destination and uses the current order for notification refreshes', async () => {
  const preferences = new Preferences()
  const { app, initialize } = setup(preferences)
  app.setSidebarView('projects')
  const sort = (socket: MockTransport) => socket.sent.findLast(frame => frame.method === 'project/list')?.params
  const manual = { cursor: null, sortKey: 'position', sortDirection: 'asc' }
  const recent = { cursor: null, sortKey: 'recencyAt', sortDirection: 'desc' }
  const other = 'wss://second.example/codex/ws'
  preferences.set(`endpoint:${encodeURIComponent(other)}:projectSort`, 'invalid')
  const socket = await initialize()
  const switching = app.setProjectSort('position')
  expect(sort(socket)).toMatchObject(manual)
  socket.reply('project/list', { data: [], nextCursor: null })
  await switching
  expect(setup(preferences).app.projects.sortKey).toBe('position')
  const replacement = await initialize()
  expect(sort(replacement)).toBeUndefined()
  expect(app.projects.stale).toBe('waiting')
  replacement.receive({ method: 'project/changed', params: { projectId: 'p', changeType: 'updated' } })
  expect(replacement.sent.filter(frame => frame.method === 'project/list')).toHaveLength(1)
  expect(sort(replacement)).toMatchObject(manual)
  replacement.reply('project/list', { data: [], nextCursor: null })

  const second = await initialize({ endpoint: other })
  expect(app.projects.sortKey).toBe('recencyAt')
  expect(sort(second)).toMatchObject(recent)
  const back = await initialize({ endpoint: '' })
  expect(app.projects.sortKey).toBe('position')
  expect(sort(back)).toMatchObject(manual)
})

test('restarts project pagination when sorting changes and guards moves until manual order is ready', async () => {
  const { app, initialize } = setup()
  const socket = await initialize({ deferProjects: true })
  const requests = () => socket.sent.filter(frame => frame.method === 'project/list')
  const records = [nativeProject('a'), nativeProject('b')]
  const move = () => app.manageProject({ type: 'move', projectId: 'a', direction: 1 })
  socket.reply('project/list', { data: records, nextCursor: null })
  await vi.waitFor(() => expect(app.projects.status).toBe('ready'))
  expect(await move()).toContain('Manual order')
  const loaded = app.listProjectThreads('a')
  socket.reply('thread/list', { data: [{ ...thread('member'), projectId: 'a' }], nextCursor: 'more-members' })
  await loaded
  app.toggleProject('b')

  const obsolete = app.loadProjects()
  const firstManual = app.setProjectSort('position')
  expect(requests()[2]?.params).toMatchObject({ cursor: null, sortKey: 'position', sortDirection: 'asc' })
  expect(await move()).toContain('refresh')
  expect([...app.projects.records.keys()]).toEqual(['a', 'b'])
  expect(app.projectCollapsed('b')).toBe(true)
  expect([...app.projects.page('a').ids]).toEqual(['member'])
  socket.receive({ id: requests()[1]?.id, result: { data: [nativeProject('obsolete')], nextCursor: 'stale' } })
  await obsolete
  expect(requests()).toHaveLength(3)
  expect(app.projects.status).toBe('loading')

  socket.receive({ id: requests()[2]?.id, error: { code: -32603, message: 'Fixture error' } })
  await firstManual
  expect(app.projects.status).toBe('error')
  expect(await move()).toContain('refresh')
  expect(socket.sent.some(frame => frame.method === 'project/move')).toBe(false)
  const retry = app.loadProjects()
  expect(requests()[3]?.params).toMatchObject({ cursor: null, sortKey: 'position', sortDirection: 'asc' })
  socket.reply('project/list', { data: [records[1]], nextCursor: 'manual' })
  await vi.waitFor(() => expect(requests()[4]?.params).toMatchObject({
    cursor: 'manual', sortKey: 'position', sortDirection: 'asc',
  }))
  socket.reply('project/list', { data: [records[0]], nextCursor: null })
  await retry
  expect([...app.projects.records.keys()]).toEqual(['b', 'a'])
  expect(app.projects.canMove).toBe(true)
  expect(app.projectCollapsed('b')).toBe(true)
  expect(app.projects.page('a').cursor).toBe('more-members')
})

test('discards a project snapshot invalidated by an event and isolates projects and workspace reads by connection', async () => {
  const { app, initialize } = setup()
  const socket = await initialize({ deferProjects: true })
  socket.receive({ method: 'project/changed', params: { projectId: 'a', changeType: 'updated' } })
  socket.reply('project/list', { data: [nativeProject('a', 'Stale')], nextCursor: null })
  await vi.waitFor(() => expect(socket.sent.filter(frame => frame.method === 'project/list')).toHaveLength(2))
  expect(app.projects.records.size).toBe(0)
  socket.reply('project/list', { data: [nativeProject('a', 'Fresh')], nextCursor: null })
  await vi.waitFor(() => expect(app.projects.records.get('a')?.name).toBe('Fresh'))
  app.toggleProject('a')
  const browse = app.browseWorkspace('/same').catch(error => error)
  const projects = app.loadProjects()
  const next = await initialize({ endpoint: 'wss://second.example/codex/ws', deferProjects: true })
  socket.reply('fs/readDirectory', { entries: [{ fileName: 'Retired', isDirectory: true }] })
  socket.reply('project/list', { data: [nativeProject('old')], nextCursor: null })
  await projects
  expect(await browse).toBeInstanceOf(Error)
  next.reply('project/list', { data: [nativeProject('a', 'Second endpoint')], nextCursor: null })
  await vi.waitFor(() => expect(app.projects.records.get('a')?.name).toBe('Second endpoint'))
  expect(app.projects.records.has('old')).toBe(false)
  expect(app.projectCollapsed('a')).toBe(false)
})

test('keeps the created thread and its draft when the native start acknowledges a different project', async () => {
  const { app, initialize } = setup()
  const socket = await initialize({ deferProjects: true })
  socket.reply('project/list', { data: [nativeProject('p')], nextCursor: null })
  await vi.waitFor(() => expect(app.projects.status).toBe('ready'))
  const opening = app.select('a')
  socket.reply('thread/resume', resume('a'))
  await opening
  app.draft = 'Draft for thread a'
  const creating = app.create('/same/é ', 'p')
  expect(socket.sent.at(-1)).toMatchObject({ method: 'fs/getMetadata', params: { path: '/same/é ' } })
  socket.reply('fs/getMetadata', { isDirectory: true, isFile: false, isSymlink: false, createdAtMs: 0, modifiedAtMs: 0 })
  await vi.waitFor(() => expect(socket.sent.at(-1)).toMatchObject({
    method: 'thread/start', params: { cwd: '/same/é ', projectId: 'p', historyMode: 'paginated' },
  }))
  socket.reply('thread/start', { thread: { ...thread('created'), cwd: '/same/é ', projectId: null } })
  expect((await creating)?.id).toBe('created')
  expect(app.activeId).toBe('created')
  expect(app.error).toContain('Move to Project')
  expect(socket.sent.filter(frame => frame.method === 'thread/start')).toHaveLength(1)
  expect(socket.sent.some(frame => frame.method === 'turn/start' || frame.method === 'thread/metadata/update')).toBe(false)
  await app.select('a')
  expect(app.draft).toBe('Draft for thread a')
})

test('reconciles an unconfirmed project creation by native read without replaying it', async () => {
  const { app, initialize } = setup()
  const socket = await initialize()
  await vi.waitFor(() => expect(app.projects.status).toBe('ready'))
  const creating = app.manageProject({ type: 'create', name: 'Duplicate', roots: [], metadata: {} })
  const frames = () => socket.sent.filter(frame => frame.method === 'project/create')
  expect(frames()[0]?.params).toMatchObject({ name: 'Duplicate', roots: [], idempotencyKey: expect.any(String) })
  expect(await app.manageProject({ type: 'create', name: 'Duplicate', roots: [], metadata: {} })).toContain('Wait')
  socket.reply('project/create', {})
  await vi.waitFor(() => expect(socket.sent.filter(frame => frame.method === 'project/list')).toHaveLength(2))
  socket.reply('project/list', { data: [nativeProject('written')], nextCursor: null })
  expect(await creating).toContain('Check the refreshed projects')
  expect(app.projects.records.has('written')).toBe(true)
  expect(frames()).toHaveLength(1)
})

test('keeps newer assignment notifications while preserving section, cwd, receipts and project pages', async () => {
  const a = { ...thread('a'), cwd: '/same', projectId: 'one' }
  const { app, initialize } = setup()
  const socket = await initialize({ deferProjects: true, listed: [a] })
  socket.reply('project/list', { data: [nativeProject('one'), nativeProject('two')], nextCursor: null })
  await vi.waitFor(() => expect(app.projects.status).toBe('ready'))
  const page = app.listProjectThreads('one')
  expect(socket.sent.at(-1)?.params).toMatchObject({ projectId: 'one', modelProviders: [], cursor: null })
  socket.reply('thread/list', { data: [a], nextCursor: 'members' })
  await page
  const moving = app.manageThread('a', 'project', 'two')
  expect(socket.sent.at(-1)?.params).toEqual({ threadId: 'a', projectId: 'two' })
  socket.receive({ method: 'thread/project/updated', params: { threadId: 'a', projectId: null } })
  socket.receive({ method: 'thread/section/changed', params: { threadId: 'a', sectionId: 'other-section' } })
  socket.receive({ method: 'thread/readState/changed', params: {
    threadId: 'a', readState: { firstUnread: null, revision: 'newer' },
  } })
  socket.reply('thread/metadata/update', { thread: { ...a, projectId: 'two', cwd: '/unexpected' } })
  await moving
  expect(app.threads.get('a')).toMatchObject({ projectId: null, cwd: '/same' })
  expect(app.threadLists.sectionId('a')).toBe('other-section')
  expect(app.threadLists.readState('a')?.revision).toBe('newer')
  const removing = app.manageThread('a', 'project', '')
  expect(socket.sent.at(-1)?.params).toEqual({ threadId: 'a', projectId: '' })
  socket.reply('thread/metadata/update', { thread: { ...a, projectId: null } })
  await removing
  const more = app.listProjectThreads('one')
  expect(socket.sent.at(-1)?.params).toMatchObject({ projectId: 'one', cursor: 'members' })
  socket.reply('thread/list', { data: [], nextCursor: null })
  await more
  expect(app.projects.page('two').cursor).toBe(null)
})

test('deleting a project preserves project-only rows and ignores membership in an overlapping snapshot', async () => {
  const { app, initialize } = setup()
  const socket = await initialize({ deferProjects: true })
  socket.reply('project/list', { data: [nativeProject('p')], nextCursor: null })
  await vi.waitFor(() => expect(app.projects.status).toBe('ready'))
  const child = { ...thread('older'), cwd: '/same', projectId: 'p' }
  const loaded = app.listProjectThreads('p')
  socket.reply('thread/list', { data: [child], nextCursor: null })
  await loaded
  expect(app.threadLists.pages.ordinary.ids.has('older')).toBe(false)

  const refreshThreads = app.refreshThreadList('ordinary')
  const deleting = app.manageProject({ type: 'delete', projectId: 'p' })
  socket.receive({ method: 'project/changed', params: { projectId: 'p', changeType: 'deleted' } })
  socket.reply('thread/list', { data: [child], nextCursor: null })
  socket.reply('project/delete', {})
  socket.reply('project/list', { data: [], nextCursor: null })
  await vi.waitFor(() => expect(socket.sent.filter(frame => frame.method === 'project/list')).toHaveLength(3))
  socket.reply('project/list', { data: [], nextCursor: null })
  await Promise.all([refreshThreads, deleting])
  expect(app.projects.records.has('p')).toBe(false)
  expect(app.projects.pages.has('p')).toBe(false)
  expect(app.threadLists.pages.ordinary.ids.has('older')).toBe(true)
  expect(app.threads.get('older')).toMatchObject({ projectId: null, cwd: '/same' })
  expect(socket.sent.some(frame => frame.method === 'thread/archive' || frame.method === 'thread/delete')).toBe(false)
})

test('checks the native record before replacing edited project fields', async () => {
  const { app, initialize } = setup()
  const socket = await initialize({ deferProjects: true })
  socket.reply('project/list', { data: [nativeProject('p')], nextCursor: null })
  await vi.waitFor(() => expect(app.projects.records.has('p')).toBe(true))
  const editing = app.manageProject({ type: 'edit', expected: app.projects.records.get('p')!, name: 'My name' })
  socket.reply('project/read', { project: nativeProject('p', 'Other client name') })
  await vi.waitFor(() => expect(socket.sent.filter(frame => frame.method === 'project/list')).toHaveLength(2))
  socket.reply('project/list', { data: [nativeProject('p', 'Other client name')], nextCursor: null })
  expect(await editing).toContain('Reopen the editor')
  expect(app.projects.records.get('p')?.name).toBe('Other client name')
  expect(socket.sent.some(frame => frame.method === 'project/update')).toBe(false)
})

test('uses the native local environment cwd and guards an unconfirmed thread start against replay', async () => {
  const { app, initialize } = setup()
  const socket = await initialize()
  const initial = app.initialWorkspace()
  expect(socket.sent.at(-1)).toMatchObject({ method: 'environment/info', params: { environmentId: 'local' } })
  socket.reply('environment/info', { cwd: 'file:///workspace/Team%20%C3%BC' })
  expect(await initial).toBe('/workspace/Team ü')

  const creating = app.create('/workspace/Team ü')
  socket.reply('fs/getMetadata', { isDirectory: true, isFile: false, isSymlink: false, createdAtMs: 0, modifiedAtMs: 0 })
  await vi.waitFor(() => expect(socket.sent.at(-1)?.method).toBe('thread/start'))
  socket.receive({ method: 'thread/started', params: { thread: { ...thread('live'), projectId: null } } })
  socket.reply('thread/start', {})
  expect(await creating).toBeUndefined()
  await app.create('/workspace/Team ü')
  expect(app.error).toContain('Could not confirm')
  expect(socket.sent.filter(frame => frame.method === 'thread/start')).toHaveLength(1)
  expect(app.threadLists.pages.ordinary.ids.has('live')).toBe(true)
  socket.reply('thread/list', { data: [], nextCursor: null })
})

test.each([true, false])('retires a canceled creation while directory validation is pending (%s)', async isDirectory => {
  const { app, initialize } = setup()
  const socket = await initialize()
  let current = true
  const creating = app.create('/workspace', undefined, {}, () => current)
  expect(socket.sent.at(-1)?.method).toBe('fs/getMetadata')
  current = false
  socket.reply('fs/getMetadata', { isDirectory, isFile: false, isSymlink: false, createdAtMs: 0, modifiedAtMs: 0 })
  await creating
  expect(socket.sent.some(frame => frame.method === 'thread/start')).toBe(false)
  expect(app.error).toBe('')
  expect(app.creating).toBe(false)
})

test('changes regular date sort parameters and fences delayed pages and their cursors', async () => {
  const { app, initialize } = setup()
  const socket = await initialize({ nextCursor: 'updated-more' })
  const latest = () => socket.sent.findLast(frame => frame.method === 'thread/list')!
  expect(latest().params).toMatchObject({ cursor: null, sortKey: 'updated_at', sortDirection: 'desc' })
  app.setSidebarView('threads')
  const oldPage = app.listThreads()
  const oldRequest = latest()
  expect(oldRequest.params).toMatchObject({ cursor: 'updated-more', sortKey: 'updated_at', sortDirection: 'desc' })

  const updatedAsc = app.setThreadOrder('updated-asc')
  const replaced = latest()
  expect(replaced.params).toMatchObject({ cursor: null, sortKey: 'updated_at', sortDirection: 'asc' })
  app.setSidebarView('cwd')
  expect(latest()).toBe(replaced)

  const createdDesc = app.setThreadOrder('created-desc')
  expect(latest().params).toMatchObject({ cursor: null, sortKey: 'created_at', sortDirection: 'desc' })
  const createdAsc = app.setThreadOrder('created-asc')
  expect(latest().params).toMatchObject({ cursor: null, sortKey: 'created_at', sortDirection: 'asc' })
  socket.reply('thread/list', { data: [thread('first')], nextCursor: 'created-more' })
  await createdAsc
  for (const id of [oldRequest.id, replaced.id]) {
    socket.receive({ id, result: { data: [thread('stale')], nextCursor: 'stale-cursor' } })
  }
  await Promise.all([oldPage, updatedAsc])
  expect(app.ordinaryThreadIds()).toEqual(['first'])
  expect(app.threads.has('stale')).toBe(false)

  const next = app.listThreads()
  expect(latest().params).toMatchObject({ cursor: 'created-more', sortKey: 'created_at', sortDirection: 'asc' })
  socket.reply('thread/list', { data: [thread('second')], nextCursor: 'further' })
  await next
  expect(app.ordinaryThreadIds()).toEqual(['first', 'second'])

  const dateRequest = latest()
  app.setThreadOrder('title-asc')
  app.setThreadOrder('title-desc')
  app.setCwdOrder('path-desc')
  expect(latest()).toBe(dateRequest)
  const titlePage = app.listThreads()
  expect(latest().params).toMatchObject({ cursor: 'further', sortKey: 'created_at', sortDirection: 'asc' })
  socket.reply('thread/list', { data: [thread('title')], nextCursor: null })
  await titlePage
  expect(app.ordinaryThreadIds()).toEqual(['first', 'second', 'title'])

  socket.disconnect()
  app.setThreadOrder('updated-desc')
  expect(app.ordinaryThreadIds()).toEqual(['first', 'second', 'title'])
})

test('restores sidebar settings from per-connection preferences and defaults invalid values', async () => {
  const preferences = new Preferences()
  const { app, initialize } = setup(preferences)
  const settings = (app: AppState) => [app.sidebarView, app.threadOrder, app.cwdOrder]
  const other = 'wss://sidebar.example/codex/ws'
  const prefix = `endpoint:${encodeURIComponent(other)}:`
  preferences.set(prefix + 'sidebarView', 'invalid')
  preferences.set(prefix + 'threadOrder', 'constructor')
  preferences.set(prefix + 'cwdOrder', 'invalid')
  const defaults = ['cwd', 'updated-desc', 'recent']
  expect(settings(app)).toEqual(defaults)

  app.setSidebarView('projects')
  expect(setup(preferences).app.sidebarView).toBe('projects')
  app.setSidebarView('cwd')
  expect(preferences.get('sidebarView')).toBe('cwd')
  app.setThreadOrder('created-asc')
  app.setCwdOrder('path-desc')
  const local = ['cwd', 'created-asc', 'path-desc']
  expect(settings(setup(preferences).app)).toEqual(local)

  const second = await initialize({ endpoint: other })
  expect(settings(app)).toEqual(defaults)
  expect(second.sent.find(frame => frame.method === 'thread/list')?.params)
    .toMatchObject({ sortKey: 'updated_at', sortDirection: 'desc' })
  app.setSidebarView('threads')
  app.setCwdOrder('path-asc')
  expect(settings(setup(preferences).app)).toEqual(['threads', 'updated-desc', 'path-asc'])

  const back = await initialize({ endpoint: '' })
  expect(settings(app)).toEqual(local)
  expect(back.sent.find(frame => frame.method === 'thread/list')?.params)
    .toMatchObject({ sortKey: 'created_at', sortDirection: 'asc' })
})

test('ignores ephemeral thread starts without changing the list, metadata or selection', async () => {
  const { app, initialize } = setup()
  const socket = await initialize()
  const opening = app.select('a')
  socket.reply('thread/resume', resume('a'))
  await opening
  const metadata = [...app.threads]
  const active = app.active
  const onChange = vi.fn()
  app.subscribe(onChange)

  socket.receive({ method: 'thread/started', params: { thread: { ...thread('temporary'), ephemeral: true } } })
  expect(app.ordinaryThreadIds()).toEqual(['a', 'b'])
  expect([...app.threads]).toEqual(metadata)
  expect(app.activeId).toBe('a')
  expect(app.active).toBe(active)
  expect(onChange).not.toHaveBeenCalled()

  socket.receive({ method: 'thread/started', params: { thread: { ...thread('regular'), ephemeral: false } } })
  socket.receive({ method: 'thread/started', params: { thread: thread('unspecified') } })
  expect(app.ordinaryThreadIds()).toEqual(['unspecified', 'regular', 'a', 'b'])
  expect(app.threads.get('regular')).toMatchObject({ ephemeral: false })
  expect(app.threads.get('unspecified')).toMatchObject({ id: 'unspecified' })
  expect(onChange.mock.calls).toEqual([[{ type: 'threads' }], [{ type: 'threads' }]])
})

test('keeps newly started threads visible across date sorts until a regular page lists them', async () => {
  const { app, initialize } = setup()
  const socket = await initialize()
  socket.receive({ method: 'thread/started', params: { thread: thread('live') } })
  expect(app.ordinaryThreadIds()).toEqual(['live', 'a', 'b'])

  const sorting = app.setThreadOrder('created-asc')
  socket.reply('thread/list', { data: [thread('old')], nextCursor: 'more' })
  await sorting
  expect(app.ordinaryThreadIds()).toEqual(['live', 'old'])

  const loading = app.listThreads()
  socket.reply('thread/list', { data: [thread('live')], nextCursor: null })
  await loading
  expect(app.ordinaryThreadIds()).toEqual(['live', 'old'])

  const resorting = app.setThreadOrder('created-desc')
  socket.reply('thread/list', { data: [thread('newest')], nextCursor: 'more' })
  await resorting
  expect(app.ordinaryThreadIds()).toEqual(['newest'])
})

const forkSource = {
  ...thread('a'), path: '/rollouts/a', cwd: '/workspace/a', projectId: 'project-a',
  modelProvider: 'source-provider', canAcceptDirectInput: true, ephemeral: false,
}
const forkDestination = {
  ...forkSource, id: 'forked', path: '/rollouts/forked', forkedFromId: 'a',
}
const forkResult = {
  thread: forkDestination, model: 'native-model', modelProvider: 'source-provider', reasoningEffort: 'high',
}
const forkHistory = (id: string) => ({
  id, status: 'completed', itemsView: 'full',
  items: [
    { id: id + '-question', type: 'userMessage', content: [{ type: 'text', text: id }] },
    { id: id + '-answer', type: 'agentMessage', phase: 'final_answer', text: id },
  ],
})
const historyPage = (...data: object[]) => ({ data, nextCursor: null })

async function setupFork() {
  const fixture = setup()
  const { app, initialize } = fixture
  const socket = await initialize({ listed: [forkSource, thread('b')] })
  const opening = app.select('a')
  socket.reply('thread/resume', {
    ...forkResult, thread: forkSource,
    initialTurnsPage: historyPage(forkHistory('second'), forkHistory('first')),
  })
  await opening
  socket.reply('model/list', historyPage(fastModel, otherModel))
  await tick()
  await tick()
  const sentForks = () => socket.sent.filter(frame => frame.method === 'thread/fork')
  const checkSource = async (source: object = forkSource) => {
    expect(socket.sent.findLast(frame => frame.method === 'thread/list')?.params)
      .toMatchObject({ archived: false, includedThreadIds: ['a'] })
    socket.reply('thread/list', historyPage(forkSource))
    await vi.waitFor(() => expect(socket.sent.at(-1)?.method).toBe('thread/read'))
    socket.reply('thread/read', { thread: source })
  }
  return { ...fixture, socket, sentForks, checkSource }
}

test('forks stored native history once, merges early notifications, and keeps source-local draft and settings', async () => {
  const { app, socket, sentForks, checkSource } = await setupFork()
  app.draft = 'Source-only draft'
  app.updateComposer({ modelId: otherModel.id })
  expect(app.canFork).toBe(true)
  const operation = app.fork('a')
  expect(app.canSend).toBe(false)
  await app.fork('a')
  await checkSource({ ...forkSource, name: 'Fork: Fresh name' })
  await vi.waitFor(() => expect(sentForks().map(frame => frame.params)).toEqual([
    { threadId: 'a', modelProvider: 'source-provider', excludeTurns: true },
  ]))
  socket.receive({ method: 'thread/started', params: { thread: forkDestination } })
  socket.receive({ method: 'thread/project/updated', params: { threadId: 'forked', projectId: 'project-b' } })
  const titleSaves = () => socket.sent.filter(frame => frame.method === 'thread/name/set').map(frame => frame.params)
  expect(titleSaves()).toEqual([])
  socket.reply('thread/fork', forkResult)
  await operation
  expect(titleSaves()).toEqual([{ threadId: 'forked', name: 'Fork[2]: Fresh name' }])
  socket.receive({ method: 'thread/name/updated', params: { threadId: 'forked', threadName: 'Fork[2]: Fresh name' } })
  socket.reply('thread/name/set', {})
  await tick()
  expect(app.activeId).toBe('forked')
  expect(app.active?.execution).toMatchObject({ model: 'native-model', modelProvider: 'source-provider', effort: 'high' })
  expect(app.draft).toBe('')
  expect(app.ordinaryThreadIds().filter(id => id === 'forked')).toEqual(['forked'])
  expect(app.threads.get('forked')).toMatchObject({ cwd: '/workspace/a', projectId: 'project-b', name: 'Fork[2]: Fresh name' })
  expect(app.forkWarning).toMatchObject({ destinationId: 'forked', message: expect.stringContaining('different project') })
  expect(app.forkToast).toBeUndefined()
  expect(app.active?.ready).toBe(false)
  socket.reply('thread/turns/list', historyPage(forkHistory('second'), forkHistory('first')))
  await vi.waitFor(() => expect(app.active?.ready).toBe(true))
  expect(socket.sent.filter(frame => frame.method === 'thread/resume')).toHaveLength(1)
  expect(socket.sent.some(frame => frame.method === 'turn/start')).toBe(false)
  await app.select('a')
  expect(app.threads.get('a')?.name).toBe('Fork: Fresh name')
  expect(app.draft).toBe('Source-only draft')
  expect(app.composerSettings.preferredModel?.id).toBe(otherModel.id)
  expect([...app.active!.turns.keys()]).toEqual(['first', 'second'])
  expect(app.forkWarning).toBeUndefined()
  await app.select('forked')
  expect(app.forkWarning).toBeUndefined()
})

test('refreshes the saved fork title without reviving feedback after leaving the fork', async () => {
  const { app, socket, sentForks, checkSource } = await setupFork()
  const operation = app.fork('a')
  await checkSource()
  await vi.waitFor(() => expect(sentForks()).toHaveLength(1))
  socket.reply('thread/fork', forkResult)
  await operation
  expect(app.activeId).toBe('forked')
  expect(app.forkWarning).toBeUndefined()
  expect(app.forkToast).toBeUndefined()

  await app.select('a')
  expect(app.forkWarning).toBeUndefined()
  socket.reply('thread/name/set', {})
  await vi.waitFor(() => expect(socket.sent).toContainEqual(expect.objectContaining({
    method: 'thread/read', params: { threadId: 'forked', includeTurns: false },
  })))
  socket.reply('thread/read', { thread: { ...forkDestination, name: 'Fork: a' } })
  await vi.waitFor(() => expect(app.threads.get('forked')?.name).toBe('Fork: a'))
  expect(app.forkWarning).toBeUndefined()
  expect(app.forkToast).toBeUndefined()
})

test.each(['completed', 'interrupted', 'failed', 'inProgress'] as const)(
  'uses the native %s status for a turn with no loaded items',
  async status => {
    const { app, socket } = await setupFork()
    socket.receive({ method: 'turn/started', params: { threadId: 'a', turn: {
      ...forkHistory('partial'), status: 'inProgress', items: [], itemsView: 'summary',
    } } })
    socket.receive({ method: 'turn/started', params: { threadId: 'a', turn: {
      ...forkHistory('running'), status: 'inProgress', items: [], itemsView: 'summary',
    } } })
    if (status !== 'inProgress') socket.receive({ method: 'turn/completed', params: {
      threadId: 'a', turn: { ...forkHistory('partial'), status, items: [], itemsView: 'summary' },
    } })
    expect(app.active?.turns.get('partial')?.itemOrderConfirmed).toBeFalsy()
    expect(app.canFork).toBe(false)
    expect(app.forkAvailable('running')).toBe(false)
    expect(app.forkAvailable('partial')).toBe(status !== 'inProgress')
  },
)

test('keeps historical forks unavailable for read-only and archived sources', async () => {
  const { app, socket } = await setupFork()
  expect(app.forkAvailable('first')).toBe(true)
  app.active!.acceptsInput = false
  expect(app.forkAvailable('first')).toBe(false)
  app.active!.acceptsInput = true
  socket.receive({ method: 'thread/archived', params: { threadId: 'a' } })
  expect(app.forkAvailable('first')).toBe(false)
})

test('checks the latest saved turn on history retry without resubmitting the fork', async () => {
  const { app, socket, sentForks, checkSource } = await setupFork()
  await app.fork('a', 'missing')
  expect(sentForks()).toHaveLength(0)
  const operation = app.fork('a', 'first')
  await checkSource()
  await vi.waitFor(() => expect(sentForks()[0]?.params).toMatchObject({ lastTurnId: 'first' }))
  socket.receive({ method: 'thread/started', params: { thread: forkDestination } })
  await app.select('forked')
  expect(app.active?.ready).toBe(false)
  expect(socket.sent.filter(frame => frame.method === 'thread/resume')).toHaveLength(1)
  socket.reply('thread/fork', forkResult)
  await operation
  expect(app.forkToast).toBeUndefined()
  socket.reply('thread/name/set', { malformed: true })
  socket.reply('thread/turns/list', historyPage(forkHistory('second'), forkHistory('first')))
  await vi.waitFor(() => expect(app.error).toContain('fork was created'))
  expect(app.activeId).toBe('forked')
  expect(app.active?.ready).toBe(false)
  const retry = app.select('forked')
  socket.reply('thread/turns/list', historyPage(forkHistory('first')))
  await retry
  expect([...app.active!.turns.keys()]).toEqual(['first'])
  expect(app.active?.ready).toBe(true)
  expect(sentForks()).toHaveLength(1)
})

test('keeps a valid destination discoverable after newer navigation, including leaving and returning to the source', async () => {
  const { app, socket, sentForks, checkSource } = await setupFork()
  const operation = app.fork('a')
  await checkSource()
  await vi.waitFor(() => expect(sentForks()).toHaveLength(1))
  await app.select(null)
  await app.select('a')
  socket.reply('thread/fork', forkResult)
  await operation
  const toast = app.forkToast
  expect(toast).toEqual({ sourceName: 'a', destinationId: 'forked' })
  socket.reply('thread/name/set', {})
  await vi.waitFor(() => expect(socket.sent.at(-1)?.method).toBe('thread/read'))
  expect(socket.sent.at(-1)).toMatchObject({ method: 'thread/read', params: { threadId: 'forked' } })
  socket.reply('thread/read', { thread: { ...forkDestination, name: 'Fork: a' } })
  await vi.waitFor(() => expect(app.threads.get('forked')?.name).toBe('Fork: a'))
  expect(app.activeId).toBe('a')
  expect(app.forkWarning).toBeUndefined()
  await app.select('a')
  expect(app.forkToast).toBe(toast)
  const opening = app.select('forked')
  socket.reply('thread/turns/list', historyPage(forkHistory('second')))
  await opening
  expect(app.active?.ready).toBe(true)
  expect(app.forkToast).toBeUndefined()
  expect(app.forkWarning).toBeUndefined()
})

test.each([undefined, 'first'])('rechecks navigation ownership before submitting a fork at %s', async cutoff => {
  const { app, socket, sentForks } = await setupFork()
  const operation = app.fork('a', cutoff)
  socket.reply('thread/list', historyPage(forkSource))
  await vi.waitFor(() => expect(socket.sent.at(-1)?.method).toBe('thread/read'))
  const sourceRead = socket.sent.at(-1)!
  await app.select(null)
  await app.select('a')
  socket.receive({ id: sourceRead.id, result: { thread: forkSource } })
  await operation
  expect(sentForks()).toHaveLength(0)
})

test('rejects a historical fork when the selected turn disappears during preflight', async () => {
  const { app, sentForks, checkSource } = await setupFork()
  const operation = app.fork('a', 'first')
  app.active!.turns.delete('first')
  await checkSource()
  await operation
  expect(sentForks()).toHaveLength(0)
})

test('requires a deliberate repeat after a malformed acknowledgment and preserves separately known IDs', async () => {
  const { app, socket, sentForks, checkSource } = await setupFork()
  app.draft = 'Retained draft'
  const operation = app.fork('a')
  await checkSource()
  await vi.waitFor(() => expect(sentForks()).toHaveLength(1))
  socket.reply('thread/fork', { thread: forkSource })
  await operation
  expect(app.forkUnconfirmed('a')).toBe(true)
  expect(app.forkWarning?.message).toContain('may have created')
  socket.reply('thread/list', historyPage(forkSource))
  await app.fork('a')
  const replacedRetry = app.forkWarning!.retry!
  await app.fork('a', 'first')
  const retry = app.forkWarning!.retry!
  await app.retryFork(replacedRetry)
  expect(sentForks()).toHaveLength(1)
  const repeat = app.retryFork(retry)
  await app.retryFork(retry)
  await checkSource()
  await vi.waitFor(() => expect(sentForks()).toHaveLength(2))
  expect(sentForks()[1]?.params).toMatchObject({ threadId: 'a', lastTurnId: 'first' })
  socket.reply('thread/fork', { thread: { id: 'forked' } })
  await repeat
  expect(app.activeId).toBe('a')
  expect(app.draft).toBe('Retained draft')
  expect(app.forkWarning?.destinationId).toBe('forked')
  expect(socket.sent.some(frame => frame.method === 'thread/name/set')).toBe(false)
})

const forkMarker = 'codex-webui.v2.fork-unconfirmed.a'

test.each(['cleared', 'replaced'] as const)('rechecks the shared fork marker %s during asynchronous source checks', async change => {
  const { app, sentForks, checkSource } = await setupFork()
  const first = app.fork('a', 'first')
  localStorage.setItem(forkMarker, 'true')
  await checkSource()
  await first
  expect(sentForks()).toHaveLength(0)
  expect(app.forkWarning?.retry?.cutoff).toBe('first')

  const retry = app.retryFork(app.forkWarning!.retry!)
  localStorage.removeItem(forkMarker)
  if (change === 'replaced') expect(new ForkAttempts(new Preferences(), 'fork-unconfirmed.a').start()).toBeDefined()
  await checkSource()
  await retry
  expect(sentForks()).toHaveLength(0)
  expect(app.forkWarning?.retry).toBeUndefined()
  expect(app.forkWarning?.message).toContain('The previous fork status changed.')
})

test('blocks a fork if it cannot read the shared browser storage marker', async () => {
  const { app, sentForks } = await setupFork()
  const getItem = localStorage.getItem
  vi.spyOn(localStorage, 'getItem').mockImplementation(key => {
    if (key === forkMarker) throw new Error('Browser storage disabled')
    return getItem(key)
  })
  await app.fork('a')
  expect(app.forkWarning?.message).toContain('Could not record fork status in browser storage.')
  expect(app.forkWarning?.retry).toBeUndefined()
  expect(sentForks()).toHaveLength(0)
})

test('preserves a shared fork warning when the confirmed creation marker cannot be cleared', async () => {
  const { app, socket, sentForks, checkSource } = await setupFork()
  const first = app.fork('a')
  await checkSource()
  await vi.waitFor(() => expect(sentForks()).toHaveLength(1))
  const removeItem = localStorage.removeItem
  vi.spyOn(localStorage, 'removeItem').mockImplementation(key => {
    if (key === forkMarker) throw new Error('Browser storage disabled')
    return removeItem(key)
  })
  socket.reply('thread/fork', { thread: { id: 'forked' } })
  await first
  expect(app.forkWarning?.destinationId).toBe('forked')
  expect(app.forkUnconfirmed('a')).toBe(true)
  await app.fork('a', 'first')
  expect(app.forkWarning?.retry?.cutoff).toBe('first')
  expect(sentForks()).toHaveLength(1)
})

test('a fork retry replaces only the entries observed when it was offered', async () => {
  const { app, socket, sentForks, checkSource } = await setupFork()
  const attempts = new ForkAttempts(new Preferences(), 'fork-unconfirmed.a')
  const otherSource = new ForkAttempts(new Preferences(), 'fork-unconfirmed.a-other')
  const other = otherSource.start()!
  const covered = attempts.start()!
  await app.fork('a', 'first')
  const retry = app.forkWarning!.retry!
  const concurrent = attempts.start()!

  const operation = app.retryFork(retry)
  await checkSource()
  await vi.waitFor(() => expect(sentForks()).toHaveLength(1))
  expect(attempts.read()?.pending).not.toContain(covered)
  socket.reply('thread/fork', { thread: { id: 'forked' } })
  await operation
  expect(attempts.read()).toEqual({ marked: true, pending: [concurrent] })
  expect(otherSource.read()?.pending).toEqual([other])

  // A different tab can clear the legacy flag while a separate entry survives.
  localStorage.removeItem(forkMarker)
  await app.fork('a', 'first')
  const stale = app.forkWarning!.retry!
  const later = attempts.start()!
  attempts.settle(concurrent)
  await app.retryFork(stale)
  expect(app.forkWarning?.message).toContain('The previous fork status changed.')
  expect(attempts.read()?.pending).toEqual([later])
  expect(sentForks()).toHaveLength(1)
})

test('a retry leaves earlier fork entries when browser storage rejects the replacement', async () => {
  const { app, sentForks, checkSource } = await setupFork()
  const attempts = new ForkAttempts(new Preferences(), 'fork-unconfirmed.a')
  const pending = attempts.start()!
  await app.fork('a')
  const setItem = localStorage.setItem
  vi.spyOn(localStorage, 'setItem').mockImplementation((key, value) => {
    if (key.startsWith('codex-webui.v2.fork-attempt.')) throw new Error('Browser storage full')
    return setItem(key, value)
  })
  const operation = app.retryFork(app.forkWarning!.retry!)
  await checkSource()
  await operation
  expect(app.forkWarning?.message).toContain('Could not record fork status in browser storage.')
  expect(attempts.read()).toEqual({ marked: true, pending: [pending] })
  expect(sentForks()).toHaveLength(0)
})

test('a retry keeps evidence of earlier forks when browser storage fails partway through cleanup', async () => {
  const { app, sentForks, checkSource } = await setupFork()
  const attempts = new ForkAttempts(new Preferences(), 'fork-unconfirmed.a')
  const first = attempts.start()!
  const second = attempts.start()!
  await app.fork('a')
  const removeItem = localStorage.removeItem
  vi.spyOn(localStorage, 'removeItem').mockImplementation(key => {
    if (key === 'codex-webui.v2.' + second) throw new Error('Browser storage unavailable')
    return removeItem(key)
  })
  const operation = app.retryFork(app.forkWarning!.retry!)
  await checkSource()
  await operation
  expect(app.forkWarning?.message).toContain('Could not record fork status in browser storage.')
  const pending = attempts.read()?.pending
  expect(pending).toHaveLength(2)
  expect(pending).toContain(second)
  expect(pending).not.toContain(first)
  expect(sentForks()).toHaveLength(0)
})

test('retires fork responses on endpoint replacement and remembers an uncertain source at the former endpoint', async () => {
  const { app, initialize, socket, sentForks, checkSource } = await setupFork()
  const operation = app.fork('a')
  await checkSource()
  await vi.waitFor(() => expect(sentForks()).toHaveLength(1))
  await initialize({ endpoint: 'wss://other.example.test/ws' })
  socket.reply('thread/fork', forkResult)
  await operation
  expect(app.threads.has('forked')).toBe(false)
  expect(app.forkWarning).toBeUndefined()
  expect(app.forkUnconfirmed('a')).toBe(false)
  await initialize({ endpoint: '' })
  expect(app.forkUnconfirmed('a')).toBe(true)
})

test('excludes empty, active, archived and pending-request sources and checks native status before mutating', async () => {
  const { app, socket, sentForks, checkSource } = await setupFork()
  const opening = app.select('b')
  socket.reply('thread/resume', resume('b'))
  await opening
  expect(app.canFork).toBe(false)
  await app.select('a')
  const status = (value: object) => socket.receive({
    method: 'thread/status/changed', params: { threadId: 'a', status: value },
  })
  status({ type: 'active', activeFlags: ['waitingOnApproval'] })
  expect(app.canFork).toBe(false)
  status({ type: 'idle' })
  socket.receive({
    id: 'pending', method: 'item/tool/requestUserInput',
    params: { threadId: 'a', turnId: 'second', itemId: 'question', isBlocking: true,
      questions: [{ id: 'q', header: 'Question', question: 'Continue?', isOther: false, isSecret: false, options: null }] },
  })
  expect(app.canFork).toBe(false)
  socket.receive({ method: 'serverRequest/resolved', params: { requestId: 'pending', threadId: 'a' } })
  const operation = app.fork('a')
  await checkSource({ ...forkSource, status: { type: 'active', activeFlags: ['waitingOnUserInput'] } })
  await operation
  expect(sentForks()).toHaveLength(0)
  socket.receive({ method: 'thread/archived', params: { threadId: 'a' } })
  expect(app.canFork).toBe(false)
})

test('refreshes the list after a fork timeout and ignores its late response', async () => {
  const { app, socket, sentForks, checkSource } = await setupFork()
  vi.useFakeTimers()
  try {
    const operation = app.fork('a')
    await checkSource()
    await vi.waitFor(() => expect(sentForks()).toHaveLength(1))
    await vi.advanceTimersByTimeAsync(30_001)
    await operation
    expect(app.forkUnconfirmed('a')).toBe(true)
    expect(app.forkWarning?.message).toContain('may have created')
    expect(socket.sent.at(-1)?.method).toBe('thread/list')
    socket.reply('thread/fork', forkResult)
    expect(app.activeId).toBe('a')
    expect(app.threads.has('forked')).toBe(false)
    socket.reply('thread/list', historyPage(forkDestination, forkSource))
    await vi.waitFor(() => expect(app.threads.has('forked')).toBe(true))
    expect(sentForks()).toHaveLength(1)
  } finally {
    vi.useRealTimers()
  }
})

test('reports an unsupported native operation without falling back to another mutation', async () => {
  const { app, socket, sentForks, checkSource } = await setupFork()
  const operation = app.fork('a', 'first')
  await checkSource()
  await vi.waitFor(() => expect(sentForks()).toHaveLength(1))
  socket.receive({ id: sentForks()[0].id, error: { code: -32601, message: 'Unavailable' } })
  await operation
  expect(app.forkWarning?.message).toContain('does not support thread/fork')
  expect(app.forkUnconfirmed('a')).toBe(false)
  expect(socket.sent.some(frame => ['thread/start', 'turn/start'].includes(frame.method ?? ''))).toBe(false)
})

function providerList(defaultProviderId = 'alpha', canChangeDefault = true) {
  return { defaultProviderId, canChangeDefault, data: ['alpha', 'beta'].map(id => ({
    id, name: 'Same gateway', canEdit: true, settings: { type: 'customGateway', auth: { mode: 'environmentVariable', envKey: 'PRIVATE_FIXTURE_KEY' } },
    baseUrl: 'https://example.test',
  })) }
}

test('loads independent provider catalogs on demand and keeps overlapping model IDs separate', async () => {
  const { app, initialize } = setup()
  const socket = await initialize({ demandCatalog: false })
  expect(socket.sent.some(frame => frame.method === 'model/list')).toBe(false)
  const discovery = app.refreshProviders()
  socket.reply('modelProvider/list', providerList('implicit'))
  await discovery
  expect(app.newThreadProviderId()).toBe('implicit')
  expect(app.providerLabel('alpha')).toBe('Same gateway (alpha)')
  expect(app.providerLabel('beta')).toBe('Same gateway (beta)')
  expect(app.providers.list?.data[0]).toEqual({
    id: 'alpha', name: 'Same gateway', canEdit: true, type: 'customGateway', auth: 'environmentVariable',
    origin: 'https://example.test',
  })
  const alpha = app.loadNewThreadCatalog('alpha')!
  const older = socket.sent.at(-1)!
  const beta = app.loadNewThreadCatalog('beta')!
  const betaModel = { ...fastModel, displayName: 'Beta model', serviceTiers: [] }
  socket.reply('model/list', historyPage(betaModel))
  await beta
  expect(app.newThreadCatalog('beta')?.models).toEqual([betaModel])
  expect(app.newThreadCatalog('alpha')?.status).toBe('loading')
  expect(app.newThreadChoiceError('alpha', fastModel.id)).toContain('still loading')
  expect(app.newThreadChoiceError('alpha')).toBeUndefined()
  expect(app.newThreadChoiceError('beta', 'deleted')).toContain('model is unavailable')
  expect(app.newThreadChoiceError('beta', fastModel.id, 'unavailable')).toContain('reasoning effort is unavailable')
  const refresh = app.refreshProviders()
  socket.reply('modelProvider/list', providerList())
  await refresh
  const newAlpha = app.loadNewThreadCatalog('alpha')!
  socket.reply('model/list', historyPage(otherModel))
  await newAlpha
  socket.receive({ id: older.id, result: historyPage(fastModel) })
  await alpha
  expect(app.newThreadCatalog('alpha')?.models).toEqual([otherModel])
})

test('reconciles an uncertain default write before enabling any second mutation', async () => {
  const { app, initialize } = setup()
  const socket = await initialize({ demandCatalog: false })
  const first = app.refreshProviders()
  socket.reply('modelProvider/list', providerList())
  await first
  const list = app.providers.list!
  const mutation = app.setDefaultProvider('beta', list)
  await app.setDefaultProvider('beta', list)
  expect(socket.sent.filter(frame => frame.method === 'modelProvider/default/set')).toHaveLength(1)
  socket.receive({ id: socket.sent.at(-1)?.id, error: { code: -32603, message: 'Private server message' } })
  await vi.waitFor(() => expect(socket.sent.at(-1)?.method).toBe('modelProvider/list'))
  socket.receive({ id: socket.sent.at(-1)?.id, error: { code: -32603, message: 'Still offline' } })
  await mutation
  expect(app.canSetDefaultProvider).toBe(false)
  expect(app.defaultProviderFeedback).not.toContain('Private')
  const refreshed = app.refreshProviders()
  socket.reply('modelProvider/list', providerList('beta', false))
  await refreshed
  expect(app.providers.list?.defaultProviderId).toBe('beta')
  expect(app.canSetDefaultProvider).toBe(false)
  expect(app.preferredProvider).toBeUndefined()
})

test('opens history when managed admission rejects resume and never sends input on a fallback route', async () => {
  const { app, initialize } = setup()
  const socket = await initialize({ listed: [{ ...thread('a'), modelProvider: 'alpha' }], demandCatalog: false })
  const opening = app.select('a')
  const resume = socket.sent.findLast(frame => frame.method === 'thread/resume')
  expect(resume?.params).not.toHaveProperty('modelProvider')
  socket.receive({ id: resume?.id, error: { code: -32600, message: 'Private policy detail',
    data: { type: 'modelProviderPolicyConflict', modelProvider: 'alpha', requiredModelProvider: 'beta' } } })
  await vi.waitFor(() => expect(socket.sent.at(-1)?.method).toBe('thread/list'))
  socket.reply('thread/list', historyPage())
  await vi.waitFor(() => expect(socket.sent.at(-1)?.method).toBe('thread/turns/list'))
  socket.reply('thread/turns/list', historyPage(forkHistory('saved')))
  await opening
  app.draft = 'Keep this'
  await app.submit()
  expect(app.activeProvider).toBe('alpha')
  expect(app.active?.historyLoaded).toBe(true)
  expect(app.activeProviderIssue).toMatch(/managed provider/)
  expect(app.draft).toBe('Keep this')
  expect(socket.sent.some(frame => frame.method === 'turn/start')).toBe(false)
})

test('retires native thread pagination when provider filter changes without changing selection', async () => {
  const { app, initialize } = setup()
  const socket = await initialize({ nextCursor: 'all-next', demandCatalog: false })
  const oldPage = app.listThreads()
  const older = socket.sent.at(-1)!
  app.setProviderFilter('alpha')
  expect(socket.sent.at(-1)?.params).toMatchObject({ modelProviders: ['alpha'], cursor: null })
  socket.reply('thread/list', historyPage({ ...thread('a'), modelProvider: 'alpha' }))
  socket.receive({ id: older.id, result: historyPage({ ...thread('b'), modelProvider: 'beta' }) })
  await oldPage
  await vi.waitFor(() => expect(app.ordinaryThreadIds()).toEqual(['a']))
  expect(app.activeId).toBeNull()
  expect(socket.sent.some(frame => frame.method === 'thread/readState/update')).toBe(false)
})

test('validates provider discovery before applying malformed or duplicated native entries', async () => {
  const { app, initialize } = setup()
  const socket = await initialize({ demandCatalog: false })
  const previous = app.providers.list
  const refreshing = app.refreshProviders()
  const list = providerList()
  socket.reply('modelProvider/list', { ...list, data: [list.data[0], list.data[0]] })
  await refreshing
  expect(app.providers.status).toBe('error')
  expect(app.providers.list).toBe(previous)
  expect(app.canUseNewThreadProvider('alpha')).toBe(false)
  expect(app.canUseNewThreadProvider()).toBe(true)
})

test('keeps new-thread preferences separate by endpoint, native default, and explicit provider', async () => {
  const preferences = new Preferences()
  preferences.set('new-thread-provider', 'alpha')
  preferences.set('new-thread-composer.alpha', JSON.stringify({ modelId: fastModel.id, effort: 'none' }))
  preferences.set('new-thread-composer.beta', JSON.stringify({ modelId: fastModel.id, effort: 'low' }))
  const { app, initialize } = setup(preferences)
  const socket = await initialize({ demandCatalog: false })
  const refreshing = app.refreshProviders()
  socket.reply('modelProvider/list', providerList('beta'))
  await refreshing
  expect(app.preferredProvider).toBe('alpha')
  expect(app.newThreadPreferences('alpha').effort).toBe('none')
  expect(app.newThreadPreferences().effort).toBe('low')
  await initialize({ endpoint: 'wss://separate.example.test/codex/ws', demandCatalog: false })
  expect(app.preferredProvider).toBeUndefined()
  expect(app.newThreadPreferences('alpha')).toEqual({})
})

test('requires an explicit start model before applying reasoning from its catalog', async () => {
  const { app, initialize } = setup()
  const socket = await initialize()
  const creating = app.create('/workspace', undefined, { effort: 'medium' })
  socket.reply('fs/getMetadata', {
    isDirectory: true, isFile: false, isSymlink: false, createdAtMs: 0, modifiedAtMs: 0,
  })
  await creating
  expect(app.error).toContain('Choose a model')
  expect(socket.sent.some(frame => frame.method === 'thread/start')).toBe(false)
})

test('requires model review if discovery replaces a catalog during directory validation', async () => {
  const { app, initialize } = setup()
  const socket = await initialize({ demandCatalog: false })
  async function load(model: typeof fastModel) {
    const discovery = app.refreshProviders()
    socket.reply('modelProvider/list', providerList())
    await discovery
    const catalog = app.loadNewThreadCatalog('alpha')
    socket.reply('model/list', historyPage(model))
    await catalog
  }
  await load(fastModel)
  const pending = app.create('/workspace', undefined, { provider: 'alpha', modelId: fastModel.id })
  await load({ ...fastModel, model: 'replacement-slug' })
  socket.reply('fs/getMetadata', {
    isDirectory: true, isFile: false, isSymlink: false, createdAtMs: 0, modifiedAtMs: 0,
  })
  await pending
  expect(app.error).toContain('The model catalog changed')
  expect(socket.sent.some(frame => frame.method === 'thread/start')).toBe(false)
})

test('tracks thread-scoped usage and compact completion ahead of its acknowledgment', async () => {
  const { app, initialize } = setup()
  const socket = await initialize()
  const opening = app.select('a')
  socket.reply('thread/resume', resume('a'))
  await opening
  const counts = { totalTokens: 12, inputTokens: 9, cachedInputTokens: 5, cacheWriteInputTokens: 0,
    outputTokens: 3, reasoningOutputTokens: 1 }
  const tokenUsage = { last: counts, total: counts, modelContextWindow: null }
  const usage = { method: 'thread/tokenUsage/updated', params: { threadId: 'b', turnId: 'one', tokenUsage } }
  socket.receive(usage)
  expect(app.threadUsage('a')).toBeUndefined()
  expect(app.threadUsage('b')).toEqual(tokenUsage)
  socket.receive({ ...usage, params: { ...usage.params, tokenUsage: { ...tokenUsage, last: { ...counts, totalTokens: -1 } } } })
  expect(app.threadUsage('b')).toEqual(tokenUsage)

  const compacting = app.compact('a')
  await app.compact('a')
  expect(socket.sent.filter(frame => frame.method === 'thread/compact/start')).toHaveLength(1)
  const turn = { id: 'one', status: 'inProgress', items: [] }
  socket.receive({ method: 'turn/started', params: { threadId: 'a', turn } })
  socket.receive({ method: 'item/completed', params: { threadId: 'a', turnId: 'one',
    item: { id: 'summary', type: 'contextCompaction' } } })
  expect(app.threadCompaction('a')?.status).toBe('completed')
  expect(app.canCompact('a')).toBe(false)
  socket.reply('thread/compact/start', {})
  await compacting
  expect(app.threadCompaction('a')?.status).toBe('completed')
  socket.receive({ method: 'turn/completed', params: { threadId: 'a', turn: { ...turn, status: 'completed' } } })
  expect(app.canCompact('a')).toBe(true)
  socket.disconnect()
  const replacement = await initialize()
  expect(app.threadUsage('b')).toBeUndefined()
  expect(replacement.sent.some(frame => frame.method === 'thread/compact/start')).toBe(false)
})

test('keeps connection details lazy and discards reads superseded by a notification or reconnect', async () => {
  const { app, initialize } = setup()
  const socket = await initialize()
  const names = ['account/read', 'account/rateLimits/read', 'memory/status', 'remoteControl/status/read', 'remoteControl/client/list']
  expect(socket.sent.filter(frame => names.includes(frame.method ?? ''))).toEqual([])
  const details = app.connectionDetails!
  const read = details.readAccount()
  expect(socket.sent.at(-1)?.params).toEqual({ refreshToken: false })
  socket.reply('account/read', { account: null, requiresOpenaiAuth: false })
  await read
  expect(details.account.value?.account).toBeNull()
  const memory = details.readMemory()
  socket.reply('memory/status', { v2ConsolidatedThreads: -1, v2Ready: true })
  await memory
  expect(details.memory.state).toBe('error')

  const staleRates = details.readRates()
  const snapshot = { limitId: 'codex', limitName: null, secondary: null,
    primary: { usedPercent: 6, windowDurationMins: 300, resetsAt: null } }
  socket.receive({ method: 'account/rateLimits/updated', params: { rateLimits: snapshot } })
  socket.reply('account/rateLimits/read', {
    rateLimits: { ...snapshot, primary: { ...snapshot.primary, usedPercent: 1 } },
  })
  await staleRates
  expect(details.rates.value?.get('codex')?.primary?.usedPercent).toBe(6)

  const staleRemote = details.readRemote()
  const remote = { status: 'connected', environmentId: 'from-server' }
  socket.receive({ method: 'remoteControl/status/changed', params: remote })
  const staleClients = details.readClients()
  expect(socket.sent.at(-1)?.params).toEqual({ environmentId: 'from-server', limit: 25, cursor: null })
  socket.reply('remoteControl/status/read', { status: 'disabled', environmentId: null })
  await staleRemote
  expect(details.remote.value).toEqual(remote)
  socket.receive({ method: 'remoteControl/status/changed', params: { ...remote, environmentId: 'replacement' } })
  socket.reply('remoteControl/client/list', { data: [{ clientId: 'obsolete' }], nextCursor: null })
  await staleClients
  expect(details.clients.state).toBe('unread')
  expect(details.clients.value).toBeUndefined()

  const abandoned = details.readAccount()
  socket.disconnect()
  await abandoned
  const replacement = await initialize()
  expect(app.connectionDetails?.account.state).toBe('unread')
  expect(replacement.sent.filter(frame => names.includes(frame.method ?? ''))).toEqual([])
  expect(details.account.state).toBe('unread')
  expect(details.rates.value).toBeUndefined()
})

test('invalidates both account reads on account updates and accepts only fresh replies', async () => {
  const { app, initialize } = setup()
  const socket = await initialize()
  const details = app.connectionDetails!
  const staleAccount = details.readAccount()
  const oldAccountId = socket.sent.at(-1)?.id
  const staleRates = details.readRates()
  const oldRatesId = socket.sent.at(-1)?.id
  socket.receive({ method: 'account/updated', params: { authMode: {}, planType: null } })
  expect(details.account.state).toBe('loading')
  socket.receive({ method: 'account/updated', params: { authMode: 'chatgpt', planType: 'plus', reason: 'workspaceRoutingReady' } })
  expect(details.account.state).toBe('unread')
  expect(details.rates.state).toBe('unread')
  expect(socket.sent.filter(frame => frame.method?.startsWith('account/'))).toHaveLength(2)
  const rateLimits = { limitId: 'codex', limitName: null, primary: null, secondary: null }
  const rolling = { method: 'account/rateLimits/updated', params: { rateLimits: { ...rateLimits, limitId: 'rolling' } } }
  socket.receive(rolling)
  expect(details.rates.state).toBe('unread')
  const freshAccount = details.readAccount()
  const freshRates = details.readRates()
  socket.receive(rolling)
  expect(details.rates.state).toBe('loading')
  socket.reply('account/read', { account: { type: 'apiKey' }, requiresOpenaiAuth: true })
  socket.reply('account/rateLimits/read', { rateLimits })
  await Promise.all([freshAccount, freshRates])
  socket.receive({ id: oldAccountId, result: { account: null, requiresOpenaiAuth: true } })
  socket.receive({ id: oldRatesId, result: { rateLimits: { ...rateLimits, limitId: 'obsolete' } } })
  await Promise.all([staleAccount, staleRates])
  expect(details.account.value?.account).toEqual({ type: 'apiKey' })
  expect([...details.rates.value!.keys()]).toEqual(['codex'])
  socket.receive(rolling)
  expect([...details.rates.value!.keys()]).toEqual(['codex', 'rolling'])
})

test('opens history while the goal is pending, orders notifications ahead of reads and guards explicit mutations', async () => {
  const { app, initialize } = setup()
  const socket = await initialize({ listed: [thread('a'), { ...thread('b'), canAcceptDirectInput: false }] })
  const opening = app.select('a')
  socket.reply('thread/resume', resume('a'))
  await opening
  expect(app.active?.historyLoaded).toBe(true)
  expect(app.threadGoal('a')?.read).toBe('loading')
  const methods = socket.sent.map(frame => frame.method)
  expect(methods.indexOf('thread/resume')).toBeLessThan(methods.indexOf('thread/goal/get'))
  expect(socket.sent.filter(frame => frame.method === 'thread/goal/get').map(frame => frame.params))
    .toEqual([{ threadId: 'a' }])
  const serverGoal = { threadId: 'a', objective: 'Finish the fixture', status: 'paused',
    tokenBudget: 500, tokensUsed: 23, timeUsedSeconds: 10, createdAt: 0, updatedAt: 0 }

  socket.receive({ method: 'thread/goal/updated', params: { threadId: 'a', turnId: null, goal: serverGoal } })
  socket.reply('thread/goal/get', { goal: null })
  await tick()
  expect(app.threadGoal('a')?.value).toEqual(serverGoal)
  expect(app.canEditGoal('a')).toBe(true)

  const saving = app.changeGoal('a', { tokenBudget: null })
  expect(await app.changeGoal('a', { status: 'active' })).toBe(false)
  expect(socket.sent.filter(frame => frame.method === 'thread/goal/set').map(frame => frame.params))
    .toEqual([{ threadId: 'a', origin: 'user', tokenBudget: null }])
  socket.reply('thread/goal/set', { goal: { ...serverGoal, tokenBudget: null } })
  expect(await saving).toBe(true)
  expect(app.threadGoal('a')?.value?.tokenBudget).toBeNull()
  const clearing = app.changeGoal('a', 'clear')
  expect(socket.sent.at(-1)?.params).toEqual({ threadId: 'a', origin: 'user' })
  socket.receive({ method: 'thread/goal/cleared', params: { threadId: 'a' } })
  socket.reply('thread/goal/clear', { cleared: true })
  expect(await clearing).toBe(true)
  expect(app.threadGoal('a')?.value).toBeNull()

  const staleRead = app.readGoal('a')
  const staleId = socket.sent.at(-1)!.id
  const switching = app.select('b')
  socket.reply('thread/resume', { ...resume('b'), thread: { ...thread('b'), canAcceptDirectInput: false } })
  socket.receive({ id: staleId, result: { goal: serverGoal } })
  socket.reply('thread/goal/get', { goal: null })
  await Promise.all([staleRead, switching])
  expect(app.threadGoal('a')?.value).toBeNull()
  expect(app.threadGoal('a')?.read).toBe('unread')
  expect(app.threadGoal('b')?.read).toBe('ready')
  expect(app.canEditGoal('b')).toBe(false)
  expect(await app.changeGoal('b', { status: 'paused' })).toBe(false)
  expect(socket.sent.filter(frame => frame.method === 'thread/goal/set')).toHaveLength(1)
})

test('sends all six native goal statuses and accepts a joint objective, budget and status update', async () => {
  const { app, initialize } = setup()
  const socket = await initialize()
  const opening = app.select('a')
  socket.reply('thread/resume', resume('a'))
  const initial = { threadId: 'a', objective: 'Stored objective', status: 'complete',
    tokenBudget: 500, tokensUsed: 23, timeUsedSeconds: 10, createdAt: 0, updatedAt: 0 }
  socket.reply('thread/goal/get', { goal: initial })
  await opening

  let confirmed = initial
  for (const status of ['active', 'paused', 'blocked', 'complete', 'usageLimited', 'budgetLimited'] as const) {
    const saving = app.changeGoal('a', { status })
    expect(socket.sent.at(-1)).toMatchObject({ method: 'thread/goal/set' })
    expect(socket.sent.at(-1)?.params).toEqual({ threadId: 'a', origin: 'user', status })
    expect(app.threadGoal('a')?.value).toEqual(confirmed)
    confirmed = { ...confirmed, status }
    socket.reply('thread/goal/set', { goal: confirmed })
    expect(await saving).toBe(true)
    expect(app.threadGoal('a')?.value).toEqual(confirmed)
  }

  const change = { objective: 'Updated objective', tokenBudget: null, status: 'paused' } as const
  const saving = app.changeGoal('a', change)
  expect(socket.sent.at(-1)?.params).toEqual({ threadId: 'a', origin: 'user', ...change })
  const newer = { ...confirmed, ...change, status: 'blocked', updatedAt: 2 }
  socket.receive({ method: 'thread/goal/updated', params: { threadId: 'a', turnId: null, goal: newer } })
  socket.reply('thread/goal/set', { goal: { ...confirmed, ...change, updatedAt: 1 } })
  expect(await saving).toBe(true)
  expect(app.threadGoal('a')?.value).toEqual(newer)
})

test('guards the resulting active status while allowing a writable goal to be paused', async () => {
  const { app, initialize } = setup()
  const socket = await initialize({ demandCatalog: false })
  const opening = app.select('a')
  socket.reply('thread/resume', resume('a'))
  const goal = { threadId: 'a', objective: 'Stored objective', status: 'active',
    tokenBudget: 500, tokensUsed: 23, timeUsedSeconds: 10, createdAt: 0, updatedAt: 0 }
  socket.reply('thread/goal/get', { goal })
  await opening
  const request = socket.sent.findLast(frame => frame.method === 'model/list')
  expect(request).toBeDefined()
  socket.receive({ id: request?.id, error: { code: -32600, message: 'fixture',
    data: { type: 'modelProviderNotConfigured', modelProvider: 'fixture-provider' } } })
  await vi.waitFor(() => expect(app.goalActivationIssue).toContain('Execution is unavailable'))

  expect(app.canEditGoal('a')).toBe(true)
  expect(await app.changeGoal('a', { tokenBudget: 1000 })).toBe(false)
  const saving = app.changeGoal('a', { status: 'paused' })
  socket.reply('thread/goal/set', { goal: { ...goal, status: 'paused' } })
  expect(await saving).toBe(true)
  expect(await app.changeGoal('a', { status: 'active' })).toBe(false)
  expect(socket.sent.filter(frame => frame.method === 'thread/goal/set').map(frame => frame.params))
    .toEqual([{ threadId: 'a', origin: 'user', status: 'paused' }])
})

test('requires an explicit reread after a goal write receives a malformed acknowledgment', async () => {
  const { app, initialize } = setup()
  const socket = await initialize()
  const opening = app.select('a')
  socket.reply('thread/resume', resume('a'))
  socket.reply('thread/goal/get', { goal: null })
  await opening
  const saving = app.changeGoal('a', { objective: 'Fixture' })
  socket.reply('thread/goal/set', { goal: null })
  expect(await saving).toBe(false)
  expect(app.threadGoal('a')?.mutation).toBe('unconfirmed')
  expect(app.canEditGoal('a')).toBe(false)
  expect(socket.sent.filter(frame => frame.method === 'thread/goal/get')).toHaveLength(1)
  const reconnected = await initialize()
  expect(app.threadGoal('a')?.read).toBe('loading')
  reconnected.reply('thread/goal/get', { goal: null })
  await vi.waitFor(() => expect(app.threadGoal('a')?.read).toBe('ready'))
  expect(app.threadGoal('a')?.mutation).toBe('unconfirmed')
  expect(app.canEditGoal('a')).toBe(false)
  const checking = app.readGoal('a')
  reconnected.reply('thread/goal/get', { goal: null })
  await checking
  expect(app.canEditGoal('a')).toBe(true)
})

test('starts one inline review, reconciles its turn and interrupts the native turn ID', async () => {
  const { app, initialize } = setup()
  const socket = await initialize()
  const opening = app.select('a')
  socket.reply('thread/resume', resume('a'))
  await opening
  app.draft = 'Keep the prompt'
  const review = app.review('a', { type: 'commit', sha: 'abc123', title: null })
  await app.review('a', { type: 'uncommittedChanges' })
  expect(socket.sent.filter(frame => frame.method === 'review/start').map(frame => frame.params)).toEqual([
    { threadId: 'a', target: { type: 'commit', sha: 'abc123', title: null }, delivery: 'inline' },
  ])
  const turn = { id: 'review-turn', status: 'inProgress', items: [] }
  socket.receive({ method: 'item/started', params: { threadId: 'a', turnId: turn.id,
    item: { id: 'review', type: 'enteredReviewMode', review: 'Review commit abc123' } } })
  socket.reply('review/start', { reviewThreadId: 'a', turn })
  expect(await review).toBe(true)
  expect(app.draft).toBe('Keep the prompt')
  expect(app.canStop).toBe(false)
  socket.receive({ method: 'turn/started', params: { threadId: 'a',
    turn: { ...turn, id: 'review-delegate', rootTurnId: turn.id } } })
  expect(app.canStop).toBe(true)
  const stopping = app.stop()
  expect(socket.sent.at(-1)?.params).toEqual({ threadId: 'a', turnId: 'review-delegate' })
  socket.receive({ method: 'turn/completed', params: { threadId: 'a', turn: { ...turn, status: 'interrupted' } } })
  expect(app.active?.turns.get('review-delegate')?.status).toBe('interrupted')
  expect(app.interrupting.has('a')).toBe(false)
  socket.reply('turn/interrupt', {})
  await stopping
  expect(app.canStop).toBe(false)
  expect(app.canReview('a')).toBe(true)
})

test('does not trust a review acknowledgment for a different thread or repeat it after reconnect', async () => {
  const { app, initialize } = setup()
  const socket = await initialize()
  const opening = app.select('a')
  socket.reply('thread/resume', resume('a'))
  await opening
  const review = app.review('a', { type: 'baseBranch', branch: 'main' })
  socket.reply('review/start', { reviewThreadId: 'b', turn: { id: 'wrong', status: 'inProgress', items: [] } })
  expect(await review).toBe(false)
  expect(app.active?.reviewStatus).toBe('unconfirmed')
  expect(app.canReview('a')).toBe(false)
  expect(app.active?.turns.has('wrong')).toBe(false)
  socket.disconnect()
  const replacement = await initialize()
  expect(app.canReview('a')).toBe(true)
  expect(replacement.sent.some(frame => frame.method === 'review/start')).toBe(false)
})

test('reconciles a delegated review restored by resume with the outer terminal event', async () => {
  const { app, initialize } = setup()
  const socket = await initialize()
  const opening = app.select('a')
  socket.reply('thread/resume', { ...resume('a'), initialTurnsPage: { nextCursor: null, data: [
    { id: 'delegate', rootTurnId: 'outer', status: 'inProgress', items: [] },
  ] } })
  await opening
  expect(app.canStop).toBe(true)
  const stopping = app.stop()
  expect(socket.sent.at(-1)?.params).toEqual({ threadId: 'a', turnId: 'delegate' })
  socket.receive({ method: 'item/completed', params: { threadId: 'a', turnId: 'outer',
    item: { id: 'exit', type: 'exitedReviewMode', review: '' } } })
  socket.receive({ method: 'turn/completed', params: { threadId: 'a',
    turn: { id: 'outer', status: 'interrupted', items: [] } } })
  socket.reply('turn/interrupt', {})
  await stopping
  expect(app.active?.running).toBeUndefined()
  expect(app.interrupting.has('a')).toBe(false)
})

test('keeps an unconfirmed compact guarded across unrelated turn activity and never replays it', async () => {
  const { app, initialize } = setup()
  const socket = await initialize()
  const opening = app.select('a')
  socket.reply('thread/resume', resume('a'))
  await opening
  const compact = app.compact('a')
  socket.reply('thread/compact/start', { invalid: true })
  await compact
  expect(app.threadCompaction('a')?.status).toBe('unconfirmed')
  const otherTurn = { id: 'unrelated', status: 'inProgress', items: [] }
  socket.receive({ method: 'turn/started', params: { threadId: 'a', turn: otherTurn } })
  socket.receive({ method: 'turn/completed', params: { threadId: 'a', turn: { ...otherTurn, status: 'completed' } } })
  await app.compact('a')
  expect(socket.sent.filter(frame => frame.method === 'thread/compact/start')).toHaveLength(1)
  expect(app.canCompact('a')).toBe(false)
  socket.disconnect()
  const replacement = await initialize()
  expect(app.canCompact('a')).toBe(true)
  expect(replacement.sent.filter(frame => frame.method === 'thread/compact/start')).toHaveLength(0)
})

test('scopes live reroutes to the exact turn after the historical reroute cache fills', async () => {
  const { app, initialize } = setup()
  const socket = await initialize()
  const opening = app.select('a')
  socket.reply('thread/resume', resume('a'))
  await opening
  const turn = app.conversation('a').getOrCreateTurn('live')
  const reroute = (threadId: string, turnId: string) => socket.receive({
    method: 'model/rerouted', params: { threadId, turnId, fromModel: 'original', toModel: 'replacement' },
  })
  for (let index = 0; index <= 1024; index++) reroute('b', String(index))
  expect(app.historicalModelConflict('a', turn.id)).toBe(true)
  expect(app.inProgressMetadata(turn.id)?.model.status).toBe('unavailable')

  reroute('a', turn.id)
  for (let index = 0; index <= 1024; index++) reroute('b', String(index))
  expect(app.inProgressMetadata(turn.id)).toEqual({
    id: turn.id, model: { status: 'conflict' }, effort: { status: 'unavailable' },
  })
})

const savedAgent = (id: string, text = id) => ({ id, type: 'agentMessage', text })
const savedTurn = (id: string, status = 'completed', items = [savedAgent(id)], rootTurnId?: string) =>
  ({ id, status, items, itemsView: 'summary', error: null, rootTurnId })
const savedPage = (data: ReturnType<typeof savedTurn>[], backwardsCursor: string | null, nextCursor: string | null = null) =>
  ({ data, nextCursor, backwardsCursor })
const withHistory = (initialTurnsPage: ReturnType<typeof savedPage>, active = false) => ({
  ...resume('a'), initialTurnsPage, thread: active ? { ...thread('a'), status: { type: 'active', activeFlags: [] } } : thread('a'),
})
const itemPage = (turnId: string, items: ReturnType<typeof savedAgent>[], complete = true) => ({
  data: items.map(item => ({ turnId, item, startedAtMs: null, completedAtMs: complete ? Date.now() : null })),
  nextCursor: null,
})
const historyCalls = (socket: MockTransport) => socket.sent.filter(frame =>
  frame.method === 'thread/resume' || frame.method?.startsWith('thread/turns/') || frame.method?.startsWith('thread/items/'))
const called = (socket: MockTransport, method: string, count = 1) =>
  vi.waitFor(() => expect(socket.sent.filter(frame => frame.method === method)).toHaveLength(count))
const emitItem = (socket: MockTransport, turnId: string, item: ReturnType<typeof savedAgent>) =>
  socket.receive({ method: 'item/completed', params: { threadId: 'a', turnId, item } })
const emitTurn = (socket: MockTransport, turn: ReturnType<typeof savedTurn>) =>
  socket.receive({ method: 'turn/completed', params: { threadId: 'a', turn } })

async function openHistory(fixture: ReturnType<typeof setup>, page: ReturnType<typeof savedPage>) {
  const socket = await fixture.initialize()
  const opening = fixture.app.select('a')
  socket.reply('thread/resume', withHistory(page))
  await opening
  return socket
}

test.each(['success', 'failure'] as const)('reads one fresh item list after an in-progress read ends in %s', async outcome => {
  const fixture = setup()
  const { app } = fixture
  const turnId = 'running'
  const socket = await openHistory(fixture, savedPage([savedTurn(turnId, 'inProgress', [])], 'boundary'))
  app.setVisibleHistoryTurns([turnId])
  await called(socket, 'thread/items/list')
  socket.receive({ method: 'item/agentMessage/delta', params: { threadId: 'a', turnId, itemId: 'fragment', delta: 'Draft' } })
  const answer = { ...savedAgent('final', 'Final answer'), phase: 'final_answer' }
  const completion = savedTurn(turnId, 'completed', [answer])
  emitTurn(socket, completion)
  emitTurn(socket, completion)
  expect(historyCalls(socket).filter(frame => frame.method === 'thread/items/list')).toHaveLength(1)
  const fail = () => socket.receive({ id: historyCalls(socket).at(-1)!.id, error: { code: -32001, message: 'fixture' } })
  if (outcome === 'failure') fail()
  else socket.reply('thread/items/list', itemPage(turnId, [savedAgent('fragment', 'Stale body')]))
  await called(socket, 'thread/items/list', 2)
  const view = app.active!.turns.get(turnId)!
  expect(view.items.get('fragment')).toMatchObject({ completed: false, delta: 'Draft' })

  socket.reply('thread/items/list', { ...itemPage(turnId, [savedAgent('first')]), nextCursor: 'next' })
  await called(socket, 'thread/items/list', 3)
  expect(view.items.has('first')).toBe(false)
  expect(view.items.has('fragment')).toBe(true)
  fail()
  await vi.waitFor(() => expect(view.itemsRead).toBe('error'))
  expect([...view.items.keys()]).toEqual(['fragment', 'final'])

  app.retryHistoryItems(turnId)
  await called(socket, 'thread/items/list', 4)
  socket.reply('thread/items/list', { ...itemPage(turnId, [savedAgent('first')]), nextCursor: 'next' })
  await called(socket, 'thread/items/list', 5)
  socket.reply('thread/items/list', itemPage(turnId, [answer]))
  await vi.waitFor(() => expect(view.itemsRead).toBe('loaded'))
  expect([...view.items.keys()]).toEqual(['first', 'final'])
  emitTurn(socket, completion)
  expect(view.itemOrderConfirmed).toBe(true)
  expect(historyCalls(socket).filter(frame => frame.method === 'thread/items/list').map(frame => frame.params)).toMatchObject(
    [null, null, 'next', null, 'next'].map(cursor => ({ turnId, cursor })),
  )
})

test('verifies a live completion without a saved summary through the legacy full turn read', async () => {
  const fixture = setup()
  const socket = await openHistory(fixture, savedPage([], null))
  const turnId = 'live'
  socket.receive({ method: 'item/started', params: { threadId: 'a', turnId, item: savedAgent('fragment', '') } })
  const completion = savedTurn(turnId, 'completed', [savedAgent('final')])
  emitTurn(socket, completion)
  await called(socket, 'thread/items/list')
  socket.receive({ id: historyCalls(socket).at(-1)!.id, error: { code: -32601, message: 'fixture' } })
  await called(socket, 'thread/turns/list')
  socket.reply('thread/turns/list', savedPage([completion], null))
  await called(socket, 'thread/turns/list', 2)
  const view = fixture.app.active!.turns.get(turnId)!
  socket.reply('thread/turns/list', savedPage([{ ...completion, itemsView: 'full', status: 'inProgress' }], null))
  await vi.waitFor(() => expect(view.itemsRead).toBe('error'))
  expect(view.items.has('fragment')).toBe(true)

  fixture.app.retryHistoryItems(turnId)
  await called(socket, 'thread/turns/list', 3)
  socket.reply('thread/turns/list', savedPage([completion], 'exact'))
  await called(socket, 'thread/turns/list', 4)
  socket.reply('thread/turns/list', savedPage([{ ...completion, itemsView: 'full' }], null))
  await vi.waitFor(() => expect(view.itemsRead).toBe('loaded'))
  expect([...view.items.keys()]).toEqual(['final'])
  expect(historyCalls(socket).filter(frame => frame.method === 'thread/turns/list').map(frame => frame.params)).toMatchObject([
    { cursor: null, limit: 1, itemsView: 'summary' },
    { cursor: null, limit: 1, itemsView: 'full' },
    { cursor: null, limit: 1, itemsView: 'summary' },
    { cursor: 'exact', limit: 1, itemsView: 'full' },
  ])
})

test('uses only the reconnect summary when unchanged after loading older history', async () => {
  const fixture = setup()
  const newest = savedTurn('newest')
  const socket = await openHistory(fixture, savedPage([newest], 'latest-boundary', 'older-page'))
  const older = fixture.app.loadOlder()
  socket.reply('thread/turns/list', savedPage([savedTurn('older')], 'different-boundary', 'oldest-page'))
  await older
  fixture.app.draft = 'Retained draft'
  socket.disconnect()

  const reconnected = await fixture.initialize({ resumed: withHistory(savedPage([newest], 'new-boundary', 'older-page')) })
  expect(historyCalls(reconnected)).toMatchObject([{
    method: 'thread/resume', params: { threadId: 'a', excludeTurns: true,
      initialTurnsPage: { limit: 1, sortDirection: 'desc', itemsView: 'summary' } },
  }])
  expect([...fixture.app.active!.turns.keys()]).toEqual(['older', 'newest'])
  expect(fixture.app.active?.latestHistory?.cursor).toBe('new-boundary')
  expect(fixture.app.active?.cursor).toBe('oldest-page')
  expect(fixture.app.draft).toBe('Retained draft')
})

test('verifies the saved boundary and paginates more than 25 additional turns in ascending order', async () => {
  const fixture = setup()
  const boundary = savedTurn('saved')
  const socket = await openHistory(fixture, savedPage([boundary], 'boundary', 'past'))
  socket.disconnect()
  const newTurns = Array.from({ length: 28 }, (_, index) => savedTurn(`new-${index}`))
  const connecting = fixture.initialize({ resumed: withHistory(savedPage([newTurns[27]], 'new-boundary', 'new-past')) })
  const replacement = fixture.sockets.at(-1)!
  await called(replacement, 'thread/turns/list')
  replacement.reply('thread/turns/list', savedPage([boundary, ...newTurns.slice(0, 24)], null, 'continuation'))
  await called(replacement, 'thread/turns/list', 2)
  emitItem(replacement, 'arrived-live', savedAgent('live', 'Live after summary'))
  emitTurn(replacement, savedTurn('arrived-live'))
  replacement.reply('thread/turns/list', savedPage(newTurns.slice(23), null))
  await connecting

  expect(historyCalls(replacement).slice(1)).toMatchObject([
    { method: 'thread/turns/list', params: { cursor: 'boundary', sortDirection: 'asc', itemsView: 'summary' } },
    { method: 'thread/turns/list', params: { cursor: 'continuation', sortDirection: 'asc', itemsView: 'summary' } },
  ])
  expect([...fixture.app.active!.turns.keys()]).toEqual(['saved', ...newTurns.map(turn => turn.id), 'arrived-live'])
  expect(fixture.app.active?.cursor).toBe('past')
  expect(fixture.app.active?.latestHistory?.id).toBe('new-27')
})

test.each(['history first', 'completion first', 'invalid item anchor'] as const)(
  'reconciles body replacements from the last saved Item when %s', async order => {
    const fixture = setup()
    const partial = savedTurn('running', 'inProgress', [savedAgent('A'), savedAgent('C', 'Old summary')])
    const socket = await openHistory(fixture, savedPage([partial], 'boundary'))
    fixture.app.setVisibleHistoryTurns(['running'])
    socket.receive({ method: 'item/agentMessage/delta', params: { threadId: 'a', turnId: 'running', itemId: 'C', delta: ' old fragment' } })
    // The list sees C's saved completion before the browser receives the completion event.
    socket.reply('thread/items/list', itemPage('running', [savedAgent('A'), savedAgent('B'), savedAgent('C', 'Saved body')]))
    await vi.waitFor(() => expect(fixture.app.active?.turns.get('running')?.savedItemAnchor).toBe('B'))
    emitItem(socket, 'running', savedAgent('live-only'))
    socket.disconnect()

    const result = savedTurn('running', 'completed', [savedAgent('A'), savedAgent('D')])
    const connecting = fixture.initialize({ resumed: withHistory(savedPage([result], 'confirmed')) })
    const replacement = fixture.sockets.at(-1)!
    await called(replacement, 'thread/items/list')
    expect(fixture.app.active?.turns.get('running')?.items.get('C')?.delta).toBe(' old fragment')
    const item = savedAgent('C', 'Completed body')
    if (order === 'completion first') {
      emitItem(replacement, 'running', item)
      emitTurn(replacement, result)
    }
    if (order === 'invalid item anchor') {
      replacement.receive({ id: historyCalls(replacement).at(-1)!.id,
        error: { code: -32602, message: 'cursor.itemId does not identify an item in the requested history scope' } })
      await called(replacement, 'thread/items/list', 2)
    }
    replacement.reply('thread/items/list', itemPage('running', [
      ...(order === 'invalid item anchor' ? [savedAgent('A')] : []),
      order === 'completion first' ? savedAgent('C', 'Slower saved body') : item,
      savedAgent('D'),
    ]))
    await connecting
    if (order === 'history first') emitItem(replacement, 'running', item)

    const calls = historyCalls(replacement).slice(1)
    expect(calls).toMatchObject([
      { method: 'thread/items/list', params: { turnId: 'running', cursor: { type: 'item', itemId: 'B' } } },
      ...(order === 'invalid item anchor' ? [{ method: 'thread/items/list', params: { turnId: 'running', cursor: null } }] : []),
    ])
    const items = fixture.app.active!.turns.get('running')!.items
    expect([...items.keys()]).toEqual(order === 'invalid item anchor' ? ['A', 'C', 'D'] : ['A', 'B', 'C', 'D'])
    expect(items.get('C')).toMatchObject({ delta: '', completed: true, item: { text: 'Completed body' } })
  },
)

test('verifies older review parents and children without fetching surrounding completed Items', async () => {
  const fixture = setup()
  const newest = savedTurn('latest')
  const parent = savedTurn('review', 'inProgress')
  const child = savedTurn('delegate', 'inProgress', [], parent.id)
  const surrounding = savedTurn('surrounding')
  const socket = await openHistory(fixture, savedPage([newest, surrounding, child, parent], 'boundary'))
  socket.disconnect()
  const connecting = fixture.initialize({ resumed: withHistory(savedPage([newest], 'new-boundary', 'older-targets')) })
  const replacement = fixture.sockets.at(-1)!
  await called(replacement, 'thread/turns/list')
  replacement.reply('thread/turns/list', savedPage([
    surrounding, { ...child, status: 'completed' }, { ...parent, status: 'completed' },
  ], 'irrelevant'))
  await called(replacement, 'thread/items/list')
  replacement.reply('thread/items/list', itemPage('delegate', [savedAgent('findings')]))
  await called(replacement, 'thread/items/list', 2)
  replacement.reply('thread/items/list', itemPage('review', [savedAgent('review-ended')]))
  await connecting

  expect(historyCalls(replacement).slice(1)).toMatchObject([
    { method: 'thread/turns/list', params: { cursor: 'older-targets', sortDirection: 'desc', itemsView: 'summary' } },
    { method: 'thread/items/list', params: { turnId: 'delegate', cursor: null } },
    { method: 'thread/items/list', params: { turnId: 'review', cursor: null } },
  ])
  expect([...fixture.app.active!.turns.values()].map(turn => [turn.id, turn.status, [...turn.items.keys()]])).toEqual([
    ['review', 'completed', ['review-ended']], ['delegate', 'completed', ['findings']],
    ['surrounding', 'completed', ['surrounding']], ['latest', 'completed', ['latest']],
  ])
})

test.each(['invalid cursor', 'mismatched boundary'])('recovers a rewind after a %s', async reason => {
  const fixture = setup()
  const retained = savedTurn('retained')
  const socket = await openHistory(fixture, savedPage([savedTurn('discarded'), retained], 'removed-cursor', 'past'))
  socket.disconnect()
  const connecting = fixture.initialize({ resumed: withHistory(savedPage([retained], 'rewound')) })
  const replacement = fixture.sockets.at(-1)!
  await called(replacement, 'thread/turns/list')
  if (reason === 'invalid cursor') replacement.receive({ id: historyCalls(replacement).at(-1)!.id,
    error: { code: -32600, message: 'invalid cursor: position outside thread lineage' } })
  else replacement.reply('thread/turns/list', savedPage([retained], 'rewound'))
  await called(replacement, 'thread/turns/list', 2)
  replacement.reply('thread/turns/list', savedPage([retained], 'recovered', 'past'))
  await connecting

  expect(historyCalls(replacement).slice(1)).toMatchObject([
    { method: 'thread/turns/list', params: { cursor: 'removed-cursor', sortDirection: 'asc' } },
    { method: 'thread/turns/list', params: { cursor: null, sortDirection: 'desc' } },
  ])
  expect([...fixture.app.active!.turns.keys()]).toEqual(['retained'])
  expect(fixture.app.active?.latestHistory?.cursor).toBe('recovered')
})

test('re-disconnection during synchronization retains the checkpoint, body and draft for retry', async () => {
  const fixture = setup()
  const partial = savedTurn('running', 'inProgress', [savedAgent('partial', 'Text before disconnect')])
  const socket = await openHistory(fixture, savedPage([partial], 'old-boundary'))
  fixture.app.draft = 'Preserved'
  socket.disconnect()
  const newer = savedTurn('more')
  const answered = savedTurn('running', 'completed', [savedAgent('answer', 'Final answer')])
  const resumed = withHistory(savedPage([newer], 'new-boundary', 'past'))
  const connecting = fixture.initialize({ resumed, demandCatalog: false })
  const interrupted = fixture.sockets.at(-1)!
  await called(interrupted, 'thread/turns/list')
  interrupted.reply('thread/turns/list', savedPage([answered, newer], null))
  await called(interrupted, 'thread/items/list')
  // Start replacement before the earlier connection's history reply.
  interrupted.disconnect()
  const retrying = fixture.initialize({ resumed })
  const retry = fixture.sockets.at(-1)!
  await called(retry, 'thread/turns/list')
  expect(fixture.app.active?.latestHistory?.cursor).toBe('old-boundary')
  expect(fixture.app.active?.turns.get('running')?.items.get('partial')?.item).toMatchObject({ text: 'Text before disconnect' })
  retry.reply('thread/turns/list', savedPage([answered, newer], null))
  await called(retry, 'thread/items/list')
  retry.reply('thread/items/list', itemPage('running', answered.items))
  await retrying
  await connecting

  expect(historyCalls(retry).slice(1)).toMatchObject([
    { method: 'thread/turns/list', params: { cursor: 'old-boundary', sortDirection: 'asc' } },
    { method: 'thread/items/list', params: { turnId: 'running', cursor: null } },
  ])
  expect([...fixture.app.active!.turns.get('running')!.items.keys()]).toEqual(['answer'])
  expect(fixture.app.active?.latestHistory?.cursor).toBe('new-boundary')
  expect(fixture.app.draft).toBe('Preserved')
})

test('keeps a streamed body until delayed saved Items are available after completion', async () => {
  const fixture = setup()
  const running = savedTurn('running', 'inProgress', [savedAgent('A')])
  const socket = await openHistory(fixture, savedPage([running], 'old-cursor'))
  fixture.app.setVisibleHistoryTurns(['running'])
  socket.reply('thread/items/list', itemPage('running', running.items))
  await vi.waitFor(() => expect(fixture.app.active?.turns.get('running')?.savedItemAnchor).toBe('A'))
  const delta = (on: MockTransport, text: string) => on.receive({
    method: 'item/agentMessage/delta', params: { threadId: 'a', turnId: 'running', itemId: 'B', delta: text },
  })
  delta(socket, 'Before the drop')
  socket.disconnect()

  const connecting = fixture.initialize({ resumed: withHistory(savedPage([running], 'same-turn'), true) })
  const replacement = fixture.sockets.at(-1)!
  await called(replacement, 'thread/items/list')
  fixture.app.setVisibleHistoryTurns([])
  delta(replacement, 'After the drop')
  replacement.reply('thread/items/list', itemPage('running', []))
  await connecting
  expect(fixture.app.active?.turns.get('running')?.items.get('B')?.delta).toBe('Before the drop')

  emitTurn(replacement, savedTurn('running', 'completed', []))
  await called(replacement, 'thread/items/list', 2)
  replacement.reply('thread/items/list', itemPage('running', [savedAgent('A'), savedAgent('B', 'Canonical body')]))
  await vi.waitFor(() => expect(fixture.app.active?.turns.get('running')?.items.get('B')?.item)
    .toMatchObject({ text: 'Canonical body' }))
  expect(historyCalls(replacement).slice(1)).toMatchObject([{ type: 'item', itemId: 'A' }, null].map(cursor => ({
    method: 'thread/items/list', params: { turnId: 'running', cursor },
  })))
  expect(fixture.app.active?.turns.get('running')?.items.get('B')?.delta).toBe('')
})

test('keeps a fragment through a failed reconnect read and verifies it with a fresh item list', async () => {
  const fixture = setup()
  const running = savedTurn('running', 'inProgress', [savedAgent('first')])
  const socket = await openHistory(fixture, savedPage([running], 'previous'))
  const delta = { threadId: 'a', turnId: running.id, itemId: 'fragment', delta: 'Preserved draft' }
  socket.receive({ method: 'item/agentMessage/delta', params: delta })
  socket.disconnect()

  const connecting = fixture.initialize({ resumed: withHistory(savedPage([running], 'confirmed'), true) })
  const replacement = fixture.sockets.at(-1)!
  await called(replacement, 'thread/items/list')
  const answer = savedAgent('final')
  emitTurn(replacement, savedTurn(running.id, 'completed', [answer]))
  replacement.receive({ id: historyCalls(replacement).at(-1)!.id, error: { code: -32001, message: 'fixture' } })
  await connecting
  await called(replacement, 'thread/items/list', 2)
  const view = fixture.app.active!.turns.get(running.id)!
  expect(view.items.get('fragment')).toMatchObject({ completed: false, delta: delta.delta })
  replacement.reply('thread/items/list', itemPage(running.id, [...running.items, answer]))
  await vi.waitFor(() => expect([...view.items.keys()]).toEqual(['first', 'final']))
})

test('keeps the saved checkpoint after a history timeout and retries from the same cursor', async () => {
  const fixture = setup()
  const boundary = savedTurn('saved')
  const socket = await openHistory(fixture, savedPage([boundary], 'old-cursor'))
  fixture.app.draft = 'Keep my draft'
  socket.disconnect()
  vi.useFakeTimers()
  try {
    const newest = savedTurn('newest')
    const resumed = withHistory(savedPage([newest], 'new-cursor'))
    const connecting = fixture.initialize({ resumed, demandCatalog: false })
    const replacement = fixture.sockets.at(-1)!
    await vi.advanceTimersByTimeAsync(50)
    expect(historyCalls(replacement).at(-1)?.params).toMatchObject({ cursor: 'old-cursor' })
    await vi.advanceTimersByTimeAsync(30_000)
    await connecting
    expect(fixture.app.active?.ready).toBe(false)
    expect(fixture.app.active?.latestHistory?.cursor).toBe('old-cursor')
    expect([...fixture.app.active!.turns.keys()]).toEqual(['saved'])
    expect(fixture.app.draft).toBe('Keep my draft')

    const retry = fixture.app.select('a')
    replacement.reply('thread/resume', resumed)
    await vi.advanceTimersByTimeAsync(50)
    expect(historyCalls(replacement).at(-1)?.params).toMatchObject({ cursor: 'old-cursor' })
    replacement.reply('thread/turns/list', savedPage([boundary, newest], null))
    await retry
    expect(fixture.app.active?.ready).toBe(true)
    expect(fixture.app.active?.latestHistory?.cursor).toBe('new-cursor')
    expect([...fixture.app.active!.turns.keys()]).toEqual(['saved', 'newest'])
  } finally {
    vi.useRealTimers()
  }
})

test('legacy reconnect retrieves a single full Turn for an older incomplete target', async () => {
  const fixture = setup()
  const latest = savedTurn('latest')
  const neighbor = savedTurn('neighbor')
  const older = savedTurn('older-running', 'inProgress', [])
  const completed = savedTurn(older.id)
  const socket = await openHistory(fixture, savedPage([latest, neighbor, older], 'boundary'))
  socket.disconnect()
  const connecting = fixture.initialize({ resumed: withHistory(savedPage([latest], 'confirmed', 'older-page')) })
  const replacement = fixture.sockets.at(-1)!
  await called(replacement, 'thread/turns/list')
  replacement.reply('thread/turns/list', savedPage([neighbor, completed], null))
  await called(replacement, 'thread/items/list')
  replacement.receive({ id: historyCalls(replacement).at(-1)!.id,
    error: { code: -32601, message: 'thread/items/list is not supported yet' } })
  await called(replacement, 'thread/turns/list', 2)
  replacement.reply('thread/turns/list', savedPage([neighbor], null, 'target'))
  await called(replacement, 'thread/turns/list', 3)
  replacement.reply('thread/turns/list', savedPage([completed], 'exact'))
  await called(replacement, 'thread/turns/list', 4)
  replacement.reply('thread/turns/list', savedPage([{ ...completed, itemsView: 'full', items: [savedAgent('full')] }], null))
  await connecting

  expect(historyCalls(replacement).slice(1)).toMatchObject([
    { method: 'thread/turns/list', params: { cursor: 'older-page', limit: 25, itemsView: 'summary' } },
    { method: 'thread/items/list', params: { turnId: older.id } },
    { method: 'thread/turns/list', params: { cursor: 'older-page', limit: 1, itemsView: 'summary' } },
    { method: 'thread/turns/list', params: { cursor: 'target', limit: 1, itemsView: 'summary' } },
    { method: 'thread/turns/list', params: { cursor: 'exact', sortDirection: 'asc', limit: 1, itemsView: 'full' } },
  ])
  expect([...fixture.app.active!.turns.get(older.id)!.items.keys()]).toEqual(['full'])
  expect([...fixture.app.active!.turns.get(neighbor.id)!.items.keys()]).toEqual([neighbor.id])
})

const validDirectory = { isDirectory: true, isFile: false, isSymlink: false, createdAtMs: 0, modifiedAtMs: 0 }

test.each(['send', 'legacy automatic', 'empty', 'navigated', 'different cwd', 'read-only',
  'wrong provider', 'wrong model', 'wrong effort'] as const)(
  'handles the created draft and first-send intent for %s', async outcome => {
    const { app, initialize } = setup()
    const socket = await initialize()
    const opening = app.select('a')
    socket.reply('thread/resume', resume('a'))
    await opening
    app.draft = 'Original draft'
    await vi.waitFor(() => expect(app.newThreadCatalog()?.status).toBe('ready'))
    let current = true
    const first = { text: 'First message', send: outcome !== 'empty', transferred: vi.fn(), failed: vi.fn() }
    const legacyAutomatic = outcome === 'legacy automatic'
    const creating = app.create('/workspace', undefined, { modelId: fastModel.id, effort: legacyAutomatic ? null : 'medium' },
      () => current, first)
    await app.create('/workspace', undefined, {}, () => true, first)
    socket.reply('fs/getMetadata', validDirectory)
    await vi.waitFor(() => expect(socket.sent.at(-1)?.method).toBe('thread/start'))
    if (outcome === 'navigated') current = false
    socket.reply('thread/start', {
      thread: { ...thread('created'), cwd: outcome === 'different cwd' ? '/other' : '/workspace',
        canAcceptDirectInput: outcome !== 'read-only' },
      modelProvider: outcome === 'wrong provider' ? 'other' : 'fixture-provider',
      model: outcome === 'wrong model' ? otherModel.model : fastModel.model,
      reasoningEffort: legacyAutomatic || outcome === 'wrong effort' ? 'low' : 'medium',
    })
    await creating
    expect(first.transferred).toHaveBeenCalledOnce()
    expect(first.failed).not.toHaveBeenCalled()
    if (outcome === 'navigated') {
      expect(app.activeId).toBe('a')
      expect(app.draft).toBe('Original draft')
      await app.select('created')
    }
    expect(app.activeId).toBe('created')
    const requests = socket.sent.filter(frame => ['fs/getMetadata', 'thread/start', 'turn/start'].includes(frame.method ?? ''))
    if (outcome === 'send' || legacyAutomatic) {
      expect(app.draft).toBe('')
      app.draft = 'First message'
      expect(requests.map(frame => frame.method)).toEqual(['fs/getMetadata', 'thread/start', 'turn/start'])
      if (legacyAutomatic) expect(requests[1].params).not.toHaveProperty('config')
      expect(requests[2].params).toMatchObject({
        threadId: 'created', input: [{ type: 'text', text: 'First message' }],
      })
      expect(requests[2].params).not.toHaveProperty('model')
      expect(requests[2].params).not.toHaveProperty('effort')
      socket.reply('turn/start', { turn: { id: 'first', status: 'inProgress', items: [] } })
      await vi.waitFor(() => expect(app.submitting.size).toBe(0))
      expect(app.draft).toBe('First message')
    } else {
      expect(app.draft).toBe('First message')
      expect(requests.map(frame => frame.method)).toEqual(['fs/getMetadata', 'thread/start'])
      if (outcome !== 'empty') expect(app.newThreadFeedback).toContain('Conversation created.')
    }
    await app.select('a')
    expect(app.draft).toBe('Original draft')
  },
)

test.each(['directory', 'rejected creation', 'unknown creation', 'lost creation',
  'rejected send', 'unknown send', 'lost send'] as const)(
  'preserves the first message and prevents replay after %s', async outcome => {
    const { app, initialize } = setup()
    const socket = await initialize()
    const first = { text: 'First message', send: true, transferred: vi.fn(), failed: vi.fn() }
    const creating = app.create('/workspace', undefined, {}, () => true, first)
    socket.reply('fs/getMetadata', { ...validDirectory, isDirectory: outcome !== 'directory' })
    const reject = (method: string) => {
      const id = socket.sent.findLast(frame => frame.method === method)?.id
      socket.receive({ id, error: { code: -32602, message: 'Rejected' } })
    }
    const count = (method: string) => socket.sent.filter(frame => frame.method === method).length
    if (outcome === 'directory') {
      await creating
      expect(first.failed).toHaveBeenCalledWith(expect.stringContaining('must be a directory'))
      expect(count('thread/start')).toBe(0)
    } else {
      await vi.waitFor(() => expect(count('thread/start')).toBe(1))
      if (outcome === 'rejected creation') reject('thread/start')
      else if (outcome === 'unknown creation') socket.reply('thread/start', {})
      else if (outcome === 'lost creation') socket.disconnect()
      else socket.reply('thread/start', {
        thread: { ...thread('created'), cwd: '/workspace' }, modelProvider: 'fixture-provider',
      })
      await creating
    }
    if (!outcome.endsWith('send')) {
      expect(first.transferred).not.toHaveBeenCalled()
      expect(first.failed).toHaveBeenCalledOnce()
      expect(count('turn/start')).toBe(0)
      if (outcome === 'unknown creation') {
        expect(app.threadStartUnconfirmed).toBe(true)
        await app.create('/workspace', undefined, {}, () => true, first)
        expect(count('thread/start')).toBe(1)
      }
    } else {
      expect(first.transferred).toHaveBeenCalledOnce()
      expect(count('turn/start')).toBe(1)
      if (outcome === 'rejected send') reject('turn/start')
      else if (outcome === 'unknown send') socket.reply('turn/start', {})
      else socket.disconnect()
      await vi.waitFor(() => expect(app.newThreadFeedback).toContain(outcome === 'rejected send'
        ? 'Could not send the first message' : 'Could not confirm the first message'))
      expect(app.draft).toBe('')
      expect(app.stashedMessage?.body).toBe('First message')
      expect(app.uncertainSubmission).toBe(outcome !== 'rejected send')
    }
    if (outcome.startsWith('lost') || outcome.startsWith('unknown')) {
      const replacement = await initialize({ listed: outcome.endsWith('send') ? [thread('created')] : [] })
      expect(replacement.sent.some(frame => frame.method === 'thread/start' || frame.method === 'turn/start')).toBe(false)
    }
  },
)

for (const secondOutcome of ['success', 'failure']) test(`retains per-thread management failures after a concurrent ${secondOutcome} and clears only the retried target`, async () => {
  const { app, initialize } = setup()
  const socket = await initialize()
  for (const id of ['a', 'b']) app.threadLists.setReadState(id, unreadReceipt)
  const first = app.manageThread('a', 'read')
  const firstRequest = readUpdates(socket).at(-1)!
  const second = app.manageThread('b', 'read')
  const secondRequest = readUpdates(socket).at(-1)!
  const reject = async (id: string, requestId: string | number | undefined, pending: Promise<unknown>) => {
    socket.receive({ id: requestId, error: { code: -32603, message: 'Fixture rejection' } })
    await vi.waitFor(() => expect(socket.sent.some(frame => frame.method === 'thread/read'
      && (frame.params as { threadId?: string } | undefined)?.threadId === id)).toBe(true))
    const read = socket.sent.findLast(frame => frame.method === 'thread/read'
      && (frame.params as { threadId?: string } | undefined)?.threadId === id)!
    socket.receive({ id: read.id, result: { thread: thread(id), readState: unreadReceipt } })
    await pending
  }
  if (secondOutcome === 'failure') await reject('b', secondRequest.id, second)
  else {
    socket.receive({ id: secondRequest.id, result: { readState: { firstUnread: null, revision: 'b-read' } } })
    await second
  }
  await reject('a', firstRequest.id, first)
  expect(app.threadActionErrors.get('a')).toMatchObject({ action: 'read', message: expect.stringContaining('Could not confirm') })
  expect(app.threadActionErrors.has('b')).toBe(secondOutcome === 'failure')
  const retry = app.manageThread('a', 'read')
  expect(app.threadActionErrors.has('a')).toBe(false)
  expect(app.threadActionErrors.has('b')).toBe(secondOutcome === 'failure')
  socket.reply('thread/readState/update', { readState: { firstUnread: null, revision: 'a-read' } })
  await retry
  expect(app.threadActionErrors.size).toBe(secondOutcome === 'failure' ? 1 : 0)
  expect(readUpdates(socket)).toHaveLength(3)
  await initialize({ endpoint: 'ws://errors.example/codex' })
  expect(app.threadActionErrors.size).toBe(0)
})
