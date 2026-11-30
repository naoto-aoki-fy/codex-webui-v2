import { RpcRemoteError } from '../rpc/client.ts'

type DetailState = 'unread' | 'loading' | 'ready' | 'unsupported' | 'error'

export class Detail<T> {
  state: DetailState = 'unread'
  value?: T
  private revision = 0

  constructor(protected readonly changed: () => void, private readonly current: () => boolean = () => true) {}

  update(value: T) {
    this.revision++
    this.value = value
    this.state = 'ready'
    this.changed()
  }

  reset() {
    this.revision++
    this.value = undefined
    this.state = 'unread'
  }

  async read(load: () => Promise<T>, reconcile: (value: T) => T = value => value) {
    if (this.state === 'loading' || !this.current()) return
    const revision = ++this.revision
    this.state = 'loading'
    this.changed()
    try {
      const value = await load()
      if (this.revision !== revision || !this.current()) return
      this.update(reconcile(value))
      return true
    } catch (error) {
      if (this.revision !== revision || !this.current()) return
      this.state = error instanceof RpcRemoteError && error.methodNotFound ? 'unsupported' : 'error'
      this.changed()
    }
  }
}

type Page<T> = { data: T[]; nextCursor: string | null }

export class PagedDetail<T> extends Detail<Page<T>> {
  private cursors = new Set<string>()

  load(fetch: (cursor: string | null) => Promise<Page<T>>, key: (entry: T) => string, more = false) {
    const previous = more ? this.value : undefined
    if (more && !previous?.nextCursor) return
    return this.read(() => fetch(previous?.nextCursor ?? null), page => {
      if (!more) this.cursors.clear()
      if (page.nextCursor && this.cursors.has(page.nextCursor)) {
        // Keep the existing rows and require a refresh to restart pagination.
        if (this.value) this.value = { ...this.value, nextCursor: null }
        throw new Error('App Server repeated a page cursor.')
      }
      if (page.nextCursor) this.cursors.add(page.nextCursor)
      const entries = new Map((more ? this.value : undefined)?.data.map(entry => [key(entry), entry]))
      for (const entry of page.data) entries.set(key(entry), entry)
      return { data: [...entries.values()], nextCursor: page.nextCursor ?? null }
    })
  }
}
