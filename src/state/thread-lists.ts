import type { Thread } from '../protocol/generated/v2/Thread.ts'
import type { ThreadReadState } from '../protocol/generated/v2/ThreadReadState.ts'
import type { SortDirection } from '../protocol/generated/v2/SortDirection.ts'
import type { ThreadListRow } from '../codex/sqlite-thread-list.ts'

// Custom sections can share the built-in section's display name.
export const pinnedSectionId = '01984de2-8f74-7c91-a3b2-5c5e937cf318'
export type ListKind = 'ordinary' | 'pinned' | 'archived' | 'search'
export type SearchScope = 'titles' | 'messages'
export const sidebarViews = ['cwd', 'threads', 'projects'] as const
export const cwdOrders = ['recent', 'path-asc', 'path-desc'] as const
export type SidebarView = typeof sidebarViews[number]
export type CwdOrder = typeof cwdOrders[number]

type ThreadOrderSpec =
  | { sortKey: 'updated_at' | 'created_at'; sortDirection: SortDirection }
  | { sortKey: 'title'; sortDirection: SortDirection }

export const threadOrders = {
  'updated-desc': { sortKey: 'updated_at', sortDirection: 'desc' },
  'updated-asc': { sortKey: 'updated_at', sortDirection: 'asc' },
  'created-desc': { sortKey: 'created_at', sortDirection: 'desc' },
  'created-asc': { sortKey: 'created_at', sortDirection: 'asc' },
  'title-asc': { sortKey: 'title', sortDirection: 'asc' },
  'title-desc': { sortKey: 'title', sortDirection: 'desc' },
} as const satisfies Record<string, ThreadOrderSpec>
export type ThreadOrder = keyof typeof threadOrders

export function threadListSort(order: ThreadOrder) {
  const sort = threadOrders[order]
  return sort.sortKey === 'title' ? undefined : sort
}

export function threadTitle(thread?: Pick<Thread, 'name' | 'preview'>, fallback = 'Conversation') {
  return thread?.name || thread?.preview || (thread ? 'New thread' : fallback)
}

export function forkTitle(thread: Pick<Thread, 'name' | 'preview'>) {
  const title = threadTitle(thread)
  const prefix = /^Fork(?:\[(\d+)\])?: /.exec(title)
  if (!prefix) return `Fork: ${title}`
  const generation = BigInt(prefix[1] ?? '1') + 1n
  return `Fork[${generation}]: ${title.slice(prefix[0].length)}`
}

function compare<T extends string | number>(a: T, b: T) {
  return a < b ? -1 : a > b ? 1 : 0
}

// UTF-8 BINARY collation follows Unicode code-point order.
function compareSqliteText(a: string, b: string) {
  for (let index = 0; index < Math.min(a.length, b.length);) {
    const first = a.codePointAt(index)!
    const second = b.codePointAt(index)!
    if (first !== second) return first - second
    index += first > 0xffff ? 2 : 1
  }
  return a.length - b.length
}

export function compareCwdGroups(order: CwdOrder, a: { cwd: string; latestUpdate: number },
  b: { cwd: string; latestUpdate: number }) {
  const path = compareSqliteText(a.cwd, b.cwd)
  if (order === 'recent') return compare(b.latestUpdate, a.latestUpdate) || path
  return order === 'path-asc' ? path : -path
}

function updatedAt(thread: Pick<Thread, 'updatedAt' | 'createdAt'>) {
  return thread.updatedAt ?? thread.createdAt ?? -Infinity
}

export class ThreadPage {
  ids = new Set<string>()
  private readonly cursors = new Set<string>()
  cursor: string | null = null
  pageCount = 0
  get loaded() { return this.pageCount > 0 }
  loading = false
  error = ''
  sqlite = false
  stale?: 'waiting' | 'failed'
  replacing = false
  reconcile = false

  retain() {
    this.loading = this.replacing = this.reconcile = false
    if (this.loaded) {
      this.stale = 'waiting'
      this.error = ''
    }
  }

