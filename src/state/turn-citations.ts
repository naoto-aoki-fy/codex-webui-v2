import type { ThreadItem } from '../protocol/generated/v2/ThreadItem.ts'
import { isRecord } from '../rpc/client.ts'
import { notationFilePath } from '../workspace/file-reference.ts'
import type { ItemView } from './conversation.ts'

export type CitationKind = 'cite' | 'filecite'
export type Citation =
  | { type: 'web'; url: string; title: string }
  | { type: 'file'; path: string }
  | { type: 'material'; name: string }
  | { type: 'unresolved'; reason: string }

export const citationId = /^[a-z0-9][a-z0-9_.:-]{0,127}$/i
const citationKey = (kind: CitationKind, id: string) => kind + '/' + id
const unresolved = (reason: string): Citation => ({ type: 'unresolved', reason })

function label(value: unknown) {
  return typeof value === 'string' && value.trim() && value.length <= 1024 && !/[\u0000-\u001f\u007f]/.test(value)
    ? value.trim() : undefined
}

function webCitation(record: Record<string, unknown>): Citation {
  const title = label(record.title)
  if (title && typeof record.url === 'string' && /^https?:\/\//i.test(record.url)
    && record.url.length <= 8192 && !/[\s\u0000-\u001f\u007f]/.test(record.url)) {
    try {
      const url = new URL(record.url)
      if (!url.username && !url.password) return { type: 'web', url: url.href, title }
    } catch { /* The matching result is incomplete. */ }
  }
  return unresolved('The matching web result has no valid HTTP(S) URL and title.')
}

function itemCitations(item: ThreadItem) {
  let kind: CitationKind
  let records: unknown[]
  if (item.type === 'webSearch') {
    kind = 'cite'
    records = Array.isArray(item.results) ? item.results : []
  } else if (item.type === 'mcpToolCall' && item.status === 'completed') {
    kind = 'filecite'
    const result = item.result?.structuredContent
    // Only explicit ID-to-material records in structured results are eligible.
    // Tool text, arguments, attachment order and MCP metadata do not establish correspondence.
    records = Array.isArray(result) ? result : isRecord(result) && Array.isArray(result.citations) ? result.citations : [result]
  } else return []
  const entries: [string, Citation][] = []
  for (const record of records) {
    if (!isRecord(record) || typeof record.ref_id !== 'string' || !citationId.test(record.ref_id)) continue
    const key = citationKey(kind, record.ref_id)
    if (kind === 'cite') entries.push([key, webCitation(record)])
    else {
      const path = notationFilePath(record.path)
      const name = label(record.name) ?? label(record.title)
      entries.push([key, path ? { type: 'file', path } : name ? { type: 'material', name }
        : unresolved('The matching structured result has no usable file path or material name.')])
    }
  }
  return entries
}

function resolve(entries: Citation[]) {
  const resolved = entries.filter(entry => entry.type === 'web' || entry.type === 'file')
  const named = entries.filter(entry => entry.type === 'material')
  const candidates = resolved.length ? resolved : named.length ? named : entries
  return candidates.every(entry => JSON.stringify(entry) === JSON.stringify(candidates[0])) ? candidates[0]
    : unresolved('The turn contains conflicting records for this citation ID.')
}

export function citationResultItem(item: ThreadItem | undefined) {
  return item?.type === 'webSearch' || item?.type === 'mcpToolCall'
}

export class TurnCitations {
  private readonly items = new Map<string, ThreadItem>()
  private entries = new Map<string, Citation>()
  private readonly listeners = new Map<string, Set<(entry: Citation) => void>>()

  update(items: ReadonlyMap<string, ItemView>, ids?: Iterable<string>, reconcile = false) {
    let changed = false
    if (reconcile || ids === undefined) {
      for (const id of this.items.keys()) if (!items.has(id)) changed = this.items.delete(id) || changed
    }
    for (const id of ids ?? items.keys()) {
      const item = items.get(id)?.item
      if (!citationResultItem(item) || !item) changed = this.items.delete(id) || changed
      else if (this.items.get(id) !== item) {
        this.items.set(id, item)
        changed = true
      }
    }
    if (!changed) return

    const candidates = new Map<string, Citation[]>()
    for (const item of this.items.values()) {
      for (const [key, entry] of itemCitations(item)) {
        const matches = candidates.get(key)
        if (matches) matches.push(entry)
        else candidates.set(key, [entry])
      }
    }
    const previous = this.entries
    this.entries = new Map([...candidates].map(([key, entries]) => [key, resolve(entries)]))
    for (const [key, listeners] of this.listeners) {
      const entry = this.entries.get(key)
      if (JSON.stringify(previous.get(key)) === JSON.stringify(entry)) continue
      for (const listener of listeners) listener(entry ?? this.missing(key))
    }
  }

  private missing(key: string) {
    return unresolved(key.startsWith('cite/') ? 'No matching web search result is available in this turn.'
      : 'No explicit file or material mapping is available in this turn.')
  }

  watch(kind: CitationKind, id: string, signal: AbortSignal, listener: (entry: Citation) => void) {
    if (signal.aborted) return
    const key = citationKey(kind, id)
    let listeners = this.listeners.get(key)
    if (!listeners) this.listeners.set(key, listeners = new Set())
    listeners.add(listener)
    listener(this.entries.get(key) ?? this.missing(key))
    signal.addEventListener('abort', () => {
      listeners.delete(listener)
      if (!listeners.size) this.listeners.delete(key)
    }, { once: true })
  }
}
