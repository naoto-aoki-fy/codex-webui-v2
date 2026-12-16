// Vite embeds this bootstrap and the pinned library in the sandbox document.
const { maxTextSize, maxEdges, maxResult } = globalThis.diagramLimits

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
    if (busy || typeof data?.source !== 'string' || data.source.length > maxTextSize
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
        maxTextSize,
        maxEdges,
      })
      const result = await api.render('mermaid-diagram', data.source, document.body.appendChild(document.createElement('div')))
      if (typeof result.svg === 'string' && result.svg.length <= maxResult) svg = result.svg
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
