// Keep authored documents intact. Supply presentation defaults only for fragments.
const documentStart = /^\s*(?:<!--[\s\S]*?-->\s*)*(?:<!doctype\s+html\b|<(?:html|head|body)(?:\s|>))/i

const fragmentHead = `<!doctype html><html><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<style>
:root {
  color-scheme: light dark;
  font: 14px/1.5 system-ui, sans-serif;
  --viz-bg: light-dark(#fff, #161616);
  --viz-surface: light-dark(#f4f4f5, #252525);
  --viz-text: light-dark(#171717, #ededed);
  --viz-muted: light-dark(#575757, #b8b8b8);
  --viz-border: light-dark(#d4d4d8, #525252);
  --viz-accent: light-dark(#1d4ed8, #93c5fd);
  background: var(--viz-bg);
  color: var(--viz-text);
}
body { margin: .75rem; }
img, svg, canvas, video { max-inline-size: 100%; }
button, input, select, textarea { font: inherit; }
</style>
</head><body>`

export function visualizationDocument(source: string) {
  return documentStart.test(source) ? source : fragmentHead + source + '</body></html>'
}
