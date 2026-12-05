import type { lexer } from 'marked'

export type MarkdownLexer = typeof lexer

const src = 'https://cdn.jsdelivr.net/npm/marked@18.3.0/lib/marked.umd.js'
// SHA-384 of lib/marked.umd.js in the pinned npm distribution.
const integrity = 'sha384-hH4NOxDIQY57RnVrD2fqqLH/RL4DK2iPPnw/nHh2KuepyxA6z62hUUPNnuXf6AMX'
let attempt: Promise<MarkdownLexer | undefined> | undefined

export function useLocalMarkdown(lexer: MarkdownLexer) {
  attempt = Promise.resolve(lexer)
}

export function loadMarkdown() {
  attempt ??= new Promise(resolve => {
    const script = document.createElement('script')
    script.integrity = integrity
    script.crossOrigin = 'anonymous'
    script.referrerPolicy = 'no-referrer'
    script.src = src
    script.onload = () => {
      const api = (window as Window & { marked?: { lexer?: MarkdownLexer } }).marked
      resolve(typeof api?.lexer === 'function' ? api.lexer : undefined)
    }
    script.onerror = () => resolve(undefined)
    document.head.append(script)
  })
  return attempt
}
