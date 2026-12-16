import { mermaidMaxResult } from './mermaid-config.ts'

export const svgMaxSource = 131_072
const maxElements = 3_000
const maxDimension = 8_192
const maxArea = 16_777_216
const svgNamespace = 'http://www.w3.org/2000/svg'
const xlinkNamespace = 'http://www.w3.org/1999/xlink'
const allowedElements = new Set(('svg g defs symbol path rect circle ellipse line polyline polygon text tspan textPath title desc '
  + 'linearGradient radialGradient stop pattern marker clipPath mask use style animate animateTransform animateMotion set mpath '
  + 'filter feDropShadow').split(' '))
const attributes = new Set(('id class style role viewBox preserveAspectRatio version width height x y x1 y1 x2 y2 dx dy rotate '
  + 'cx cy r rx ry d points pathLength transform opacity display visibility color fill fill-opacity fill-rule stroke '
  + 'stroke-width stroke-opacity stroke-dasharray stroke-dashoffset stroke-linecap stroke-linejoin stroke-miterlimit '
  + 'vector-effect paint-order clip-path clip-rule mask marker-start marker-mid marker-end shape-rendering text-rendering '
  + 'font-family font-size font-weight font-style letter-spacing word-spacing text-anchor dominant-baseline alignment-baseline '
  + 'baseline-shift textLength lengthAdjust writing-mode direction unicode-bidi startOffset method spacing '
  + 'gradientUnits gradientTransform spreadMethod fx fy fr offset stop-color stop-opacity patternUnits patternContentUnits '
  + 'patternTransform markerWidth markerHeight markerUnits refX refY orient clipPathUnits maskUnits maskContentUnits '
  + 'filter stdDeviation flood-opacity flood-color name').split(' '))
const animationElements = new Set(['animate', 'animateTransform', 'animateMotion', 'set'])
const animationAttributes = new Set(('attributeName attributeType begin end dur min max restart repeatCount repeatDur '
  + 'fill calcMode keyTimes keySplines keyPoints from to by values additive accumulate path rotate type').split(' '))
const animatedProperties = new Set(('x y x1 y1 x2 y2 cx cy r rx ry width height opacity fill-opacity stroke-opacity '
  + 'stroke-width stroke-dashoffset font-size offset stop-opacity fill stroke color stop-color transform').split(' '))
const linkElements = new Set(['use', 'linearGradient', 'radialGradient', 'pattern', 'textPath', 'mpath', ...animationElements])
const cssFunctions = new Set(('url rgb rgba hsl hsla hwb lab lch oklab oklch color color-mix light-dark '
  + 'calc min max clamp var matrix matrix3d translate translatex translatey translate3d rotate scale scalex scaley '
  + 'skew skewx skewy cubic-bezier steps not is where nth-child nth-of-type drop-shadow').split(' '))
const fragment = /^#[\p{L}\p{N}_.:-]+$/u
const presentationLinks = new Set(['fill', 'stroke', 'clip-path', 'mask', 'filter', 'marker-start', 'marker-mid', 'marker-end'])

export type DiagramSvg = {
  svg: string
  still?: string
  width: number
  height: number
  label?: string
}

