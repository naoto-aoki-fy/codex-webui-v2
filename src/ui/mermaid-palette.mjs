import { composite, darkPaint } from './mermaid-color.mjs'

const black = [0, 0, 0]
const text = 'text, tspan, textPath'
const shapes = 'circle, ellipse, line, path, polygon, polyline, rect'
const definition = 'defs, clipPath, marker, mask, pattern, symbol'
const paintProperties = ['fill', 'stroke', 'color', 'filter']
const cssRgb = /rgba?\(\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)(?:\s*,\s*([\d.]+))?\s*\)/

function colorReader() {
  let canvas
  const cache = new Map()
  return value => {
    if (cache.has(value)) return cache.get(value)
    const match = cssRgb.exec(value)
    let color
    if (match?.[0] === value) {
      color = { rgb: match.slice(1, 4).map(channel => Math.round(Number(channel))), alpha: Number(match[4] ?? 1) }
    } else if (CSS.supports('color', value)) {
      // Read non-sRGB backgrounds as displayed, without rewriting authored CSS.
      canvas ??= document.createElement('canvas').getContext('2d', { willReadFrequently: true })
      if (canvas) {
        canvas.globalCompositeOperation = 'copy'
        canvas.fillStyle = value
        canvas.fillRect(0, 0, 1, 1)
        const [r, g, b, alpha] = canvas.getImageData(0, 0, 1, 1).data
        color = { rgb: [r, g, b], alpha: alpha / 255 }
      }
    }
    cache.set(value, color)
    return color
  }
}

function colorValue({ rgb, alpha }) {
  return alpha === 1 ? `rgb(${rgb.join(', ')})` : `rgba(${rgb.join(', ')}, ${alpha})`
}

