import { validateDiagramSvg, type DiagramSvg } from './diagram-svg.ts'
import { MermaidRenderer } from './mermaid-renderer.ts'
import { element } from './text-block.ts'
import { previewButton as button, previewDialog, PreviewSelections, type PreviewOwner } from './preview-controls.ts'

export type DiagramLanguage = 'mermaid' | 'svg'
type Presentation = { result: DiagramSvg; playing: boolean; url: string }

export class DiagramBlock {
  result?: DiagramSvg
  attempted?: string
  private readonly controls = element('div', 'preview-controls')
  private readonly diagram = button('Diagram')
  private readonly source = button('Source')
  private readonly enlarge = button('Enlarge diagram', 'expand')
  private readonly play = button('Play animation')
  private readonly preview = element('div', 'diagram-preview')
  private presentation?: Presentation
  private modal?: HTMLDialogElement
  private modalImage?: HTMLImageElement
  private playRequested = false

  constructor(
    readonly node: HTMLElement,
    private readonly code: HTMLElement,
    readonly language: DiagramLanguage,
    readonly input: string,
    private showSource: boolean,
    private readonly change: (showSource: boolean) => void,
    private readonly update: (render: () => void) => void,
    private readonly settings: () => { active: boolean; reducedMotion: boolean },
  ) {
    node.classList.add('diagram-block')
    this.controls.append(this.diagram, this.source, this.enlarge, this.play)
    node.firstElementChild!.append(this.controls)
    node.append(this.preview)
    if (language === 'mermaid') {
      this.preview.classList.add('mermaid-preview')
      this.preview.tabIndex = 0
      this.preview.setAttribute('role', 'region')
      this.preview.setAttribute('aria-label', 'Diagram preview')
    }
    this.controls.hidden = this.preview.hidden = true
    this.diagram.onclick = () => this.select(false)
    this.source.onclick = () => this.select(true)
    this.enlarge.onclick = () => this.open()
    this.play.onclick = () => this.update(() => {
      this.playRequested = true
      this.refresh()
      this.diagram.focus({ preventScroll: true })
    })
  }

  private select(showSource: boolean) {
    this.update(() => {
      this.showSource = showSource
      if (showSource) this.playRequested = false
      this.change(showSource)
      this.refresh()
    })
  }

  pause() {
    this.playRequested = false
    this.refresh()
  }

  refresh() {
    const { active, reducedMotion } = this.settings()
    const result = this.result
    const visible = !!result && !this.showSource
    const playing = active && (!reducedMotion || this.playRequested)
    this.controls.hidden = !result
    this.diagram.setAttribute('aria-pressed', String(visible))
    this.source.setAttribute('aria-pressed', String(!visible))
    this.enlarge.disabled = !visible
    this.play.hidden = !(visible && active && result.still && reducedMotion && !this.playRequested)
    this.preview.hidden = !visible
    this.code.hidden = visible
    if (!visible) {
      this.clearImage()
      this.close()
      return
    }
    this.showImage(result, !!result.still && playing)
  }

  private showImage(result: DiagramSvg, playing: boolean) {
    if (this.presentation?.result === result && this.presentation.playing === playing) return
    this.clearImage()
    const url = URL.createObjectURL(new Blob([playing ? result.svg : result.still ?? result.svg], { type: 'image/svg+xml' }))
    this.presentation = { result, playing, url }
    const image = this.image(this.presentation)
    image.onerror = () => {
      if (this.presentation?.url !== url || !this.node.isConnected) return
      this.update(() => {
        this.result = undefined
        this.refresh()
      })
    }
    this.preview.append(image)
    if (this.modalImage) {
      const replacement = this.image(this.presentation)
      this.modalImage.replaceWith(replacement)
      this.modalImage = replacement
    }
  }

  private image({ result, url }: Presentation) {
    const image = element('img')
    image.alt = result.label ?? (this.language === 'mermaid' ? 'Mermaid diagram' : 'SVG diagram')
    image.width = Math.max(1, Math.round(result.width))
    image.height = Math.max(1, Math.round(result.height))
    image.src = url
    return image
  }

  private open() {
    if (!this.presentation || this.modal) return
    const title = this.language === 'mermaid' ? 'Mermaid diagram' : 'SVG diagram'
    const { dialog, scroll } = previewDialog('Enlarged diagram', title, 'Close enlarged diagram', 'Diagram image')
    const image = this.image(this.presentation)
    scroll.append(image)
    dialog.addEventListener('close', () => {
      if (this.modal !== dialog) return
      this.close()
      if (this.enlarge.isConnected && !this.enlarge.disabled) this.enlarge.focus({ preventScroll: true })
    })
    this.modal = dialog
    this.modalImage = image
    document.body.append(dialog)
    dialog.showModal()
  }

  close() {
    const dialog = this.modal
    this.modal = this.modalImage = undefined
    if (dialog?.open) dialog.close()
    dialog?.remove()
  }

  dispose() {
    this.close()
    this.clearImage()
    this.result = undefined
  }

  private clearImage() {
    if (!this.presentation) return
    this.preview.replaceChildren()
    URL.revokeObjectURL(this.presentation.url)
    this.presentation = undefined
  }
}

export class ConversationDiagrams {
  private readonly entries = new Map<HTMLElement, DiagramBlock>()
  private readonly nearby = new Set<DiagramBlock>()
  private readonly cache = new Map<string, DiagramSvg>()
  private readonly selections = new PreviewSelections()
  private readonly renderer = new MermaidRenderer()
  private readonly dark = matchMedia('(prefers-color-scheme: dark)')
  private readonly reduce = matchMedia('(prefers-reduced-motion: reduce)')
  private observer!: IntersectionObserver
  private readonly scrolls: HTMLElement[] = []
  private active = false
  private mermaidEnabled = false
  private busy = false
  private rendering?: DiagramBlock
  private generation = 0

