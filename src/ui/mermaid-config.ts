export const mermaidPath = 'mermaid-12.4.1/'
export const mermaidMaxSource = 32_768
export const mermaidMaxEdges = 300
export const mermaidMaxResult = 524_288

export function mermaidInput(source: string) {
  // Frontmatter and directives can override site settings before rendering.
  return source.length <= mermaidMaxSource && !/^\s*---(?:[ \t]*\r?\n|$)/.test(source)
    && !/%%\s*\{/.test(source)
}
