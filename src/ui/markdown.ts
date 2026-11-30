import { lexer, type MarkedToken, type Tokens } from 'marked'
import { copyAction, copyableBlock, element, scrollableText, setText } from './text-block.ts'

export function parseMarkdown(source: string) {
  return lexer(source, { gfm: true, breaks: true })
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
    const closingLine = /\n {0,3}(`{3,}|~{3,})$/.exec(token.raw.trimEnd())?.[1]
    if (token.raw.endsWith('\n')
      || closingLine?.startsWith(fence)) {
      text += '\n'
    }
  }
  return { language, text }
}

export function quoteContent(raw: string) {
  return raw.replace(/(^|\n) {0,3}>[ \t]?/g, '$1')
}

function codeBlock(language: string, signal: AbortSignal) {
  const pre = scrollableText(language ? `${language} code` : 'Code')
  const code = element('code')
  pre.append(code)
  let value = ''
  const node = copyableBlock(language || 'Code', pre, () => value, signal,
    language ? `Copy code (${language})` : 'Copy code')
  return {
    node,
    language,
    update(text: string) {
      value = text
      setText(code, text)
    },
  }
}

function appendTokens(parent: ParentNode, tokens: readonly MarkedToken[], signal: AbortSignal, depth: number) {
  for (const token of tokens) {
    const node = renderToken(token, signal, depth)
    if (node) parent.append(node)
  }
}

function renderToken(token: MarkedToken, signal: AbortSignal, depth = 0): Node | null {
  if (depth >= 100) return document.createTextNode(token.raw)
  function container(tag: keyof HTMLElementTagNameMap, children = 'tokens' in token ? token.tokens : undefined) {
    const node = element(tag)
    appendTokens(node, (children ?? []) as MarkedToken[], signal, depth + 1)
    return node
  }

  switch (token.type) {
    case 'space':
    case 'def': return null
    case 'heading': {
      const headings = ['h1', 'h2', 'h3', 'h4', 'h5', 'h6'] as const
      return container(headings[token.depth - 1] ?? 'h6')
    }
    case 'paragraph': return container('p')
    case 'blockquote': {
      const quote = element('div', 'quote-block')
      quote.append(copyAction('Copy quote', () => quoteContent(token.raw), signal), container('blockquote'))
      return quote
    }
    case 'list': {
      const list = token.ordered ? element('ol') : element('ul')
      if (list instanceof HTMLOListElement && typeof token.start === 'number') list.start = token.start
      appendTokens(list, token.items, signal, depth + 1)
      return list
    }
    case 'list_item': return container('li')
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
          const content = container(cell.header ? 'th' : 'td', cell.tokens)
          if (cell.header) content.setAttribute('scope', 'col')
          if (cell.align) content.style.textAlign = cell.align
          row.append(content)
        }
      }
      scroll.append(table)
      return scroll
    }
    case 'link': {
      const href = safeLink(token.autolink ? token.href : decodeReferences(token.href), document.baseURI)
      const label = token.autolink ? document.createTextNode(token.text) : container('span')
      if (!href) return label
      const link = element('a')
      link.href = href
      link.target = '_blank'
      link.rel = 'noopener noreferrer'
      link.append(label)
      return link
    }
    case 'image': return document.createTextNode(token.text ? decodeReferences(token.text) : '[Image]')
    case 'html': return document.createTextNode(token.raw)
    case 'escape': return document.createTextNode(token.text)
    case 'text':
      if (token.tokens) {
        const fragment = document.createDocumentFragment()
        appendTokens(fragment, token.tokens as MarkedToken[], signal, depth + 1)
        return fragment
      }
      return document.createTextNode(token.escaped ? token.text : decodeReferences(token.text))
    default: return document.createTextNode((token as { raw: string }).raw)
  }
}

type Block = { type: MarkedToken['type']; raw: string; node: Node; code?: ReturnType<typeof codeBlock> }

export function markdownRenderer(root: HTMLElement, signal: AbortSignal) {
  let previousSource: string | undefined
  let previousLinks = ''
  let blocks: Block[] = []
  return (source: string) => {
    if (source === previousSource) return
    previousSource = source
    let tokens
    try {
      tokens = parseMarkdown(source)
    } catch {
      // Extremely deep input can exceed the lexer's stack. Keep the message readable.
      root.textContent = source
      blocks = []
      previousLinks = ''
      return
    }
    const links = JSON.stringify(tokens.links)
    const next: Block[] = []
    // A new reference definition can change links in previously settled blocks.
    let prefixUnchanged = links === previousLinks
    for (const token of tokens as MarkedToken[]) {
      if (token.type === 'space' || token.type === 'def') continue
      const old = blocks[next.length]
      if (prefixUnchanged && old?.type === token.type && old.raw === token.raw) {
        next.push(old)
        continue
      }
      prefixUnchanged = false
      if (token.type === 'code') {
        const { language, text } = codeContent(token)
        const code = old?.code?.language === language ? old.code : codeBlock(language, signal)
        code.update(text)
        next.push({ type: token.type, raw: token.raw, node: code.node, code })
      } else {
        const fragment = element('div')
        appendTokens(fragment, [token], signal, 0)
        next.push({ type: token.type, raw: token.raw, node: fragment })
      }
    }
    const retained = new Set(next.map(block => block.node))
    for (const node of Array.from(root.childNodes)) if (!retained.has(node)) root.removeChild(node)
    let cursor = root.firstChild
    for (const { node } of next) {
      if (node === cursor) cursor = cursor.nextSibling
      else root.insertBefore(node, cursor)
    }
    blocks = next
    previousLinks = links
  }
}
