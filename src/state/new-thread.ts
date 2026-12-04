import { isRecord } from '../rpc/client.ts'
import { readComposerPreferences, type ComposerPreferences } from './composer.ts'
import type { NewThreadTarget } from './thread-route.ts'
import { approvalSelection, sandboxSelection, type NewThreadPolicies } from '../codex/policies.ts'

export function newThreadDirectory(linkPath: string | undefined, projectRoot: string | undefined,
  lastWorkspace: string, manualPath?: string,
) {
  return manualPath ?? linkPath ?? projectRoot ?? lastWorkspace
}

type ModelChoice = Pick<ComposerPreferences, 'modelId' | 'effort'>

export class NewThreadDraft {
  private readonly key: string
  private data: Record<string, unknown> = {}
  error = ''
  discoveredWorkspace = ''

  constructor(endpoint: string, hash: string, private readonly target: NewThreadTarget) {
    this.key = 'codex-webui.v2.new-draft.' + JSON.stringify([endpoint, hash])
    try {
      const data: unknown = JSON.parse(sessionStorage.getItem(this.key) ?? '{}')
      if (isRecord(data)) this.data = data
    } catch {
      // Drafts still work in memory when tab storage is unavailable.
    }
  }

  private read(field: string) {
    const value = this.data[field]
    return typeof value === 'string' ? value : undefined
  }

  get body() { return this.read('body') ?? '' }
  set body(value: string) { this.update('body', value) }
  get project() { return this.read('project') ?? this.target?.project ?? '' }
  set project(value: string) { this.update('project', value) }
  get provider() { return this.read('provider') }
  set provider(value: string | undefined) { this.update('provider', value) }
  get policies(): NewThreadPolicies {
    const approval = this.read('approval')
    const sandbox = this.read('sandbox')
    return {
      approval: approval === 'server-default' ? approval : approvalSelection(approval),
      sandbox: sandbox === 'server-default' ? sandbox : sandboxSelection(sandbox),
    }
  }

  setPolicy<K extends keyof NewThreadPolicies>(field: K, value: NewThreadPolicies[K]) { this.update(field, value) }
  cwd(root: string | undefined, lastWorkspace: string) {
    return newThreadDirectory(this.read('project') === undefined ? this.target?.cwd : undefined,
      root, lastWorkspace || this.discoveredWorkspace, this.read('manualPath'))
  }

  setDirectory(value: string) { this.update('manualPath', value) }

  modelChoice(effectiveProvider: string | undefined, saved: ModelChoice) {
    const raw = this.read(this.modelKey(effectiveProvider))
    return raw === undefined ? saved : readComposerPreferences(raw)
  }

  setModelChoice(effectiveProvider: string | undefined, choice: ModelChoice) {
    this.update(this.modelKey(effectiveProvider), JSON.stringify(choice))
  }

  private modelKey(provider: string | undefined) { return 'model.' + (provider ?? '') }

  private update(field: string, value: string | undefined) {
    if (this.data[field] === value) return
    this.data[field] = value
    this.save()
  }

  clear() {
    this.error = ''
    this.data = {}
    this.save()
  }

  private save() {
    const raw = JSON.stringify(this.data)
    try {
      if (raw === '{}') sessionStorage.removeItem(this.key)
      else sessionStorage.setItem(this.key, raw)
    } catch {
      // Keep the in-memory value for this tab.
    }
  }
}