function classPaints(root) {
  const matches = new Map()
  for (const style of root.querySelectorAll('style')) {
    for (const rule of style.sheet?.cssRules ?? []) {
      // Mermaid emits classDef as a scoped class + shape/tspan rule with important declarations.
      if (!(rule instanceof CSSStyleRule)
        || !/^#mermaid-diagram \.[^\s,>]+ (?:rect|polygon|ellipse|circle|path|tspan)$/.test(rule.selectorText)) continue
      const properties = paintProperties.filter(property => rule.style.getPropertyPriority(property) === 'important')
      if (!properties.length) continue
      for (const node of root.querySelectorAll(rule.selectorText)) {
        const found = matches.get(node) ?? new Set()
        for (const property of properties) found.add(property)
        matches.set(node, found)
      }
    }
  }
  return matches
}

const inlineAuthorTypes = new Set(['flowchart', 'flowchart-v2', 'classDiagram', 'stateDiagram', 'er',
  'block', 'requirement', 'kanban', 'treemap', 'mindmap'])

function authoredPaint(root, type, authoredStyles) {
  const classes = classPaints(root)
  const relations = new Map()
  const boundaries = new Map()
  if (type === 'c4' && authoredStyles) {
    for (const outline of root.querySelectorAll('g:not([class]) > rect[rx="2.5"][ry="2.5"]')) {
      const label = outline.nextElementSibling
      if (!label?.matches('text')) continue
      const style = authoredStyles.boundaries.find(boundary => boundary.label?.text === label.textContent)
      if (!style) continue
      boundaries.set(outline.parentElement, style)
    }
    const lines = root.querySelectorAll('line[marker-end], line[marker-start], path[marker-end], path[marker-start]')
    if (lines.length === authoredStyles.relations.length) {
      for (const [index, line] of lines.entries()) {
        const { lineColor, textColor, techn } = authoredStyles.relations[index]
        if (lineColor) relations.set(line, 'stroke')
        if (textColor && line.nextElementSibling?.localName === 'text') {
          const label = line.nextElementSibling
          relations.set(label, 'fill')
          if (techn?.text && label.nextElementSibling?.localName === 'text') relations.set(label.nextElementSibling, 'fill')
        }
      }
    }
  }

  function direct(node, property) {
    if (classes.get(node)?.has(property)) return true
    const inline = node.style.getPropertyValue(property)
    if (inline && inlineAuthorTypes.has(type)) {
      return type !== 'treemap' || !!node.style.getPropertyPriority(property)
    }
    // These renderers put authored paint in presentation attributes.
    if (type === 'sequence') return property === 'fill' && node.matches('rect.rect[fill]')
    if (type === 'quadrantChart') {
      return (property === 'fill' || property === 'stroke') && node.matches('.data-point > circle')
        && CSS.supports('color', node.getAttribute(property) ?? '')
    }
    if (type === 'er' && property === 'fill' && node.matches('.outer-path > path[fill][stroke="none"]')) {
      return /(?:^|;)\s*fill\s*:/.test(node.parentElement.getAttribute('style') ?? '')
    }
    if ((type.startsWith('flowchart') || type === 'block') && node.closest('marker[id*="__"]')) return true
    if (type === 'c4') {
      const id = node.closest('.c4-shape')?.id
      const style = authoredStyles?.elements.get(id?.slice('mermaid-diagram-'.length))
        ?? boundaries.get(node.closest('g'))
      if (!style) return relations.get(node) === property
      if (node.matches(text) || property === 'color') return property !== 'stroke' && !!style.fontColor
      return property === 'fill' ? !!style.bgColor : !!style.borderColor
    }
    if (type === 'venn') {
      const group = node.closest('[data-venn-sets]')
      const style = authoredStyles?.get(group?.getAttribute('data-venn-sets'))
      if (!style) return false
      if (node.matches(text)) return property === 'fill' && !!style.color
      if (property === 'stroke') return !!(style.stroke || (group.matches('.venn-circle') && style.fill))
      return property === 'fill' && !!style.fill
    }
    return false
  }

  return (node, property) => {
    if (direct(node, property)) return true
    if (property !== 'fill' || !node.matches(text)) return false
    for (let parent = node.parentElement; parent && parent !== root; parent = parent.parentElement) {
      if (direct(parent, 'color') || (parent.matches(text) && direct(parent, 'fill'))) return true
      if (!parent.matches('text, tspan, g.label')) break
    }
    return direct(node, 'color')
  }
}

function geometry(node) {
  if (!node.getCTM || !node.getBBox) return
  const matrix = node.getCTM()
  if (!matrix) return
  const box = node.getBBox()
  const center = new DOMPoint(box.x + box.width / 2, box.y + box.height / 2).matrixTransform(matrix)
  return { center, box, matrix, inverse: matrix.inverse() }
}

function edgePoints(record) {
  const { node, geometry } = record
  const length = node.getTotalLength?.() ?? 0
  if (!length) return [geometry.center]
  return [0.2, 0.5, 0.8].map(fraction => node.getPointAtLength(length * fraction).matrixTransform(geometry.matrix))
}

function backdrop(fills, point, before) {
  const layers = []
  for (let index = fills.length - 1; index >= 0; index--) {
    const { node, order, geometry, fill, fillOpacity } = fills[index]
    if (order >= before) continue
    const { box, inverse } = geometry
    const local = point.matrixTransform(inverse)
    if (local.x < box.x || local.x > box.x + box.width || local.y < box.y || local.y > box.y + box.height
      || !node.isPointInFill(local)) continue
    const alpha = fill.alpha * fillOpacity
    layers.push([fill.rgb, alpha])
    if (alpha >= 1) break
  }
  return layers.reduceRight((behind, [color, alpha]) => composite(color, alpha, behind), black)
}

function distinct(colors) {
  return [...new Map(colors.map(rgb => [rgb.join(','), rgb])).values()]
}

export function applyMermaidPalette(root, type, dark, brightenEvents, authoredStyles) {
  const authored = authoredPaint(root, type, authoredStyles)
  const readColor = colorReader()
  const records = []
  const opacity = new Map()
  const converted = new Map()
  function effectiveOpacity(element) {
    if (!element || element === root) return 1
    if (!opacity.has(element)) {
      const computed = getComputedStyle(element)
      opacity.set(element, computed.display === 'none' ? 0
        : Number(computed.opacity) * effectiveOpacity(element.parentElement))
    }
    return opacity.get(element)
  }

  function convert(rgb, adjacent = [], minimum = 0, alpha = 1) {
    const key = JSON.stringify([rgb, adjacent, minimum, alpha])
    if (!converted.has(key)) converted.set(key, darkPaint(rgb, adjacent, minimum, alpha))
    return converted.get(key)
  }

  for (const [order, node] of [...root.querySelectorAll(`${shapes}, ${text}, stop, feDropShadow`)].entries()) {
    const isText = node.matches(text)
    const inDefinition = !!node.closest(definition)
    const event = brightenEvents && !!node.closest('g.eventWrapper')
    if (!dark && !event) continue
    const style = getComputedStyle(node)
    const properties = node.localName === 'stop' ? ['stop-color']
      : node.localName === 'feDropShadow' ? ['flood-color'] : ['fill', 'stroke']
    const paints = new Map()
    for (const property of properties) {
      if (node.localName === 'line' && property === 'fill') continue
      const original = readColor(style.getPropertyValue(property))
      if (!original?.alpha) continue
      const preserve = authored(node, property)
      const base = event && !preserve ? original.rgb.map(channel => Math.min(255, Math.round(1.2 * channel))) : original.rgb
      const background = type === 'xychart' && node.matches('.main > rect.background') && property === 'fill'
      paints.set(property, { original, base, rgb: dark && !preserve ? background ? black : convert(base) : base,
        alpha: original.alpha, preserve })
    }
    if (!paints.size) continue

    const visible = !inDefinition && style.display !== 'none' && style.visibility === 'visible'
    const overallOpacity = visible && dark ? effectiveOpacity(node) : 0
    const strokeOpacity = Number(style.strokeOpacity) * overallOpacity
    const fillOpacity = Number(style.fillOpacity) * overallOpacity
    const record = { node, order, paints, isText, fill: paints.get('fill'), stroke: paints.get('stroke'), fillOpacity,
      strokeOpacity, strokeWidth: parseFloat(style.strokeWidth), geometry: overallOpacity > 0 ? geometry(node) : undefined }
    records.push(record)
  }

  if (dark) {
    const shadows = []
    for (const node of root.querySelectorAll(`g, ${shapes}`)) {
      const filter = getComputedStyle(node).filter
      if (!filter.startsWith('drop-shadow(') || authored(node, 'filter') || node.hasAttribute('filter')) continue
      const updated = filter.replace(cssRgb, value => {
        const color = readColor(value)
        return colorValue({ rgb: convert(color.rgb), alpha: color.alpha })
      })
      if (updated !== filter) shadows.push([node, updated])
    }
    for (const [node, filter] of shadows) node.style.setProperty('filter', filter, 'important')
    root.style.setProperty('background-color', '#000000', 'important')
    if (type === 'sankey') {
      // Multiply disappears over black. Screen retains visible links and their opacity.
      for (const link of root.querySelectorAll('.links > .link')) {
        if (link.style.getPropertyValue('mix-blend-mode') === 'multiply') link.style.setProperty('mix-blend-mode', 'screen')
      }
    }
    const fills = records.filter(record => record.geometry && !record.isText && record.fill?.alpha && record.fillOpacity
      && record.node.isPointInFill && record.geometry.box.width && record.geometry.box.height)
    const series = new Map()
    const markers = new Map()
    for (const record of records) {
      const { node, geometry, stroke, fill, isText, order, strokeWidth, strokeOpacity, fillOpacity } = record
      if (!geometry) continue
      if (isText && fill && !fill.preserve && node.textContent.trim()) {
        const adjacent = backdrop(fills, geometry.center, order)
        fill.rgb = convert(fill.base, [adjacent], 4.5, fill.alpha * fillOpacity)
      }
      if (!stroke || stroke.preserve || !strokeWidth || !strokeOpacity || node.matches('.radarGraticule, .grid .tick line')) continue
      const points = fill && geometry.box.width && geometry.box.height ? [geometry.center] : edgePoints(record)
      const adjacent = distinct(points.flatMap(point => {
        const behind = backdrop(fills, point, order)
        return fill ? [behind, composite(fill.rgb, fill.alpha * fillOpacity, behind)] : [behind]
      }))
      record.adjacent = adjacent
      const radarSeries = type === 'radar' && /^radarCurve-\d+$/.test(node.getAttribute('class') ?? '')
      const xyLine = type === 'xychart' && node.matches('g[class^="line-plot-"] > path, .legend .markers > path')
      if (radarSeries || xyLine) {
        const key = radarSeries ? node.getAttribute('class') : stroke.original.rgb.join(',')
        const group = series.get(key) ?? []
        group.push(record)
        series.set(key, group)
      } else {
        stroke.rgb = convert(stroke.base, adjacent, 3, stroke.alpha * strokeOpacity)
      }
      for (const property of ['marker-start', 'marker-mid', 'marker-end']) {
        const id = /^url\(#([^()]+)\)$/.exec(node.getAttribute(property) ?? '')?.[1]
        if (!id) continue
        markers.set(id, distinct([...(markers.get(id) ?? []), ...adjacent]))
      }
    }
    for (const group of series.values()) {
      const [representative] = group
      const adjacent = distinct(group.flatMap(record => record.adjacent))
      const rgb = convert(representative.stroke.original.rgb, adjacent, 3, representative.stroke.alpha * representative.strokeOpacity)
      for (const record of group) {
        record.stroke.rgb = rgb
        if (record.fill && !record.fill.preserve && record.fill.original.rgb.join() === record.stroke.original.rgb.join()) record.fill.rgb = rgb
      }
      if (type === 'radar') {
        const matching = representative.node.getAttribute('class')?.replace('radarCurve-', 'radarLegendBox-')
        const legend = records.find(record => record.node.classList.contains(matching))
        if (legend?.fill) legend.fill.rgb = rgb
        if (legend?.stroke) legend.stroke.rgb = rgb
      }
    }
    for (const { node, paints } of records) {
      const marker = node.closest('marker')
      if (!marker) continue
      const adjacent = markers.get(marker.id) ?? [black]
      for (const color of paints.values()) {
        if (!color.preserve) color.rgb = convert(color.original.rgb, adjacent, 3, color.alpha)
      }
    }
  }

  for (const { node, paints } of records) {
    for (const [property, color] of paints) {
      if (!color.preserve && color.rgb.join() !== color.original.rgb.join()) {
        node.style.setProperty(property, colorValue(color), 'important')
      }
    }
  }
}
