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

export type NewThreadTarget = { cwd: string; project?: string } | { cwd?: never; project: string } | null

export function parseNewThreadRoute(hash: string): NewThreadTarget | undefined {
  if (hash === '#/new') return null
  if (!hash.startsWith('#/new?')) return
  const params: { cwd?: string; project?: string } = {}
  for (const pair of hash.slice('#/new?'.length).split('&')) {
    const match = /^(cwd|project)=([^&#]+)$/.exec(pair)
    if (!match) throw new Error('Invalid new thread link.')
    const key = match[1] === 'cwd' ? 'cwd' : 'project'
    if (params[key] !== undefined) throw new Error('Invalid new thread link.')
    params[key] = decodeURIComponent(match[2].replace(/\+/g, ' '))
  }
  const { cwd, project } = params
  return cwd !== undefined ? (project !== undefined ? { cwd, project } : { cwd }) : { project: project! }
}

export function newThreadHash(target: NewThreadTarget) {
  if (!target) return '#/new'
  const fields = []
  if (target.cwd !== undefined) fields.push(`cwd=${encodeURIComponent(target.cwd)}`)
  if (target.project !== undefined) fields.push(`project=${encodeURIComponent(target.project)}`)
  return `#/new?${fields.join('&')}`
}
