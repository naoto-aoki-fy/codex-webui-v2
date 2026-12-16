import { mermaidInput, mermaidMaxResult, mermaidPath } from './mermaid-config.ts'
import { element } from './text-block.ts'

type Theme = 'default' | 'dark'

export class MermaidRenderer {
  private frame?: HTMLIFrameElement
  private port?: MessagePort
  private cancel?: () => void
  private unavailable = false

  async render(source: string, theme: Theme) {
    if (!mermaidInput(source) || this.unavailable) return
    const port = this.port ?? await this.open()
    if (!port || this.port !== port) return
    return new Promise<string | undefined>(resolve => {
      const finish = (svg?: string) => {
        clearTimeout(timeout)
        this.cancel = undefined
        port.onmessage = null
        resolve(svg)
      }
      const timeout = window.setTimeout(() => this.reset(), 4_000)
      this.cancel = finish
      port.onmessage = ({ data }) => finish(typeof data?.svg === 'string' && data.svg.length <= mermaidMaxResult
        ? data.svg : undefined)
      port.postMessage({ source, theme })
    })
  }

  reset() {
    this.cancel?.()
    this.port?.close()
    this.port = undefined
    this.frame?.remove()
    this.frame = undefined
  }

  private open() {
    return new Promise<MessagePort | undefined>(resolve => {
      const frame = element('iframe', 'mermaid-renderer-frame')
      frame.setAttribute('sandbox', 'allow-scripts')
      frame.setAttribute('aria-hidden', 'true')
      frame.title = 'Mermaid renderer'
      frame.tabIndex = -1
      frame.src = new URL(mermaidPath + 'renderer.html', location.href).href
      const { port1, port2 } = new MessageChannel()
      let transferred = false
      const finish = (ready = false) => {
        clearTimeout(timeout)
        frame.onload = null
        port1.onmessage = null
        this.cancel = undefined
        if (ready) this.port = port1
        else port1.close()
        if (!transferred) port2.close()
        resolve(this.port)
      }
      const fail = () => {
        this.unavailable = true
        this.reset()
      }
      const timeout = window.setTimeout(fail, 10_000)
      this.cancel = finish
      this.frame = frame
      port1.onmessage = ({ data }) => { if (data === true) finish(true); else fail() }
      frame.onload = () => {
        const target = frame.contentWindow
        if (!target) return fail()
        transferred = true
        target.postMessage('connect-diagram-renderer', '*', [port2])
      }
      document.body.append(frame)
    })
  }
}
