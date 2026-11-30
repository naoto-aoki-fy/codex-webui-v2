import { isThreadId } from '../codex/wire.ts'

export function parseThreadRoute(hash: string): string | null | undefined {
  if (!hash) return undefined
  if (hash === '#/') return null
  const match = /^#\/thread\/([^/?#]+)$/.exec(hash)
  if (!match) throw new Error('Invalid thread link.')
  const id = decodeURIComponent(match[1])
  if (!isThreadId(id)) throw new Error('Invalid thread link.')
  return id
}

export function threadHash(id: string | null) {
  return id === null ? '#/' : `#/thread/${encodeURIComponent(id)}`
}

export type NewThreadTarget = { cwd: string } | { project: string } | null

export function parseNewThreadRoute(hash: string): NewThreadTarget | undefined {
  if (hash === '#/new') return null
  if (!hash.startsWith('#/new?')) return
  const match = /^#\/new\?(cwd|project)=([^&#]+)$/.exec(hash)
  if (!match) throw new Error('Invalid new thread link.')
  const value = decodeURIComponent(match[2].replace(/\+/g, ' '))
  return match[1] === 'cwd' ? { cwd: value } : { project: value }
}

export function newThreadHash(target: NewThreadTarget) {
  if (!target) return '#/new'
  return 'cwd' in target ? `#/new?cwd=${encodeURIComponent(target.cwd)}`
    : `#/new?project=${encodeURIComponent(target.project)}`
}
