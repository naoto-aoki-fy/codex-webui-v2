import { appDisplay, type CodexClient } from '../codex/client.ts'
import type { AppListUpdatedNotification } from '../protocol/generated/v2/AppListUpdatedNotification.ts'
import { Detail, PagedDetail } from './detail.ts'

type Plugins = Awaited<ReturnType<CodexClient['listInstalledPlugins']>>
type Plugin = Plugins['plugins'][number]
type PluginInventory = Awaited<ReturnType<CodexClient['readPlugin']>>
type App = ReturnType<typeof appDisplay>

export const pluginKey = ({ marketplace, marketplacePath, name }: Plugin) =>
  JSON.stringify([marketplacePath ? 'local' : 'remote', marketplacePath ?? marketplace, name])

export class ThreadCatalogs {
  readonly plugins = new Detail<Plugins>(() => this.changed(), () => this.current())
  readonly apps = new PagedDetail<App>(() => this.changed(), () => this.current())
  readonly pluginDetails = new Map<string, Detail<PluginInventory>>()
  visible?: (section: 'plugins' | 'apps') => boolean
  private appNotice?: App[]

  constructor(
    readonly threadId: string,
    readonly cwd: string,
    private readonly client: CodexClient,
    private readonly current: () => boolean,
    private readonly changed: () => void,
  ) {}

  private resetPlugins() {
    for (const detail of this.pluginDetails.values()) detail.reset()
    this.pluginDetails.clear()
  }

  reset() {
    this.plugins.reset()
    this.apps.reset()
    this.resetPlugins()
    this.appNotice = undefined
  }

  readPlugins() {
    if (!this.cwd || !this.current() || !this.visible?.('plugins') || this.plugins.state === 'loading') return
    this.resetPlugins()
    return this.plugins.read(() => this.client.listInstalledPlugins(this.cwd))
  }

  readPlugin(plugin: Plugin) {
    if (!this.current() || !this.visible?.('plugins') || this.plugins.state === 'loading'
      || !this.plugins.value?.plugins.includes(plugin)) return
    const key = pluginKey(plugin)
    let detail = this.pluginDetails.get(key)
    if (!detail) {
      detail = new Detail(() => this.changed(), () => this.current())
      this.pluginDetails.set(key, detail)
    }
    return detail.read(() => this.client.readPlugin(plugin.name, plugin.marketplace, plugin.marketplacePath))
  }

  async readApps(more = false, reconciling = false) {
    if (!this.current() || !this.visible?.('apps') || this.apps.state === 'loading') return
    this.appNotice = undefined
    let invalidated = false
    const previous = more ? this.apps.value?.data ?? [] : []
    await this.apps.load(async cursor => {
      const page = await this.client.listApps(this.threadId, cursor)
      // The server can broadcast an unscoped preview immediately before replying to this read.
      // Use the scoped response if it agrees with the preview across the requested pages.
      const notice = this.appNotice
      this.appNotice = undefined
      if (notice) {
        const scoped = [...previous, ...page.data]
        if ((!page.nextCursor && scoped.length !== notice.length)
          || scoped.some((row, index) => JSON.stringify(row) !== JSON.stringify(notice[index]))) {
          invalidated = true
          throw new Error('An app update superseded the page.')
        }
      }
      return page
    }, app => app.id, more)
    this.appNotice = undefined
    if (invalidated && !reconciling && this.current()) {
      this.apps.reset()
      if (this.visible?.('apps')) await this.readApps(false, true)
      else this.changed()
    }
  }

  updateApps({ data }: AppListUpdatedNotification) {
    if (this.apps.state === 'loading') {
      this.appNotice = data.map(appDisplay)
    } else {
      this.apps.reset()
      if (this.visible?.('apps')) void this.readApps(false, true)
      else this.changed()
    }
  }
}
