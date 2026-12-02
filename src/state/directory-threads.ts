import type { SqliteSidebar } from '../codex/sqlite-thread-list.ts'
import { compareCwdGroups, ThreadPage, type CwdOrder, type ThreadLists, type ThreadOrder } from './thread-lists.ts'

type DirectoryPageResult = Awaited<ReturnType<SqliteSidebar['threads']>>
type ReadPage = (cwd: string, cursor: string | null, current: () => boolean) => Promise<DirectoryPageResult>
type DirectoryPage = ThreadPage & { latestUpdate?: number | null }
const concurrency = 4
const initialDirectoryCount = 3

export class DirectoryThreads {
  readonly pages = new Map<string, DirectoryPage>()
  status: 'idle' | 'loading' | 'ready' | 'unsupported' = 'idle'
  error = ''
  private enumerated = false
  private needsInitial = true
  private wantsInitial = false
  pathsReady = false
  private provider: { id: string }
  private stopped = false
  private active = 0
  private enumerationSlot?: () => void
  private readonly queued = new Map<string, { run: () => Promise<void>; resolve: () => void }>()

  constructor(
    private readonly sqlite: SqliteSidebar,
    private readonly store: ThreadLists,
    private readonly readPage: ReadPage,
    private readonly changed: () => void,
    private readonly fallback: () => void,
    private readonly cwdOrder: () => CwdOrder,
    provider: string,
    previous?: DirectoryThreads,
  ) {
    this.provider = { id: provider }
    if (previous?.enumerated && previous.status !== 'unsupported' && previous.provider.id === provider) {
      this.enumerated = true
      this.needsInitial = previous.needsInitial
      this.pathsReady = previous.pathsReady
      this.status = 'ready'
      for (const [cwd, page] of previous.pages) {
        page.retain()
        this.pages.set(cwd, page)
      }
    }
  }

  stop() {
    this.stopped = true
    this.clearQueue()
    this.releaseEnumerationSlot()
    if (this.status === 'loading') this.status = this.enumerated ? 'ready' : 'idle'
    for (const page of this.pages.values()) page.loading = page.reconcile = false
  }

  private clearQueue() {
    for (const { resolve } of this.queued.values()) resolve()
    this.queued.clear()
  }

  private releaseEnumerationSlot() {
    this.enumerationSlot?.()
    this.enumerationSlot = undefined
  }

  open(pathsOnly = false) {
    if (!pathsOnly) this.wantsInitial = true
    if (this.stopped || this.error) return
    if (!this.pathsReady) return this.discover(false)
    if (this.status === 'ready' && this.wantsInitial && this.needsInitial) return this.loadInitial()
  }

  resetProvider(provider: string) {
    this.provider = { id: provider }
    this.needsInitial = true
    this.wantsInitial = this.pathsReady = false
    this.error = ''
    this.clearQueue()
    for (const cwd of this.pages.keys()) this.pages.set(cwd, new ThreadPage())
    if (this.status === 'unsupported') this.status = 'idle'
  }

  resetThreadOrder() {
    const refresh: string[] = []
    this.clearQueue()
    for (const [cwd, page] of this.pages) {
      if (!page.loaded && !page.loading) continue
      const replacement: DirectoryPage = new ThreadPage()
      replacement.latestUpdate = page.latestUpdate
      this.pages.set(cwd, replacement)
      refresh.push(cwd)
    }
    return this.loadPages(refresh, false)
  }

  private async loadPages(cwds: string[], refresh: boolean) {
    const requests = cwds.flatMap(cwd => {
      const page = this.pages.get(cwd)
      return page ? [{ cwd, page }] : []
    })
    if (!requests.length) return
    const work = requests.map(({ cwd, page }) => {
      if (refresh && page.loading && !this.queued.has(cwd)) page.reconcile = true
      return this.enqueue(cwd, refresh)
    })
    this.changed()
    await Promise.all(work)
  }

  async discover(refresh: boolean, waitingOnly = false) {
    if (this.stopped || this.status === 'loading' || this.status === 'unsupported') return
    const previous = new Set(this.pages.keys())
    const provider = this.provider
    const current = () => !this.stopped && provider === this.provider
    this.status = 'loading'
    this.error = ''
    this.changed()
    try {
      if (this.active === concurrency) await new Promise<void>(resolve => { this.enumerationSlot = resolve })
      if (!current()) return
      const paths = await this.sqlite.directoryPaths(provider.id, current)
      if (!current()) return
      if (!paths) return this.useFallback()
      this.enumerated = true
      this.pathsReady = true
      for (const cwd of previous) if (!paths.has(cwd)) this.pages.delete(cwd)
      for (const [cwd, latestUpdate] of paths) {
        const page: DirectoryPage = this.pages.get(cwd) ?? new ThreadPage()
        page.latestUpdate = latestUpdate
        this.pages.set(cwd, page)
      }
    } catch (error) {
      if (current()) this.error = `Could not load directories. ${this.message(error)}`
    } finally {
      if (!this.stopped && this.status === 'loading') {
        this.status = this.enumerated ? 'ready' : 'idle'
        this.changed()
        if (current()) this.pump()
        else if (this.wantsInitial) void this.open()
      }
    }
    if (!current() || this.error || this.status !== 'ready') return
    if (this.wantsInitial && this.needsInitial) return this.loadInitial()
    if (refresh) {
      const eligible = [...this.pages].filter(([, page]) => (page.loaded || page.loading)
        && (!waitingOnly || page.stale === 'waiting'))
      return this.loadPages(eligible.map(([cwd]) => cwd), true)
    }
  }

