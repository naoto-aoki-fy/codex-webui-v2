import type { CodexClient } from '../codex/client.ts'
import type { Turn } from '../protocol/generated/v2/Turn.ts'
import type { TurnsPage } from '../protocol/generated/v2/TurnsPage.ts'
import { RpcProtocolError, RpcRemoteError } from '../rpc/client.ts'
import { type Conversation, type HistoryPage, isTerminalTurn } from './conversation.ts'

type ReconnectHistory = {
  latest: TurnsPage
  snapshots: { turn: Turn; page: HistoryPage; index: number }[]
  removed: string[]
  order: string[]
  olderCursor?: string | null
}

async function* pages(
  client: CodexClient, id: string, cursor: string | null, direction: 'asc' | 'desc', current: () => boolean,
) {
  const seen = new Set<string | null>()
  do {
    if (seen.has(cursor)) throw new RpcProtocolError('App Server repeated a history cursor.')
    seen.add(cursor)
    const page = await client.listTurns(id, cursor, direction, true)
    if (!current()) return
    const source: HistoryPage = { cursor, sortDirection: direction, reconnect: true }
    yield { page, source }
    cursor = page.nextCursor
  } while (cursor)
}

export async function readReconnectHistory(
  client: CodexClient, id: string, conversation: Conversation, latest: TurnsPage, current: () => boolean, latestFromList = false,
): Promise<ReconnectHistory> {
  const boundary = conversation.latestHistory!
  const newest = latest.data[0]
  const known = [...conversation.turns.keys()]
  const positions = new Map(known.map((id, index) => [id, index]))
  const wasSaved = (turn: Turn) => !!conversation.turns.get(turn.id)?.savedStatus
  const boundaryIndex = boundary.id ? positions.get(boundary.id) ?? -1 : -1
  const targets = new Set(known.filter(id => conversation.turns.get(id)?.reconnectItems))
  if (newest && !isTerminalTurn(newest.status)) targets.add(newest.id)
  const snapshots = new Map<string, ReconnectHistory['snapshots'][number]>()
  const remember = (turn: Turn, page: HistoryPage, index: number) => {
    if (!snapshots.has(turn.id)) snapshots.set(turn.id, { turn, page, index })
  }
  let recover = latestFromList || conversation.rewindRevision > 0 || (boundary.id !== undefined && boundaryIndex < 0)
  let olderCursor: ReconnectHistory['olderCursor']
  let verifyOlderFrom = latest.nextCursor
  const removed: string[] = []
  let verifiedFrom = boundaryIndex

  if (!recover && newest?.id !== boundary.id && boundary.cursor) {
    try {
      for await (const { page, source } of pages(client, id, boundary.cursor, 'asc', current)) {
        if (!snapshots.size) {
          if (page.data[0]?.id !== boundary.id) {
            recover = true
            break
          }
          verifyOlderFrom = page.backwardsCursor ?? latest.nextCursor
        }
        page.data.forEach((turn, index) => remember(turn, source, index))
      }
    } catch (error) {
      if (!(error instanceof RpcRemoteError) || !error.invalidHistoryCursor) throw error
      recover = true
    }
    if (!newest || !snapshots.has(newest.id)) recover = true
  } else if (newest?.id !== boundary.id) {
    // Without a reverse cursor, find the old boundary by ID from the new connection.
    recover = true
  }

  if (recover) {
    if (!current()) return { latest, snapshots: [], removed: [], order: [] }
    const page = latestFromList && conversation.rewindRevision === 0 ? latest
      : await client.listTurns(id, null, 'desc', true)
    snapshots.clear()
    const source: HistoryPage = { cursor: null, reconnect: true }
    page.data.forEach((turn, index) => remember(turn, source, index))
    let overlap = page.data.find(wasSaved)
    if (!overlap && page.nextCursor && !boundary.cursor) {
      for await (const { page: older, source } of pages(client, id, page.nextCursor, 'desc', current)) {
        older.data.forEach((turn, index) => remember(turn, source, index))
        overlap = older.data.find(wasSaved)
        if (overlap || !older.nextCursor) {
          olderCursor = older.nextCursor
          break
        }
      }
    }
    const keepThrough = overlap ? positions.get(overlap.id)! : -1
    const covered = [...snapshots.keys()].map(id => positions.get(id) ?? -1).filter(index => index >= 0)
    verifiedFrom = covered.length ? Math.min(...covered) : -1
    removed.push(...known.slice(keepThrough + 1).filter(id => !snapshots.has(id)))
    if (keepThrough < 0 && olderCursor === undefined) olderCursor = page.nextCursor
    // The fresh page reflects the history after a rewind or cursor invalidation.
    latest = page
    verifyOlderFrom = page.nextCursor
  } else if (newest && !snapshots.has(newest.id)) {
    remember(newest, { cursor: null, reconnect: true }, 0)
  }

  // Verify older incomplete turns by summary, stopping at the oldest target or a
  // known turn before it. Items for intervening completed turns stay untouched.
  const order = [...snapshots.keys()]
  if (recover) order.reverse()
  const remaining = new Set([...targets].filter(id => !snapshots.has(id) && !removed.includes(id)))
  const oldest = known.findIndex(id => remaining.has(id))
  if (verifyOlderFrom && oldest >= 0 && oldest < verifiedFrom) {
    for await (const { page, source } of pages(client, id, verifyOlderFrom, 'desc', current)) {
      let passed = false
      for (const [index, turn] of page.data.entries()) {
        if (remaining.delete(turn.id)) remember(turn, source, index)
        const position = positions.get(turn.id)
        if (position !== undefined && position < oldest) passed = true
      }
      if (!remaining.size || passed) break
    }
  }
  removed.push(...remaining)
  return {
    latest, removed, olderCursor, order,
    snapshots: [...snapshots.values()].filter(({ turn }) => targets.has(turn.id)
      || !conversation.turns.get(turn.id)?.savedStatus
      || turn.status !== conversation.turns.get(turn.id)?.savedStatus),
  }
}
