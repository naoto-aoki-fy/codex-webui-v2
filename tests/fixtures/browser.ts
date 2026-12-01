import { readFile } from 'node:fs/promises'
import { test as base } from '@playwright/test'

export { expect, type BrowserContext, type Locator, type Page, type WebSocketRoute } from '@playwright/test'

export const markedUrl = 'https://cdn.jsdelivr.net/npm/marked@18.3.0/lib/marked.umd.js'
export const markedHeaders = { 'content-type': 'application/javascript', 'access-control-allow-origin': '*' }

let browserBuild: Promise<Buffer> | undefined
export function markedBrowserBuild() {
  return browserBuild ??= readFile(new URL('./marked.umd.js', import.meta.resolve('marked')))
}

export const test = base.extend<{ mockMarked: void }>({
  mockMarked: [async ({ context }, use) => {
    await context.route(markedUrl, async route => {
      await route.fulfill({ headers: markedHeaders, body: await markedBrowserBuild() })
    })
    await use()
  }, { auto: true }],
})
