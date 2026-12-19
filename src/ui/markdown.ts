import type { MarkedToken, Tokens } from 'marked'
import { loadMarkdown, type MarkdownLexer } from './markdown-loader.ts'
import { copyAction, copyableBlock, element, scrollableText, setText } from './text-block.ts'
import { localFileReference } from '../workspace/file-reference.ts'
import { conversationFile, type ConversationFiles } from './conversation-file.ts'
import { formulaInput, mathExtensions, type MathToken } from './markdown-math.ts'
import { formulaSource, MathFormulas, type Formula } from './math-formulas.ts'
import { ConversationDiagrams, type DiagramBlock } from './conversation-diagrams.ts'
import { MarkdownPreviews } from './markdown-previews.ts'
import { answerExtensions, type AnswerToken } from './answer-notation.ts'
import { answerVisualization } from './answer-visualization.ts'
import { answerCitation } from './answer-citation.ts'
import type { TurnCitations } from '../state/turn-citations.ts'
import type { PreviewOwner } from './preview-controls.ts'

export function parseMarkdown(source: string, lexer: MarkdownLexer, answer = false) {
  return lexer(source, { gfm: true, breaks: true, extensions: answer ? answerExtensions : mathExtensions })
}

export function safeLink(href: string, base: string) {
  try {
    const url = new URL(href, base)
    if (url.protocol === 'http:' || url.protocol === 'https:' || url.protocol === 'mailto:') return url.href
  } catch {
    return undefined
  }
}

