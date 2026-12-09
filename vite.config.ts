import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { posix } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build, defineConfig, normalizePath, type Plugin, type UserConfig } from 'vite'

const assetsDir = 'assets'
const iconsDir = 'icons'
const iconsRoot = normalizePath(fileURLToPath(new URL('./icons', import.meta.url)))
const websocket = normalizePath(fileURLToPath(new URL('./src/transport/websocket.ts', import.meta.url)))
const codec = fileURLToPath(new URL('./src/transport/zstd.ts', import.meta.url))

export default defineConfig(async ({ command, mode }) => {
  const scripts = await Promise.all(([
    ['marked', new URL('./marked.umd.js', import.meta.resolve('marked'))],
    ['zstd-binding', new URL('./lib/zstd-codec-binding-wasm.js', import.meta.resolve('zstd-codec'))],
  ] as const).map(async ([name, file]) => {
    const source = await readFile(file)
    const hash = createHash('sha256').update(source).digest('base64url').slice(0, 8)
    return { id: `\0vendor-script:${name}`, fileName: `${assetsDir}/${name}-${hash}.js`, source }
  }))

  // Treat these JavaScript files as opaque assets so SRI sees the npm bytes.
  function scriptUrls(): Plugin {
    let base: string
    return {
      name: 'vendor-script-urls',
      configResolved(config) { base = config.base },
      resolveId(source) {
        return scripts.find(script => script.id === `\0${source}`)?.id
      },
      load(id) {
        const script = scripts.find(script => script.id === id)
        if (!script) return
        if (command === 'serve') return `export default ${JSON.stringify(base + script.fileName)}`
        // The main bundle and shared codec module both live in assets/.
        // Keep the path in a variable so Vite does not treat it as a source import.
        return `const path = ${JSON.stringify('./' + posix.basename(script.fileName))}; export default new URL(path, import.meta.url).href`
      },
      configureServer(server) {
        server.middlewares.use((request, response, next) => {
          const script = scripts.find(script => request.url === base + script.fileName)
          if (!script || (request.method !== 'GET' && request.method !== 'HEAD')) return next()
          response.setHeader('Content-Type', 'text/javascript; charset=utf-8')
          response.end(request.method === 'HEAD' ? undefined : script.source)
        })
      },
    }
  }

  const config = {
    base: './',
    plugins: [scriptUrls()],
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
  if (command !== 'build') return config

  const result = await build({
    configFile: false,
    mode,
    publicDir: false,
    logLevel: 'warn',
    plugins: [scriptUrls()],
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
      name: 'emit-shared-zstd-and-vendor-scripts',
      generateBundle() {
        this.emitFile({ type: 'asset', fileName, source: code })
        for (const script of scripts) {
          this.emitFile({ type: 'asset', fileName: script.fileName, source: script.source })
        }
      },
    }],
    worker: { ...config.worker, plugins: () => [externalCodec()] },
  }
})
