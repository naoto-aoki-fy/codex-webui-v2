import type { Thread } from '../protocol/generated/v2/Thread.ts'

export function byId<T extends HTMLElement>(id: string) {
  const node = document.getElementById(id)
  if (!node) throw new Error(`Missing #${id}`)
  return node as T
}

export function threadTitle(thread?: Thread, fallback = 'Conversation') {
  return thread?.name || thread?.preview || (thread ? 'New thread' : fallback)
}
