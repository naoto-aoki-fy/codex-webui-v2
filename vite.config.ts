import { posix } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build, defineConfig, normalizePath, type Plugin, type UserConfig } from 'vite'

const assetsDir = 'assets'
const iconsDir = 'icons'
const iconsRoot = normalizePath(fileURLToPath(new URL('./icons', import.meta.url)))
const websocket = normalizePath(fileURLToPath(new URL('./src/transport/websocket.ts', import.meta.url)))
const codec = fileURLToPath(new URL('./src/transport/zstd.ts', import.meta.url))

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
    plugins: [externalCodec(), {
      name: 'emit-shared-zstd',
      generateBundle() {
        this.emitFile({ type: 'asset', fileName, source: code })
      },
    }],
    worker: { ...config.worker, plugins: () => [externalCodec()] },
  }
})
