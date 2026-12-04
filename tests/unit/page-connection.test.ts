import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { reconnectOnPageReturn } from '../../src/page-connection.ts'
import { AppState } from '../../src/state/app.ts'
import { WebSocketOpenError } from '../../src/transport/websocket.ts'

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

test('a superseded startup failure never reaches the UI', async () => {
  const fail: ((error: Error) => void)[] = []
  const app = new AppState(() => ({
    connect(events) {
      const opening = Promise.withResolvers<void>()
      fail.push(error => {
        opening.reject(error)
        events.disconnected(error)
      })
      return opening.promise
    },
    close() {},
    send() {},
  }))
  const changes: string[] = []
  app.subscribe(({ type }) => changes.push(type))

  const initial = app.connect('initial')
  const reconnect = app.connect('reconnect')
  fail[0](new WebSocketOpenError('timeout', 'Old WebSocket timed out.'))
  await initial
  expect(app.connection).toBe('connecting')
  expect(app.error).toBe('')

  fail[1](new WebSocketOpenError('failed', 'New WebSocket failed.'))
  await reconnect
  expect(app.connection).toBe('disconnected')
  expect(app.error).toContain('New WebSocket failed.')
  expect(changes).not.toContain('defaultWebSocketOpenFailure')
})

function setup(connection: AppState['connection'], visibilityState: DocumentVisibilityState = 'visible') {
  type Listener = Parameters<AppState['subscribe']>[0]
  const listeners = new Set<Listener>()
  const document = Object.assign(new EventTarget(), { visibilityState })
  const window = new EventTarget()
  const app = {
    connection,
    connect: vi.fn(async () => { transition('connecting') }),
    subscribe(listener: Listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
  function transition(status: typeof connection) {
    app.connection = status
    for (const listener of listeners) listener({ type: 'threads' })
  }
  function visibility(state: DocumentVisibilityState) {
    document.visibilityState = state
    document.dispatchEvent(new Event('visibilitychange'))
  }
  function pageShow(persisted: boolean) {
    window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted }))
  }
  reconnectOnPageReturn(app, document, window)
  return { app, visibility, transition, pageShow, window, listeners }
}

test('a disconnected tab connects immediately and only once per hidden-to-visible return', async () => {
  const { app, visibility, transition, pageShow } = setup('disconnected')
  pageShow(false)
  visibility('visible')
  expect(app.connect).not.toHaveBeenCalled()

  visibility('hidden')
  visibility('visible')
  expect(app.connect).toHaveBeenCalledTimes(1)
  transition('disconnected')
  visibility('visible')
  await Promise.resolve()
  expect(app.connect).toHaveBeenCalledTimes(1)

  visibility('hidden')
  visibility('visible')
  expect(app.connect).toHaveBeenCalledTimes(2)
})

test('a connected tab reconnects once if the original socket drops inside the window', async () => {
  const { app, visibility, transition, listeners } = setup('connected', 'hidden')
  visibility('visible')
  vi.advanceTimersByTime(4_999)
  expect(app.connect).not.toHaveBeenCalled()
  transition('disconnected')
  await Promise.resolve()
  expect(app.connect).toHaveBeenCalledTimes(1)
  expect(listeners.size).toBe(0)

  transition('connected')
  transition('disconnected')
  await Promise.resolve()
  expect(app.connect).toHaveBeenCalledTimes(1)
})

test.each([
  ['the window expires', () => vi.advanceTimersByTime(5_000)],
  ['the close arrives after a sleep with delayed timers', () => vi.setSystemTime(Date.now() + 5_001)],
])('a connected tab does not reconnect after %s', async (_, advance) => {
  const { app, visibility, transition } = setup('connected', 'hidden')
  visibility('visible')
  advance()
  transition('disconnected')
  await Promise.resolve()
  expect(app.connect).not.toHaveBeenCalled()
})

test('a return during connection setup lets it finish without arming a retry', async () => {
  const { app, visibility, transition } = setup('connecting', 'hidden')
  visibility('visible')
  expect(app.connect).not.toHaveBeenCalled()
  transition('connected')
  transition('disconnected')
  await Promise.resolve()
  expect(app.connect).not.toHaveBeenCalled()
})

test('re-hiding cancels even a queued reconnect and starts a fresh return', async () => {
  const { app, visibility, transition, listeners } = setup('connected', 'hidden')
  visibility('visible')
  transition('disconnected')
  visibility('hidden')
  await Promise.resolve()
  expect(app.connect).not.toHaveBeenCalled()
  expect(listeners.size).toBe(0)
  visibility('visible')
  expect(app.connect).toHaveBeenCalledTimes(1)
})

test('an explicit connection cancels the old return window, including a queued retry', async () => {
  const { app, visibility, transition, listeners } = setup('connected', 'hidden')
  visibility('visible')
  transition('disconnected')
  await app.connect()
  expect(listeners.size).toBe(0)
  transition('connected')
  transition('disconnected')
  await Promise.resolve()
  expect(app.connect).toHaveBeenCalledTimes(1)
})

test.each(['visibility first', 'pageshow first'])('BFCache restoration shares one attempt with visibility change when %s', async order => {
  const { app, visibility, transition, pageShow, window } = setup('connected')
  window.dispatchEvent(new Event('pagehide'))
  visibility('hidden')
  transition('disconnected')
  if (order === 'visibility first') visibility('visible')
  else pageShow(true)
  expect(app.connect).toHaveBeenCalledTimes(1)
  // A fast failure before the second lifecycle event still consumes the attempt.
  transition('disconnected')
  if (order === 'visibility first') pageShow(true)
  else visibility('visible')
  await Promise.resolve()
  expect(app.connect).toHaveBeenCalledTimes(1)
})

test('persisted pageshow still restores a session that appears connected', () => {
  const { app, pageShow } = setup('connected')
  pageShow(true)
  expect(app.connect).toHaveBeenCalledTimes(1)
})