  constructor(private readonly scroll: HTMLElement, private readonly update: (render: () => void) => void) {
    this.observe(scroll)
    this.dark.addEventListener('change', () => {
      if (this.rendering?.language === 'mermaid') this.cancel()
      this.schedule()
    })
    this.reduce.addEventListener('change', () => this.update(() => {
      for (const entry of this.entries.values()) entry.pause()
    }))
  }

  create(node: HTMLElement, code: HTMLElement, language: DiagramLanguage, input: string, owner: PreviewOwner, position: string) {
    const { selected, change } = this.selections.source(owner, position, language, input)
    const entry = new DiagramBlock(node, code, language, input, selected, change, this.update,
      () => ({ active: this.active, reducedMotion: this.reduce.matches }))
    this.entries.set(node, entry)
    this.observer.observe(node)
    return entry
  }

  dispose(entry: DiagramBlock) {
    this.observer.unobserve(entry.node)
    this.entries.delete(entry.node)
    this.nearby.delete(entry)
    entry.dispose()
    if (this.rendering === entry) this.cancel()
  }

  reset(scope?: string) {
    this.cancel()
    this.cache.clear()
    this.selections.scope = scope
  }

  useScroll(scroll: HTMLElement, signal: AbortSignal) {
    if (signal.aborted) return
    this.scrolls.push(scroll)
    this.observe(scroll)
    signal.addEventListener('abort', () => {
      const index = this.scrolls.lastIndexOf(scroll)
      this.scrolls.splice(index, 1)
      if (index === this.scrolls.length) this.observe(this.currentScroll)
    }, { once: true })
  }

  private get currentScroll() { return this.scrolls.at(-1) ?? this.scroll }

  setActive(active: boolean) {
    if (this.active === active) return
    this.active = active
    if (!active) this.cancel()
    for (const entry of this.entries.values()) {
      if (!active) {
        entry.close()
        entry.pause()
      } else entry.refresh()
    }
    this.schedule()
  }

  setMermaidEnabled(enabled: boolean) {
    if (this.mermaidEnabled === enabled) return
    this.mermaidEnabled = enabled
    if (!enabled) {
      this.cancel()
      this.update(() => {
        for (const entry of this.entries.values()) {
          if (entry.language !== 'mermaid') continue
          entry.attempted = undefined
          entry.result = undefined
          entry.pause()
        }
      })
    }
    this.schedule()
  }

  private cancel() {
    this.generation++
    this.renderer.reset()
  }

  private observe(root: HTMLElement) {
    this.observer?.disconnect()
    this.nearby.clear()
    if (this.rendering && !root.contains(this.rendering.node)) this.cancel()
    this.observer = new IntersectionObserver((entries, observer) => {
      if (observer !== this.observer) return
      for (const item of entries) {
        const block = this.entries.get(item.target as HTMLElement)
        if (!block) continue
        if (item.isIntersecting) this.nearby.add(block)
        else this.nearby.delete(block)
      }
      this.schedule()
    }, { root, rootMargin: '600px 0px' })
    for (const node of this.entries.keys()) this.observer.observe(node)
  }

  private schedule() {
    if (!this.active || this.busy || !this.nearby.size) return
    this.busy = true
    queueMicrotask(() => {
      void this.render().finally(() => {
        this.busy = false
        if (this.next()) this.schedule()
      })
    })
  }

  private theme(entry: DiagramBlock) {
    return entry.language === 'svg' ? 'svg' : this.dark.matches ? 'dark' : 'default'
  }

  private next() {
    if (!this.active) return
    const scroll = this.currentScroll
    const viewport = scroll.getBoundingClientRect()
    let closest: DiagramBlock | undefined
    let distance = Infinity
    for (const entry of this.nearby) {
      if (entry.language === 'mermaid' && !this.mermaidEnabled) continue
      if (!scroll.contains(entry.node) || entry.attempted === this.theme(entry)) continue
      const { top, bottom, height } = entry.node.getBoundingClientRect()
      const gap = Math.max(viewport.top - bottom, top - viewport.bottom, 0)
      if (height > 0 && gap < distance) {
        distance = gap
        closest = entry
        if (gap === 0) break
      }
    }
    return closest
  }

  private async render() {
    const entry = this.next()
    if (!entry) return
    const theme = this.theme(entry)
    const generation = this.generation
    const key = theme + '\0' + entry.input
    let output = this.cache.get(key)
    this.rendering = entry
    try {
      if (!output) {
        output = theme === 'svg' ? validateDiagramSvg(entry.input)
          : validateDiagramSvg(await this.renderer.render(entry.input, theme) ?? '', true)
      }
    } catch {
      // Source is the fallback for all rendering and parsing failures.
    } finally {
      this.rendering = undefined
    }
    if (!this.active || this.generation !== generation || this.theme(entry) !== theme
      || !this.entries.has(entry.node) || !this.currentScroll.contains(entry.node)) return
    entry.attempted = theme
    if (output) {
      this.cache.delete(key)
      this.cache.set(key, output)
      if (this.cache.size > 12) this.cache.delete(this.cache.keys().next().value!)
    }
    this.update(() => {
      entry.result = output
      entry.refresh()
    })
  }
}
