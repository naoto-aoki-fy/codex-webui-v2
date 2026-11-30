import type { CodexClient } from '../codex/client.ts'
import type { McpServerStatusUpdatedNotification } from '../protocol/generated/v2/McpServerStatusUpdatedNotification.ts'
import { Detail, PagedDetail } from './detail.ts'

type Server = Awaited<ReturnType<CodexClient['listMcpServers']>>['data'][number]
type Inventory = Awaited<ReturnType<CodexClient['readMcpServer']>>

export const mcpKey = ({ name, environmentId }: Pick<Server, 'name' | 'environmentId'>) =>
  JSON.stringify([name, environmentId ?? null])

export class ThreadMcp {
  readonly list = new PagedDetail<Server>(() => this.changed())
  readonly details = new Map<string, Detail<Inventory>>()
  private startupStatuses?: Map<string, NonNullable<Server['runtimeStatus']>>
  visible?: () => boolean

  constructor(
    readonly threadId: string,
    private readonly client: CodexClient,
    private readonly current: () => boolean,
    private readonly changed: () => void,
    private readonly checked: () => void,
  ) {}

  private resetDetails() {
    for (const detail of this.details.values()) detail.reset()
    this.details.clear()
  }

  reset() {
    this.startupStatuses = undefined
    this.list.reset()
    this.resetDetails()
  }

  async read(more = false) {
    if (!this.current() || !this.visible?.() || this.list.state === 'loading') return
    this.resetDetails()
    const startupStatuses = new Map<string, NonNullable<Server['runtimeStatus']>>()
    this.startupStatuses = startupStatuses
    const loaded = await this.list.load(async cursor => {
      const page = await this.client.listMcpServers(this.threadId, cursor)
      return { ...page, data: page.data.map(row => ({
        ...row, runtimeStatus: startupStatuses.get(mcpKey(row)) ?? row.runtimeStatus,
      })) }
    }, mcpKey, more)
    if (this.startupStatuses === startupStatuses) this.startupStatuses = undefined
    if (loaded && !more && this.current()) this.checked()
  }

  readDetail(row: Server) {
    if (!this.current() || !this.visible?.() || this.list.state === 'loading'
      || !this.list.value?.data.includes(row)) return
    const key = mcpKey(row)
    let detail = this.details.get(key)
    if (!detail) {
      detail = new Detail(() => this.changed())
      this.details.set(key, detail)
    }
    return detail.read(() => this.client.readMcpServer(this.threadId, row.name, row.environmentId))
  }

  invalidate() {
    this.reset()
    if (this.visible?.()) void this.read()
    else this.changed()
  }

  startup(status: McpServerStatusUpdatedNotification) {
    if (status.threadId == null) {
      this.invalidate()
      return
    }
    if (status.threadId !== this.threadId) return
    const key = mcpKey(status)
    const runtimeStatus = status.status === 'ready' ? 'connected' : status.status
    if (this.list.state === 'loading') {
      this.startupStatuses?.set(key, runtimeStatus)
      if (this.list.value) {
        this.list.value = { ...this.list.value,
          data: this.list.value.data.map(row => mcpKey(row) === key ? { ...row, runtimeStatus } : row) }
        this.changed()
      }
      return
    }
    const page = this.list.value
    const row = page?.data.find(entry => mcpKey(entry) === key)
    if (page && row) {
      this.details.get(key)?.reset()
      this.details.delete(key)
      this.list.update({ ...page, data: page.data.map(entry => entry === row ? { ...row, runtimeStatus } : entry) })
    }
  }
}
