import type { MathJax } from './mathjax-loader.ts'
import type { MathToken } from './markdown-math.ts'
import { element } from './text-block.ts'

export function formulaSource(token: MathToken) {
  const node = element('span', token.display ? 'markdown-math math-display' : 'markdown-math')
  node.textContent = token.source
  return node
}

export type Formula = {
  node: HTMLElement
  source: HTMLElement
  input: string
  output?: HTMLElement
}

export class MathFormulas {
  private readonly entries = new Set<Formula>()
  private readonly pending = new Set<Formula>()
  private api?: MathJax
  private enabled = true
  private active = false
  private generation = 0
  private scheduled = false
  private failed = false

  constructor(private readonly timeline: HTMLElement, private readonly update: (render: () => void) => void,
    private readonly expanded: () => HTMLElement | undefined,
  ) {}

  create(token: MathToken, input: string): Formula {
    const node = formulaSource(token)
    const source = element('span')
    source.textContent = token.source
    node.replaceChildren(source)
    const entry = { node, source, input }
    this.entries.add(entry)
    if (!this.failed) this.pending.add(entry)
    this.schedule()
    return entry
  }

  dispose(entry: Formula) {
    this.entries.delete(entry)
    this.pending.delete(entry)
    if (entry.output) this.api?.typesetClear([entry.output])
  }

  setActive(active: boolean) {
    if (this.active === active) return
    this.active = active
    this.generation++
    if (active && this.failed) this.restoreSource()
    this.schedule()
  }

  setEnabled(enabled: boolean) {
    if (this.enabled === enabled) return
    this.enabled = enabled
    this.generation++
    if (!enabled) this.restoreSource()
    this.schedule()
  }

  private restoreSource() {
    this.update(() => {
      for (const entry of this.entries) {
        if (!entry.output) continue
        this.api?.typesetClear([entry.output])
        entry.output.remove()
        entry.output = undefined
        entry.source.hidden = false
        entry.node.classList.remove('math-rendered')
        if (!this.failed) this.pending.add(entry)
      }
    })
  }

  private attached(entry: Formula) {
    return entry.node.isConnected && (this.timeline.contains(entry.node) || this.expanded()?.contains(entry.node))
  }

  private schedule() {
    if (this.scheduled || !this.active || !this.enabled || this.failed || !this.pending.size) return
    this.scheduled = true
    queueMicrotask(() => {
      void this.render().finally(() => {
        this.scheduled = false
        if ([...this.pending].some(entry => this.attached(entry))) this.schedule()
      })
    })
  }

  private async render() {
    if (!this.active || !this.enabled || this.failed) return
    const batch = [...this.pending].filter(entry => this.attached(entry))
    if (!batch.length) return
    const generation = this.generation
    const api = await import('./mathjax-loader.ts').then(module => module.loadMathJax(), () => undefined)
    if (generation !== this.generation) return
    if (!api) return this.fail()
    if (!this.api) document.fonts.addEventListener('loadingerror', event => {
      if (event.fontfaces.some(font => font.family.includes('MJX-NCM'))) this.fail()
    })
    this.api = api
    const work = batch.filter(entry => this.pending.has(entry) && this.attached(entry)).map(entry => {
      const output = element('span')
      output.textContent = entry.input
      return { entry, output }
    })
    if (!work.length) return
    // Typeset away from the live message. Only the current generation can
    // replace source, even if a dynamic font is still loading on disconnect.
    let success = false
    try {
      await api.typesetPromise(work.map(({ output }) => output))
      success = true
    } catch {
      // Preserve source without exposing TeX or MathJax errors in diagnostics.
    }
    const discarded: HTMLElement[] = []
    const current = () => generation === this.generation
    const accepted = work.filter(({ entry, output }) => {
      if (current()) this.pending.delete(entry)
      const valid = current() && this.entries.has(entry) && this.attached(entry) && success
        && output.querySelector('mjx-container[jax="CHTML"]') && !output.querySelector('mjx-merror, [data-mjx-error]')
      if (!valid) discarded.push(output)
      return valid
    })
    if (discarded.length) api.typesetClear(discarded)
    if (accepted.length) this.update(() => {
      for (const { entry, output } of accepted) {
        output.setAttribute('role', 'math')
        output.setAttribute('aria-label', entry.source.textContent ?? '')
        entry.output = output
        entry.source.hidden = true
        entry.node.append(output)
        entry.node.classList.add('math-rendered')
      }
    })
  }

  private fail() {
    if (this.failed) return
    this.failed = true
    this.generation++
    this.pending.clear()
    if (this.active) this.restoreSource()
  }
}
