import type { CodexClient } from '../codex/client.ts'
import type { Project } from '../protocol/generated/v2/Project.ts'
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
  private revision = 0
  private refresh?: Promise<void>

  invalidate() { this.revision++ }

  load(client: CodexClient, current: () => boolean, changed: (deleted: string[]) => void) {
    if (this.refresh) return this.refresh
    this.refresh = this.read(client, current, changed).finally(() => { this.refresh = undefined })
    changed([])
    return this.refresh
  }

  private async read(client: CodexClient, current: () => boolean, changed: (deleted: string[]) => void) {
    this.status = 'loading'
    this.error = ''
    while (current()) {
      const revision = this.revision
      try {
        const records = await client.listProjects()
        if (!current()) return
        if (revision !== this.revision) continue
        const deleted = [...this.records.keys()].filter(id => !records.has(id))
        this.records = records
        this.status = 'ready'
        changed(deleted)
      } catch (error) {
        if (!current()) return
        if (revision !== this.revision) continue
        this.status = error instanceof RpcRemoteError && error.code === -32601 ? 'unsupported' : 'error'
        this.error = error instanceof Error ? error.message : 'Could not load projects.'
        changed([])
      }
      return
    }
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
