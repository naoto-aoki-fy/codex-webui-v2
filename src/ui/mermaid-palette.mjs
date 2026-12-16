const themes = {
  default: {
    canvas: '#FCFCFC',
    group: ['#F3F3F3', '#DADADA', '#0D0D0D'],
    node: ['#F3F3F3', '#DADADA', '#414141'],
    line: '#8F8F8F',
    label: ['#FCFCFC', '#DBDBDB'],
    normal: '#767676',
    accents: ['#3973B9', '#34845C', '#AC781D', '#B84A4A', '#8455B6', '#24858D', '#BB6734', '#AD5181'],
  },
  dark: {
    canvas: '#000000',
    group: ['#303030', '#505050', '#EDEDED'],
    node: ['#181818', '#444444', '#E8E8E8'],
    line: '#AFAFAF',
    label: ['#131313', '#2F2F2F'],
    normal: '#818181',
    accents: ['#78A9E6', '#68BC91', '#D9AD54', '#E08080', '#B495DF', '#65BEC7', '#E49B6B', '#DA8DB5'],
  },
}
const lightText = '#EDEDED'
const darkText = '#0D0D0D'
const svgNamespace = 'http://www.w3.org/2000/svg'
const graphics = ':is(path, rect, circle, ellipse, polygon, polyline, line)'
const labels = ':is(text, tspan)'
const font = fill => ({ fill, color: fill })
const paint = (fill, stroke = fill) => ({ fill, stroke })
const flat = ([fill, stroke]) => ({ fill, stroke, filter: 'none' })

function rgb(hex) {
  return hex.slice(1).match(/../g).map(channel => parseInt(channel, 16))
}

function hex(channels) {
  return '#' + channels.map(channel => channel.toString(16).padStart(2, '0')).join('').toUpperCase()
}

export function luminance([red, green, blue]) {
  const linear = byte => {
    const channel = byte / 255
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * linear(red) + 0.7152 * linear(green) + 0.0722 * linear(blue)
}

function contrast(first, second) {
  return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05)
}

function readableText(background) {
  const light = contrast(background, luminance(rgb(lightText)))
  const dark = contrast(background, luminance(rgb(darkText)))
  if (Math.max(light, dark) < 4.5) return background > 0.179 ? '#000000' : '#FFFFFF'
  return light > dark ? lightText : darkText
}

export function darkBackground(channels) {
  if (luminance(channels) <= 0.18) return
  return hex(channels.map(channel => Math.max(0, Math.min(255, Math.round(0.15 * channel - 11.75)))))
}

export function seriesColor(theme, index) {
  const { accents } = themes[theme]
  const base = accents[index % accents.length]
  const cycle = Math.floor(index / accents.length)
  if (!cycle) return base
  const toward = cycle % 2 ? 255 : 0
  const amount = 0.28 * (1 - 0.5 ** Math.ceil(cycle / 2))
  return hex(rgb(base).map(channel => Math.round(channel + (toward - channel) * amount)))
}

// Mermaid assigns the same paint to a plot and its legend marker before laying out either.
// Unnamed plots still consume a color. Counting tokens also covers semicolon-separated plots.
export function xyPlotPalette(source, theme) {
  const count = source.match(/\b(?:line|bar)\b/gi)?.length ?? 0
  return Array.from({ length: Math.max(count, 1) }, (_, index) => seriesColor(theme, index)).join(',')
}

