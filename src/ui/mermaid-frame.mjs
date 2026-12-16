import { mermaidMaxSource, mermaidMaxEdges, mermaidMaxResult } from './mermaid-config.ts'
import { applyMermaidPalette, xyPlotPalette } from './mermaid-palette.mjs'

// Vite embeds this bootstrap and the pinned library in the sandbox document.

// Library diagnostics can contain parts of the diagram definition.
for (const method of ['debug', 'log', 'info', 'warn', 'error', 'trace']) console[method] = () => {}

function connect(event) {
  if (globalThis.origin !== 'null' || event.source !== parent || event.origin !== location.origin
    || event.data !== 'connect-diagram-renderer' || event.ports.length !== 1) return
  removeEventListener('message', connect)
  const port = event.ports[0]
  if (!globalThis.mermaid) return port.postMessage(false)
  let busy = false
  port.onmessage = async ({ data }) => {
    if (busy || typeof data?.source !== 'string' || data.source.length > mermaidMaxSource
      || !['default', 'dark'].includes(data.theme)) return
    busy = true
    let svg
    try {
      const api = globalThis.mermaid
      api.initialize({
        securityLevel: 'strict',
        startOnLoad: false,
        htmlLabels: false,
        suppressErrorRendering: true,
        logLevel: 'fatal',
        theme: data.theme,
        maxTextSize: mermaidMaxSource,
        maxEdges: mermaidMaxEdges,
        // Gantt otherwise measures the one-pixel sandbox and builds a zero-width chart.
        gantt: { useWidth: 1200 },
        themeVariables: { xyChart: { plotColorPalette: xyPlotPalette(data.source, data.theme) } },
      })
      const result = await api.render('mermaid-diagram', data.source, document.body.appendChild(document.createElement('div')))
      if (typeof result.svg === 'string' && result.svg.length <= mermaidMaxResult) {
        const themed = applyMermaidPalette(result.svg, result.diagramType, data.theme)
        svg = themed.length <= mermaidMaxResult ? themed : result.svg
      }
    } catch {
      // The parent retains the original source.
    } finally {
      document.body.replaceChildren()
      busy = false
      port.postMessage({ svg })
    }
  }
  port.postMessage(true)
}

addEventListener('message', connect)
