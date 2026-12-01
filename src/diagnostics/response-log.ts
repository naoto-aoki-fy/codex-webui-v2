import type { ThreadItem } from '../protocol/generated/v2/ThreadItem.ts'
import type { ItemView, TurnView } from '../state/conversation.ts'
import { diagnosticLogFile } from './log-file.ts'

type ThreadNumber = { thread: number }
type TurnNumber = ThreadNumber & { turn: number }
type ResponseNumber = TurnNumber & { response: number }
type Counts = { streamReceives: number; streamCharacters: number }
type DomState = { elementExists: boolean; bodyHasText: boolean }
type Response = ResponseNumber & Counts & { lastDom?: DomState }
type Turn = TurnNumber & { responses: Map<string, Response> }
type Thread = ThreadNumber & { turns: Map<string, Turn> }
type Completion = 'item/completed' | 'turn/completed'
type Reset = 'history-reload' | 'thread-switch' | 'reconnect'
type EntryData =
  | ({ event: 'stream' } & ResponseNumber & Counts)
  | ({ event: Completion; payload: 'absent' | 'empty' | 'with-body'; payloadBodyLength: number | null }
    & TurnNumber & (Pick<ResponseNumber, 'response'> & Counts | { response?: undefined }))
  | ({ event: 'before-apply' | 'after-apply'; bodyLength: number | null; completed: boolean | null } & ResponseNumber)
  | ({ event: 'render' } & ResponseNumber & DomState)
  | { event: 'display-reset'; reason: Reset; thread?: number }

type Entry = EntryData & { sequence: number; elapsedMs: number }
const entryLimit = 500

function assistantResponse(view: ItemView | undefined) {
  return (view?.item?.type ?? view?.stream) === 'agentMessage'
}

export class ResponseLog {
  private startedAt = 0
  private sequence = 0
  private nextThread = 0
  private nextTurn = 0
  private nextResponse = 0
  private entries: Entry[] = []
  private readonly threads = new Map<string, Thread>()
  private exportFile?: ReturnType<typeof diagnosticLogFile>
  private active = false

  get recording() { return this.active }

  start() {
    this.startedAt = performance.now()
    this.sequence = 0
    this.nextThread = 0
    this.nextTurn = 0
    this.nextResponse = 0
    this.entries = []
    this.threads.clear()
    this.exportFile = undefined
    this.active = true
  }

  stop() {
    if (!this.recording) return this.exportFile
    this.active = false
    this.exportFile = diagnosticLogFile('response-log', this.sequence - this.entries.length, this.entries)
    this.entries = []
    this.threads.clear()
    return this.exportFile
  }

  reset(reason: Reset, threadId: string | null, destinationChanged = false) {
    if (!this.recording) return
    // The same native identifiers may be used on another server.
    if (destinationChanged) this.threads.clear()
    const thread = threadId === null ? undefined : this.thread(threadId).thread
    this.record({ event: 'display-reset', reason, thread })
  }

  stream(threadId: string, turnId: string, itemId: string, length: number) {
    if (!this.recording) return
    const response = this.response(this.turn(threadId, turnId), itemId)
    response.streamReceives++
    response.streamCharacters += length
    for (let index = this.entries.length - 1; index >= 0; index--) {
      const entry = this.entries[index]
      if (entry.event !== 'stream') break
      if (entry.response !== response.response) continue
      entry.streamReceives = response.streamReceives
      entry.streamCharacters = response.streamCharacters
      return
    }
    this.record({ event: 'stream', ...this.numbers(response), ...this.counts(response) })
  }

