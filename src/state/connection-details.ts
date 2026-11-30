import type { CodexClient } from '../codex/client.ts'
import type { Results } from '../protocol/generated/mvp.ts'
import type { RateLimitSnapshot } from '../protocol/generated/v2/RateLimitSnapshot.ts'
import { RpcRemoteError } from '../rpc/client.ts'

type DetailState = 'unread' | 'loading' | 'ready' | 'unsupported' | 'error'
type RateBucket = Pick<RateLimitSnapshot, 'limitName' | 'primary' | 'secondary'>
function mergeRateWindow(current: RateBucket['primary'], previous?: RateBucket['primary']) {
  if (!current) return previous ?? null
  return {
    usedPercent: current.usedPercent,
    windowDurationMins: current.windowDurationMins ?? previous?.windowDurationMins ?? null,
    resetsAt: current.resetsAt ?? previous?.resetsAt ?? null,
  }
}

type RemoteStatus = Pick<Results['remoteControl/status/read'], 'status' | 'environmentId'>
type RemoteClient = Pick<Results['remoteControl/client/list']['data'][number], 'clientId' | 'displayName' | 'deviceType' | 'platform'>
type Clients = { data: RemoteClient[]; nextCursor: string | null; cursors: Set<string> }

class Detail<T> {
  state: DetailState = 'unread'
  value?: T
  private revision = 0

  constructor(private readonly changed: () => void) {}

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
    if (this.state === 'loading') return
    const revision = ++this.revision
    this.state = 'loading'
    this.changed()
    try {
      const value = await load()
      if (this.revision === revision) this.update(reconcile(value))
    } catch (error) {
      if (this.revision !== revision) return
      this.state = error instanceof RpcRemoteError && error.methodNotFound ? 'unsupported' : 'error'
      this.changed()
    }
  }
}

export class ConnectionDetails {
  readonly account = new Detail<Pick<Results['account/read'], 'account' | 'requiresOpenaiAuth'>>(() => this.changed())
  readonly rates = new Detail<Map<string, RateBucket>>(() => this.changed())
  readonly memory = new Detail<Results['memory/status']>(() => this.changed())
  readonly remote = new Detail<RemoteStatus>(() => this.changed())
  readonly clients = new Detail<Clients>(() => this.changed())

  constructor(private readonly client: CodexClient, private readonly changed: () => void) {}

  readAccount() {
    return this.account.read(async () => {
      const { account, requiresOpenaiAuth } = await this.client.readAccount()
      if (account?.type === 'chatgpt') {
        const { type, email, planType, workspaceName } = account
        return { account: { type, email, planType, workspaceName }, requiresOpenaiAuth }
      }
      if (account?.type === 'amazonBedrock') {
        const { type, usesCodexManagedCredentials } = account
        return { account: { type, usesCodexManagedCredentials }, requiresOpenaiAuth }
      }
      return { account: account ? { type: account.type } : null, requiresOpenaiAuth }
    })
  }

  readRates() {
    return this.rates.read(async () => {
      const { rateLimits, rateLimitsByLimitId } = await this.client.readRateLimits()
      const buckets = new Map<string, RateBucket>()
      const add = (key: string, { limitName, primary, secondary }: RateBucket) =>
        buckets.set(key, { limitName, primary, secondary })
      add(rateLimits.limitId ?? 'codex', rateLimits)
      for (const [key, bucket] of Object.entries(rateLimitsByLimitId ?? {})) {
        if (bucket) add(key, bucket)
      }
      return buckets
    })
  }

  updateRates({ limitId, limitName, primary, secondary }: RateLimitSnapshot) {
    const buckets = new Map(this.rates.value)
    const key = limitId ?? 'codex'
    const previous = buckets.get(key)
    buckets.set(key, {
      limitName: limitName ?? previous?.limitName ?? null,
      primary: mergeRateWindow(primary, previous?.primary),
      secondary: mergeRateWindow(secondary, previous?.secondary),
    })
    this.rates.update(buckets)
  }

  readMemory() {
    return this.memory.read(async () => {
      const { v2Ready, v2ConsolidatedThreads } = await this.client.readMemoryStatus()
      return { v2Ready, v2ConsolidatedThreads }
    })
  }

  private remoteValue({ status, environmentId }: RemoteStatus) {
    if (environmentId !== this.remote.value?.environmentId || status !== this.remote.value?.status) this.clients.reset()
    return { status, environmentId }
  }

  readRemote() {
    // A newer notification supersedes this read before it may invalidate the client list.
    return this.remote.read(async () => {
      const { status, environmentId } = await this.client.readRemoteControl()
      return { status, environmentId }
    }, value => this.remoteValue(value))
  }

  updateRemote(status: RemoteStatus) {
    this.remote.update(this.remoteValue(status))
  }

  readClients(more = false) {
    const environmentId = this.remote.value?.environmentId
    if (!environmentId || this.remote.value?.status !== 'connected') return
    const previous = more ? this.clients.value : undefined
    if (more && !previous?.nextCursor) return
    return this.clients.read(async () => {
      const { data, nextCursor } = await this.client.listRemoteClients(environmentId, previous?.nextCursor ?? null)
      const cursors = new Set(previous?.cursors)
      if (nextCursor && cursors.has(nextCursor)) throw new Error('App Server repeated a page cursor.')
      if (nextCursor) cursors.add(nextCursor)
      const entries = new Map(previous?.data.map(entry => [entry.clientId, entry]))
      for (const { clientId, displayName, deviceType, platform } of data) {
        entries.set(clientId, { clientId, displayName, deviceType, platform })
      }
      return { data: [...entries.values()], nextCursor: nextCursor ?? null, cursors }
    })
  }
}
