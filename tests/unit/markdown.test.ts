import { lexer, type Tokens } from 'marked'
import { expect, test } from 'vitest'
import { codeContent, hasClosingFence, isMarkdownFence, parseMarkdown as lexMarkdown, quoteContent, safeLink } from '../../src/ui/markdown.ts'

const parseMarkdown = (source: string) => lexMarkdown(source, lexer)

test('lexes headings, nested formatting, GFM tables and lists', () => {
  const tokens = parseMarkdown('# Heading\n\n2. **bold and *italic***\n   - nested\n\n| A | B |\n| - | - |\n| ~~strike~~ | value |')
  expect(tokens.filter(token => token.type !== 'space').map(token => token.type)).toEqual(['heading', 'list', 'table'])
  expect(tokens.find(token => token.type === 'list')).toMatchObject({
    ordered: true, start: 2, items: [{ tokens: [{ tokens: [{ type: 'strong' }] }, { type: 'list' }] }],
  })
})

test('allows ordinary links and rejects executable and local-file schemes', () => {
  const base = 'https://webui.example/app/'
  expect(safeLink('../help#more', base)).toBe('https://webui.example/help#more')
  expect(safeLink('mailto:help@example.org', base)).toBe('mailto:help@example.org')
  for (const href of ['javascript:alert(1)', 'JaVa\tscript:alert(1)', 'data:text/html,example',
    'vbscript:example', 'file:///secret', 'blob:https://webui.example/example', 'https://[bad']) {
    expect(safeLink(href, base)).toBeUndefined()
  }
})

test('preserves code indentation, whitespace and final line boundaries', () => {
  const read = (source: string) => codeContent(parseMarkdown(source)[0] as Tokens.Code)
  expect(read('```ts example\n\tconst a = "<b>";  \n```')).toEqual({
    language: 'ts', text: '\tconst a = "<b>";  \n',
  })
  expect(read('~~~\n    indented\n\n~~~').text).toBe('    indented\n\n')
  expect(read('```\n```').text).toBe('')
  expect(read('```js\n  partial').text).toBe('  partial')
  expect(read('```js\n  partial\n').text).toBe('  partial\n')
  expect(read('```js\n  partial\n```').text).toBe('  partial\n')
  expect(read('```js\n     ```').text).toBe('     ```')
})

test('detects complete Markdown fences with matching characters and length', () => {
  const closed = (source: string) => hasClosingFence(parseMarkdown(source)[0] as Tokens.Code)
  for (const source of ['```svg\n<svg/>\n```', '~~~mermaid\n~~~\t  ', '````svg\n  <svg/>\n `````\n\n']) {
    expect(closed(source), source).toBe(true)
  }
  for (const source of ['```svg', '```svg\n', '```svg\n<svg/>\n``', '````svg\n<svg/>\n```',
    '~~~svg\n<svg/>\n```', '```svg\n<svg/>\n``` extra', '```svg\n<svg/>\n    ```', '    ```svg\n    ```']) {
    expect(closed(source), source).toBe(false)
  }
  const quote = parseMarkdown('> ```svg\n> <svg/>\n> ```')[0] as Tokens.Blockquote
  const list = parseMarkdown('- ```mermaid\n  graph TD\n  ```')[0] as Tokens.List
  expect(hasClosingFence(quote.tokens[0] as Tokens.Code)).toBe(true)
  expect(hasClosingFence(list.items[0].tokens[0] as Tokens.Code)).toBe(true)
})

test('accepts incomplete links, emphasis and tables as readable tokens', () => {
  for (const source of ['[partial](https://', '**bold *nested', '| A | B |\n| --', '```ts\nconst result']) {
    expect(parseMarkdown(source).some(token => token.raw.includes(source))).toBe(true)
  }
})

test.each(['markdown', 'Md', 'MARKDOWN', 'md'])('recognizes %s in backtick and tilde fences', language => {
  for (const fence of ['```', '~~~~']) {
    const contents = '# Heading\n\n  **text**  \n'
    const open = `${fence}${language} example\n${contents}`
    const code = parseMarkdown(open + fence)[0] as Tokens.Code
    expect(codeContent(code)).toEqual({ language, text: contents })
    expect(isMarkdownFence(codeContent(code).language)).toBe(true)
    expect(hasClosingFence(code)).toBe(true)
    expect(hasClosingFence(parseMarkdown(open + fence.slice(1))[0] as Tokens.Code)).toBe(false)
  }
  for (const other of ['', 'mdx', 'mermaid', 'svg']) expect(isMarkdownFence(other)).toBe(false)
})

