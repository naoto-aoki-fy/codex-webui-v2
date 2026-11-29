import type { WebSocketRoute } from '@playwright/test'

export type CandidateRequest = {
  archived: boolean
  sortKey: 'updated_at' | 'created_at'
  sortDirection: 'asc' | 'desc'
  cursor: [number, string] | null
}

type Row = { id: string; name: string | null; cwd: string; createdAt: number; updatedAt?: number }

export function replyToThreadCandidates(
  socket: WebSocketRoute, frame: { id: string | number; processId: string }, request: CandidateRequest, rows: Row[],
) {
  const key = (row: Row) => request.sortKey === 'updated_at' ? row.updatedAt ?? row.createdAt : row.createdAt
  const direction = request.sortDirection === 'asc' ? 1 : -1
  const compare = (row: Row, timestamp: number, id: string) =>
    direction * (key(row) - timestamp || (row.id < id ? -1 : Number(row.id > id)))
  const remaining = rows.filter(row => !request.cursor || compare(row, ...request.cursor) > 0)
    .sort((a, b) => compare(a, key(b), b.id))
  const value = {
    more: remaining.length > 40,
    rows: remaining.slice(0, 40).map(row => [row.id, row.name, row.cwd, row.updatedAt ?? row.createdAt, row.createdAt]),
  }
  socket.send(JSON.stringify({ method: 'command/exec/outputDelta', params: {
    processId: frame.processId, stream: 'stdout', capReached: false,
    deltaBase64: Buffer.from(JSON.stringify(value)).toString('base64'),
  } }))
  socket.send(JSON.stringify({ id: frame.id, result: { exitCode: 0, stdout: '', stderr: '' } }))
}
