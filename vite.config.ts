import { readFileSync, readdirSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { posix } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build, defineConfig, normalizePath, type Plugin, type UserConfig } from 'vite'

const assetsDir = 'assets'
const iconsDir = 'icons'
const iconsRoot = normalizePath(fileURLToPath(new URL('./icons', import.meta.url)))
const websocket = normalizePath(fileURLToPath(new URL('./src/transport/websocket.ts', import.meta.url)))
const codec = fileURLToPath(new URL('./src/transport/zstd.ts', import.meta.url))
const sourceRoot = normalizePath(fileURLToPath(new URL('./src/', import.meta.url)))

function startupGroup(name: string, modules: RegExp, extra?: (id: string) => boolean) {
  return {
    name,
    tags: ['$initial' as const],
    test(id: string) {
      const path = normalizePath(id)
      return path.startsWith(sourceRoot) ? modules.test(path.slice(sourceRoot.length)) : extra?.(path) ?? false
    },
  }
}

function libraryAssets(name: string, root: URL, files: Map<string, Buffer>) {
  const { version } = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'))
  const hash = createHash('sha256')
  for (const path of [...files.keys()].sort()) {
    const body = files.get(path)!
    // Frame each entry so a path or file boundary cannot be mistaken for content.
    hash.update(`${path}\0${body.length}\0`).update(body)
  }
  const path = `${assetsDir}/${name}-${version}-${hash.digest('hex').slice(0, 16)}/`
  const assets = new Map([...files].map(([relative, body]) => [path + relative, body]))
  const mime: Record<string, string> = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript',
    '.woff2': 'font/woff2',
  }
  const plugin: Plugin = {
    name: `local-${name}-assets`,
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const fileName = request.url?.split('?', 1)[0].slice(1) ?? ''
        const body = assets.get(fileName)
        if (!body) return next()
        response.setHeader('Content-Type', mime[posix.extname(fileName)] ?? 'text/plain; charset=utf-8')
        response.end(body)
      })
    },
    generateBundle() {
      for (const [fileName, source] of assets) this.emitFile({ type: 'asset', fileName, source })
    },
  }
  return { path, plugin }
}

async function mermaidAssets(mode: string) {
  const root = new URL('./node_modules/mermaid/', import.meta.url)
  const script = readFileSync(new URL('dist/mermaid.min.js', root), 'utf8').replace(/\r\n?/g, '\n')
  const result = await build({
    configFile: false,
    mode,
    publicDir: false,
    logLevel: 'warn',
    build: {
      write: false,
      rolldownOptions: {
        input: fileURLToPath(new URL('./src/ui/mermaid-frame.mjs', import.meta.url)),
        output: { format: 'iife', codeSplitting: false },
      },
    },
  })
  if (!('output' in result) || result.output.length !== 1 || result.output[0].type !== 'chunk'
    || result.output[0].imports.length || result.output[0].dynamicImports.length) {
    throw new Error('Expected one self-contained Mermaid bootstrap.')
  }
  const bootstrap = result.output[0].code.replace(/\r\n?/g, '\n')
  if ([script, bootstrap].some(source => /<\/?script/i.test(source))) {
    throw new Error('The Mermaid renderer scripts must be safe to embed in HTML.')
  }
  const hashes = [script, bootstrap].map(source => `'sha256-${createHash('sha256').update(source).digest('base64')}'`)
  const csp = `default-src 'none'; script-src ${hashes.join(' ')}; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'`
  const renderer = Buffer.from('<!doctype html><html lang="en"><head><meta charset="utf-8">'
    + `<meta http-equiv="Content-Security-Policy" content="${csp}"><title>Mermaid renderer</title>`
    + `</head><body><script>${script}</script><script>${bootstrap}</script></body></html>`)
  return libraryAssets('mermaid', root, new Map([
    ['renderer.html', renderer],
    ['LICENSE', readFileSync(new URL('LICENSE', root))],
  ]))
}

function mathJaxAssets() {
  const packageRoot = new URL('./node_modules/mathjax/', import.meta.url)
  const fontRoot = new URL('./node_modules/@mathjax/mathjax-newcm-font/', import.meta.url)
  const assets = new Map<string, URL>()
  for (const name of ['startup.js', 'core.js', 'input/tex-base.js', 'input/tex/extensions/ams.js',
    'input/tex/extensions/boldsymbol.js', 'input/tex/extensions/newcommand.js', 'output/chtml.js', 'ui/safe.js', 'LICENSE']) {
    assets.set(name, new URL(name, packageRoot))
  }
  assets.set('mathjax-newcm/chtml.js', new URL('chtml.js', fontRoot))
  for (const [directory, extension] of [['chtml/dynamic/', '.js'], ['chtml/woff2/', '.woff2']]) {
    for (const name of readdirSync(new URL(directory, fontRoot))) {
      if (name.endsWith(extension)) assets.set(`mathjax-newcm/${directory}${name}`, new URL(directory + name, fontRoot))
    }
  }
  return libraryAssets('mathjax', packageRoot, new Map([...assets].map(([name, url]) => [name, readFileSync(url)])))
}