  private loadInitial() {
    this.needsInitial = false
    const top = this.orderedGroups(this.cwdOrder(), this.provider.id).slice(0, initialDirectoryCount)
    return this.loadPages(top.map(group => group.cwd), false)
  }

  refreshCwd(cwd: string) {
    if (this.stopped || this.status === 'unsupported') return
    if (!this.pages.has(cwd)) this.pages.set(cwd, new ThreadPage())
    const page = this.pages.get(cwd)!
    if (page.loading) {
      if (!this.queued.has(cwd)) page.reconcile = true
    } else if (page.loaded && this.status === 'ready') void this.load(cwd, true)
  }

  load(cwd: string, refresh = false): Promise<void> {
    const work = this.enqueue(cwd, refresh)
    this.changed()
    return work
  }

  private enqueue(cwd: string, refresh: boolean): Promise<void> {
    const page = this.pages.get(cwd)
    if (this.stopped || this.status === 'unsupported' || !page) return Promise.resolve()
    const replace = refresh || !!page.stale
    if (page.loading || (!replace && page.loaded && page.cursor === null && !page.error)) return Promise.resolve()
    const current = () => !this.stopped && this.status !== 'unsupported' && this.pages.get(cwd) === page
    page.loading = true
    page.error = ''
    return new Promise(resolve => {
      this.queued.set(cwd, { resolve, run: async () => {
        try {
          if (current()) await this.read(cwd, page, replace, current)
        } finally {
          resolve()
        }
      } })
      this.pump()
    })
  }

  private pump() {
    while (this.status === 'ready' && !this.stopped && this.active < concurrency && this.queued.size) {
      const [cwd, { run }] = this.queued.entries().next().value!
      this.queued.delete(cwd)
      this.active++
      void run().finally(() => {
        this.active--
        this.releaseEnumerationSlot()
        this.pump()
      })
    }
  }

  private async read(cwd: string, page: DirectoryPage, replace: boolean, current: () => boolean) {
    const revision = this.store.begin()
    const result = new ThreadPage()
    const pages: NonNullable<DirectoryPageResult>[] = []
    let cursor = replace ? null : page.cursor
    try {
      for (let index = 0; index < (replace ? Math.max(1, page.pageCount) : 1); index++) {
        const data = await this.readPage(cwd, cursor, () => current() && !page.reconcile)
        if (!current() || page.reconcile) return
        if (!data) return this.useFallback()
        pages.push(data)
        result.append(data.data.map(row => row.id), data.nextCursor)
        if (result.error || (cursor !== null && data.nextCursor === cursor)) {
          throw new Error('App Server repeated a page cursor. Retry this directory.')
        }
        cursor = data.nextCursor
        if (cursor === null) break
      }
      for (const { data, readStates } of pages) {
        for (const row of data) {
          this.store.mergeRow(row, revision, readStates?.get(row.id) ?? null)
          this.store.setArchived(row.id, false, revision)
          this.store.markListed(row.id)
        }
      }
      if (replace || !page.loaded) page.latestUpdate = pages[0].latestUpdate
      if (replace) page.replace(result)
      else page.append([...result.ids], result.cursor)
    } catch (error) {
      if (current() && !page.reconcile) {
        page.error = `Could not load threads. ${this.message(error)}`
        if (replace) page.stale = 'failed'
      }
    } finally {
      if (current()) {
        page.loading = false
        if (page.reconcile) {
          page.reconcile = false
          void this.load(cwd, true)
        } else this.changed()
      }
    }
  }

  private useFallback() {
    this.status = 'unsupported'
    this.clearQueue()
    this.fallback()
  }

  groups(order: CwdOrder, threadOrder: ThreadOrder, provider = '') {
    return this.orderedGroups(order, provider).map(({ cwd, page, live, latestUpdate }) => {
      const ids = this.store.ordinaryIds(new Set([...page.ids, ...live]), true)
      return { cwd, page, ids: this.store.sortOrdinary(ids, threadOrder, true, true), latestUpdate }
    })
  }

  private orderedGroups(order: CwdOrder, provider: string) {
    const started = new Map<string, string[]>()
    for (const id of this.store.ordinaryIds(this.store.pendingStarts(), true)) {
      const thread = this.store.displayThread(id)
      if (thread?.cwd === undefined || (provider && thread.modelProvider !== provider)) continue
      const group = started.get(thread.cwd) ?? []
      group.push(id)
      started.set(thread.cwd, group)
    }
    return [...this.pages].map(([cwd, page]) => {
      const live = started.get(cwd) ?? []
      let latestUpdate = page.latestUpdate ?? -Infinity
      for (const id of live) {
        const thread = this.store.displayThread(id)!
        latestUpdate = Math.max(latestUpdate, thread.updatedAt ?? thread.createdAt ?? -Infinity)
      }
      return { cwd, page, live, latestUpdate }
    }).sort((a, b) => compareCwdGroups(order, a, b))
  }

  private message(error: unknown) {
    return error instanceof Error ? error.message : 'Unexpected App Server error.'
  }
}
