import { readFileSync, readdirSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { posix } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build, defineConfig, normalizePath, type Plugin, type UserConfig } from 'vite'
import { mathJaxPath } from './src/ui/mathjax-loader.ts'
import { mermaidPath } from './src/ui/mermaid-config.ts'

const assetsDir = 'assets'
const iconsDir = 'icons'
const iconsRoot = normalizePath(fileURLToPath(new URL('./icons', import.meta.url)))
const websocket = normalizePath(fileURLToPath(new URL('./src/transport/websocket.ts', import.meta.url)))
const codec = fileURLToPath(new URL('./src/transport/zstd.ts', import.meta.url))

async function mermaidAssets(mode: string): Promise<Plugin> {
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
  const assets = new Map([
    [mermaidPath + 'renderer.html', { body: renderer, type: 'text/html; charset=utf-8' }],
    [mermaidPath + 'LICENSE', { body: readFileSync(new URL('LICENSE', root)), type: 'text/plain; charset=utf-8' }],
  ])

  return {
    name: 'local-mermaid-assets',
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const asset = assets.get(request.url?.split('?', 1)[0].slice(1) ?? '')
        if (!asset) return next()
        response.setHeader('Content-Type', asset.type)
        response.end(asset.body)
      })
    },
    generateBundle() {
      for (const [fileName, asset] of assets) this.emitFile({ type: 'asset', fileName, source: asset.body })
    },
  }
}

function mathJaxAssets(): Plugin {
  const packageRoot = new URL('./node_modules/mathjax/', import.meta.url)
  const fontRoot = new URL('./node_modules/@mathjax/mathjax-newcm-font/', import.meta.url)
  const assets = new Map<string, URL>()
  for (const name of ['startup.js', 'core.js', 'input/tex-base.js', 'input/tex/extensions/ams.js',
    'input/tex/extensions/newcommand.js', 'output/chtml.js', 'ui/safe.js', 'LICENSE']) {
    assets.set(mathJaxPath + name, new URL(name, packageRoot))
  }
  assets.set(mathJaxPath + 'mathjax-newcm/chtml.js', new URL('chtml.js', fontRoot))
  for (const [directory, extension] of [['chtml/dynamic/', '.js'], ['chtml/woff2/', '.woff2']]) {
    for (const name of readdirSync(new URL(directory, fontRoot))) {
      if (name.endsWith(extension)) assets.set(`${mathJaxPath}mathjax-newcm/${directory}${name}`, new URL(directory + name, fontRoot))
    }
  }
  return {
    name: 'local-mathjax-assets',
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const path = request.url?.split('?', 1)[0].slice(1)
        const asset = path && assets.get(path)
        if (!asset) return next()
        const type = path.endsWith('.js') ? 'text/javascript' : path.endsWith('.woff2') ? 'font/woff2' : 'text/plain'
        response.setHeader('Content-Type', type)
        response.end(readFileSync(asset))
      })
    },
    generateBundle() {
      for (const [fileName, location] of assets) {
        this.emitFile({ type: 'asset', fileName, source: readFileSync(location) })
      }
    },
  }
}

export default defineConfig(async ({ command, mode }) => {
  const config = {
    base: './',
    build: {
      assetsDir,
      reportCompressedSize: false,
      assetsInlineLimit: file => posix.dirname(normalizePath(file)) === iconsRoot ? false : undefined,
      rolldownOptions: {
        output: {
          assetFileNames: ({ originalFileNames }) => {
            const directory = originalFileNames.some(file => posix.dirname(file) === iconsDir) ? iconsDir : assetsDir
            return `${directory}/[name]-[hash].[ext]`
          },
        },
      },
    },
    worker: { format: 'es' },
  } satisfies UserConfig
  const mermaid = await mermaidAssets(mode)
  if (command !== 'build') return { ...config, plugins: [mathJaxAssets(), mermaid] }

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
    plugins: [mathJaxAssets(), mermaid, externalCodec(), {
      name: 'emit-shared-zstd',
      generateBundle() {
        this.emitFile({ type: 'asset', fileName, source: code })
      },
    }],
    worker: { ...config.worker, plugins: () => [externalCodec()] },
  }
})