test('parses a Markdown fence with its own reference definitions', () => {
  const outer = parseMarkdown('~~~md\n[Inner][shared]\n\n[shared]: https://example.org/inner\n~~~\n\n'
    + '[Outer][shared]\n\n[shared]: https://example.org/outer')
  const inner = parseMarkdown(codeContent(outer[0] as Tokens.Code).text)
  expect(inner.links.shared.href).toBe('https://example.org/inner')
  expect(outer.links.shared.href).toBe('https://example.org/outer')
})

test('strips a single quote marker and preserves nested Markdown and lazy continuation lines', () => {
  expect(quoteContent('  > **bold**\r\n  >> [nested](https://example.org)\r\n>\r\n  lazy\r\n>     code  '))
    .toBe('**bold**\r\n> [nested](https://example.org)\r\n\r\n  lazy\r\n    code  ')
})

test('parses answer file notation with literal paths and line ranges', () => {
  const source = String.raw`filepurpose = 'output'
path="out/a_%[b].pdf" extra=ok \uE200file\uE202path="./a.md" purpose=source\uE201 〖F:src/main.py†L10-L25〗`
  const tokens = lexMarkdown(source, lexer, true)[0] as Tokens.Paragraph
  expect(tokens.tokens.filter(token => token.type === 'answerNotation')).toMatchObject([
    { file: { path: 'out/a_%[b].pdf', purpose: 'output' } },
    { file: { path: './a.md', purpose: 'source' } },
    { file: { path: 'src/main.py', line: 10, endLine: 25, repositoryRelative: true } },
  ])
})

test('keeps answer notation literal inside code, links, math and incomplete or invalid syntax', () => {
  const notation = 'filepath="hi.md"'
  expect((parseMarkdown(notation)[0] as Tokens.Paragraph).tokens[0].type).toBe('text')
  const source = '`' + notation + '` [' + notation + '](https://example.org) $x+' + notation + '$'
  const tokens = (lexMarkdown(source, lexer, true)[0] as Tokens.Paragraph).tokens
  expect(tokens.map(token => token.type)).toEqual(['codespan', 'text', 'link', 'text', 'math'])
  expect((tokens[2] as Tokens.Link).tokens[0]).toMatchObject({ type: 'text', raw: notation })
  const fences = lexMarkdown('~~~md\n' + notation + '\n~~~', lexer, true)
  expect(fences[0]).toMatchObject({ type: 'code', text: notation })
  for (const raw of [notation.slice(0, -1), 'unknown*text*', '〖F:test†L5-L2〗', 'filepath=x path=y']) {
    expect((lexMarkdown(raw, lexer, true)[0] as Tokens.Paragraph).tokens[0])
      .toMatchObject({ type: 'answerNotation', raw })
  }
})

test('parses multi-ID web and file citations only after receiving their closing delimiter', () => {
  const raw = String.raw`\uE200cite\uE202turn0search3turn0search8\uE201`
  const token = (source: string) => (lexMarkdown(source, lexer, true)[0] as Tokens.Paragraph).tokens[0]
  for (let index = 1; index < raw.length; index++) {
    expect(token(raw.slice(0, index))).not.toHaveProperty('citation')
  }
  expect(token(raw)).toMatchObject({ citation: { kind: 'cite', ids: ['turn0search3', 'turn0search8'] } })
  expect(token('fileciteturn1file5')).toMatchObject({ citation: { kind: 'filecite', ids: ['turn1file5'] } })
})

test('parses answer visualization JSON and preserves invalid or incomplete source', () => {
  const source = 'Before\nvisualize{"title":"Plot","mode":"wide","path":"/elsewhere/plot.html"}\nAfter'
  expect(lexMarkdown(source, lexer, true).filter(token => token.type !== 'space').map(token => token.type))
    .toEqual(['paragraph', 'answerNotation', 'paragraph'])
  expect(lexMarkdown(source, lexer, true)[1]).toMatchObject({
    visualization: { title: 'Plot', mode: 'wide', path: '/elsewhere/plot.html' },
  })
  const token = (raw: string) => (lexMarkdown(raw, lexer, true)[0] as Tokens.Paragraph).tokens[0]
  for (const raw of ['visualize{"path":', 'visualize{"path":"plot.html","mode":"extra"}',
    'visualize{"path":"plot.html"}', 'visualize{"path":"https://example.org/plot.html"}']) {
    expect(token(raw)).toMatchObject({ type: 'answerNotation', raw })
    expect((token(raw) as { visualization?: unknown }).visualization).toBeUndefined()
  }
  const escaped = String.raw`\uE200visualize\uE202{
  "path":"charts/plot.html"
}\uE201`
  expect(lexMarkdown(escaped, lexer, true)[0]).toMatchObject({
    visualization: { title: 'plot.html', mode: 'normal', path: 'charts/plot.html' },
  })
})
