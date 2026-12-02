import type { CodexClient } from './client.ts'
import { isThreadId, isProject } from './wire.ts'
import type { Project } from '../protocol/generated/v2/Project.ts'
import type { ProjectSortKey } from '../protocol/generated/v2/ProjectSortKey.ts'
import type { SortDirection } from '../protocol/generated/v2/SortDirection.ts'
import type { ThreadListParams } from '../protocol/generated/v2/ThreadListParams.ts'
import type { ThreadReadState } from '../protocol/generated/v2/ThreadReadState.ts'
import { isRecord, RpcRemoteError } from '../rpc/client.ts'
import storage from '../history/scripts/storage.py?raw'
import list from '../history/scripts/thread-list.py?raw'

const script = storage + '\n' + list
const pageSize = 40
const directoryPageSize = 5
const invalid = 'App Server returned an invalid SQLite list response.'

type SortKey = 'updated_at' | 'created_at' | 'section_position' | 'title'
export type SqliteThreadFilters = Pick<ThreadListParams,
  'sectionId' | 'projectId' | 'searchTerm' | 'includedThreadIds' | 'modelProviders'> & {
    archived: boolean; sortKey: SortKey; sortDirection: SortDirection; cwd?: string
  }
type Cursor = [order: number | string | null, id: string]
export type ThreadListRow = {
  id: string; name: string | null; cwd: string; updatedAt: number; createdAt: number
  modelProvider?: string; projectId?: string | null; sectionId?: string | null
}
type Row = [string, string | null, string, number, number, string | null, string | null, (string | null)?]

const nullableText = (value: unknown): value is string | null => value === null || typeof value === 'string'

function isRow(row: unknown): row is Row {
  return Array.isArray(row) && (row.length === 7 || (row.length === 8 && nullableText(row[7]))) && isThreadId(row[0])
    && nullableText(row[1]) && typeof row[2] === 'string'
    && Number.isSafeInteger(row[3]) && Number.isSafeInteger(row[4])
    && nullableText(row[5]) && nullableText(row[6])
}

function readPage(value: Record<string, unknown>, limit = pageSize) {
  const { rows, cursor } = value
  if (!Array.isArray(rows) || rows.length > limit) throw new Error(invalid)
  if (cursor !== null && (!Array.isArray(cursor) || cursor.length !== 2
    || !(nullableText(cursor[0]) || Number.isSafeInteger(cursor[0]))
    || rows.length !== limit || typeof cursor[1] !== 'string')) throw new Error(invalid)
  return { rows, cursor: cursor as Cursor | null }
}

export class SqliteSidebar {
  private readonly unsupported = new Set<string>()

  constructor(private client: CodexClient, private codexHome: string, private sqliteHome: string) {}

  private async read(feature: string, args: object, compatibilityKey = feature) {
    if (this.unsupported.has(compatibilityKey)) return
    const decoder = new TextDecoder('utf-8', { fatal: true })
    let stdout = ''
    let exitCode: number
    try {
      exitCode = await this.client.commands.run(['python3', '-I', '-c', script,
        JSON.stringify({ codexHome: this.codexHome, sqliteHome: this.sqliteHome, feature, ...args })], {
        sandboxPolicy: { type: 'dangerFullAccess' },
        disableTimeout: true,
        stdoutLimit: 512 * 1024, stderrLimit: 2048,
        output: (stream, bytes) => { if (stream === 'stdout') stdout += decoder.decode(bytes, { stream: true }) },
      })
    } catch (error) {
      if (error instanceof RpcRemoteError && error.commandStartFailed) {
        throw new Error('Python 3 could not start on App Server.')
      }
      throw new Error(error instanceof RpcRemoteError ? 'App Server rejected the SQLite list command.'
        : 'The SQLite list command could not finish.')
    }
    if (exitCode !== 0) throw new Error('Python 3 could not read the sidebar database on App Server.')
    let value: unknown
    try { value = JSON.parse(stdout + decoder.decode()) } catch { throw new Error(invalid) }
    if (!isRecord(value)) throw new Error(invalid)
    if (value.status === 'unsupported') {
      this.unsupported.add(compatibilityKey)
      return
    }
    if (value.status === 'unavailable') {
      throw new Error('The read-only SQLite sidebar database is unavailable on App Server.')
    }
    return value
  }