function safeCss(value: string, stylesheet = false) {
  const css = value.replace(/\/\*[\s\S]*?\*\//g, '')
  if (/[\\\x00-\x08\x0b\x0c\x0e-\x1f]/.test(css) || css.includes('/*')) return false
  if (css.includes('@') && (!stylesheet || /@(?!keyframes\s)/i.test(css))) return false
  for (const match of css.matchAll(/([\w-]+)\s*\(/g)) {
    const name = match[1].toLowerCase()
    if (!cssFunctions.has(name)) return false
    if (name === 'url') {
      const target = /^\s*(['"]?)(#[^\s'")]+)\1\s*\)/.exec(css.slice(match.index + match[0].length))?.[2]
      if (!target || !fragment.test(target)) return false
    }
  }
  return true
}

function safeAnimation(node: Element) {
  const target = node.getAttribute('attributeName')
  if (node.localName === 'animateMotion') {
    if (target !== null) return false
  } else {
    if (!target || !animatedProperties.has(target)) return false
    if ((target === 'transform') !== (node.localName === 'animateTransform')) return false
  }
  for (const name of ['from', 'to', 'by', 'values']) {
    const value = node.getAttribute(name)
    // An animation can only introduce numbers, paint values or transform parameters.
    if (value !== null && (!safeCss(value) || /url\s*\(|var\s*\(/i.test(value))) return false
    if (target && /^(width|height|r|rx|ry|stroke-width|font-size)$/.test(target)
      && value?.split(';').some(part => !/^(?:\d+(?:\.\d*)?|\.\d+)(?:px|%)?$/.test(part.trim())
        || parseFloat(part) > maxDimension)) return false
  }
  return true
}

function styleRules(css: string) {
  const sheet = new CSSStyleSheet()
  sheet.replaceSync(css)
  return Array.from(sheet.cssRules)
}

function usesCssAnimation(root: Element, css: string) {
  return styleRules(css).some(rule => {
    if (!(rule instanceof CSSStyleRule)) return false
    // Conservatively retain still-image support for nested animation rules.
    if (rule.cssRules?.length && /\banimation\b/i.test(rule.cssText)) return true
    if ((!rule.style.animationName || rule.style.animationName === 'none') && !rule.style.animation) return false
    return root.matches(rule.selectorText) || !!root.querySelector(rule.selectorText)
  })
}

function imageSize(root: Element) {
  const box = root.getAttribute('viewBox')?.trim().split(/[\s,]+/).map(Number)
  if (box && (box.length !== 4 || box.some(v => !Number.isFinite(v))
    || box[2] <= 0 || box[3] <= 0 || box[2] > maxDimension || box[3] > maxDimension)) return
  function dimension(name: 'width' | 'height') {
    const value = root.getAttribute(name)?.trim()
    if (value === undefined || /^(?:\d+(?:\.\d*)?|\.\d+)%$/.test(value)) return
    return /^(?:\d+(?:\.\d*)?|\.\d+)(?:px)?$/.test(value) ? parseFloat(value) : NaN
  }
  const w = dimension('width')
  const h = dimension('height')
  const ratio = box && box[2] / box[3]
  const width = w ?? (h !== undefined && ratio ? h * ratio : box?.[2] ?? 300)
  const height = h ?? (w !== undefined && ratio ? w / ratio : box?.[3] ?? 150)
  if (!(width > 0 && height > 0 && width <= maxDimension && height <= maxDimension && width * height <= maxArea)) return
  return { width, height }
}

export function validateDiagramSvg(source: string, generated = false): DiagramSvg | undefined {
  if (!source || source.length > (generated ? mermaidMaxResult : svgMaxSource)
    || /<!DOCTYPE|<\?(?!xml\s)/i.test(source)) return
  const parser = new DOMParser()
  let root = parser.parseFromString(source, 'image/svg+xml').documentElement
  if (root.localName !== 'svg') return
  if (root.namespaceURI === null) {
    // Accept the common fenced shorthand without an explicit SVG namespace.
    root = parser.parseFromString(source.replace(/<svg(?=[\s/>])/, `<svg xmlns="${svgNamespace}"`), 'image/svg+xml').documentElement
  }
  const size = imageSize(root)
  if (!size || root.localName !== 'svg' || root.namespaceURI !== svgNamespace) return

  const nodes = [root, ...root.querySelectorAll('*')]
  if (nodes.length > maxElements) return
  const ids = new Map<string, Element>()
  const uses = new Map<Element, string>()
  const animations: Element[] = []
  let hasCssAnimation = false
  for (const node of nodes) {
    const type = node.localName
    if (node.namespaceURI !== svgNamespace || !allowedElements.has(type)) return
    const animation = animationElements.has(type)
    if (animation) {
      if (!safeAnimation(node)) return
      animations.push(node)
    }
    if (type === 'style') {
      const css = node.textContent ?? ''
      if (node.children.length || !safeCss(css, true)) return
      if (/@keyframes\s/i.test(css) && (!generated || usesCssAnimation(root, css))) hasCssAnimation = true
    }
    for (const { name, value, namespaceURI, localName } of node.attributes) {
      if (name === 'xmlns' && value === svgNamespace || name === 'xmlns:xlink' && value === xlinkNamespace
        || name === 'xml:space' || name === 'xml:lang') continue
      if (localName === 'href' && (namespaceURI === null || namespaceURI === xlinkNamespace)
        && linkElements.has(type) && fragment.test(value)) {
        if (type === 'use' && (namespaceURI === null || !uses.has(node))) uses.set(node, value.slice(1))
        continue
      }
      if (namespaceURI !== null) return
      if (name === 'id') {
        if (!fragment.test('#' + value) || ids.has(value)) return
        ids.set(value, node)
      } else if (name === 'stdDeviation' && !/^\d{1,2}(?:\.\d+)?(?:[ ,]+\d{1,2}(?:\.\d+)?)?$/.test(value)) {
        return
      } else if (name === 'style' || presentationLinks.has(name)) {
        if (!safeCss(value)) return
        if (name === 'style' && /\banimation\s*:|\banimation-/i.test(value)) hasCssAnimation = true
      } else if (!attributes.has(name) && !/^aria-[a-z-]+$/.test(name)
        && !(animation && animationAttributes.has(name)) && !(generated && /^data-[a-z0-9-]+$/.test(name))) return
    }
  }
  // Count referenced copies as well as XML nodes. Cycles exhaust this bounded traversal.
  const pending: Element[] = [root]
  let expanded = 0
  while (pending.length) {
    if (++expanded > maxElements * 4) return
    const node = pending.pop()!
    for (const child of node.children) pending.push(child)
    const reference = uses.get(node)
    const target = reference && ids.get(reference)
    if (target) pending.push(target)
  }
  root.setAttribute('width', String(size.width))
  root.setAttribute('height', String(size.height))
  const label = root.getAttribute('aria-label')?.trim() || root.querySelector(':scope > title')?.textContent?.trim()
  const serializer = new XMLSerializer()
  const svg = serializer.serializeToString(root)
  let still
  if (animations.length || hasCssAnimation) {
    for (const node of animations) node.remove()
    if (hasCssAnimation) {
      for (const node of nodes) {
        const style = (node as SVGElement).style
        style.setProperty('animation', 'none', 'important')
        style.setProperty('transition', 'none', 'important')
        if (node.localName === 'style') {
          node.textContent = styleRules(node.textContent ?? '').filter(rule => !(rule instanceof CSSKeyframesRule))
            .map(rule => rule.cssText).join('\n')
        }
      }
    }
    still = serializer.serializeToString(root)
  }
  return { svg, still, ...size, label: label || undefined }
}
