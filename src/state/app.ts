import { CodexClient, type Approval, type ApprovalDecision } from '../codex/client.ts'
import type { RequestId, ServerNotification } from '../protocol/generated/mvp.ts'
import type { Thread } from '../protocol/generated/v2/Thread.ts'
import { Preferences } from '../storage/preferences.ts'
import { parseWebSocketEndpoint, type Transport } from '../transport/websocket.ts'
import { Conversation } from './conversation.ts'

type Status = 'disconnected' | 'connecting' | 'connected'
type Change =
  | { type: 'controls' | 'threads' | 'selection' | 'approvals' }
  | { type: 'history'; threadId: string }
  | { type: 'turn'; threadId: string; turnId: string }
  | { type: 'item'; threadId: string; turnId: string; itemId: string }

function awaitsApproval({ status }: Thread) {
  return status.type === 'active' && status.activeFlags.includes('waitingOnApproval')
}

export class AppState {
  connection: Status = 'disconnected'
  error = ''
  server = ''
  activeId: string | null
  threadCursor: string | null = null
  listing = false
  creating = false
  readonly threads = new Map<string, Thread>()
  readonly approvals = new Map<RequestId, Approval>()
  readonly submitting = new Set<string>()
  readonly interrupting = new Set<string>()
  private readonly conversations = new Map<string, Conversation>()
  private readonly listeners = new Set<(change: Change) => void>()
  private client?: CodexClient
  private endpoint: string

  constructor(
    private readonly transport: (endpoint: string) => Transport,
    private readonly preferences = new Preferences(),
    private readonly defaultEndpoint = '/codex/ws',
  ) {
    this.endpoint = preferences.get('endpoint')
    this.activeId = preferences.get(this.preferenceKey('selected')) || null
  }

  get customEndpoint() { return this.endpoint }
  get connectionEndpoint() { return this.endpoint || this.defaultEndpoint }

  saveEndpoint(input: string) {
    this.endpoint = parseWebSocketEndpoint(input)
    this.preferences.set('endpoint', this.endpoint)
    this.activeId = this.preferences.get(this.preferenceKey('selected')) || null
    return this.connect()
  }

  private preferenceKey(key: string) {
    // Keep the existing keys for the same-origin endpoint.
    return this.connectionEndpoint === this.defaultEndpoint ? key
      : `endpoint:${encodeURIComponent(this.connectionEndpoint)}:${key}`
  }

