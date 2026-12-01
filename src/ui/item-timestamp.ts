import { timestampMs, type ItemMetadata } from '../history/metadata.ts'
import type { ItemView } from '../state/conversation.ts'
import { element, setText } from './text-block.ts'

const localTime = new Intl.DateTimeFormat(undefined, {
  hour: 'numeric', minute: '2-digit', second: '2-digit', fractionalSecondDigits: 3,
})
const fullTime = new Intl.DateTimeFormat(undefined, {
  year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
  second: '2-digit', fractionalSecondDigits: 3, timeZoneName: 'short',
})

export function itemTimestamp(view: ItemView, recovered?: ItemMetadata) {
  const item = view.item
  if (!item) return
  const recoveredTime = timestampMs(recovered?.timestamp) ? recovered.timestamp : undefined
  const started = view.startedAtMs ?? item.startedAtMs
  if (item.type === 'userMessage') {
    return timestampMs(started) ? started : recoveredTime
  }
  // Migrated legacy assistant items can have a synthesized completion time.
  // A live completion or the original lifecycle start establishes its provenance.
  const completed = view.completedAtMs
    ?? (item.type !== 'agentMessage' || timestampMs(started) ? item.completedAtMs : undefined)
  if (item.type === 'agentMessage') return timestampMs(completed) ? completed : recoveredTime
  if (item.type === 'plan' || view.completed) return timestampMs(completed) ? completed : undefined
  return timestampMs(started) ? started : undefined
}

export class ItemTimestamp {
  private readonly time = element('time')
  private readonly button = element('button', 'message-time')
  private readonly prefix = document.createTextNode('')
  private expanded = false
  private lastTime?: number

  constructor(footer: HTMLElement) {
    this.button.type = 'button'
    this.button.setAttribute('aria-pressed', 'false')
    this.button.append(this.prefix, this.time)
    this.button.onclick = () => {
      this.expanded = !this.expanded
      this.button.setAttribute('aria-pressed', String(this.expanded))
      this.presentTime()
    }
    footer.append(this.button)
  }

  update(view: ItemView, recovered?: ItemMetadata) {
    const timestamp = itemTimestamp(view, recovered)
    this.button.hidden = timestamp === undefined
    if (timestamp === undefined) {
      this.time.removeAttribute('datetime')
      this.lastTime = undefined
      return
    }
    const type = view.item?.type
    const prefix = type === 'userMessage' || type === 'agentMessage' || type === 'plan' ? ''
      : view.completed ? 'Completed ' : 'Started '
    if (this.lastTime === timestamp && this.prefix.data === prefix) return
    this.lastTime = timestamp
    this.prefix.data = prefix
    const full = fullTime.format(timestamp)
    this.time.dateTime = new Date(timestamp).toISOString()
    this.time.title = full
    this.button.setAttribute('aria-label', prefix + full)
    this.presentTime()
  }

  private presentTime() {
    if (this.lastTime !== undefined) setText(this.time, (this.expanded ? fullTime : localTime).format(this.lastTime))
  }
}
