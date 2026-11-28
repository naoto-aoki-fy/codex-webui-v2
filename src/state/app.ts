import { CodexClient, type Approval, type ApprovalDecision } from '../codex/client.ts'
import type { RequestId, ServerNotification } from '../protocol/generated/mvp.ts'
import type { Thread } from '../protocol/generated/v2/Thread.ts'
import { RpcRemoteError } from '../rpc/client.ts'
import { Preferences } from '../storage/preferences.ts'
import { parseWebSocketEndpoint, type Transport } from '../transport/websocket.ts'
import { Conversation } from './conversation.ts'

type Status = 'disconnected' | 'connecting' | 'connected'
type Change =
  | { type: 'controls' | 'threads' | 'selection' | 'approvals' }
  | { type: 'history'; threadId: string }
  | { type: 'turn'; threadId: string; turnId: string }
  | { type: 'plan'; threadId: string; turnId: string }
  | { type: 'item'; threadId: string; turnId: string; itemId: string; streaming?: boolean }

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
  readonly interrupting = new Map<string, string>()
  private readonly conversations = new Map<string, Conversation>()
  private readonly settledApprovals = new Set<RequestId>()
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

  get uncertainSubmission() {
    return !!this.activeId && !!this.preferences.get(this.preferenceKey(`unconfirmed.${this.activeId}`))
      && !this.submitting.has(this.activeId)
  }

  private get idleThread() {
    const id = this.activeId
    const active = this.active
    return !!id && this.connection === 'connected' && !!active?.ready
      && active.acceptsInput && !active.serverActive && !active.running
      && !this.submitting.has(id)
  }

  get canSend() {
    return this.idleThread && !this.uncertainSubmission && !!this.draft.trim()
  }

  get canConfirmHistoryReview() { return this.idleThread && this.uncertainSubmission }

  confirmHistoryReview() {
    if (!this.canConfirmHistoryReview) return
    this.preferences.set(this.preferenceKey(`unconfirmed.${this.activeId}`), '')
    this.error = ''
    this.emit({ type: 'controls' })
  }

  async connect() {
    let endpoint: string
    try {
      endpoint = this.endpoint ? parseWebSocketEndpoint(this.endpoint) : this.defaultEndpoint
    } catch {
      this.report('Saved WebSocket address is invalid. Open Connection Settings and enter a valid address.')
      return
    }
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
    this.settledApprovals.clear()
    this.submitting.clear()
    this.interrupting.clear()
    let initializing = false
    const client = new CodexClient(this.transport(endpoint), {
      notification: event => { if (this.client === client) this.notify(event) },
      approval: request => {
        if (this.client !== client) return
        if (this.settledApprovals.has(request.id)) return
        const previous = this.approvals.get(request.id)
        if (previous) {
          if (JSON.stringify(previous) !== JSON.stringify(request)) {
            this.settleApproval(request.id)
            this.report('Conflicting approval requests. Reconnect to refresh pending approvals.')
          }
          return
        }
        this.approvals.set(request.id, request)
        this.emit({ type: 'approvals' })
      },
      disconnected: error => {
        if (this.client !== client) return
        this.client = undefined
        this.connection = 'disconnected'
        const executing = this.submitting.size || this.active?.serverActive || this.active?.running
        this.error = initializing
          ? 'Connection closed during App Server initialization. Check the proxy and Codex version.'
          : executing
          ? 'Connection lost during execution. Reconnect and review the conversation before repeating any action.'
          : `${error.message} Reconnect to refresh server state.`
        this.approvals.clear()
        this.settledApprovals.clear()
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
      const info = await client.connect(() => { initializing = true })
      if (this.client !== client) return
      initializing = false
      this.server = info.userAgent
    } catch (error) {
      if (this.client === client) {
        client.close()
        this.report(initializing ? `App Server initialization failed. ${this.message(error)}` : error)
      }
      return
    }
    const selected = this.activeId
    const synchronization = Promise.all([
      this.listThreads(),
      selected ? this.resume(selected) : undefined,
    ])
    const approvals = this.restoreApprovals(client)
    await synchronization
    if (this.client === client) {
      this.connection = 'connected'
      this.emit({ type: 'threads' })
    }
    await approvals
  }

  private async restoreApprovals(client: CodexClient) {
    try {
      const seen = new Set<string>()
      let cursor: string | null = null
      do {
        const page = await client.listLoadedThreads(cursor)
        if (this.client !== client) return
        // A thread can unload between listing its ID and reading its current status.
        for (let index = 0; index < page.data.length; index += 8) {
          if (this.client !== client) return
          await Promise.all(page.data.slice(index, index + 8).map(async id => {
            const result = await client.readThread(id).catch(() => undefined)
            if (this.client === client && result && awaitsApproval(result.thread)) await this.resume(id)
          }))
        }
        cursor = page.nextCursor ?? null
        if (cursor && seen.has(cursor)) throw new Error('App Server repeated a loaded-thread cursor.')
        if (cursor) seen.add(cursor)
      } while (cursor && this.client === client)
    } catch (error) {
      if (this.client === client) this.report(`Could not refresh pending approvals. ${this.message(error)}`)
    }
  }

  async listThreads() {
    const client = this.client
    if (!client || !this.server || this.listing) return
    this.listing = true
    this.emit({ type: 'threads' })
    let awaitingApproval: Thread[] = []
    try {
      const page = await client.listThreads(this.threadCursor)
      if (this.client !== client) return
      for (const thread of page.data) {
        if (this.threads.has(thread.id)) continue
        const live = this.conversations.get(thread.id)
        this.threads.set(thread.id, {
          ...thread, status: live?.status ?? thread.status,
          name: live?.nameObserved ? live.name : thread.name,
        })
      }
      this.threadCursor = page.nextCursor
      awaitingApproval = page.data.filter(awaitsApproval)
    } catch (error) {
      if (this.client === client) this.report(`Could not refresh threads. ${this.message(error)}`)
    } finally {
      if (this.client === client) {
        this.listing = false
        this.emit({ type: 'threads' })
      }
    }
    // Resuming a thread subscribes this session and lets Codex replay pending approvals.
    if (this.client === client) await Promise.all(awaitingApproval.map(thread => this.resume(thread.id)))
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
    if (!client || !this.server || conversation.ready || conversation.loading) return
    const statusRevision = conversation.statusRevision
    conversation.loading = true
    if (this.activeId === id) this.error = ''
    this.emit({ type: 'controls' })
    try {
      const result = await client.resumeThread(id).catch(error => {
        if (this.client === client && this.activeId === id) {
          this.report(`Could not resume the thread. ${this.message(error)}`)
        }
        return undefined
      })
      if (this.client !== client) return
      if (!result && conversation.historyLoaded) return
      const page = result?.initialTurnsPage ?? await client.listTurns(id, null)
      if (this.client !== client) return
      if (result) {
        const current = this.threads.get(id)
        if (conversation.statusRevision === statusRevision) {
          conversation.serverActive = result.thread.status.type === 'active'
          conversation.status = result.thread.status
        }
        this.threads.set(id, {
          ...result.thread,
          name: conversation.nameObserved ? conversation.name : result.thread.name,
          preview: result.thread.preview || current?.preview || '',
          status: conversation.status ?? result.thread.status,
        })
        conversation.acceptsInput = result.thread.canAcceptDirectInput !== false
          && result.thread.canAcceptDirectInput !== null
      }
      // The fresh page and its cursor must stay together when resuming after a read-only view.
      conversation.refreshHistory(page.data, page.nextCursor)
      conversation.ready = !!result
      this.emit({ type: 'history', threadId: id })
      this.emit({ type: 'threads' })
    } catch (error) {
      if (this.client === client && this.activeId === id) {
        this.report(`Could not synchronize conversation history. ${this.message(error)}`)
      }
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
    if (!id || !client || this.connection !== 'connected' || !conversation?.cursor || conversation.loading) return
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
      const conversation = this.conversation(thread.id)
      this.threads.set(thread.id, {
        ...thread, status: conversation.status ?? thread.status,
        name: conversation.nameObserved ? conversation.name : thread.name,
      })
      if (!conversation.statusRevision) conversation.serverActive = thread.status.type === 'active'
      conversation.historyLoaded = true
      conversation.acceptsInput = thread.canAcceptDirectInput !== false && thread.canAcceptDirectInput !== null
      conversation.ready = true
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
    const marker = this.preferenceKey(`unconfirmed.${id}`)
    this.preferences.set(marker, 'true')
    this.submitting.add(id)
    this.error = ''
    this.emit({ type: 'controls' })
    try {
      const { turn } = await client.startTurn(id, draft)
      if (this.client !== client) return
      this.conversation(id).updateTurn(turn)
      this.preferences.set(marker, '')
      if (this.draftFor(id) === draft) this.preferences.set(this.preferenceKey(`draft.${id}`), '')
      this.emit({ type: 'turn', threadId: id, turnId: turn.id })
    } catch (error) {
      if (this.client === client) {
        this.conversation(id).ready = false
        if (this.activeId === id) this.report(error)
      }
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
    this.interrupting.set(id, turn.id)
    this.emit({ type: 'controls' })
    try {
      await client.interrupt(id, turn.id)
    } catch (error) {
      if (this.client === client) {
        // An ambiguous interruption stays guarded until a lifecycle event or reconnect.
        if (error instanceof RpcRemoteError && this.interrupting.get(id) === turn.id) this.interrupting.delete(id)
        this.report(error)
      }
    }
  }

  decide(approval: Approval, decision: ApprovalDecision) {
    const client = this.client
    if (!client || this.connection !== 'connected' || this.approvals.get(approval.id) !== approval
      || !this.allowsDecision(approval, decision)) return
    this.settleApproval(approval.id)
    try {
      client.respond(approval, decision)
    } catch {
      this.report('Could not send the approval response. Reconnect to refresh pending approvals.')
    }
  }

  approvalItem(approval: Approval) {
    const { threadId, turnId, itemId } = approval.params
    return this.conversations.get(threadId)?.turns.get(turnId)?.items.get(itemId)
  }

  approvalCommand(approval: Extract<Approval, { method: 'item/commandExecution/requestApproval' }>) {
    const { command, kind } = approval.params
    const item = this.approvalItem(approval)?.item
    return command ?? ((!kind || kind === 'command') && item?.type === 'commandExecution' ? item.command : undefined)
  }

  allowsDecision(approval: Approval, decision: ApprovalDecision) {
    if (decision !== 'accept' && decision !== 'decline' && decision !== 'cancel') return false
    if (approval.method === 'item/commandExecution/requestApproval') {
      const { availableDecisions } = approval.params
      if (availableDecisions && !availableDecisions.includes(decision)) return false
      return decision !== 'accept' || !!this.approvalCommand(approval)?.trim() || !!approval.params.networkApprovalContext
    }
    if (decision !== 'accept') return true
    const view = this.approvalItem(approval)
    return !!(view?.changes ?? (view?.item?.type === 'fileChange' ? view.item.changes : undefined))?.length
  }

  private settleApproval(id: RequestId) {
    this.settledApprovals.add(id)
    if (this.approvals.delete(id)) this.emit({ type: 'approvals' })
  }

  private notify(event: ServerNotification) {
    switch (event.method) {
      case 'thread/started':
        this.threads.set(event.params.thread.id, event.params.thread)
        this.emit({ type: 'threads' })
        break
      case 'thread/name/updated': {
        const conversation = this.conversation(event.params.threadId)
        conversation.nameObserved = true
        conversation.name = event.params.threadName ?? null
        const thread = this.threads.get(event.params.threadId)
        if (thread) {
          this.threads.set(thread.id, { ...thread, name: event.params.threadName ?? null })
          this.emit({ type: 'threads' })
        }
        break
      }
      case 'thread/status/changed': {
        const { threadId, status } = event.params
        const conversation = this.conversation(threadId)
        conversation.status = status
        conversation.statusRevision++
        conversation.serverActive = status.type === 'active'
        const thread = this.threads.get(threadId)
        if (thread) this.threads.set(thread.id, { ...thread, status })
        if (this.activeId === threadId) this.emit({ type: 'controls' })
        break
      }
      case 'turn/started':
      case 'turn/completed': {
        const { threadId, turn } = event.params
        const conversation = this.conversation(threadId)
        const updated = conversation.updateTurn(turn, 'event')
        conversation.serverActive = updated.status === 'inProgress' || !!conversation.running
        if (event.method === 'turn/completed' && this.interrupting.get(threadId) === turn.id) {
          this.interrupting.delete(threadId)
        }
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
      case 'item/plan/delta':
      case 'item/commandExecution/outputDelta': {
        const { threadId, turnId, itemId, delta } = event.params
        const stream = event.method === 'item/agentMessage/delta' ? 'agentMessage'
          : event.method === 'item/plan/delta' ? 'plan' : 'commandExecution'
        if (this.conversation(threadId).append(turnId, itemId, stream, delta)) {
          this.emit({ type: 'item', threadId, turnId, itemId, streaming: true })
        }
        break
      }
      case 'item/reasoning/summaryPartAdded':
      case 'item/reasoning/summaryTextDelta': {
        const { threadId, turnId, itemId, summaryIndex } = event.params
        const delta = event.method === 'item/reasoning/summaryTextDelta' ? event.params.delta : undefined
        if (this.conversation(threadId).updateSummary(turnId, itemId, summaryIndex, delta)) {
          this.emit({ type: 'item', threadId, turnId, itemId, streaming: true })
        }
        break
      }
      case 'turn/plan/updated': {
        const { threadId, turnId } = event.params
        if (this.conversation(threadId).updatePlan(event.params)) {
          this.emit({ type: 'plan', threadId, turnId })
        }
        break
      }
      case 'item/fileChange/patchUpdated': {
        const { threadId, turnId, itemId, changes } = event.params
        if (this.conversation(threadId).updatePatch(turnId, itemId, changes)) {
          this.emit({ type: 'item', threadId, turnId, itemId })
        }
        break
      }
      case 'serverRequest/resolved': {
        const { requestId, threadId } = event.params
        const approval = this.approvals.get(requestId)
        if (approval?.params.threadId === threadId) this.settleApproval(requestId)
        break
      }
      case 'error': {
        const { threadId, turnId, willRetry } = event.params
        if (!willRetry) {
          const turn = this.conversations.get(threadId)?.turns.get(turnId)
          if (turn) {
            turn.failed = true
            this.emit({ type: 'turn', threadId, turnId })
          } else if (this.activeId === threadId) {
            // A turn can fail before Codex reports that execution began.
            this.report('App Server reported an execution error before the turn began.')
          }
        }
        break
      }
    }
  }

  private report(error: unknown) {
    this.error = this.message(error)
    this.emit({ type: 'controls' })
  }

  private message(error: unknown) {
    return error instanceof Error ? error.message : typeof error === 'string' ? error : 'Unexpected App Server error.'
  }
}
