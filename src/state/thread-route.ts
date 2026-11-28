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
