import type {
  ApprovalResults, ClientRequest, Results, ServerNotification, ServerRequest,
} from '../protocol/generated/mvp.ts'
import { RpcClient } from '../rpc/client.ts'
import type { Transport } from '../transport/websocket.ts'

type Events = {
  notification(event: ServerNotification): void
  approval(request: ServerRequest): void
  disconnected(error: Error): void
  warning(message: string): void
}

export type ApprovalDecision = 'accept' | 'decline' | 'cancel'
export type Approval = ServerRequest

const history = { limit: 25, itemsView: 'full', sortDirection: 'desc' } as const

export class CodexClient {
  private readonly rpc: RpcClient

  constructor(transport: Transport, events: Events) {
    this.rpc = new RpcClient(transport, {
      notification(event) {
        // The server's generated union is the wire contract. Unknown methods are ignored by state.
        if (event.params && typeof event.params === 'object') events.notification(event as ServerNotification)
      },
      request: request => {
        const { method, params, id } = request
        if ((method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval')
          && params && typeof params === 'object'
          && 'threadId' in params && typeof params.threadId === 'string'
          && 'turnId' in params && typeof params.turnId === 'string'
          && 'itemId' in params && typeof params.itemId === 'string') {
          events.approval(request as ServerRequest)
          return
        }
        try {
          this.rpc.rejectRequest(id, { code: -32601, message: 'Request is outside the WebUI MVP.' })
          events.warning(`App Server requested an unsupported action (${method}).`)
        } catch (error) {
          events.warning(String(error))
        }
      },
      disconnected: events.disconnected,
    })
  }

  async connect() {
    await this.rpc.connect()
    const result = await this.call('initialize', {
      clientInfo: { name: 'codex_webui', title: 'Codex WebUI', version: '0.1.0' },
      capabilities: { experimentalApi: true, requestAttestation: false },
    })
    this.rpc.notify('initialized')
    return result
  }

  close() { this.rpc.close() }

  listThreads(cursor: string | null) {
    return this.call('thread/list', { cursor, limit: 40 })
  }

  listLoadedThreads() {
    return this.call('thread/loaded/list', {})
  }

  readThread(threadId: string) {
    return this.call('thread/read', { threadId })
  }

  async createThread(cwd: string) {
    const metadata = await this.call('fs/getMetadata', { path: cwd })
    if (!metadata.isDirectory) throw new Error('Working directory must be a directory on the App Server host.')
    return this.call('thread/start', { cwd, historyMode: 'paginated' })
  }

  // Resuming subscribes this connection to a thread. The application retains opened
  // subscriptions for the session so running turns and approvals survive navigation.
  resumeThread(threadId: string) {
    return this.call('thread/resume', { threadId, excludeTurns: true, initialTurnsPage: history })
  }

  listTurns(threadId: string, cursor: string | null) {
    return this.call('thread/turns/list', { threadId, cursor, ...history })
  }

  startTurn(threadId: string, text: string) {
    return this.call('turn/start', { threadId, input: [{ type: 'text', text, text_elements: [] }] })
  }

  interrupt(threadId: string, turnId: string) {
    return this.call('turn/interrupt', { threadId, turnId })
  }

  respond(approval: Approval, decision: ApprovalDecision) {
    const result: ApprovalResults[Approval['method']] = { decision }
    this.rpc.respond(approval.id, result)
  }

  private call<M extends ClientRequest['method']>(
    method: M,
    params: Extract<ClientRequest, { method: M }>['params'],
  ): Promise<Results[M]> {
    return this.rpc.call(method, params) as Promise<Results[M]>
  }
}
