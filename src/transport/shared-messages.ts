import type { RpcId } from '../rpc/client.ts'
import type { SocketInfo, WebSocketOpenError } from './websocket.ts'

export type ConnectionIntent = 'join' | 'reconnect' | 'settings'

export type TabMessage =
  | { type: 'join'; token: number; endpoint: string; compression: boolean; intent: ConnectionIntent; generation: number }
  | { type: 'leave' }
  | { type: 'unbind'; token: number }
  | { type: 'send'; token: number; raw: string }
  | { type: 'forget'; token: number; id: RpcId }

export type WorkerMessage =
  | { type: 'hello' }
  | { type: 'reconnect' }
  | { type: 'open'; token: number; generation: number; socket: SocketInfo | undefined }
  | { type: 'frame'; token: number; raw: string; restored?: true }
  | { type: 'disconnect'; token: number; message: string; openFailure?: WebSocketOpenError['reason'] }