function solidColors() {
  // Canvas converts CSS color syntaxes to sRGB without resolving an SVG paint server.
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = 1
  const context = canvas.getContext('2d', { willReadFrequently: true })
  const cache = new Map()
  return value => {
    if (!value || !context || /^(?:currentcolor|inherit|initial|unset|revert(?:-layer)?)$/i.test(value)) return
    if (/^#[0-9a-f]{6}$/i.test(value)) return rgb(value)
    if (cache.has(value)) return cache.get(value)
    // Invalid assignments leave fillStyle unchanged. Use two sentinels so either is usable as a color.
    context.fillStyle = '#000001'
    context.fillStyle = value
    if (context.fillStyle === '#000001') {
      context.fillStyle = '#000002'
      context.fillStyle = value
      if (context.fillStyle === '#000002') return
    }
    const color = context.fillStyle
    // Serialized sRGB with alpha uses rgba(). Other color spaces use slash alpha.
    if (color.startsWith('rgba(') || color.includes('/')) return
    context.globalCompositeOperation = 'copy'
    context.fillRect(0, 0, 1, 1)
    const [r, g, b, alpha] = context.getImageData(0, 0, 1, 1).data
    const channels = alpha === 255 ? [r, g, b] : undefined
    cache.set(value, channels)
    return channels
  }
}

function set(node, properties) {
  for (const [name, value] of Object.entries(properties)) node.style.setProperty(name, value, 'important')
}

function inline(node, name) {
  return node.style.getPropertyValue(name)
}

function classPaints(root) {
  const sheet = new CSSStyleSheet()
  const styles = [...root.querySelectorAll('style')].map(node => node.textContent)
  sheet.replaceSync(styles.join('\n'))
  const result = new Map()
  // Mermaid emits each classDef target as its own equally specific important rule.
  // CSSOM resolves duplicate declarations and the last matching important rule wins.
  for (const rule of sheet.cssRules) {
    if (!(rule instanceof CSSStyleRule)
      || !/^#mermaid-diagram \.[^\s,>]+ (?:rect|polygon|ellipse|circle|path|text|tspan)$/.test(rule.selectorText)) continue
    const properties = ['fill', 'stroke', 'color', 'fill-opacity', 'opacity']
      .filter(name => rule.style.getPropertyPriority(name) === 'important')
    if (!properties.length) continue
    for (const node of root.querySelectorAll(rule.selectorText)) {
      const values = result.get(node) ?? new Map()
      for (const name of properties) values.set(name, rule.style.getPropertyValue(name))
      result.set(node, values)
    }
  }
  return (node, name) => {
    const fromClass = result.get(node)?.get(name)
    const fromInline = inline(node, name)
    return node.style.getPropertyPriority(name) === 'important' ? fromInline : fromClass ?? fromInline
  }
}

function processNodes(root, type, palette, dark) {
  const authored = classPaints(root)
  const solid = dark ? solidColors() : () => undefined

  function region(node, shapes, labelSelector, [fill, border, text], entity = false) {
    let background
    let converted = false
    // ER writes style's custom fill to the outer path's presentation attribute.
    const entityFill = entity && node.querySelector('.outer-path > [stroke="none"]')?.getAttribute('fill')
    const entityOverride = entityFill && entityFill.toLowerCase() !== (dark ? '#1f2020' : '#ececff') ? entityFill : ''
    for (const shape of shapes) {
      const oldFill = shape.getAttribute('fill')
      const oldStroke = shape.getAttribute('stroke')
      const outline = oldFill === 'none' && !!oldStroke && oldStroke !== 'none'
      const explicitFill = authored(shape, 'fill') || (!outline && entityOverride)
      const explicitStroke = authored(shape, 'stroke')
      if (!outline) {
        const opacity = authored(shape, 'fill-opacity') || shape.getAttribute('fill-opacity')
        const alpha = authored(shape, 'opacity') || shape.getAttribute('opacity')
        const opaque = [opacity, alpha].every(value => !value || Number(value) === 1 || value === '100%')
        const channels = opaque ? solid(explicitFill || fill) : undefined
        const replacement = explicitFill && channels && darkBackground(channels)
        if (replacement || !explicitFill) set(shape, { fill: replacement || fill })
        else if (entityOverride && !authored(shape, 'fill')) set(shape, { fill: entityOverride })
        if (!background) background = replacement ? rgb(replacement) : channels
        converted ||= !!replacement
      // Mermaid draws these outlines separately from the filled region.
      } else set(shape, { fill: 'none' })
      if (!explicitStroke) set(shape, { stroke: oldStroke === 'none' ? 'none' : border })
      set(shape, { filter: 'none' })
    }

    const backgroundLight = background && luminance(background)
    for (const label of node.querySelectorAll(labelSelector)) {
      // Resolve text and nested tspans from the original declarations before writing either.
      const inherited = new Map()
      const descendants = [label, ...label.querySelectorAll('tspan')]
      for (const part of descendants) {
        const own = inline(part, 'fill') || inline(part, 'color')
        const parent = inherited.get(part.parentElement)
        const groupColor = authored(label.parentElement, 'color')
        const explicit = own || parent || authored(part, 'fill') || groupColor
        inherited.set(part, explicit)
      }
      for (const part of descendants) {
        const explicit = inherited.get(part)
        let color = explicit || text
        if (converted) color = lightText
        else if (backgroundLight !== undefined) {
          const foreground = solid(color)
          if (!foreground || contrast(luminance(foreground), backgroundLight) < 4.5) color = readableText(backgroundLight)
        }
        if (color !== explicit || explicit !== authored(part, 'fill')) set(part, font(color))
      }
    }
  }

  for (const group of root.querySelectorAll('.cluster, .statediagram-cluster')) {
    region(group, group.querySelectorAll(':scope > rect, :scope > g > rect:not(.background)'), '.cluster-label text', palette.group)
  }
  for (const node of root.querySelectorAll('g.node')) {
    if (type === 'stateDiagram' && node.querySelector(':scope > .state-start, :scope > .outer-path > g > [stroke="none"]')) continue
    let selector = ':scope > :is(.label-container, .outer-path, .node-bkg)'
    if (type === 'er') selector += ', :scope > :is(.row-rect-odd, .row-rect-even, .divider)'
    const shapes = [...node.querySelectorAll(selector)].flatMap(shape => {
      if (shape.localName !== 'g') return [shape]
      set(shape, { filter: 'none' })
      return [...shape.querySelectorAll(graphics)]
    })
    if (shapes.length) {
      const colors = node.classList.contains('statediagram-note') ? palette.group : palette.node
      region(node, shapes, 'text', colors, type === 'er')
    }
  }
}

function relationships(root, rule, palette, type) {
  const [labelFill, labelStroke] = palette.label
  rule('.edgeLabel rect.background, .edgeLabel rect.labelBkg', {
    ...paint(labelFill, labelStroke), opacity: 1,
  })
  rule(`.edgeLabel ${labels}`, font(palette.node[2]))
  for (const edge of root.querySelectorAll('.flowchart-link, .relation, .relationshipLine, .transition')) {
    if (!inline(edge, 'stroke') && edge.getAttribute('stroke') !== 'none') set(edge, { stroke: palette.line })
  }
  for (const marker of root.querySelectorAll('marker')) {
    for (const shape of marker.querySelectorAll(graphics)) {
      // Custom linkStyle strokes are copied into cloned flowchart marker attributes.
      if ((type.startsWith('flowchart') || type === 'block') && (shape.hasAttribute('stroke') || shape.hasAttribute('fill'))) continue
      const hollow = marker.matches('.aggregation, .extension, .lollipop, .zeroOrOne, .zeroOrMore')
      const fill = shape.getAttribute('fill') === 'none' || marker.classList.contains('cross')
        ? 'none' : hollow ? palette.canvas : palette.line
      set(shape, paint(fill, palette.line))
    }
  }
  if (type === 'classDiagram' || type === 'er' || type === 'requirement') {
    for (const path of root.querySelectorAll('.divider path, .divider line')) {
      if (!inline(path, 'stroke') && path.getAttribute('stroke') !== 'none') set(path, { stroke: palette.node[1] })
    }
  }
  if (type === 'stateDiagram') {
    rule('.state-start, .fork-join', paint(palette.line))
    rule('.node[id*="_end-"] > .outer-path > [stroke="none"]', { fill: palette.node[0] })
    rule('.node[id*="_end-"] > .outer-path [fill="none"]', { stroke: palette.line })
    rule('.node[id*="_end-"] > .outer-path > g > [stroke="none"]', { fill: palette.line })
    rule('.statediagram-state .divider', { stroke: palette.group[1] })
  }
}

function sequence(root, rule, palette, dark) {
  rule('rect.actor', flat(palette.node))
  rule('rect.note, .labelBox, rect[class^="activation"]', flat(palette.group))
  rule(`text.actor, text.actor tspan, .messageText, .labelText, .labelText tspan, .loopText,
    .loopText tspan, .sectionTitle, .sectionTitle tspan`, { ...font(palette.node[2]), stroke: 'none' })
  rule('.noteText, .noteText tspan', { ...font(palette.group[2]), stroke: 'none' })
  rule('.messageLine0, .messageLine1, .actor-line, .loopLine, g.actor-man', { stroke: palette.line })
  rule('g.actor-man circle', { fill: palette.node[0] })
  rule('marker:not([id$="-sequencenumber"]) path:not([fill="none"])', paint(palette.line))
  rule('marker path[fill="none"]', { stroke: palette.line })
  rule('marker[id$="-sequencenumber"] circle', paint(palette.line))
  rule('.sequenceNumber', font(readableText(luminance(rgb(palette.line)))))
  if (dark) {
    const solid = solidColors()
    for (const region of root.querySelectorAll('rect.rect[fill]')) {
      const channels = solid(region.getAttribute('fill'))
      const fill = channels && darkBackground(channels)
      if (fill) set(region, { fill })
    }
  }
}

function pie(root, rule, theme) {
  const palette = themes[theme]
  const slices = [...root.querySelectorAll('.pieCircle')]
  const values = root.querySelectorAll('.slice')
  const keys = root.querySelectorAll('.legend rect')
  if (slices.length !== keys.length || slices.length !== values.length) throw new Error('Unexpected Mermaid pie series')
  for (const [index, slice] of slices.entries()) {
    const color = seriesColor(theme, index)
    set(slice, { ...paint(color, palette.canvas), opacity: 1 })
    set(keys[index], paint(color))
    set(values[index], font(readableText(luminance(rgb(color)))))
  }
  rule('.pieOuterCircle', { stroke: palette.node[1] })
  rule('.pieTitleText, .legend text', font(palette.node[2]))
}

const number = '-?(?:\\d+(?:\\.\\d+)?|\\.\\d+)(?:e[+-]?\\d+)?'
const pixelPair = new RegExp(`^(${number})px (${number})px$`)
const rectangleNumber = new RegExp(`^${number}$`)

function ganttOrigin(node) {
  const origin = pixelPair.exec(node.getAttribute('transform-origin'))
  const rect = ['x', 'y', 'width', 'height'].map(name => node.getAttribute(name))
  if (!node.matches('rect.task[id^="mermaid-diagram-"], rect.exclude-range[id^="mermaid-diagram-exclude-"]')
    || !origin || !rect.every(value => rectangleNumber.test(value) && Number.isFinite(Number(value)))
    || !Number.isFinite(Number(origin[1])) || !Number.isFinite(Number(origin[2]))
    || inline(node, 'transform-origin')) throw new Error('Unexpected Mermaid Gantt transform origin')
  const [x, y, width, height] = rect.map(Number)
  if (node.classList.contains('milestone')
    && (Math.abs(Number(origin[1]) - x - width / 2) > 1e-6 || Math.abs(Number(origin[2]) - y - height / 2) > 1e-6)) {
    throw new Error('Unexpected Mermaid Gantt milestone center')
  }
  node.style.setProperty('transform-origin', `${origin[1]}px ${origin[2]}px`)
  node.removeAttribute('transform-origin')
}

function gantt(root, rule, palette) {
  for (const node of root.querySelectorAll('[transform-origin]')) ganttOrigin(node)
  const [blue, green, , red] = palette.accents
  for (const task of root.querySelectorAll('rect.task')) {
    const status = [...task.classList].find(name => /^(?:active(?:Crit)?|done(?:Crit)?|crit)\d+$/.test(name)) ?? ''
    const active = status.startsWith('active')
    const done = status.startsWith('done')
    const critical = /crit/i.test(status)
    const fill = active ? blue : done ? green : critical ? red : palette.normal
    const vertical = task.classList.contains('vert')
    set(task, paint(vertical ? blue : fill, critical ? red : vertical ? blue : fill))
    const label = root.querySelector('#' + CSS.escape(task.id + '-text'))
    if (label) {
      const outside = !label.classList.contains('taskText')
      set(label, font(vertical || outside ? palette.node[2] : readableText(luminance(rgb(fill)))))
    }
  }
  rule('.section', { fill: palette.group[0], opacity: 0.65 })
  rule('.section1, .section3', { fill: palette.canvas, opacity: 0.4 })
  rule('.exclude-range', { fill: palette.group[1] })
  rule('.sectionTitle, .sectionTitle tspan, .titleText', font(palette.group[2]))
  rule('.grid .domain, .grid .tick line', { stroke: palette.line })
  rule('.grid .tick text', { ...font(palette.node[2]), stroke: 'none' })
  rule('.today', { stroke: red })
}

function indexed(root, selector, prefix, callback) {
  for (const node of root.querySelectorAll(selector)) {
    const key = [...node.classList].find(value => value.startsWith(prefix) && /^\d+$/.test(value.slice(prefix.length)))
    if (key) callback(node, Number(key.slice(prefix.length)))
  }
}

function other(root, rule, type, theme) {
  const palette = themes[theme]
  const accent = index => seriesColor(theme, index)
  switch (type) {
    case 'packet':
      rule('.packetBlock', paint(...palette.node))
      rule('.packetLabel, .packetByte, .packetTitle', font(palette.node[2]))
      break
    case 'architecture':
      rule('.architecture-groups > rect', paint(...palette.group))
      rule('.architecture-groups text', font(palette.group[2]))
      rule('.architecture-services text', font(palette.node[2]))
      rule('.architecture-edges .edge', { stroke: palette.line })
      break
    case 'venn':
      indexed(root, '.venn-circle', 'venn-set-', (node, index) => {
        const shape = node.querySelector('path')
        if (shape) set(shape, paint(accent(index)))
      })
      rule('.venn-area text, .venn-title', font(palette.node[2]))
      break
    case 'treemap': {
      const colors = new Map()
      for (const [index, section] of [...root.querySelectorAll('rect.treemapSection:not([fill="transparent"])')].entries()) {
        colors.set(section.getAttribute('fill'), accent(index))
        set(section, paint(accent(index), palette.canvas))
        for (const text of section.parentElement.querySelectorAll('text')) {
          set(text, font(readableText(luminance(rgb(accent(index))))))
        }
      }
      for (const leaf of root.querySelectorAll('rect.treemapLeaf')) {
        const fill = colors.get(leaf.getAttribute('fill'))
        if (!fill) continue
        set(leaf, paint(fill, palette.canvas))
        for (const text of leaf.parentElement.querySelectorAll('text')) set(text, font(readableText(luminance(rgb(fill)))))
      }
      rule('.treemapTitle', font(palette.group[2]))
      break
    }
    case 'c4':
      rule('line[marker-end], marker path', { stroke: palette.line })
      rule('marker path:not([fill="none"])', { fill: palette.line })
      rule('text[fill="#444444"]', font(palette.node[2]))
      break
    case 'radar':
      indexed(root, 'path[class^="radarCurve-"]', 'radarCurve-', (node, index) => set(node, paint(accent(index))))
      indexed(root, 'rect[class^="radarLegendBox-"]', 'radarLegendBox-', (node, index) => set(node, paint(accent(index))))
      rule('.radarAxisLine', { stroke: palette.line })
      rule('.radarGraticule', paint(palette.node[0], palette.group[1]))
      rule('.radarTitle, .radarAxisLabel, .radarLegendText', font(palette.node[2]))
      break
    case 'quadrantChart':
      rule('.quadrant rect', { fill: palette.node[0] })
      rule('.border line', { stroke: palette.line })
      rule('text', font(palette.node[2]))
      for (const [index, point] of [...root.querySelectorAll('.data-point circle')].entries()) set(point, paint(accent(index)))
      break
    case 'gitGraph':
      indexed(root, '.commit', 'commit', (node, index) => set(node, paint(accent(index))))
      indexed(root, '.arrow', 'arrow', (node, index) => set(node, { stroke: accent(index) }))
      indexed(root, '.branchLabelBkg', 'label', (node, index) => set(node, { fill: accent(index) }))
      indexed(root, '.branchLabel .label', 'branch-label', (node, index) => {
        for (const text of node.querySelectorAll(labels)) set(text, font(readableText(luminance(rgb(accent(index))))))
      })
      rule('.branch', { stroke: palette.line })
      rule('.commit-label', font(palette.node[2]))
      rule('.commit-label-bkg', paint(...palette.label))
      break
    case 'mindmap':
    case 'timeline':
      for (const node of root.querySelectorAll('.mindmap-node, .timeline-node')) {
        const section = [...node.classList].find(value => /^section--?\d+$/.test(value))
        if (!section) continue
        const index = Number(section.slice('section-'.length))
        const fill = index < 0 ? palette.node[0] : accent(index)
        for (const shape of node.querySelectorAll(':is(.label-container, .node-bkg)')) set(shape, paint(fill, palette.node[1]))
        for (const label of node.querySelectorAll(labels)) set(label, font(readableText(luminance(rgb(fill)))))
      }
      indexed(root, '.edgePaths .edge', 'section-edge-', (node, index) => set(node, { stroke: accent(index) }))
      rule('.lineWrapper line', { stroke: palette.line })
      break
    case 'sankey': {
      const colors = new Map()
      for (const [index, node] of [...root.querySelectorAll('.nodes .node rect')].entries()) {
        const fill = accent(index)
        colors.set(node.getAttribute('fill'), fill)
        set(node, { fill })
      }
      for (const stop of root.querySelectorAll('.links linearGradient stop')) {
        const color = colors.get(stop.getAttribute('stop-color'))
        if (color) set(stop, { 'stop-color': color })
      }
      rule('.links .link', { 'mix-blend-mode': theme === 'dark' ? 'screen' : 'multiply' })
      rule('.node-labels text, .sankey-label-fg', font(palette.node[2]))
      break
    }
  }
}

export function applyMermaidPalette(source, type, theme) {
  try {
    if (/<!DOCTYPE|<\?(?!xml\s)/i.test(source)) return source
    const root = new DOMParser().parseFromString(source, 'image/svg+xml').documentElement
    if (root.localName !== 'svg' || root.namespaceURI !== svgNamespace || root.id !== 'mermaid-diagram') return source
    const palette = themes[theme]
    const dark = theme === 'dark'
    set(root, { 'background-color': palette.canvas, ...font(palette.node[2]) })
    // Appended rules are scoped to the isolated image. Inline declarations take priority.
    const css = []
    const rule = (selector, properties) => css.push(`${selector}{${Object.entries(properties)
      .map(([name, value]) => `${name}:${value}!important`).join(';')}}`)
    rule('.diagramTitleText, .flowchartTitleText, .statediagramTitleText', font(palette.group[2]))
    switch (type) {
      case 'flowchart':
      case 'flowchart-v2':
      case 'classDiagram':
      case 'er':
      case 'stateDiagram':
      case 'block':
      case 'requirement':
      case 'kanban':
        processNodes(root, type, palette, dark)
        relationships(root, rule, palette, type)
        break
      case 'sequence':
        sequence(root, rule, palette, dark)
        break
      case 'pie':
        pie(root, rule, theme)
        break
      case 'xychart':
        rule('.main > .background', { fill: palette.canvas })
        rule('.chart-title text, [class$="-axis"] text, .legend text', font(palette.node[2]))
        rule('.axis-line path, .axisl-line path, .ticks path', { stroke: palette.line })
        rule('.grid path, .grid line', { stroke: palette.group[1] })
        break
      case 'gantt':
        gantt(root, rule, palette)
        break
      default:
        other(root, rule, type, theme)
    }
    const style = root.ownerDocument.createElementNS(svgNamespace, 'style')
    style.textContent = css.join('\n')
    root.append(style)
    return new XMLSerializer().serializeToString(root)
  } catch {
    return source
  }
}
