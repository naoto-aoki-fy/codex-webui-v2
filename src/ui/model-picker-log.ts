type Model = number | 'automatic'
type Interaction = 'pointerdown' | 'pointerup' | 'pointercancel' | 'focusin' | 'focusout' | 'click'
type FocusDestination = 'button' | 'candidate' | 'external' | 'no destination'
export type MenuCloseReason = 'button-click' | 'escape' | 'outside-pointerdown' | 'outside-focus'
  | 'disabled' | 'choices-changed' | 'candidate-selection' | 'composer-view'
type CandidateOutcome = 'proceeded' | 'menu-closed' | 'unavailable'

type EntryData =
  | { event: Interaction; target: 'button' | 'candidate'; candidate?: Model; focusDestination?: FocusDestination }
  | { event: 'menu-open'; reason: 'button-click'; selection: Model; displayedModel: Model | null }
  | { event: 'menu-close'; reason: MenuCloseReason }
  | { event: 'candidate-click'; outcome: CandidateOutcome; candidate: Model; previousSelection: Model }
  | { event: 'change'; selection: Model }
  | { event: 'selection-result'; savedSelection: Model; displayedModel: Model | null }

type Entry = EntryData & { sequence: number; elapsedMs: number }

const entryLimit = 500
const interactions: Interaction[] = ['pointerdown', 'pointerup', 'pointercancel', 'focusin', 'focusout', 'click']

export class ModelPickerLog {
  private startedAt = 0
  private sequence = 0
  private entries: Entry[] = []
  private models = new Map<string, number>()
  private exportFile?: { name: string; json: string }
  private active = false

  get recording() { return this.active }

  start() {
    this.startedAt = performance.now()
    this.sequence = 0
    this.entries = []
    this.models.clear()
    this.exportFile = undefined
    this.active = true
  }

  stop() {
    if (!this.active) return this.exportFile
    this.active = false
    const now = new Date()
    const pad = (part: number) => String(part).padStart(2, '0')
    const date = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`
    const time = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
    this.exportFile = {
      name: `model-picker-log-${date}-${time}.json`,
      json: JSON.stringify({ discardedEntries: this.sequence - this.entries.length, entries: this.entries }, null, 2),
    }
    this.entries = []
    this.models.clear()
    return this.exportFile
  }

  observe(button: HTMLButtonElement, trigger: HTMLButtonElement, menu: HTMLElement) {
    const target = button === trigger ? 'button' : 'candidate'
    for (const type of interactions) {
      button.addEventListener(type, event => {
        if (!this.active) return
        const related = event instanceof FocusEvent ? event.relatedTarget : null
        const focusDestination = type === 'focusin' ? target
          : type === 'focusout' ? this.focusDestination(related, trigger, menu) : undefined
        this.record({
          event: type, target, focusDestination,
          candidate: target === 'candidate' ? this.model(button.value) : undefined,
        })
      }, { capture: true, passive: true })
    }
  }

  opened(selection: string, displayed: string | undefined) {
    if (!this.active) return
    this.record({
      event: 'menu-open', reason: 'button-click', selection: this.model(selection), displayedModel: this.displayed(displayed),
    })
  }

  closed(reason: MenuCloseReason) {
    if (this.active) this.record({ event: 'menu-close', reason })
  }

  candidateClick(candidate: string, previous: string, outcome: CandidateOutcome) {
    if (this.active) this.record({
      event: 'candidate-click', outcome, candidate: this.model(candidate), previousSelection: this.model(previous),
    })
  }

  changed(selection: string) {
    if (this.active) this.record({ event: 'change', selection: this.model(selection) })
  }

  selectionResult(saved: string | undefined, displayed: string | undefined) {
    if (this.active) this.record({
      event: 'selection-result', savedSelection: this.model(saved ?? ''), displayedModel: this.displayed(displayed),
    })
  }

  private focusDestination(related: EventTarget | null, trigger: HTMLButtonElement, menu: HTMLElement): FocusDestination {
    if (!related) return 'no destination'
    if (related instanceof Node && trigger.contains(related)) return 'button'
    if (related instanceof Element && related.closest('button')?.parentElement === menu) return 'candidate'
    return 'external'
  }

  private model(id: string): Model {
    if (!id) return 'automatic'
    const number = this.models.get(id) ?? this.models.size + 1
    this.models.set(id, number)
    return number
  }

  private displayed(id: string | undefined) { return id === undefined ? null : this.model(id) }

  private record(entry: EntryData) {
    if (this.entries.length === entryLimit) this.entries.shift()
    this.entries.push({ sequence: ++this.sequence, elapsedMs: Math.round(performance.now() - this.startedAt), ...entry })
  }
}