  subscribe(listener: (change: Change) => void) {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private emit(change: Change) {
    for (const listener of this.listeners) listener(change)
  }

  conversation(threadId: string) {
    let conversation = this.conversations.get(threadId)
    if (!conversation) {
      conversation = new Conversation()
      this.conversations.set(threadId, conversation)
    }
    return conversation
  }

  get active() {
    return this.activeId ? this.conversations.get(this.activeId) : undefined
  }

  get draft() {
    return this.activeId ? this.draftFor(this.activeId) : ''
  }

  set draft(value: string) {
    if (this.activeId) this.preferences.set(this.preferenceKey(`draft.${this.activeId}`), value)
    this.emit({ type: 'controls' })
  }

  private draftFor(id: string) { return this.preferences.get(this.preferenceKey(`draft.${id}`)) }

  get canSend() {
    const id = this.activeId
    const active = this.active
    return !!id && this.connection === 'connected' && !!active?.ready
      && active.acceptsInput && !active.serverActive && !active.running
      && !this.submitting.has(id) && !!this.draft.trim()
  }

  async connect() {
    const previous = this.client
    this.client = undefined
    previous?.close()
    this.connection = 'connecting'
    this.error = ''
    this.server = ''
    this.listing = false
    this.creating = false
    this.threadCursor = null
    this.threads.clear()
    this.conversations.clear()
    this.approvals.clear()
    this.submitting.clear()
    this.interrupting.clear()
    const client = new CodexClient(this.transport(this.connectionEndpoint), {
      notification: event => { if (this.client === client) this.notify(event) },
      approval: request => {
        if (this.client !== client) return
        this.approvals.set(request.id, request)
        this.emit({ type: 'approvals' })
      },
      disconnected: error => {
        if (this.client !== client) return
        this.client = undefined
        this.connection = 'disconnected'
        this.error = `${error.message} Reconnect to refresh server state before repeating actions.`
        this.approvals.clear()
        this.submitting.clear()
        this.interrupting.clear()
        this.listing = false
        this.creating = false
        this.emit({ type: 'approvals' })
        this.emit({ type: 'controls' })
      },
      warning: error => { if (this.client === client) this.report(error) },
    })
    this.client = client
    this.emit({ type: 'threads' })
    this.emit({ type: 'selection' })
    try {
      const info = await client.connect()
      if (this.client !== client) return
      this.connection = 'connected'
      this.server = info.userAgent
      this.emit({ type: 'controls' })
    } catch (error) {
      if (this.client === client) {
        client.close()
        this.report(error)
      }
      return
    }
    const selected = this.activeId
    await Promise.all([
      this.listThreads(),
      selected ? this.resume(selected) : undefined,
      this.restoreApprovals(client),
    ])
  }

  private async restoreApprovals(client: CodexClient) {
    try {
      const { data: ids } = await client.listLoadedThreads()
      if (this.client !== client) return
      await Promise.all(ids.map(async id => {
        // A thread can unload between listing its ID and reading its current status.
        const result = await client.readThread(id).catch(() => undefined)
        if (this.client === client && result && awaitsApproval(result.thread)) await this.resume(id)
      }))
    } catch (error) {
      if (this.client === client) this.report(error)
    }
  }

  async listThreads() {
    const client = this.client
    if (!client || this.connection !== 'connected' || this.listing) return
    this.listing = true
    this.emit({ type: 'threads' })
    let awaitingApproval: Thread[] = []
    try {
      const page = await client.listThreads(this.threadCursor)
      if (this.client !== client) return
      for (const thread of page.data) {
        if (!this.threads.has(thread.id)) this.threads.set(thread.id, thread)
      }
      this.threadCursor = page.nextCursor
      awaitingApproval = page.data.filter(awaitsApproval)
    } catch (error) {
      if (this.client === client) this.report(error)
    } finally {
      if (this.client === client) {
        this.listing = false
        this.emit({ type: 'threads' })
      }
    }
    // Resuming a thread subscribes this session and lets Codex replay pending approvals.
    await Promise.all(awaitingApproval.map(thread => this.resume(thread.id)))
  }

  private setSelection(id: string) {
    this.activeId = id
    this.preferences.set(this.preferenceKey('selected'), id)
    this.error = ''
    this.emit({ type: 'selection' })
  }

  async select(id: string) {
    if (this.activeId !== id) this.setSelection(id)
    await this.resume(id)
  }

  private async resume(id: string) {
    const client = this.client
    const conversation = this.conversation(id)
    if (!client || this.connection !== 'connected' || conversation.ready || conversation.loading) return
    conversation.loading = true
    if (this.activeId === id) this.error = ''
    this.emit({ type: 'controls' })
    try {
      const result = await client.resumeThread(id).catch(error => {
        if (this.client === client && this.activeId === id) this.report(error)
        return undefined
      })
      if (this.client !== client) return
      if (!result && conversation.historyLoaded) return
      const page = result?.initialTurnsPage ?? await client.listTurns(id, null)
      if (this.client !== client) return
      if (result) {
        this.threads.set(id, result.thread)
        if (!conversation.statusObserved) conversation.serverActive = result.thread.status.type === 'active'
        conversation.acceptsInput = result.thread.canAcceptDirectInput !== false
        conversation.ready = true
      }
      // The fresh page and its cursor must stay together when resuming after a read-only view.
      conversation.refreshHistory(page.data, page.nextCursor)
      this.emit({ type: 'history', threadId: id })
      this.emit({ type: 'threads' })
    } catch (error) {
      if (this.client === client && this.activeId === id) this.report(error)
    } finally {
      if (this.client === client) {
        conversation.loading = false
        this.emit({ type: 'controls' })
      }
    }
  }

  async loadOlder() {
    const id = this.activeId
    const conversation = this.active
    const client = this.client
    if (!id || !client || !conversation?.cursor || conversation.loading) return
    conversation.loading = true
    this.emit({ type: 'controls' })
    try {
      const page = await client.listTurns(id, conversation.cursor)
      if (this.client !== client) return
      conversation.mergePage(page.data)
      conversation.cursor = page.nextCursor
      this.emit({ type: 'history', threadId: id })
    } catch (error) {
      if (this.client === client && this.activeId === id) this.report(error)
    } finally {
      if (this.client === client) {
        conversation.loading = false
        this.emit({ type: 'controls' })
      }
    }
  }

  async create(cwd: string) {
    const client = this.client
    if (!client || this.connection !== 'connected' || this.creating || !cwd.trim()) return
    const originalSelection = this.activeId
    this.creating = true
    this.error = ''
    this.emit({ type: 'controls' })
    try {
      const { thread } = await client.createThread(cwd.trim())
      if (this.client !== client) return
      this.threads.set(thread.id, thread)
      const conversation = this.conversation(thread.id)
      conversation.ready = true
      conversation.historyLoaded = true
      conversation.acceptsInput = thread.canAcceptDirectInput !== false
      this.emit({ type: 'threads' })
      if (this.activeId === originalSelection) this.setSelection(thread.id)
      return thread
    } catch (error) {
      if (this.client === client) this.report(error)
    } finally {
      if (this.client === client) {
        this.creating = false
        this.emit({ type: 'controls' })
      }
    }
  }

  async submit() {
    const id = this.activeId
    const client = this.client
    const draft = this.draft
    if (!id || !client || !this.canSend) return
    this.submitting.add(id)
    this.error = ''
    this.emit({ type: 'controls' })
    try {
      const { turn } = await client.startTurn(id, draft)
      if (this.client !== client) return
      this.conversation(id).updateTurn(turn)
      if (this.draftFor(id) === draft) this.preferences.set(this.preferenceKey(`draft.${id}`), '')
      this.emit({ type: 'turn', threadId: id, turnId: turn.id })
    } catch (error) {
      if (this.client === client) this.report(error)
    } finally {
      if (this.client === client) {
        this.submitting.delete(id)
        this.emit({ type: 'controls' })
      }
    }
  }

  async stop() {
    const id = this.activeId
    const turn = this.active?.running
    const client = this.client
    if (!id || !client || this.connection !== 'connected' || !turn?.started || !this.active?.ready
      || this.interrupting.has(id)) return
    this.interrupting.add(id)
    this.emit({ type: 'controls' })
    try {
      await client.interrupt(id, turn.id)
    } catch (error) {
      if (this.client === client) this.report(error)
    } finally {
      if (this.client === client) {
        this.interrupting.delete(id)
        this.emit({ type: 'controls' })
      }
    }
  }

  decide(approval: Approval, decision: ApprovalDecision) {
    if (this.connection !== 'connected' || this.approvals.get(approval.id) !== approval) return
    if (approval.method === 'item/commandExecution/requestApproval') {
      const { availableDecisions } = approval.params
      if (availableDecisions && !availableDecisions.includes(decision)) return
    }
    try {
      this.client?.respond(approval, decision)
      this.approvals.delete(approval.id)
      this.emit({ type: 'approvals' })
    } catch (error) {
      this.report(error)
    }
  }

  private notify(event: ServerNotification) {
    switch (event.method) {
      case 'thread/started':
        this.threads.set(event.params.thread.id, event.params.thread)
        this.emit({ type: 'threads' })
        break
      case 'thread/name/updated': {
        const thread = this.threads.get(event.params.threadId)
        if (thread) {
          this.threads.set(thread.id, { ...thread, name: event.params.threadName ?? null })
          this.emit({ type: 'threads' })
        }
        break
      }
      case 'thread/status/changed': {
        const conversation = this.conversation(event.params.threadId)
        conversation.statusObserved = true
        conversation.serverActive = event.params.status.type === 'active'
        if (this.activeId === event.params.threadId) this.emit({ type: 'controls' })
        break
      }
      case 'turn/started':
      case 'turn/completed': {
        const { threadId, turn } = event.params
        // A native lifecycle event is more recent than an overlapping resume response.
        const conversation = this.conversation(threadId)
        conversation.statusObserved = true
        const updated = conversation.updateTurn(turn, 'event')
        conversation.serverActive = updated.status === 'inProgress'
        this.emit({ type: 'turn', threadId, turnId: turn.id })
        if (this.activeId === threadId) this.emit({ type: 'controls' })
        break
      }
      case 'item/started':
      case 'item/completed': {
        const { item, threadId, turnId } = event.params
        this.conversation(threadId).updateItem(turnId, item, event.method === 'item/completed')
        const thread = this.threads.get(threadId)
        if (thread && !thread.preview && item.type === 'userMessage') {
          const preview = item.content.find(input => input.type === 'text')?.text
          if (preview) {
            this.threads.set(threadId, { ...thread, preview })
            this.emit({ type: 'threads' })
          }
        }
        this.emit({ type: 'item', threadId, turnId, itemId: item.id })
        break
      }
      case 'item/agentMessage/delta':
      case 'item/commandExecution/outputDelta': {
        const { threadId, turnId, itemId, delta } = event.params
        const stream = event.method === 'item/agentMessage/delta' ? 'agentMessage' : 'commandExecution'
        this.conversation(threadId).append(turnId, itemId, stream, delta)
        this.emit({ type: 'item', threadId, turnId, itemId })
        break
      }
      case 'item/fileChange/patchUpdated': {
        const { threadId, turnId, itemId, changes } = event.params
        this.conversation(threadId).updatePatch(turnId, itemId, changes)
        this.emit({ type: 'item', threadId, turnId, itemId })
        break
      }
      case 'serverRequest/resolved':
        if (this.approvals.delete(event.params.requestId)) this.emit({ type: 'approvals' })
        break
      case 'error': {
        const { threadId, turnId, error, willRetry } = event.params
        if (!willRetry) {
          const turn = this.conversations.get(threadId)?.turns.get(turnId)
          if (turn) {
            turn.error = error
            this.emit({ type: 'turn', threadId, turnId })
          } else if (this.activeId === threadId) {
            // A turn can fail before Codex reports that execution began.
            this.report(error.message)
          }
        }
        break
      }
    }
  }

  private report(error: unknown) {
    this.error = error instanceof Error ? error.message : String(error)
    this.emit({ type: 'controls' })
  }
}
