import { timestampMs, type Field, type InProgressMetadata, type ItemMetadata } from '../history/metadata.ts'
import type { ItemView } from '../state/conversation.ts'
import { element, setText } from './text-block.ts'

const localTime = new Intl.DateTimeFormat(undefined, {
  hour: 'numeric', minute: '2-digit', second: '2-digit', fractionalSecondDigits: 3,
})
const fullTime = new Intl.DateTimeFormat(undefined, {
  year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
  second: '2-digit', fractionalSecondDigits: 3, timeZoneName: 'short',
})

export function historicalTimestamp(view: ItemView, recovered?: ItemMetadata) {
  const item = view.item
  const native = item?.type === 'userMessage' ? item.startedAtMs
    // Migrated legacy messages can have a synthesized completion time
    // from the rollout line timestamp and no corresponding lifecycle start.
    : item?.type === 'agentMessage' && timestampMs(item.startedAtMs) ? item.completedAtMs : undefined
  return timestampMs(native) ? native : timestampMs(recovered?.timestamp) ? recovered.timestamp : undefined
}

function label(field?: Field) {
  switch (field?.status) {
    case 'recorded': return field.value
    case 'unspecified': return 'unspecified'
    case 'conflict': return 'conflicting evidence'
    default: return 'unavailable'
  }
}

export class ResponseMetadata {
  readonly node = element('div', 'response-metadata')
  private readonly time = element('time')
  private readonly timeButton = element('button')
  private expanded = false
  private readonly model = element('span')
  private readonly effort = element('span')
  private readonly inherited = element('span')
  private lastTime?: number

  constructor() {
    this.inherited.textContent = 'Inherited'
    this.timeButton.type = 'button'
    this.timeButton.setAttribute('aria-pressed', 'false')
    this.timeButton.append(this.time)
    this.timeButton.onclick = () => {
      this.expanded = !this.expanded
      this.timeButton.setAttribute('aria-pressed', String(this.expanded))
      this.presentTime()
    }
    this.node.append(this.timeButton, this.model, this.effort, this.inherited)
  }

  update(view: ItemView, recovered?: ItemMetadata, inherited?: boolean, conflict?: boolean, live?: InProgressMetadata | null) {
    const timestamp = historicalTimestamp(view, recovered)
    const assistant = (view.item?.type ?? view.stream) === 'agentMessage'
    const showAttribution = assistant && (live === undefined ? view.completed : live !== null)
    if (timestamp !== undefined && timestamp !== this.lastTime) {
      this.lastTime = timestamp
      const full = fullTime.format(timestamp)
      this.time.dateTime = new Date(timestamp).toISOString()
      this.time.title = full
      this.timeButton.setAttribute('aria-label', full)
      this.presentTime()
    }
    this.timeButton.hidden = timestamp === undefined
    this.model.hidden = this.effort.hidden = !showAttribution
    this.inherited.hidden = !inherited
    this.node.hidden = timestamp === undefined && !showAttribution && !inherited
    if (assistant && live) {
      setText(this.model, `Turn model: ${conflict ? 'conflicting evidence' : label(live.model)}`)
      setText(this.effort, `Turn effort: ${label(live.effort)}`)
    } else if (showAttribution) {
      setText(this.model, `Recorded model: ${conflict ? 'conflicting evidence' : label(recovered?.model)}`)
      setText(this.effort, `Effort: ${label(recovered?.effort)}`)
    } else {
      setText(this.model, '')
      setText(this.effort, '')
    }
  }

  private presentTime() {
    if (this.lastTime !== undefined) setText(this.time, (this.expanded ? fullTime : localTime).format(this.lastTime))
  }
}
