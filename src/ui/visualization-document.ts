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
  --viz-bg: light-dark(#fff, #0d0d0d);
  --viz-surface: light-dark(#f8f8f8, #1c1c1c);
  --viz-text: light-dark(#161616, #f5f5f5);
  --viz-muted: light-dark(#626262, #b0b0b0);
  --viz-border: light-dark(#d8d8d8, #383838);
  --viz-accent: light-dark(#174fa8, #86bdff);
  background: var(--viz-bg);
  color: var(--viz-text);
}
body { margin: .75rem; }
:where(a) { color: var(--viz-accent); }
:where(:focus-visible) { outline-color: var(--viz-accent); }
:where(:not(pre) > code) { background: light-dark(#f0f0f0, #242424); }
img, svg, canvas, video { max-inline-size: 100%; }
button, input, select, textarea { font: inherit; }
</style>
</head><body>`

export function visualizationDocument(source: string) {
  return documentStart.test(source) ? source : fragmentHead + source + '</body></html>'
}