  replace(replacement: ThreadPage) {
    this.ids = replacement.ids
    this.cursor = replacement.cursor
    this.cursors.clear()
    for (const cursor of replacement.cursors) this.cursors.add(cursor)
    this.sqlite = replacement.sqlite
    this.pageCount = replacement.pageCount
    this.stale = undefined
  }

  append(ids: string[], cursor: string | null) {
    for (const id of ids) this.ids.add(id)
    this.pageCount++
    this.cursor = cursor ?? null
    if (this.cursor !== null) {
      if (this.cursors.has(this.cursor)) {
        this.cursor = null
        this.error = 'App Server repeated a page cursor. Refresh this list to continue.'
      } else this.cursors.add(this.cursor)
    }
  }
}

type Change<T> = { value: T; revision: number }

export class ThreadLists {
  readonly metadata = new Map<string, Thread>()
  readonly pages = {
    ordinary: new ThreadPage(), pinned: new ThreadPage(), archived: new ThreadPage(), search: new ThreadPage(),
  }
  private readonly snapshots = new Map<string, number>()
  private readonly listRows = new Map<string, Change<ThreadListRow>>()
  private readonly names = new Map<string, Change<Thread['name']>>()
  private readonly projects = new Map<string, Change<string | null>>()
  private readonly deletedProjects = new Set<string>()
  private readonly statuses = new Map<string, Change<Thread['status']>>()
  private readonly sections = new Map<string, Change<string | null>>()
  private readonly archiveEvents = new Map<string, number>()
  private readonly archives = new Map<string, Change<boolean>>()
  private readonly receipts = new Map<string, Change<ThreadReadState | null>>()
  private readonly deleted = new Set<string>()
  private readonly unlistedStarts = new Set<string>()
  private retainedRevision?: number
  revision = 0

  begin() { return ++this.revision }

  has(id: string) { return this.listRows.has(id) || this.metadata.has(id) }

  retain() {
    this.retainedRevision = this.revision
    for (const page of Object.values(this.pages)) page.retain()
  }

  isFresh(id: string) {
    return this.retainedRevision === undefined || Math.max(this.snapshots.get(id) ?? 0,
      this.listRows.get(id)?.revision ?? 0) > this.retainedRevision && this.liveArchiveState(id) !== undefined
  }

  liveArchiveState(id: string) {
    const archive = this.archives.get(id)
    if (archive && (this.retainedRevision === undefined || archive.revision > this.retainedRevision)) return archive.value
  }

  mergeRow(row: ThreadListRow, revision: number, receipt?: ThreadReadState | null) {
    if (this.deleted.has(row.id)) return
    this.mergeReceipt(row.id, revision, receipt)
    const previous = this.listRows.get(row.id)
    if (!previous || previous.revision <= revision) this.listRows.set(row.id, { value: row, revision })
  }

  private mergeReceipt(id: string, revision: number, receipt?: ThreadReadState | null) {
    if (receipt !== undefined && (this.receipts.get(id)?.revision ?? 0) <= revision) {
      this.receipts.set(id, { value: receipt, revision })
    }
  }

  displayThread(id: string) {
    const thread = this.metadata.get(id)
    const row = this.listRows.get(id)
    if (!row && !thread) return
    const renamed = this.names.get(id)
    const name = row ? renamed && renamed.revision > row.revision ? renamed.value : row.value.name : thread!.name
    const status = this.statuses.get(id)
    const snapshot = this.snapshots.get(id) ?? 0
    const outdatedStatus = this.retainedRevision !== undefined && snapshot <= this.retainedRevision
      && (row?.revision ?? 0) > this.retainedRevision
    return {
      id,
      name,
      title: row ? name || 'New thread' : threadTitle(thread),
      cwd: row?.value.cwd ?? thread!.cwd,
      updatedAt: row?.value.updatedAt ?? thread!.updatedAt,
      createdAt: row?.value.createdAt ?? thread!.createdAt,
      projectId: this.projectId(id),
      modelProvider: thread?.modelProvider || row?.value.modelProvider,
      status: status && status.revision > Math.max(snapshot, outdatedStatus ? this.retainedRevision ?? 0 : 0)
        ? status.value : (outdatedStatus ? undefined : thread?.status) ?? { type: 'notLoaded' as const },
      ephemeral: thread?.ephemeral ?? false,
    }
  }

