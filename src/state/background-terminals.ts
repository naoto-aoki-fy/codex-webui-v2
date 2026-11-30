import type { CodexClient } from '../codex/client.ts'
import { PagedDetail } from './detail.ts'

type Terminal = Awaited<ReturnType<CodexClient['listBackgroundTerminals']>>['data'][number]

export class BackgroundTerminals {
  readonly list = new PagedDetail<Terminal>(() => this.changed())
  feedback = ''

  constructor(
    readonly threadId: string,
    private readonly client: CodexClient,
    private readonly pending: Set<string>,
    private readonly current: () => boolean,
    private readonly changed: () => void,
  ) {}

  get stopping() { return this.pending.has(this.threadId) }

  read(more = false) {
    if (!this.current() || this.stopping) return
    return this.list.load(cursor => this.client.listBackgroundTerminals(this.threadId, cursor), row => row.processId, more)
  }

  canStop(row: Terminal) {
    return this.current() && !this.stopping && this.list.state === 'ready' && !!this.list.value?.data.includes(row)
  }

  async stop(row: Terminal, visible: () => boolean) {
    if (!this.canStop(row)) return
    this.pending.add(this.threadId)
    this.feedback = 'Stopping background process…'
    this.changed()
    try {
      this.feedback = await this.client.terminateBackgroundTerminal(this.threadId, row.processId)
        ? 'Background process terminated.' : 'Could not confirm termination.'
    } catch {
      this.feedback = 'Could not confirm termination.'
    } finally {
      this.list.reset()
      this.pending.delete(this.threadId)
      if (this.current() && visible()) void this.read()
      this.changed()
    }
  }
}
