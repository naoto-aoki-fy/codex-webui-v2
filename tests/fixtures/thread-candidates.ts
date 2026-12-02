import type { WebSocketRoute } from '@playwright/test'

export type CandidateRequest = {
  feature: string
  archived: boolean
  sortKey: 'updated_at' | 'created_at' | 'section_position' | 'title'
  sortDirection: 'asc' | 'desc'
  cursor: [number | string, string] | null
  includedThreadIds?: string[]
  cwd?: string
  modelProviders?: string[]
}

export type CandidateRow = { id: string; name: string | null; cwd: string; createdAt: number; updatedAt?: number;
  title?: string; projectId?: string | null; section?: { id: string } | null; position?: number
  threadSource?: 'user' | 'automation' | null; modelProvider?: string }

export function replySqlite(socket: WebSocketRoute, frame: { id: string | number; processId: string }, value: unknown) {
  socket.send(JSON.stringify({ method: 'command/exec/outputDelta', params: {
    processId: frame.processId, stream: 'stdout', capReached: false,
    deltaBase64: Buffer.from(JSON.stringify(value)).toString('base64'),
  } }))
  socket.send(JSON.stringify({ id: frame.id, result: { exitCode: 0, stdout: '', stderr: '' } }))
}

export function replyToThreadCandidates(
  socket: WebSocketRoute, frame: { id: string | number; processId: string }, request: CandidateRequest, rows: CandidateRow[],
  readStates: Record<string, { firstUnread: { type: 'threadStart' | 'turn'; turnId?: string } | null; revision: string }> | null = {},
  metadata = { projects: true, sections: true },
) {
  const key = (row: CandidateRow) => {
    switch (request.sortKey) {
      case 'updated_at': return (row.updatedAt ?? row.createdAt) * 1000
      case 'created_at': return row.createdAt * 1000
      case 'title': return row.name || row.title || 'New thread'
      case 'section_position': return row.position ?? 0
    }
  }
  const direction = request.sortDirection === 'asc' ? 1 : -1
  const compare = (row: CandidateRow, order: number | string, id: string) => {
    const sort = key(row)
    return direction * (sort < order ? -1 : sort > order ? 1 : row.id < id ? -1 : Number(row.id > id))
  }
  const directory = request.feature === 'directoryThreads'
  const limit = directory ? 5 : 40
  const eligible = directory ? rows.filter(row => row.cwd === request.cwd
    && row.section?.id !== '01984de2-8f74-7c91-a3b2-5c5e937cf318'
    && (!request.modelProviders?.length || request.modelProviders.includes(row.modelProvider ?? ''))) : rows
  const remaining = eligible.filter(row => (!request.includedThreadIds || request.includedThreadIds.includes(row.id))
      && (!request.cursor || compare(row, ...request.cursor) > 0))
    .sort((a, b) => compare(a, key(b), b.id))
  const page = remaining.slice(0, limit)
  const last = page.at(-1)
  replySqlite(socket, frame, {
    cursor: remaining.length > limit && last ? [key(last), last.id] : null,
    ...(directory && !request.cursor && { latestUpdate: eligible.length
      ? Math.max(...eligible.map(row => (row.updatedAt ?? row.createdAt) * 1000)) : null }),
    rows: page.map(row => [row.id, row.name || row.title || null, row.cwd, (row.updatedAt ?? row.createdAt) * 1000,
      row.createdAt * 1000, metadata.projects ? row.projectId ?? null : null,
      metadata.sections ? row.section?.id ?? null : null,
      ...(row.modelProvider === undefined ? [] : [row.modelProvider])]),
    ...metadata,
    receipts: readStates && Object.fromEntries(page.filter(row => row.threadSource == null || row.threadSource === 'user')
      .map(({ id }) => {
        const receipt = readStates[id]
        const position = receipt?.firstUnread
        return [id, [position?.type === 'threadStart' ? '' : position?.turnId ?? null,
          receipt?.revision ?? 'initial:' + id]]
      })),
  })
}