  *providerIds() {
    for (const { modelProvider } of this.metadata.values()) if (modelProvider) yield modelProvider
    for (const { value } of this.listRows.values()) if (value.modelProvider) yield value.modelProvider
  }

  projectId(id: string) {
    const row = this.listRows.get(id)
    const snapshot = this.snapshots.get(id) ?? 0
    const event = this.projects.get(id)
    const fromRow = row && row.value.projectId !== undefined && row.revision >= snapshot
    const projectId = event && event.revision > (fromRow ? row.revision : snapshot)
      ? event.value : fromRow ? row.value.projectId : this.metadata.get(id)?.projectId
    return projectId && !this.deletedProjects.has(projectId) ? projectId : null
  }

  merge(thread: Thread, revision: number, receipt?: ThreadReadState | null) {
    const { id } = thread
    if (this.deleted.has(id)) return
    this.mergeReceipt(id, revision, receipt)
    if ((this.snapshots.get(id) ?? 0) > revision) return
    const name = this.names.get(id)
    const status = this.statuses.get(id)
    const project = this.projects.get(id)
    const projectId = project && (project.revision > revision || thread.projectId === undefined)
      ? project.value : thread.projectId ?? null
    const current = this.metadata.get(id)
    this.snapshots.set(id, revision)
    this.metadata.set(id, {
      ...thread,
      turns: [],
      projectId: projectId && !this.deletedProjects.has(projectId) ? projectId : null,
      name: name && name.revision > revision ? name.value : thread.name,
      status: status && status.revision > revision ? status.value : thread.status,
      preview: thread.preview || current?.preview || '',
    })
  }

  projectChangedAfter(id: string, revision: number) { return (this.projects.get(id)?.revision ?? 0) > revision }

  setProject(id: string, value: string | null, revision = this.begin()) {
    if (this.deleted.has(id) || (this.projects.get(id)?.revision ?? 0) > revision
      || (this.snapshots.get(id) ?? 0) > revision) return
    const projectId = value && !this.deletedProjects.has(value) ? value : null
    this.projects.set(id, { value: projectId, revision })
    const thread = this.metadata.get(id)
    if (thread) this.metadata.set(id, { ...thread, projectId })
  }

  removeProject(projectId: string) {
    this.deletedProjects.add(projectId)
    const revision = this.begin()
    for (const [id, thread] of this.metadata) {
      if (thread.projectId === projectId) this.setProject(id, null, revision)
    }
  }

  setName(id: string, value: Thread['name']) {
    this.names.set(id, { value, revision: this.begin() })
    const thread = this.metadata.get(id)
    if (thread) this.metadata.set(id, { ...thread, name: value })
  }

  setStatus(id: string, value: Thread['status']) {
    this.statuses.set(id, { value, revision: this.begin() })
    const thread = this.metadata.get(id)
    if (thread) this.metadata.set(id, { ...thread, status: value })
  }

  nameChangedAfter(id: string, revision: number) { return (this.names.get(id)?.revision ?? 0) > revision }
  sectionChangedAfter(id: string, revision: number) { return (this.sections.get(id)?.revision ?? 0) > revision }
  setSection(id: string, value: string | null) { this.sections.set(id, { value, revision: this.begin() }) }

  sectionId(id: string) {
    const section = this.sections.get(id)
    const row = this.listRows.get(id)
    const snapshot = this.snapshots.get(id) ?? 0
    const fromRow = row && row.value.sectionId !== undefined && row.revision >= snapshot
    return section && section.revision > (fromRow ? row.revision : snapshot)
      ? section.value : fromRow ? row.value.sectionId ?? null : this.metadata.get(id)?.section?.id ?? null
  }

  isPinned(id: string) { return this.sectionId(id) === pinnedSectionId }
  archiveState(id: string) { return this.archives.get(id)?.value }
  archiveChangedAfter(id: string, revision: number) { return (this.archives.get(id)?.revision ?? 0) > revision }
  archiveEventAfter(id: string, revision: number) { return (this.archiveEvents.get(id) ?? 0) > revision }

