import type { AppState } from '../state/app.ts'
import type { TokenUsageBreakdown } from '../protocol/generated/v2/TokenUsageBreakdown.ts'
import { byId } from './elements.ts'
import { element, setText } from './text-block.ts'

const counts: Record<keyof TokenUsageBreakdown, string> = {
  totalTokens: 'Total',
  inputTokens: 'Input',
  cachedInputTokens: 'Cached input',
  cacheWriteInputTokens: 'Cache writes',
  outputTokens: 'Output',
  reasoningOutputTokens: 'Reasoning output',
}

const compactStatus = {
  submitting: 'Requesting compaction…',
  accepted: 'Compaction accepted. Waiting for completion…',
  completed: 'Context compacted.',
  ended: 'The turn ended without a compaction completion event.',
  unsupported: 'This App Server does not support manual compaction.',
  rejected: 'App Server rejected compaction.',
  unconfirmed: 'Compaction was unconfirmed. Reconnect and review the thread before retrying.',
}

export function renderUsage(app: AppState, id: string, confirming: boolean, compact: HTMLButtonElement) {
  byId('thread-usage').hidden = confirming
  const usage = app.threadUsage(id)
  const window = usage?.modelContextWindow
  byId('thread-usage-summary').textContent = !usage ? 'No usage received on this connection.'
    : window == null ? 'Context limit not reported.' : `Context limit ${window.toLocaleString()} tokens`
  const groups = usage ? [['Recent', usage.last], ['Cumulative', usage.total]] as const : []
  const host = byId('thread-usage-counts')
  const signature = JSON.stringify(groups)
  if (host.dataset.usage !== signature) {
    host.dataset.usage = signature
    host.replaceChildren(...groups.map(([label, breakdown]) => {
      const group = element('div')
      const heading = element('strong')
      heading.textContent = label
      const list = element('dl')
      for (const key of Object.keys(counts) as (keyof TokenUsageBreakdown)[]) {
        const term = element('dt')
        const count = element('dd')
        term.textContent = counts[key]
        count.textContent = breakdown[key].toLocaleString()
        list.append(term, count)
      }
      group.append(heading, list)
      return group
    }))
  }
  const status = app.threadCompaction(id)?.status
  const notice = byId('thread-compact-status')
  notice.hidden = confirming || !status
  setText(notice, status ? compactStatus[status] : '')
  compact.hidden = confirming || id !== app.activeId
  compact.disabled = !app.canCompact(id)
}
