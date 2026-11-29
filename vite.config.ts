import { defineConfig } from 'vite'
import { codexZstdBinding } from './scripts/zstd-binding.mjs'

export default defineConfig({
  base: './',
  plugins: [codexZstdBinding()],
})
