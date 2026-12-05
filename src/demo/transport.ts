import type { ClientRequest, Results, ServerNotification } from '../protocol/generated/mvp.ts'
import type { ThreadResumeResponse } from '../protocol/generated/v2/ThreadResumeResponse.ts'
import type { Turn } from '../protocol/generated/v2/Turn.ts'
import type { Transport, TransportEvents } from '../transport/websocket.ts'
import { agent, answerDeltas, answerId, cwd, project, question, sampleThread, savedTurns, scriptedTurnId, threadIds, user } from './scenario.ts'

const [threadId] = threadIds
const page = <T>(data: T[]) => ({ data, nextCursor: null, backwardsCursor: null })
const chunkDelay = 550

export class DemoTransport implements Transport {
  private events?: TransportEvents
  private timer?: ReturnType<typeof setTimeout>
  private scriptedTurn?: Turn

  async connect(events: TransportEvents) { this.events = events }

  close() {
    this.events = undefined
    clearTimeout(this.timer)
  }

  send(raw: string) {
    // The only sender is the page's RPC client. Unsupported operations never leave this transport.
    const request = JSON.parse(raw) as ClientRequest
    if (request.id === undefined) return
    const events = this.events
    const emit = (frame: object) => queueMicrotask(() => {
      if (events && this.events === events) events.message(JSON.stringify(frame))
    })
    const reject = (code: number, message: string) => emit({ id: request.id, error: { code, message } })
    const reply = <M extends ClientRequest['method']>(method: M, result: Results[M]) => emit({ id: request.id, result })
    const running = this.scriptedTurn?.status === 'inProgress'
    const thread = (id: string) => sampleThread(id, id === threadId && running)
    const turns = (id: string) => [...savedTurns(id), ...(id === threadId && this.scriptedTurn ? [this.scriptedTurn] : [])]
    const known = (id: string) => threadIds.some(candidate => candidate === id)

    switch (request.method) {
      case 'initialize':
        return reply(request.method, { userAgent: 'codex-webui-demo', codexHome: '/demo',
          platformFamily: 'browser', platformOs: 'browser' })
      case 'project/list': return reply(request.method, page([project]))
      case 'threadSection/list':
      case 'thread/loaded/list':
      case 'model/list':
      case 'experimentalFeature/list':
      case 'collaborationMode/list':
        return reply(request.method, page([]))
      case 'thread/goal/get': return reply(request.method, { goal: null })
      case 'thread/list': {
        const { archived, includedThreadIds, ancestorThreadId, projectId } = request.params
        const data = archived || ancestorThreadId || (projectId !== undefined && projectId !== project.id)
          ? [] : threadIds.filter(id => !includedThreadIds || includedThreadIds.includes(id)).map(thread)
        return reply(request.method, { ...page(data), readStates: null })
      }
      case 'thread/read': {
        const { threadId: id, includeTurns } = request.params
        if (!known(id)) break
        return reply(request.method, { thread: { ...thread(id), turns: includeTurns ? turns(id) : [] }, readState: null })
      }
      case 'thread/resume': {
        const { threadId: id, initialTurnsPage } = request.params
        if (!known(id)) break
        const data = turns(id)
        if (initialTurnsPage?.sortDirection === 'desc') data.reverse()
        const result: ThreadResumeResponse = {
          thread: thread(id), cwd, model: 'Scripted response', modelProvider: 'demo',
          initialTurnsPage: initialTurnsPage ? page(data.slice(0, initialTurnsPage.limit ?? data.length)) : null,
          turnsBackwardsCursor: null, itemsBackwardsCursor: null, serviceTier: null,
          reasoningEffort: null, collaborationMode: null, multiAgentMode: 'explicitRequestOnly',
          disabledPluginIds: [], runtimeWorkspaceRoots: [cwd], instructionSources: [],
          approvalPolicy: 'never', approvalsReviewer: 'user', sandbox: { type: 'readOnly', networkAccess: false },
          activePermissionProfile: null,
        }
        return reply(request.method, result)
      }
      case 'thread/turns/list': {
        const { threadId: id, cursor, sortDirection, limit } = request.params
        if (!known(id)) break
        const data = cursor ? [] : turns(id)
        if (sortDirection === 'desc') data.reverse()
        return reply(request.method, page(data.slice(0, limit ?? data.length)))
      }
      case 'turn/start': {
        const { threadId: id, input } = request.params
        if (id !== threadId || this.scriptedTurn || input.length !== 1 || input[0]?.type !== 'text'
          || input[0].text !== question) return reject(-32602, 'Only the scripted question can be sent once.')
        const now = Date.now()
        const turn: Turn = {
          id: scriptedTurnId, rootTurnId: scriptedTurnId, items: [], itemsView: 'full', status: 'inProgress',
          error: null, startedAt: Math.floor(now / 1000), completedAt: null, durationMs: null,
        }
        this.scriptedTurn = turn
        reply(request.method, { turn })
        this.play(turn, now, notification => emit(notification))
        return
      }
      default: return reject(-32601, 'This operation is not available in the demo.')
    }
    reject(-32602, 'Unknown demo conversation.')
  }

  private play(turn: Turn, startedAtMs: number, notify: (event: ServerNotification) => void) {
    const ids = { threadId, turnId: turn.id }
    const prompt = { ...user('demo-summary-question', question), startedAtMs, completedAtMs: startedAtMs }
    const response = { ...agent(answerId, ''), startedAtMs }
    notify({ method: 'turn/started', params: { threadId, turn } })
    // Replace the snapshot rather than mutating the turn referenced by the queued acknowledgment.
    this.scriptedTurn = { ...turn, items: [prompt, response] }
    notify({ method: 'item/completed', params: { ...ids, item: prompt, completedAtMs: startedAtMs } })
    notify({ method: 'item/started', params: { ...ids, item: response, startedAtMs } })
    let sent = 0
    let body = ''
    const advance = () => {
      const delta = answerDeltas[sent++]
      if (delta !== undefined) {
        body += delta
        this.scriptedTurn = { ...turn, items: [prompt, { ...agent(answerId, body), startedAtMs }] }
        notify({ method: 'item/agentMessage/delta', params: { ...ids, itemId: answerId, delta } })
        this.timer = setTimeout(advance, chunkDelay)
      } else {
        const completedAtMs = Date.now()
        const item = { ...agent(answerId, body), startedAtMs, completedAtMs }
        const completed: Turn = { ...turn, items: [prompt, item], status: 'completed',
          completedAt: Math.floor(completedAtMs / 1000), durationMs: completedAtMs - startedAtMs }
        this.scriptedTurn = completed
        notify({ method: 'item/completed', params: { ...ids, item, completedAtMs } })
        notify({ method: 'turn/completed', params: { threadId, turn: completed } })
      }
    }
    this.timer = setTimeout(advance, chunkDelay)
  }
}
