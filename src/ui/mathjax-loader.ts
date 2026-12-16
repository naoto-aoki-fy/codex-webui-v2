export const mathJaxPath = 'assets/mathjax-4.1.3/'
export const maxTexLength = 5120

const inline = ['\uFDD0', '\uFDD1'] as const
const display = ['\uFDD2', '\uFDD3'] as const

export interface MathJax {
  typesetPromise(elements: HTMLElement[]): Promise<void>
  typesetClear(elements: HTMLElement[]): void
}

type MathJaxGlobal = Partial<MathJax> & { startup?: { promise?: Promise<void> } }
let attempt: Promise<MathJax | undefined> | undefined

export function mathJaxInput(tex: string, block: boolean) {
  // Keep definitions and equation metadata from affecting other messages. The
  // packaged TeX input also provides mmlToken, which can set MathML attributes.
  if (tex.length > maxTexLength || !tex.trim() || /[\uFDD0-\uFDD3]/.test(tex)
    || /\\(?:def|let|newcommand|renewcommand|newenvironment|renewenvironment|DeclareMathOperator|mmlToken|label|tag|ref|eqref)(?![a-zA-Z])/.test(tex)) return
  const [open, close] = block ? display : inline
  return open + tex + '\n' + close
}

export function loadMathJax() {
  attempt ??= new Promise<MathJax | undefined>(resolve => {
    const host = window as Window & { MathJax?: MathJaxGlobal | Record<string, unknown> }
    const root = new URL(`./${mathJaxPath}`, document.baseURI).href
    host.MathJax = {
      loader: {
        load: ['input/tex-base', '[tex]/ams', 'output/chtml', 'ui/safe'],
        paths: { mathjax: root.slice(0, -1), fonts: root.slice(0, -1), 'mathjax-newcm': root + 'mathjax-newcm' },
        failed: () => resolve(undefined),
      },
      startup: { typeset: false },
      tex: {
        packages: ['base', 'ams', 'newcommand'],
        inlineMath: [inline], displayMath: [display],
        processEscapes: false, processEnvironments: false, processRefs: false,
        maxBuffer: maxTexLength, maxMacros: 500,
        // MathJax 4.1.3 spells the array-template option this way.
        maxTemplateSubtitutions: 1000,
      },
      output: { displayOverflow: 'overflow', linebreaks: { inline: false } },
      chtml: { matchFontHeight: false },
      options: { safeOptions: { allow: { URLs: 'none', classes: 'none', cssIDs: 'none', styles: 'none' } } },
    }
    const script = document.createElement('script')
    script.src = root + 'startup.js'
    script.onerror = () => resolve(undefined)
    script.onload = () => {
      const ready = (host.MathJax as MathJaxGlobal).startup?.promise
      if (!ready) return resolve(undefined)
      void ready.then(() => {
        const api = host.MathJax as MathJaxGlobal
        resolve(typeof api.typesetPromise === 'function' && typeof api.typesetClear === 'function' ? api as MathJax : undefined)
      }, () => resolve(undefined))
    }
    document.head.append(script)
  }).catch(() => undefined)
  return attempt
}
