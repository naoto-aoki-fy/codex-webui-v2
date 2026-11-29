import type { CodexClient } from './client.ts'
import { isThreadId } from './wire.ts'
import type { Results } from '../protocol/generated/mvp.ts'
import type { SortDirection } from '../protocol/generated/v2/SortDirection.ts'
import type { Thread } from '../protocol/generated/v2/Thread.ts'
import type { ThreadReadState } from '../protocol/generated/v2/ThreadReadState.ts'
import { isRecord, RpcRemoteError } from '../rpc/client.ts'
import storage from '../history/scripts/storage.py?raw'
import list from '../history/scripts/thread-list.py?raw'

const script = storage + '\n' + list
const pageSize = 40
const invalid = 'App Server returned an invalid SQLite thread page.'

type Sort = { sortKey: 'updated_at' | 'created_at'; sortDirection: SortDirection }
type Candidate = [id: string, title: string | null, cwd: string, updatedAt: number, createdAt: number]
type Cursor = [timestamp: number, id: string]
type NativeMatch = { thread: Thread; receipt: ThreadReadState | undefined }
export type ThreadListDetails = { name: string | null; cwd: string; updatedAt: number; createdAt: number }

function isCandidate(row: unknown): row is Candidate {
  return Array.isArray(row) && row.length === 5 && isThreadId(row[0])
    && (row[1] === null || typeof row[1] === 'string') && typeof row[2] === 'string'
    && Number.isSafeInteger(row[3]) && Number.isSafeInteger(row[4])
}

async function readCandidates(client: CodexClient, args: object) {
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let stdout = ''
  let exitCode: number
  try {
    exitCode = await client.commands.run(['python3', '-I', '-c', script, JSON.stringify(args)], {
      sandboxPolicy: { type: 'dangerFullAccess' },
      timeoutMs: 10_000, stdoutLimit: 512 * 1024, stderrLimit: 2048,
      output: (stream, bytes) => { if (stream === 'stdout') stdout += decoder.decode(bytes, { stream: true }) },
    })
  } catch (error) {
    if (error instanceof RpcRemoteError && error.commandStartFailed) {
      throw new Error('Python 3 could not start on App Server.')
    }
    throw new Error(error instanceof RpcRemoteError ? 'App Server rejected the SQLite list command.'
      : 'The SQLite list command could not finish.')
  }
  if (exitCode !== 0) throw new Error('Python 3 could not read the thread database on App Server.')
  let value: unknown
  try { value = JSON.parse(stdout + decoder.decode()) } catch { throw new Error(invalid) }
  if (isRecord(value) && value.status === 'unavailable') {
    throw new Error('The read-only SQLite thread database is unavailable on App Server.')
  }
  if (!isRecord(value) || !Array.isArray(value.rows) || !value.rows.every(isCandidate)
    || value.rows.length > pageSize || typeof value.more !== 'boolean'
    || (value.more && value.rows.length !== pageSize)) throw new Error(invalid)
  return { rows: value.rows as Candidate[], more: value.more }
}

async function readNativeMatches(
  client: CodexClient, archived: boolean, current: () => boolean, candidates?: ReadonlyMap<string, Cursor>,
) {
  const matches = new Map<string, NativeMatch>()
  for await (const { data, readStates } of client.listThreadPages(archived, candidates && [...candidates.keys()])) {
    if (!current()) return
    for (const thread of data) {
      if (candidates && !candidates.has(thread.id)) return null
      const receipt = readStates && Object.hasOwn(readStates, thread.id) ? readStates[thread.id] : undefined
      matches.set(thread.id, { thread, receipt })
    }
  }
  return matches
}

export async function listSqliteThreads(
  client: CodexClient, codexHome: string, sqliteHome: string, archived: boolean,
  sort: Sort, savedCursor: string | null, current: () => boolean,
) {
  if (!codexHome) throw new Error('SQLite thread lists require a Linux App Server with a Codex home directory.')
  const data: Results['thread/list']['data'] = []
  const readStates: NonNullable<Results['thread/list']['readStates']> = Object.create(null)
  const details = new Map<string, ThreadListDetails>()
  let nativeIndex: Map<string, NativeMatch> | undefined
  let cursor = savedCursor === null ? null : JSON.parse(savedCursor) as Cursor
  let more = true
  while (more && data.length < pageSize) {
    const page = await readCandidates(client, { codexHome, sqliteHome, archived, ...sort, cursor })
    if (!current()) return
    more = page.more
    if (!page.rows.length) break
    const candidates = new Map<string, Cursor>()
    let previous = cursor
    for (const row of page.rows) {
      const id = row[0]
      const timestamp = row[sort.sortKey === 'updated_at' ? 3 : 4]
      const advances = !previous || (sort.sortDirection === 'desc'
        ? timestamp < previous[0] || (timestamp === previous[0] && id < previous[1])
        : timestamp > previous[0] || (timestamp === previous[0] && id > previous[1]))
      if (!advances || candidates.has(id)) throw new Error(invalid)
      previous = [timestamp, id]
      candidates.set(id, previous)
    }
    let matched = nativeIndex ?? await readNativeMatches(client, archived, current, candidates)
    if (!current() || matched === undefined) return
    if (matched === null) {
      // The server returned IDs outside the filter. Start over with the same archive scope.
      matched = await readNativeMatches(client, archived, current)
      if (!current() || !matched) return
      nativeIndex = matched
    }
    for (const [index, [id, name, cwd, updatedAt, createdAt]] of page.rows.entries()) {
      cursor = candidates.get(id)!
      const match = matched.get(id)
      if (match && !details.has(id)) {
        data.push(match.thread)
        if (match.receipt) readStates[id] = match.receipt
        details.set(id, { name, cwd, updatedAt, createdAt })
      }
      if (data.length === pageSize) {
        more ||= index < page.rows.length - 1
        break
      }
    }
  }
  return { data, readStates, details, nextCursor: more ? JSON.stringify(cursor) : null }
}
