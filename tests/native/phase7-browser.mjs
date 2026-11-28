import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { chromium, expect } from '@playwright/test'
import { preview } from 'vite'

const [nativeUrl, threadId, workspace, imagePath] = process.argv.slice(2)
const site = await preview({ configFile: false, preview: { host: '127.0.0.1', port: 0, strictPort: true } })
try {
  const browser = await chromium.launch({ channel: 'chrome' })
  const sockets = new Set()
  try {
    const page = await browser.newPage()
    page.setDefaultTimeout(8_000)
    // Match the deployment proxy's treatment of Origin while forwarding native frames.
    await page.routeWebSocket('**/codex/ws', route => {
      const native = new WebSocket(nativeUrl)
      sockets.add(native)
      const queued = []
      route.onMessage(frame => {
        if (native.readyState === WebSocket.OPEN) native.send(frame)
        else queued.push(frame)
      })
      native.addEventListener('open', () => {
        for (const frame of queued.splice(0)) native.send(frame)
      })
      native.addEventListener('message', event => route.send(event.data))
      native.addEventListener('close', () => {
        if (sockets.delete(native)) route.close()
      })
      route.onClose(() => native.close())
    })

    const { port } = site.httpServer.address()
    const url = `http://127.0.0.1:${port}/#/thread/${threadId}`
    await page.goto(url)
    await page.getByRole('button', { name: 'Workspace files' }).click()
    const dialog = page.getByRole('dialog', { name: 'Workspace files' })
    await expect(dialog.getByLabel('Absolute directory path')).toHaveValue(workspace)
    await dialog.getByRole('button', { name: 'File · space é.txt' }).click()
    await expect(dialog.getByText('Regular file', { exact: false })).toBeVisible()
    await dialog.getByRole('button', { name: 'Close', exact: true }).click()

    const draft = page.getByRole('textbox', { name: 'Message' })
    await draft.fill('Inspect @space')
    await expect(page.getByRole('region', { name: 'Workspace path completion' })
      .getByRole('button', { name: 'space é.txt' })).toBeVisible()
    await draft.press('ArrowDown')
    await draft.press('Enter')
    assert.equal(await draft.inputValue(), `Inspect "${workspace}/space é.txt" `)

    await page.locator('#attachment-input').setInputFiles({
      name: 'pixel.png', mimeType: 'image/png', buffer: await readFile(imagePath),
    })
    const images = page.getByRole('region', { name: 'Draft attachments' })
    await expect(images.getByRole('img')).toBeVisible()
    await page.getByRole('button', { name: 'Send', exact: true }).click()
    await expect(images).toBeHidden()
    await expect(page.getByText('Inspect "', { exact: false })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeVisible()
    await page.reload()
    await expect(page.getByText('Inspect "', { exact: false })).toBeVisible()
    const latest = page.locator('.item[data-type="userMessage"]')
      .filter({ hasText: 'Inspect "' }).getByText('Inline image', { exact: true })
    await latest.click()
    await expect(page.getByRole('img', { name: 'Historical image attachment' })).toBeVisible()
  } finally {
    for (const socket of sockets) {
      sockets.delete(socket)
      socket.close()
    }
    await browser.close()
  }
} finally {
  await site.close()
}