function decodeReferences(text: string) {
  // Only a single entity spelling can reach the HTML parser. The result becomes text.
  return text.replace(/&(?:#[0-9]{1,7}|#[xX][0-9a-fA-F]{1,6}|[A-Za-z][A-Za-z0-9]{0,31});/g, reference =>
    new DOMParser().parseFromString(`<body>${reference}</body>`, 'text/html').body.textContent ?? reference)
}

export function codeContent(token: Tokens.Code) {
  const language = token.lang?.split(/\s+/, 1)[0] ?? ''
  let text = token.text
  const fence = /^ {0,3}(`{3,}|~{3,})[^\n]*\n/.exec(token.raw)?.[1]
  if (fence && text && !text.endsWith('\n')) {
    // The lexer excludes the final content newline before a closing fence or EOF.
    if (token.raw.endsWith('\n') || hasClosingFence(token)) {
      text += '\n'
    }
  }
  return { language, text }
}

export function hasClosingFence(token: Tokens.Code) {
  if (token.codeBlockStyle === 'indented') return false
  const opening = /^ {0,3}(`{3,}|~{3,})[^\n]*\n/.exec(token.raw)
  if (!opening) return false
  const closing = /(?:^|\n) {0,3}(`{3,}|~{3,})[ \t]*(?:\n[ \t]*)*$/.exec(token.raw.slice(opening[0].length))?.[1]
  return closing?.startsWith(opening[1]) ?? false
}

export function isMarkdownFence(language: string) {
  return /^(?:markdown|md)$/i.test(language)
}

export function quoteContent(raw: string) {
  return raw.replace(/(^|\n) {0,3}>[ \t]?/g, '$1')
}

function codeBlock(language: string, signal: AbortSignal) {
  const pre = scrollableText(language ? `${language} code` : 'Code')
  const code = element('code')
  pre.append(code)
  let value = ''
  const node = copyableBlock(language || 'Code', pre, () => value, signal, {
    actionLabel: language ? `Copy code (${language})` : 'Copy code',
    copyInHeading: true,
  })
  return {
    node,
    language,
    pre,
    update(text: string) {
      value = text
      setText(code, text)
    },
  }
}

type FileLinks = {
  files: ConversationFiles
  panels: HTMLElement[]
  markdown: MarkdownView
  nextOwner: () => PreviewOwner
  visualizations: ReturnType<typeof answerVisualization>[]
  citations?: { references: TurnCitations; number: (id: string) => number }
}
type MarkdownToken = MarkedToken | MathToken | AnswerToken
type RenderMath = (token: MathToken) => HTMLElement
type RenderCode = (token: Tokens.Code) => HTMLElement

function appendTokens(parent: ParentNode, tokens: readonly MarkdownToken[], signal: AbortSignal, depth: number,
  files?: FileLinks, math?: RenderMath, code?: RenderCode) {
  for (const token of tokens) {
    const node = renderToken(token, signal, depth, files, math, code)
    if (node) parent.append(node)
  }
}

function renderToken(token: MarkdownToken, signal: AbortSignal, depth: number, files?: FileLinks, math?: RenderMath,
  code?: RenderCode): Node | null {
  if (depth >= 100) return document.createTextNode(token.raw)
  function container(tag: keyof HTMLElementTagNameMap, children = 'tokens' in token ? token.tokens : undefined,
    links: FileLinks | null | undefined = files) {
    const node = element(tag)
    appendTokens(node, (children ?? []) as MarkdownToken[], signal, depth + 1, links ?? undefined, math, code)
    return node
  }

  function block(tag: keyof HTMLElementTagNameMap, children?: MarkedToken[], inside = false) {
    if (!files) return container(tag, children)
    const panels: HTMLElement[] = []
    const node = container(tag, children, { ...files, panels })
    if (inside) node.append(...panels)
    else if (panels.length) {
      const fragment = document.createDocumentFragment()
      fragment.append(node, ...panels)
      return fragment
    }
    return node
  }

  switch (token.type) {
    case 'answerNotation': {
      const { citation, file, visualization } = token
      if (visualization && files) {
        const card = answerVisualization(visualization, files.files, signal, files.markdown.updateLayout)
        files.visualizations.push(card)
        files.panels.push(card.node)
        return null
      }
      if (citation && files?.citations) {
        const nodes = document.createDocumentFragment()
        for (const id of citation.ids) {
          const { inline, panel } = answerCitation(citation.kind, id, files.citations.number(id), files.citations.references,
            signal, files.files, files.markdown, files.nextOwner())
          files.panels.push(panel)
          nodes.append(inline)
        }
        return nodes
      }
      if (!file || !files) return document.createTextNode(token.raw)
      const name = file.path.split('/').at(-1) ?? file.path
      const label = file.line === undefined ? (file.purpose === 'output' ? name : file.path)
        : `${file.path} L${file.line}${file.endLine === undefined ? '' : `–L${file.endLine}`}`
      const { trigger, panel, saveFile } = conversationFile(label, () => file, files.files, signal, {
        markdown: files.markdown, owner: files.nextOwner(), notation: true,
      })
      if (file.purpose !== 'output') {
        files.panels.push(panel)
        return trigger
      }
      const card = element('div', 'answer-file-card')
      const kind = element('span')
      const extension = /\.([a-z0-9]+)$/i.exec(name)?.[1]
      kind.textContent = extension ? extension.toUpperCase() + ' file' : 'File'
      card.append(trigger, kind, saveFile, panel)
      files.panels.push(card)
      return null
    }
    case 'math': return math ? math(token) : formulaSource(token)
    case 'space':
    case 'def': return null
    case 'heading': {
      const headings = ['h1', 'h2', 'h3', 'h4', 'h5', 'h6'] as const
      return block(headings[token.depth - 1] ?? 'h6')
    }
    case 'paragraph': return block('p')
    case 'blockquote': {
      const quote = element('div', 'quote-block')
      const heading = element('div', 'text-block-heading')
      const icon = element('span', 'ui-icon icon-quote')
      icon.title = 'Quote'
      icon.setAttribute('aria-hidden', 'true')
      heading.append(icon, copyAction('Copy quote', () => quoteContent(token.raw), signal))
      quote.append(heading, container('blockquote'))
      return quote
    }
    case 'list': {
      const list = token.ordered ? element('ol') : element('ul')
      if (list instanceof HTMLOListElement && typeof token.start === 'number') list.start = token.start
      appendTokens(list, token.items, signal, depth + 1, files, math, code)
      return list
    }
    case 'list_item': return block('li', undefined, true)
    case 'checkbox': return document.createTextNode(token.checked ? '☑ ' : '☐ ')
    case 'strong': return container('strong')
    case 'em': return container('em')
    case 'del': return container('del')
    case 'br':
    case 'hr': return element(token.type)
    case 'codespan': {
      const code = element('code')
      code.textContent = token.text
      return code
    }
    case 'code': {
      if (code) return code(token)
      const { language, text } = codeContent(token)
      const block = codeBlock(language, signal)
      block.update(text)
      return block.node
    }
    case 'table': {
      const scroll = element('div', 'markdown-table')
      scroll.tabIndex = 0
      scroll.setAttribute('role', 'region')
      scroll.setAttribute('aria-label', 'Markdown table')
      const table = element('table')
      const head = table.createTHead()
      const body = table.createTBody()
      for (const cells of [token.header, ...token.rows]) {
        const row = (cells === token.header ? head : body).insertRow()
        for (const cell of cells) {
          const content = block(cell.header ? 'th' : 'td', cell.tokens as MarkedToken[], true) as HTMLElement
          if (cell.header) content.setAttribute('scope', 'col')
          if (cell.align) content.style.textAlign = cell.align
          row.append(content)
        }
      }
      scroll.append(table)
      return scroll
    }
    case 'link':
    case 'image': {
      const autolink = token.type === 'link' && token.autolink
      const destination = autolink ? token.href : decodeReferences(token.href)
      const reference = files && (!autolink || token.raw.startsWith('<')) ? localFileReference(destination) : undefined
      if (reference && files) {
        const label = element('span')
        appendTokens(label, token.tokens as MarkedToken[], signal, depth + 1)
        const { trigger, panel } = conversationFile(label.textContent || reference.path, () => reference, files.files,
          signal, { markdown: files.markdown, owner: files.nextOwner() })
        files.panels.push(panel)
        return trigger
      }
      if (token.type === 'image') return document.createTextNode(token.text ? decodeReferences(token.text) : '[Image]')
      const href = safeLink(destination, document.baseURI)
      const label = token.autolink ? document.createTextNode(token.text) : container('span', token.tokens, null)
      if (!href) return label
      const link = element('a')
      link.href = href
      link.target = '_blank'
      link.rel = 'noopener noreferrer'
      link.append(label)
      return link
    }
    case 'html': return document.createTextNode(token.raw)
    case 'escape': return document.createTextNode(token.text)
    case 'text':
      if (token.tokens) {
        const fragment = document.createDocumentFragment()
        appendTokens(fragment, token.tokens as MarkdownToken[], signal, depth + 1, files, math, code)
        return fragment
      }
      return document.createTextNode(token.escaped ? token.text : decodeReferences(token.text))
    default: return document.createTextNode((token as { raw: string }).raw)
  }
}

type MarkdownPreviewBlock = {
  node: HTMLElement
  language: string
  input: string
  lifetime: AbortController
}

type Block = {
  type: MarkdownToken['type']
  raw: string
  node: Node
  code?: ReturnType<typeof codeBlock>
  files?: AbortController
  citationIds?: string[]
  visualizations?: ReturnType<typeof answerVisualization>[]
  visualizationKey?: string
  formulas?: Formula[]
  diagrams?: DiagramBlock[]
  previews?: MarkdownPreviewBlock[]
}

type EnhancedCode = { owner: PreviewOwner; container?: string; references?: TurnCitations }

export function createMarkdownView(target: HTMLElement, scroll: HTMLElement, upgrade: (render: () => void) => void,
  updateLayout: (render: () => void) => void) {
  let lexer: MarkdownLexer | undefined
  let requested = false
  let active = false
  const pending = new Map<HTMLElement, () => void>()
  const targets = new Set([target])
  const diagrams = new ConversationDiagrams(scroll, updateLayout)
  const previews = new MarkdownPreviews(diagrams, updateLayout)
  const formulas = new MathFormulas(node => previews.contains(node)
    || [...targets].some(root => root.contains(node)), updateLayout)

  function upgradeBodies() {
    if (!active || !lexer || !pending.size) return
    upgrade(() => {
      if (!active) return
      for (const [body, render] of pending) {
        pending.delete(body)
        render()
      }
    })
  }

  function renderBody(root: HTMLElement, signal: AbortSignal, files?: ConversationFiles, owner?: PreviewOwner, references?: TurnCitations): (source: string) => void {
    const render = markdownRenderer(root, signal, view, files, owner === undefined ? undefined : { owner, references })
    signal.addEventListener('abort', () => pending.delete(root), { once: true })
    return (source: string) => {
      if (signal.aborted) return
      pending.delete(root)
      render(source, lexer)
      if (!source || lexer) return
      pending.set(root, () => render(source, lexer))
      if (requested) return
      requested = true
      void loadMarkdown().then(ready => {
        if (!ready) {
          pending.clear()
          return
        }
        lexer = ready
        upgradeBodies()
      })
    }
  }

  function useTarget(root: HTMLElement, area: HTMLElement, signal: AbortSignal) {
    if (signal.aborted) return
    targets.add(root)
    diagrams.useScroll(area, signal)
    signal.addEventListener('abort', () => targets.delete(root), { once: true })
  }

  function setActive(enabled: boolean) {
    active = enabled
    formulas.setActive(enabled)
    diagrams.setActive(enabled)
    if (enabled) upgradeBodies()
    else previews.close()
  }

  const view = { renderBody, updateLayout, lexer: () => lexer, formulas, diagrams, previews, useTarget, setActive }
  return view
}

export type MarkdownView = ReturnType<typeof createMarkdownView>

function markdownRenderer(root: HTMLElement, signal: AbortSignal,
  enhanced: MarkdownView,
  files?: ConversationFiles, options?: EnhancedCode) {
  const { diagrams, formulas, previews } = enhanced
  let previousSource: string | undefined
  let previousLinks = ''
  let blocks: Block[] = []
  let previousLexer: MarkdownLexer | undefined
  function retire(block: Block, retained?: ReadonlySet<Formula>, retainedDiagrams?: ReadonlySet<DiagramBlock>,
    retainedPreviews?: ReadonlySet<MarkdownPreviewBlock>,
  ) {
    block.files?.abort()
    for (const entry of block.formulas ?? []) if (!retained?.has(entry)) formulas.dispose(entry)
    for (const entry of block.diagrams ?? []) if (!retainedDiagrams?.has(entry)) diagrams.dispose(entry)
    for (const entry of block.previews ?? []) if (!retainedPreviews?.has(entry)) entry.lifetime.abort()
  }
  signal.addEventListener('abort', () => {
    for (const block of blocks) retire(block)
    blocks = []
  }, { once: true })

  function showPlain(source: string) {
    for (const block of blocks) retire(block)
    root.classList.toggle('markdown-plain', !!source)
    root.textContent = source
    blocks = []
    previousLinks = ''
  }

  return (source: string, lexer: MarkdownLexer | undefined) => {
    if (signal.aborted || (source === previousSource && lexer === previousLexer)) return
    if (previousSource !== undefined && !source.startsWith(previousSource)) {
      for (const block of blocks) for (const visualization of block.visualizations ?? []) visualization.reset()
    }
    previousSource = source
    previousLexer = lexer
    if (!lexer) {
      showPlain(source)
      return false
    }
    let tokens
    try {
      tokens = parseMarkdown(source, lexer, !!options?.references)
    } catch {
      // Extremely deep input can exceed the lexer's stack. Keep the message readable.
      showPlain(source)
      return false
    }
    root.classList.remove('markdown-plain')
    const focused = document.activeElement
    const links = JSON.stringify(tokens.links)
    const next: Block[] = []
    const numbered = new Map<string, number>()
    function citationNumber(id: string) {
      if (!numbered.has(id)) numbered.set(id, numbered.size + 1)
      return numbered.get(id)!
    }
    // A new reference definition can change links in previously settled blocks.
    let prefixUnchanged = links === previousLinks
    for (const token of tokens as MarkdownToken[]) {
      if (token.type === 'space' || token.type === 'def') continue
      const old = blocks[next.length]
      const visualizationKey = token.type === 'answerNotation' && token.visualization
        ? JSON.stringify(token.visualization) : undefined
      if ((prefixUnchanged && old?.type === token.type && old.raw === token.raw)
        || (visualizationKey !== undefined && old?.visualizationKey === visualizationKey)) {
        next.push(old)
        for (const id of old.citationIds ?? []) citationNumber(id)
        continue
      }
      prefixUnchanged = false
      const renderedDiagrams: DiagramBlock[] = []
      const renderedPreviews: MarkdownPreviewBlock[] = []
      let code: Block['code']
      let diagramIndex = 0
      function renderCode(token: Tokens.Code) {
        const { language, text } = codeContent(token)
        const kind = language.toLowerCase()
        const sourceBlock = () => {
          const block = token === topLevel && old?.code?.language === language ? old.code : codeBlock(language, signal)
          block.update(text)
          return block
        }
        if (options && options.container === undefined && isMarkdownFence(language) && hasClosingFence(token)) {
          const index = renderedPreviews.length
          let entry = old?.previews?.[index]
          if (!entry || entry.language !== language || entry.input !== text) {
            const block = sourceBlock()
            const body = element('div', 'markdown')
            const lifetime = new AbortController()
            const previewSignal = AbortSignal.any([signal, lifetime.signal])
            const position = `${next.length}:${index}`
            const render = markdownRenderer(body, previewSignal, enhanced, files, {
              owner: options.owner, container: position,
            })
            if (render(text, lexer)) {
              previews.create(block.node, block.pre, body, language, text, options.owner, position, previewSignal)
            }
            entry = { node: block.node, language, input: text, lifetime }
          }
          renderedPreviews.push(entry)
          return entry.node
        }
        if (options && (kind === 'mermaid' || kind === 'svg') && hasClosingFence(token)) {
          const index = diagramIndex++
          let entry = old?.diagrams?.[index]
          if (!entry || entry.language !== kind || entry.input !== text) {
            const block = sourceBlock()
            const prefix = options.container === undefined ? '' : options.container + ':'
            entry = diagrams.create(block.node, block.pre, kind, text, options.owner, `${prefix}${next.length}:${index}`)
          }
          renderedDiagrams.push(entry)
          return entry.node
        }
        const block = sourceBlock()
        if (token === topLevel) code = block
        return block.node
      }
      const topLevel = token
      if (token.type === 'code') {
        const node = renderCode(token)
        next.push({ type: token.type, raw: token.raw, node, code, diagrams: renderedDiagrams, previews: renderedPreviews })
      } else {
        const fragment = element('div')
        const controller = files ? new AbortController() : undefined
        const panels: HTMLElement[] = []
        // The streaming tail can change a paragraph while leaving its math intact.
        const reuse = new Map<string, Formula[]>()
        for (const entry of old?.formulas?.slice().reverse() ?? []) {
          const key = entry.input[0] + entry.source.textContent
          let matches = reuse.get(key)
          if (!matches) reuse.set(key, matches = [])
          matches.push(entry)
        }
        const rendered: Formula[] = []
        let referenceIndex = 0
        const citationIds: string[] = []
        const visualizations: ReturnType<typeof answerVisualization>[] = []
        const blockPosition = next.length
        appendTokens(fragment, [token], controller ? AbortSignal.any([signal, controller.signal]) : signal, 0,
          files && { files, panels, markdown: enhanced, visualizations,
            citations: options?.references && { references: options.references, number: id => {
              citationIds.push(id)
              return citationNumber(id)
            } },
            nextOwner: () => [...(options?.owner ?? []), options?.container, blockPosition, referenceIndex++] }, token => {
            const input = formulaInput(token)
            if (!input) return formulaSource(token)
            const entry = reuse.get(input[0] + token.source)?.pop() ?? formulas.create(token, input)
            rendered.push(entry)
            return entry.node
          }, renderCode)
        fragment.append(...panels)
        next.push({ type: token.type, raw: token.raw, node: fragment, files: controller, citationIds, visualizations, visualizationKey, formulas: rendered,
          diagrams: renderedDiagrams, previews: renderedPreviews })
      }
    }
    const retained = new Set(next.map(block => block.node))
    const retainedMath = new Set(next.flatMap(block => block.formulas ?? []))
    const retainedDiagrams = new Set(next.flatMap(block => block.diagrams ?? []))
    const retainedPreviews = new Set(next.flatMap(block => block.previews ?? []))
    for (const block of blocks) if (!retained.has(block.node)) retire(block, retainedMath, retainedDiagrams, retainedPreviews)
    for (const node of Array.from(root.childNodes)) if (!retained.has(node)) root.removeChild(node)
    let cursor = root.firstChild
    for (const { node } of next) {
      if (node === cursor) cursor = cursor.nextSibling
      else root.insertBefore(node, cursor)
    }
    if (focused instanceof HTMLElement && focused !== document.activeElement
      && focused.closest('.diagram-block, .markdown-preview-block') && root.contains(focused)) focused.focus({ preventScroll: true })
    blocks = next
    previousLinks = links
    return true
  }
}
