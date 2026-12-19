const namespace = 'http://www.w3.org/2000/svg'
const diagramId = 'mermaid-diagram'
const number = '-?(?:\\d+(?:\\.\\d+)?|\\.\\d+)(?:e[+-]?\\d+)?'
const pixelPair = new RegExp(`^(${number})px (${number})px$`)
const rectangleNumber = new RegExp(`^${number}$`)

function normalizeGantt(root) {
  for (const node of root.querySelectorAll('[transform-origin]')) {
    const origin = pixelPair.exec(node.getAttribute('transform-origin'))
    const rect = ['x', 'y', 'width', 'height'].map(name => node.getAttribute(name))
    if (!node.matches('rect.task[id^="mermaid-diagram-"], rect.exclude-range[id^="mermaid-diagram-exclude-"]')
      || !origin || !rect.every(value => rectangleNumber.test(value) && Number.isFinite(Number(value)))
      || !Number.isFinite(Number(origin[1])) || !Number.isFinite(Number(origin[2]))
      || node.style.getPropertyValue('transform-origin')) continue
    const [x, y, width, height] = rect.map(Number)
    if (node.classList.contains('milestone')
      && (Math.abs(Number(origin[1]) - x - width / 2) > 1e-6
        || Math.abs(Number(origin[2]) - y - height / 2) > 1e-6)) continue
    node.style.setProperty('transform-origin', `${origin[1]}px ${origin[2]}px`)
    node.removeAttribute('transform-origin')
  }
}

function normalizeJourney(root) {
  for (const face of root.querySelectorAll('g > circle.face[overflow="visible"]')) face.removeAttribute('overflow')
  for (const label of root.querySelectorAll('g > :is(text.journey-section, text.task)[fill="#fff"]')) {
    // SVG text uses the native HTML label color. The section rule also assigns
    // the rectangle's fill to matching text unless the label overrides it.
    if (label.parentElement.querySelector(':scope > rect.' + (label.classList.contains('task') ? 'task' : 'journey-section'))
      && label.querySelector(':scope > tspan')) {
      label.style.setProperty('fill', '#333333')
    }
  }
}

function normalizeMindmap(root) {
  const groups = new Map()
  for (const node of root.querySelectorAll('[id]')) {
    const matches = groups.get(node.id) ?? []
    matches.push(node)
    groups.set(node.id, matches)
  }
  for (const [id, nodes] of groups) {
    if (!/^mermaid-diagram-node_\d+$/.test(id) || nodes.length !== 2) continue
    const [parent, child] = nodes
    if (!parent.matches('g.mindmap-node') || child.parentElement !== parent || !child.matches('path.node-bkg')) continue
    const referencesChild = [...root.querySelectorAll('*')].some(node => [...node.attributes].some(attribute =>
      attribute.localName !== 'id' && (attribute.value.includes('#' + id)
        || attribute.value.split(/\s+/).includes(id) || attribute.value.includes(id + '.'))))
      || [...root.querySelectorAll('style')].some(style => style.textContent.includes('#' + id))
    if (!referencesChild) child.removeAttribute('id')
  }
}

function normalizeTimeline(root) {
  const markers = root.querySelectorAll('defs > marker[id="undefined-arrowhead"]')
  if (markers.length === 1 && !root.querySelector('[id="arrowhead"]')) {
    for (const line of root.querySelectorAll('g.lineWrapper > line[marker-end="url(#arrowhead)"]')) {
      line.setAttribute('marker-end', 'url(#undefined-arrowhead)')
    }
  }
  let brightenEvents = false
  for (const style of root.querySelectorAll(':scope > style')) {
    // Match the complete, scoped rule emitted by Mermaid 12.4.1.
    const eventFilter = /(?<=^|})#mermaid-diagram \.eventWrapper\{filter:brightness\(120%\);\}/g
    if (style.children.length || !style.textContent.match(eventFilter)) continue
    style.textContent = style.textContent.replace(eventFilter, '')
    brightenEvents = true
  }
  return brightenEvents
}

export function normalizeMermaidSvg(source, type) {
  if (/<!DOCTYPE|<\?(?!xml\s)/i.test(source)) return
  const root = new DOMParser().parseFromString(source, 'image/svg+xml').documentElement
  if (root.localName !== 'svg' || root.namespaceURI !== namespace || root.id !== diagramId) return
  let brightenEvents = false
  switch (type) {
    case 'gantt': normalizeGantt(root); break
    case 'journey': normalizeJourney(root); break
    case 'radar':
      if (root.getAttribute('overflow') === 'visible') root.removeAttribute('overflow')
      break
    case 'mindmap': normalizeMindmap(root); break
    case 'timeline': brightenEvents = normalizeTimeline(root); break
  }
  return { root, brightenEvents }
}