  async pinned() {
    const value = await this.read('pinned', {})
    if (value && typeof value.available !== 'boolean') throw new Error(invalid)
    return value?.available as boolean | undefined
  }

  async projects(sortKey: ProjectSortKey, current: () => boolean) {
    const projects = new Map<string, Project>()
    let cursor: Cursor | null = null
    do {
      const value = await this.read('projects', { sortKey, cursor }, 'projects:' + sortKey)
      if (!value || !current()) return
      const page = readPage(value)
      if (!page.rows.every(isProject) || (page.cursor && page.cursor[1] !== page.rows.at(-1)?.id)) {
        throw new Error(invalid)
      }
      for (const project of page.rows) {
        if (projects.has(project.id)) throw new Error(invalid)
        projects.set(project.id, project)
      }
      cursor = page.cursor
    } while (cursor)
    return projects
  }

  async directoryPaths(provider: string, current: () => boolean) {
    const paths = new Map<string, number | null>()
    let cursor: string | null = null
    do {
      const value = await this.read('directoryPaths', { cursor, ...(provider && { modelProviders: [provider] }) },
        provider ? 'directoryPaths:provider' : 'directoryPaths')
      if (!value || !current()) return
      const { rows, cursor: next } = value
      if (!Array.isArray(rows) || rows.length > pageSize) throw new Error(invalid)
      for (const row of rows) {
        if (!Array.isArray(row) || row.length !== 2) throw new Error(invalid)
        const [cwd, updated] = row
        if (typeof cwd !== 'string' || paths.has(cwd) || (updated !== null && !Number.isSafeInteger(updated))) {
          throw new Error(invalid)
        }
        paths.set(cwd, updated === null ? null : updated / 1000)
      }
      if (next !== null && (typeof next !== 'string' || rows.length !== pageSize || next !== rows.at(-1)?.[0])) {
        throw new Error(invalid)
      }
      cursor = next
    } while (cursor !== null)
    return paths
  }

  async threads(feature: string, filters: SqliteThreadFilters, savedCursor: string | null) {
    const value = await this.read(feature, { ...filters, cursor: savedCursor === null ? null : JSON.parse(savedCursor) },
      filters.modelProviders?.length ? feature + ':provider' : feature)
    if (!value) return
    const directory = feature === 'directoryThreads'
    const { rows, cursor } = readPage(value, directory ? directoryPageSize : pageSize)
    if (!rows.every(isRow) || new Set(rows.map(row => row[0])).size !== rows.length
      || (cursor && cursor[1] !== rows.at(-1)?.[0])
      || typeof value.projects !== 'boolean' || typeof value.sections !== 'boolean') throw new Error(invalid)
    const { latestUpdate } = value
    if (directory && (!value.sections || rows.some(row => row[2] !== filters.cwd)
      || (savedCursor === null && (rows.length ? !Number.isSafeInteger(latestUpdate) : latestUpdate !== null)))) {
      throw new Error(invalid)
    }
    const receipts = value.receipts
    const readStates = receipts === null ? undefined : new Map<string, ThreadReadState>()
    if (readStates) {
      if (!isRecord(receipts)) throw new Error(invalid)
      for (const [id] of rows) {
        if (!Object.hasOwn(receipts, id)) continue
        const receipt = receipts[id]
        if (!Array.isArray(receipt) || receipt.length !== 2 || !nullableText(receipt[0])
          || typeof receipt[1] !== 'string' || !receipt[1]) throw new Error(invalid)
        const [position, revision] = receipt
        const firstUnread = position === null ? null
          : position === '' ? { type: 'threadStart' } as const : { type: 'turn', turnId: position } as const
        readStates.set(id, { firstUnread, revision })
      }
    }
    const data: ThreadListRow[] = rows.map(([id, name, cwd, updatedAt, createdAt, projectId, sectionId, modelProvider]) => ({
      id, name, cwd, updatedAt: updatedAt / 1000, createdAt: createdAt / 1000,
      modelProvider: modelProvider || undefined,
      projectId: value.projects ? projectId : undefined,
      sectionId: value.sections ? sectionId : undefined,
    }))
    return { data, readStates, nextCursor: cursor === null ? null : JSON.stringify(cursor),
      latestUpdate: typeof latestUpdate === 'number' ? latestUpdate / 1000 : null }
  }
}