export default defineConfig(async ({ command, mode }) => {
  const mathJax = mathJaxAssets()
  const mermaid = await mermaidAssets(mode)
  const config = {
    base: './',
    define: {
      __MATHJAX_ASSET_PATH__: JSON.stringify(mathJax.path),
      __MERMAID_ASSET_PATH__: JSON.stringify(mermaid.path),
    },
    plugins: [mathJax.plugin, mermaid.plugin],
    build: {
      assetsDir,
      reportCompressedSize: false,
      assetsInlineLimit: file => posix.dirname(normalizePath(file)) === iconsRoot ? false : undefined,
      rolldownOptions: {
        output: {
          // Keep the entry and page orchestration in index. Match startup modules only so
          // the demo, MathJax loader and external zstd import retain their lazy boundaries.
          // The first matching group owns each module. Explicit ownership keeps feature
          // imports from pulling lower layers into their chunks.
          codeSplitting: {
            includeDependenciesRecursively: false,
            groups: [
              startupGroup('api', /^(?:codex\/client|state\/thread-catalogs)\.ts$/),
              startupGroup('files', /^(?:(?:history|workspace|goals)\/|(?:codex\/sqlite-thread-list|state\/(?:attachments|message-drafts))\.ts$)/),
              startupGroup('state', /^state\/app\.ts$/),
              // DOM, text and preview helpers are used by both UI features.
              startupGroup('shared', /^ui\/(?:elements|file-text|markdown-file|preview-controls|standby|text-block)\.ts$/),
              // Citation indexing belongs to rendering. Navigation, fork feedback and
              // automatic dialog orchestration stay with the entry's screen controller.
              startupGroup('timeline', /^(?:state\/turn-citations|ui\/(?:answer-[\w-]+|conversation-[\w-]+|diagram-svg|diff|items?|item-timestamp|markdown(?:-[\w-]+)?|math-formulas|mermaid-[\w-]+|timeline|visualization-document))\.ts$/),
              startupGroup('controls', /^ui\/(?!(?:app|favicon|fork-toast|request-auto-display|thread-navigation)\.ts$).+\.ts$/,
                id => posix.dirname(id) === iconsRoot && !/^(?:favicon-|apple-touch-icon)/.test(posix.basename(id))),
              // The preload helper is also used below the entry. Keeping it here avoids
              // a static import back into index and keeps the foundation's hash independent.
              startupGroup('base', /^(?:codex|diagnostics|rpc|state|storage|transport)\//,
                id => id === '\0vite/preload-helper.js'),
            ],
          },
          assetFileNames: ({ originalFileNames }) => {
            const directory = originalFileNames.some(file => posix.dirname(file) === iconsDir) ? iconsDir : assetsDir
            return `${directory}/[name]-[hash].[ext]`
          },
        },
      },
    },
    worker: { format: 'es' },
  } satisfies UserConfig
  if (command !== 'build') return config

  const result = await build({
    configFile: false,
    mode,
    publicDir: false,
    logLevel: 'warn',
    build: {
      write: false,
      rolldownOptions: {
        input: codec,
        preserveEntrySignatures: 'strict',
        output: { entryFileNames: `${assetsDir}/zstd-[hash].js`, codeSplitting: false },
      },
    },
  })
  if (!('output' in result) || result.output.length !== 1 || result.output[0].type !== 'chunk') {
    throw new Error('Expected one self-contained zstd module.')
  }
  const { fileName, code } = result.output[0]

  function externalCodec(): Plugin {
    return {
      name: 'shared-zstd-import',
      enforce: 'pre',
      resolveId(source, importer) {
        if (source === './zstd.ts' && importer === websocket) {
          // Vite places the page and worker JavaScript in the shared assets directory.
          return { id: `./${posix.basename(fileName)}`, external: true }
        }
      },
    }
  }

  return {
    ...config,
    plugins: [...config.plugins, externalCodec(), {
      name: 'emit-shared-zstd',
      generateBundle() {
        this.emitFile({ type: 'asset', fileName, source: code })
      },
    }],
    worker: { ...config.worker, plugins: () => [externalCodec()] },
  }
})
