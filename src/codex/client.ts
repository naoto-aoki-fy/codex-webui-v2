import type {
  ApprovalResults, ClientRequest, Results, ServerNotification, ServerRequest,
} from '../protocol/generated/mvp.ts'
import { RpcClient, RpcProtocolError } from '../rpc/client.ts'
import type { Transport } from '../transport/websocket.ts'
import { validApproval, validNotification, validResult } from './wire.ts'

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
        const valid = validNotification(event.method, event.params)
        if (valid) events.notification(event as ServerNotification)
        else if (valid === false) events.warning('App Server sent an invalid notification. Check the Codex version.')
      },
      request: request => {
        const { method, params, id } = request
        const supported = method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval'
        if (supported && validApproval(method, params)) {
          events.approval(request as ServerRequest)
          return
        }
        try {
          this.rpc.rejectRequest(id, supported
            ? { code: -32602, message: 'Invalid approval parameters.' }
            : { code: -32601, message: 'Unsupported server request.' })
          events.warning(supported ? 'App Server sent an invalid approval request.'
            : 'App Server requested an unsupported action. Use a compatible Codex client.')
        } catch {
          events.warning('Could not reply to an App Server request. Reconnect to refresh server state.')
        }
      },
      disconnected: events.disconnected,
      protocolError: error => events.warning(error.message),
    })
  }

  async connect(onOpen: () => void) {
    await this.rpc.connect()
    onOpen()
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

  listLoadedThreads(cursor: string | null) {
    return this.call('thread/loaded/list', { cursor, limit: 40 })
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

  private async call<M extends ClientRequest['method']>(
    method: M,
    params: Extract<ClientRequest, { method: M }>['params'],
  ): Promise<Results[M]> {
    const result = await this.rpc.call(method, params)
    if (!validResult(method, result)) {
      throw new RpcProtocolError(`Invalid ${method} response. Check the Codex version.`)
    }
    if ('threadId' in params && (method === 'thread/read' || method === 'thread/resume')
      && (result as Results['thread/read']).thread.id !== params.threadId) {
      throw new RpcProtocolError(`Unexpected thread in ${method} response.`)
    }
    return result as Results[M]
  }
}
