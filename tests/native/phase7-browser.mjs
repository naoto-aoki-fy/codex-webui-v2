import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { expect } from '@playwright/test'
import { verifyInChrome } from './browser-relay.mjs'

const [nativeUrl, threadId, workspace, imagePath, attachmentDirectory] = process.argv.slice(2)
await verifyInChrome(nativeUrl, async (page, origin) => {
  const url = `${origin}/#/thread/${threadId}`
  if (attachmentDirectory) await verifyTransfers(page, url)
  else await verifyInlineImages(page, url)
})

async function verifyInlineImages(page, url) {
  await page.goto(url)
  const draft = page.getByRole('textbox', { name: 'Message' })
  await draft.fill('Inspect ')
  await page.getByLabel('Attachments', { exact: true }).click()
  await page.getByRole('button', { name: 'Workspace files' }).click()
  const dialog = page.getByRole('dialog', { name: 'Workspace files' })
  await expect(dialog.getByLabel('Absolute directory path')).toHaveValue(workspace)
  await dialog.getByLabel('Search files in the conversation workspace').fill('space')
  await dialog.getByLabel('File search results').getByRole('button', { name: 'space é.txt', exact: true }).click()
  await expect(dialog.getByText('Regular file', { exact: false })).toBeVisible()
  await dialog.getByRole('button', { name: 'Insert path reference' }).click()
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
}


async function verifyTransfers(page, url) {
  await page.goto(url)
  await page.getByRole('button', { name: 'Workspace files' }).click()
  const dialog = page.getByRole('dialog', { name: 'Workspace files' })
  await expect(dialog.getByText(/Python .* on linux/)).toBeVisible()
  await dialog.getByRole('button', { name: 'File · space é.txt' }).click()
  await dialog.getByRole('button', { name: 'Preview text' }).click()
  await expect(dialog.getByLabel('File contents', { exact: true })).toHaveText('hello from app server\n')
  const downloading = page.waitForEvent('download')
  await dialog.getByRole('button', { name: 'Download file' }).click()
  const downloaded = await downloading
  assert.equal(await readFile(await downloaded.path(), 'utf8'), 'hello from app server\n')
  await dialog.getByRole('button', { name: 'Close', exact: true }).click()

  await page.getByRole('button', { name: 'Sidebar options', exact: true }).click()
  await page.getByRole('button', { name: 'Connection Settings', exact: true }).click()
  await page.getByLabel('Attachment directory on App Server').fill(attachmentDirectory)
  await page.getByRole('button', { name: 'Save and Connect' }).click()
  await expect(page.getByRole('button', { name: 'Attach files' })).toBeEnabled()
  await page.locator('#general-attachment-input').setInputFiles({
    name: 'browser-fixture.zip', mimeType: 'application/zip', buffer: Buffer.from([255, 0, 128, 123]),
  })
  const attachments = page.getByRole('region', { name: 'Draft attachments' })
  await attachments.getByRole('button', { name: 'Upload browser-fixture.zip' }).click()
  await expect(attachments).toContainText('Server path ready')
  await page.reload()
  await attachments.getByRole('button', { name: 'Verify file browser-fixture.zip' }).click()
  await expect(attachments).toContainText('Server path ready')
}