  beforeCompletion(threadId: string, turnId: string, before: TurnView | undefined, completed: ThreadItem | ThreadItem[]) {
    if (!this.recording) return
    const item = Array.isArray(completed) ? undefined : completed
    const event = item ? 'item/completed' : 'turn/completed'
    if (item && item.type !== 'agentMessage' && !assistantResponse(before?.items.get(item.id))
      && !this.threads.get(threadId)?.turns.get(turnId)?.responses.has(item.id)) return
    const turn = this.turn(threadId, turnId)
    const payloads = new Map<string, number>()
    for (const item of Array.isArray(completed) ? completed : [completed]) {
      if (item.type === 'agentMessage') payloads.set(item.id, item.text.length)
    }
    const targets = new Set(payloads.keys())
    if (item) targets.add(item.id)
    else {
      for (const id of turn.responses.keys()) targets.add(id)
      for (const [id, view] of before?.items ?? []) {
        if (assistantResponse(view)) targets.add(id)
      }
    }
    if (!targets.size) {
      this.record({ event, thread: turn.thread, turn: turn.turn, payload: 'absent', payloadBodyLength: null })
      return
    }
    for (const id of targets) {
      const response = this.response(turn, id)
      const length = payloads.get(id)
      this.record({
        event, ...this.numbers(response), ...this.counts(response), payloadBodyLength: length ?? null,
        payload: length === undefined ? 'absent' : length === 0 ? 'empty' : 'with-body',
      })
    }
    this.recordState('before-apply', turn, targets, before)
    return (after: TurnView | undefined) => this.recordState('after-apply', turn, targets, after)
  }

  rendered(
    threadId: string, turnId: string | undefined, itemId: string | undefined,
    inspect: (turnId: string, itemId: string) => DomState, changesOnly = false,
  ) {
    const thread = this.threads.get(threadId)
    if (!this.recording || !thread) return
    const turns = turnId === undefined ? thread.turns.keys() : [turnId]
    for (const id of turns) {
      const turn = thread.turns.get(id)
      if (!turn) continue
      const items = itemId === undefined ? turn.responses.keys() : [itemId]
      for (const item of items) {
        const response = turn.responses.get(item)
        if (!response) continue
        const { elementExists, bodyHasText } = inspect(id, item)
        const last = response.lastDom
        if (changesOnly && last?.elementExists === elementExists && last.bodyHasText === bodyHasText) continue
        response.lastDom = { elementExists, bodyHasText }
        this.record({ event: 'render', ...this.numbers(response), elementExists, bodyHasText })
      }
    }
  }

  private recordState(event: 'before-apply' | 'after-apply', turn: Turn, targets: Set<string>, state?: TurnView) {
    for (const id of targets) {
      const current = state?.items.get(id)
      const view = assistantResponse(current) ? current : undefined
      const item = view?.item
      this.record({
        event, ...this.numbers(turn.responses.get(id)!),
        bodyLength: view ? (item?.type === 'agentMessage' ? item.text.length : 0) + view.delta.length : null,
        completed: view?.completed ?? null,
      })
    }
  }

  private thread(id: string) {
    let thread = this.threads.get(id)
    if (!thread) this.threads.set(id, thread = { thread: ++this.nextThread, turns: new Map() })
    return thread
  }

  private turn(threadId: string, turnId: string) {
    const thread = this.thread(threadId)
    let turn = thread.turns.get(turnId)
    if (!turn) thread.turns.set(turnId, turn = { thread: thread.thread, turn: ++this.nextTurn, responses: new Map() })
    return turn
  }

  private response(turn: Turn, id: string) {
    let response = turn.responses.get(id)
    if (!response) {
      response = { thread: turn.thread, turn: turn.turn, response: ++this.nextResponse, streamReceives: 0, streamCharacters: 0 }
      turn.responses.set(id, response)
    }
    return response
  }

  private numbers({ thread, turn, response }: Response) { return { thread, turn, response } }

  private counts({ streamReceives, streamCharacters }: Response) { return { streamReceives, streamCharacters } }

  private record(entry: EntryData) {
    if (this.entries.length === entryLimit) this.entries.shift()
    this.entries.push({ sequence: ++this.sequence, elapsedMs: Math.round(performance.now() - this.startedAt), ...entry })
  }
}
