import { readFile } from 'node:fs/promises'
import { expect, test as base, type Locator, type Page } from '@playwright/test'

export { expect, type BrowserContext, type Locator, type Page, type WebSocketRoute } from '@playwright/test'

// Vite serves source names in dev and adds a content hash in production.
export function iconPath(name: string, format = 'svg') {
  return new RegExp(`/icons/${name}(?:-[\\w-]{8})?\\.${format}(?=$|["?#])`)
}

export function maskIconUrl(icon: Locator) {
  return icon.evaluate(node => {
    const match = /^url\("(.*)"\)$/.exec(getComputedStyle(node).maskImage)
    if (!match) throw new Error('Expected an external mask image URL.')
    return match[1]
  })
}

export async function expectFavicon(page: Page, variant: string) {
  for (const format of ['png', 'svg']) {
    await expect(page.locator(`#favicon-${format}`)).toHaveAttribute('href', iconPath(`favicon-${variant}`, format))
  }
}

export const markedUrl = 'https://cdn.jsdelivr.net/npm/marked@18.3.0/lib/marked.umd.js'
export const markedHeaders = { 'content-type': 'application/javascript', 'access-control-allow-origin': '*' }

let browserBuild: Promise<Buffer> | undefined
export function markedBrowserBuild() {
  return browserBuild ??= readFile(new URL('./marked.umd.js', import.meta.resolve('marked')))
}

export const test = base.extend<{ mockMarked: void; sharedWorker: boolean; configureConnection: void }>({
  sharedWorker: [false, { option: true }],
  configureConnection: [async ({ context, sharedWorker }, use) => {
    // Playwright page WebSocket routes cover the direct connection. Shared
    // connection tests opt in and serve a real loopback WebSocket instead.
    if (!sharedWorker) await context.addInitScript(() => {
      Object.defineProperty(window, 'SharedWorker', { configurable: true, value: undefined })
    })
    await use()
  }, { auto: true }],
  mockMarked: [async ({ context }, use) => {
    await context.route(markedUrl, async route => {
      await route.fulfill({ headers: markedHeaders, body: await markedBrowserBuild() })
    })
    await use()
  }, { auto: true }],
})

export async function openRelatedThreads(page: Page) {
  const menu = page.locator('#thread-menu')
  if (await menu.isVisible()) await page.keyboard.press('Escape')
  await page.getByRole('button', { name: 'Conversation actions', exact: true }).click()
  await menu.getByRole('menuitem', { name: 'Related threads', exact: true }).click()
  return menu.getByRole('menu', { name: 'Related threads', exact: true })
}

export async function relatedThreadLink(page: Page, name: string) {
  const menu = await openRelatedThreads(page)
  return menu.getByRole('menuitem', { name, exact: true })
}

export async function openSidebarOptions(page: Page) {
  const drawer = page.locator('#show-threads[aria-expanded="false"]')
  if (await drawer.isVisible()) await drawer.click()
  const toggle = page.getByRole('button', { name: 'Sidebar options', exact: true })
  if (await toggle.getAttribute('aria-expanded') === 'false') await toggle.click()
  return page.locator('#sidebar-options')
}

export async function openListOptions(page: Page) {
  const options = page.locator('#history-options')
  if (await options.getAttribute('open') === null) await options.locator('summary').click()
  return options
}
