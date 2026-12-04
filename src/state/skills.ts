import type { CodexClient } from '../codex/client.ts'
import { RpcRemoteError } from '../rpc/client.ts'
import { Detail } from './detail.ts'

type SkillGroups = Awaited<ReturnType<CodexClient['listSkills']>>
export type SkillRow = SkillGroups[number]['skills'][number]

export class SkillList {
  readonly detail = new Detail<SkillGroups>(() => this.changed(), () => this.current())
  private requested = false
  feedback = ''

  constructor(
    private readonly client: CodexClient,
    readonly cwd: string | undefined,
    readonly current: () => boolean,
    private readonly changed: () => void,
    private dirty: boolean,
  ) {}

  get groups() {
    return this.detail.value?.filter(entry => this.cwd === undefined || entry.cwd === this.cwd) ?? []
  }

  get rows() {
    return this.groups.flatMap(entry => entry.skills)
  }

  open(forceReload = false) {
    if (this.detail.state === 'unread') return this.read(forceReload)
  }

  async read(forceReload = true) {
    if (!this.current()) return
    this.requested = true
    if (await this.detail.read(() => this.client.listSkills(this.cwd, forceReload || this.dirty))) this.dirty = false
  }

  invalidate() {
    this.dirty = true
    this.detail.reset()
  }

  refreshRequested() {
    if (this.requested) return this.open(true)
  }
}

export class SkillCatalogs {
  readonly connection: SkillList
  private thread?: { id: string; list: SkillList }
  private saving = false
  changing = false
  writeUnsupported = false

  constructor(
    private readonly client: CodexClient,
    private readonly current: () => boolean,
    private readonly changed: () => void,
    private readonly recheckOnOpen = false,
  ) {
    this.connection = new SkillList(client, undefined, current, changed, recheckOnOpen)
  }

  forThread(id: string, cwd: string, current: () => boolean) {
    if (this.thread?.id === id && this.thread.list.cwd === cwd) return this.thread.list
    const list: SkillList = new SkillList(this.client, cwd,
      () => this.current() && this.thread?.list === list && current(), this.changed, this.recheckOnOpen)
    this.thread = { id, list }
    return list
  }

  leaveThread() { this.thread = undefined }

  invalidate() {
    if (this.current()) void this.refresh(!this.saving)
  }

  private async refresh(reload: boolean) {
    const lists = [this.connection, this.thread?.list]
    for (const list of lists) list?.invalidate()
    const reads = reload ? lists.map(list => list?.refreshRequested()) : []
    this.changed()
    await Promise.all(reads)
  }

  canChange(list: SkillList) {
    return list.current() && list.detail.state === 'ready' && !this.changing && !this.writeUnsupported
  }

  async write(list: SkillList, row: SkillRow, enabled: boolean) {
    if (!this.canChange(list) || !list.rows.includes(row) || row.enabled === enabled) return
    this.saving = this.changing = true
    list.feedback = 'Saving to the connected server…'
    this.changed()
    try {
      const effectiveEnabled = await this.client.writeSkill(row.path, enabled)
      if (!this.current()) return
      list.feedback = effectiveEnabled === enabled ? 'Saved to the connected server.'
        : 'App Server reported a different setting. Check the refreshed list.'
    } catch (error) {
      if (!this.current()) return
      this.writeUnsupported = error instanceof RpcRemoteError && error.methodNotFound
      list.feedback = this.writeUnsupported ? ''
        : 'Could not confirm the save. Check the refreshed list before changing another skill.'
    } finally {
      if (this.current()) {
        this.saving = false
        // Replace every previously requested list, including ones read while
        // the write was outstanding, before allowing another configuration change.
        await this.refresh(true)
        this.changing = false
        if (this.current()) this.changed()
      }
    }
  }
}
