import type { Project } from '../protocol/generated/v2/Project.ts'
import type { ProjectSortKey } from '../protocol/generated/v2/ProjectSortKey.ts'
import { RpcRemoteError } from '../rpc/client.ts'
import { ThreadPage } from './thread-lists.ts'

export type ProjectAction =
  | { type: 'create'; name: string; roots: Project['roots']; metadata: Project['metadata'] }
  | { type: 'edit'; expected: Project; name?: string; roots?: Project['roots']; metadata?: Project['metadata'] }
  | { type: 'delete'; projectId: string }
  | { type: 'move'; projectId: string; direction: -1 | 1 }

export class Projects {
  records = new Map<string, Project>()
  readonly pages = new Map<string, ThreadPage>()
  status: 'loading' | 'ready' | 'error' | 'unsupported' = 'loading'
  error = ''
  pending = false
  stale?: 'waiting' | 'failed'
  private loaded = false
  private revision = 0
  private refresh?: Promise<void>

  constructor(private order: ProjectSortKey) {}

  get sortKey() { return this.order }
  get canMove() { return this.order === 'position' && this.status === 'ready' }

  retain() {
    this.refresh = undefined
    this.pending = false
    if (this.loaded) {
      this.stale = 'waiting'
      this.error = ''
    }
    for (const page of this.pages.values()) page.retain()
  }

  setSortKey(sortKey: ProjectSortKey) {
    this.order = sortKey
    this.refresh = undefined
    this.status = 'loading'
    this.error = ''
  }

  invalidate() { this.revision++ }

  load(list: (sortKey: ProjectSortKey, current: () => boolean) => Promise<Map<string, Project> | undefined>,
    current: () => boolean, changed: (deleted: string[]) => void) {
    if (this.refresh) return this.refresh
    const refresh: Promise<void> = this.read(list, this.order, () => current() && this.refresh === refresh, changed)
      .finally(() => { if (this.refresh === refresh) this.refresh = undefined })
    this.refresh = refresh
    changed([])
    return refresh
  }

  private async read(
    list: (sortKey: ProjectSortKey, current: () => boolean) => Promise<Map<string, Project> | undefined>,
    sortKey: ProjectSortKey, current: () => boolean, changed: (deleted: string[]) => void,
  ) {
    this.status = 'loading'
    this.error = ''
    do {
      const revision = this.revision
      try {
        const records = await list(sortKey, current)
        if (!records || !current()) return
        if (revision !== this.revision) continue
        const deleted = [...this.records.keys()].filter(id => !records.has(id))
        this.records = records
        this.loaded = true
        this.status = 'ready'
        this.stale = undefined
        changed(deleted)
      } catch (error) {
        if (!current()) return
        if (!this.stale && revision !== this.revision) continue
        this.status = error instanceof RpcRemoteError && error.code === -32601 ? 'unsupported' : 'error'
        if (this.stale) this.stale = 'failed'
        this.error = error instanceof Error ? error.message : 'Could not load projects.'
        changed([])
      }
      return
    } while (current())
  }

  page(id: string) {
    let page = this.pages.get(id)
    if (!page) this.pages.set(id, page = new ThreadPage())
    return page
  }

  moveTarget(id: string, direction: -1 | 1) {
    const ordered = [...this.records.keys()]
    const index = ordered.indexOf(id)
    const destination = index + direction
    if (index < 0 || destination < 0 || destination >= ordered.length) return undefined
    return ordered[direction < 0 ? destination : destination + 1] ?? null
  }
}