  applyArchiveEvent(id: string, value: boolean) {
    const revision = this.begin()
    this.archiveEvents.set(id, revision)
    this.setArchived(id, value, revision)
  }

  setArchived(id: string, value: boolean, revision: number) {
    if (!this.deleted.has(id) && !this.archiveChangedAfter(id, revision)) {
      this.archives.set(id, { value, revision })
      if (value) this.unlistedStarts.delete(id)
    }
  }

  isDeleted(id: string) { return this.deleted.has(id) }
  delete(id: string) {
    this.deleted.add(id)
    this.unlistedStarts.delete(id)
    this.metadata.delete(id)
    this.listRows.delete(id)
    this.receipts.delete(id)
    for (const page of Object.values(this.pages)) page.ids.delete(id)
  }

  readState(id: string) { return this.receipts.get(id)?.value }
  hasCurrentReceipt(id: string) {
    const receipt = this.receipts.get(id)
    return !!receipt && (this.retainedRevision === undefined || receipt.revision > this.retainedRevision)
  }
  setReadState(id: string, value: ThreadReadState, revision = this.begin()) {
    if (!this.deleted.has(id) && (this.receipts.get(id)?.revision ?? 0) <= revision) {
      this.receipts.set(id, { value, revision })
    }
  }

  ordinaryIds(ids: Iterable<string>, showPinned: boolean) {
    return [...ids].filter(id => this.has(id) && this.archiveState(id) !== true
      && (!showPinned || !this.isPinned(id)))
  }

  addStarted(id: string) {
    const page = this.pages.ordinary
    if (!page.ids.has(id) && !this.deleted.has(id) && !this.archiveState(id)) {
      this.unlistedStarts.add(id)
      page.ids = new Set([id, ...page.ids])
    }
  }

  markListed(id: string) { this.unlistedStarts.delete(id) }
  pendingStarts() {
    return new Set([...this.pages.ordinary.ids].filter(id => this.unlistedStarts.has(id)))
  }

  sortOrdinary(ids: string[], order: ThreadOrder, withinCwd = true, sqlite = false) {
    const { sortKey, sortDirection } = threadOrders[order]
    const direction = sortDirection === 'asc' ? 1 : -1
    const compareTitles = sqlite ? compareSqliteText : (a: string, b: string) => a.localeCompare(b)
    const tieDirection = !sqlite && (withinCwd || sortKey === 'title') ? 1 : direction
    return [...ids].sort((a, b) => {
      const first = this.displayThread(a)!
      const second = this.displayThread(b)!
      const primary = sortKey === 'title' ? compareTitles(first.title, second.title)
        : sortKey === 'created_at' ? compare(first.createdAt ?? -Infinity, second.createdAt ?? -Infinity)
        : compare(updatedAt(first), updatedAt(second))
      return direction * primary || tieDirection * compare(a, b)
    })
  }

  groupByCwd(sortedIds: string[], order: CwdOrder) {
    const groups = new Map<string, { cwd: string; ids: string[]; latestUpdate: number }>()
    for (const id of sortedIds) {
      const thread = this.displayThread(id)!
      const cwd = thread.cwd ?? ''
      let group = groups.get(cwd)
      if (!group) groups.set(cwd, group = { cwd, ids: [], latestUpdate: -Infinity })
      group.ids.push(id)
      group.latestUpdate = Math.max(group.latestUpdate, updatedAt(thread))
    }
    return [...groups.values()].sort((a, b) => compareCwdGroups(order, a, b))
  }

  ids(kind: ListKind, searchArchived: boolean, showPinned = true) {
    if (kind === 'ordinary') return this.ordinaryIds(this.pages.ordinary.ids, showPinned)
    return [...this.pages[kind].ids].filter(id => {
      if (!this.has(id)) return false
      const archived = this.archiveState(id) === true
      if (kind === 'pinned') return !archived && this.isPinned(id)
      return archived === (kind === 'archived' || searchArchived)
    })
  }
}
