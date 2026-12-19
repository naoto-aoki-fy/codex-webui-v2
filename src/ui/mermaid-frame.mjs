import { mermaidMaxSource, mermaidMaxEdges, mermaidMaxResult } from './mermaid-config.ts'
import { validateDiagramSvg } from './diagram-svg.ts'
import { applyMermaidPalette } from './mermaid-palette.mjs'
import { normalizeMermaidSvg } from './mermaid-svg.mjs'

// Vite embeds this bootstrap and the pinned library in the sandbox document.

// Library diagnostics can contain parts of the diagram definition.
for (const method of ['debug', 'log', 'info', 'warn', 'error', 'trace']) console[method] = () => {}

async function render(api, source, dark) {
  api.initialize({
    securityLevel: 'strict',
    startOnLoad: false,
    htmlLabels: false,
    suppressErrorRendering: true,
    logLevel: 'fatal',
    theme: 'default',
    maxTextSize: mermaidMaxSource,
    maxEdges: mermaidMaxEdges,
    // Gantt otherwise measures the one-pixel sandbox and builds a zero-width chart.
    gantt: { useWidth: 1200 },
    journey: { textPlacement: 'tspan' },
  })
  const result = await api.render('mermaid-diagram', source, document.body.appendChild(document.createElement('div')))
  if (typeof result.svg !== 'string' || result.svg.length > mermaidMaxResult) return
  const normalized = normalizeMermaidSvg(result.svg, result.diagramType)
  if (!normalized) return
  const serializer = new XMLSerializer()
  const svg = serializer.serializeToString(normalized.root)
  if (!dark && !normalized.brightenEvents) return svg

  // The palette reads the browser's SVG cascade and geometry. Run the same safety
  // check as the parent before mounting the normalized markup in the sandbox.
  const validated = validateDiagramSvg(svg, true)
  if (!validated) return
  let styles
  if (dark && result.diagramType === 'c4' && /update(?:element|rel)style\s*\(/i.test(source)) {
    const { db } = await api.mermaidAPI.getDiagramFromText(source)
    styles = {
      elements: new Map(db.getC4ShapeArray().map(element => [element.alias, element])),
      boundaries: db.getBoundaries(),
      relations: db.getRels(),
    }
  }
  if (dark && result.diagramType === 'venn' && /\bstyle\b/i.test(source)) {
    const { db } = await api.mermaidAPI.getDiagramFromText(source)
    styles = new Map()
    for (const { targets, styles: paints } of db.getStyleData()) {
      const key = targets.join('_')
      styles.set(key, { ...styles.get(key), ...paints })
    }
  }
  const root = document.importNode(normalized.root, true)
  root.setAttribute('width', String(validated.width))
  root.setAttribute('height', String(validated.height))
  document.body.append(root)
  applyMermaidPalette(root, result.diagramType, dark, normalized.brightenEvents, styles)
  const themed = serializer.serializeToString(root)
  if (themed.length <= mermaidMaxResult) return themed
}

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
      svg = await render(globalThis.mermaid, data.source, data.theme === 'dark')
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
