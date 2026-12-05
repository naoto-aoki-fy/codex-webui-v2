import assert from 'node:assert/strict'
import { expect } from '@playwright/test'
import { verifyInChrome } from './browser-relay.mjs'

const [nativeUrl, workspace, first, second] = process.argv.slice(2)
const writes = []
const starts = []

await verifyInChrome(nativeUrl, async (page, origin) => {
  await page.goto(`${origin}/#/new?cwd=${encodeURIComponent(workspace)}`)
  await page.getByRole('button', { name: 'Sidebar options', exact: true }).click()
  await page.getByRole('button', { name: 'Connection Settings', exact: true }).click()
  const settings = page.locator('#settings-skills')
  await settings.getByText('Skills', { exact: true }).click()
  await expect(settings).toContainText(`Working directory · ${workspace}`)
  for (const path of [first, second]) {
    await settings.locator('details[data-skill]').filter({ hasText: path }).locator('summary').click()
  }
  await settings.getByRole('button', { name: `Disable shared at ${first}` }).dblclick({ delay: 180 })
  await expect(settings.getByRole('button', { name: `Enable shared at ${first}` })).toBeEnabled()
  await expect(settings.getByRole('button', { name: `Disable shared at ${second}` })).toBeEnabled()
  await settings.getByRole('button', { name: `Enable shared at ${first}` }).click()
  await expect(settings.getByRole('button', { name: `Disable shared at ${first}` })).toBeEnabled()
  await page.getByRole('button', { name: 'Close settings' }).click()

  await page.getByRole('button', { name: 'Create new thread', exact: true }).click()
  await expect(page).toHaveURL(/#\/thread\//)
  await page.getByLabel('Attachments', { exact: true }).click()
  await page.getByRole('button', { name: 'Add skills' }).click()
  const picker = page.getByRole('dialog', { name: 'Add skills' })
  await picker.getByRole('checkbox', { name: `shared at ${second}` }).check()
  await picker.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(page.getByRole('region', { name: 'Draft skills' })).toContainText(second)
  await page.getByRole('button', { name: 'Send', exact: true }).click()
  await expect(page.getByText('Fixture response', { exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeVisible()

  await page.getByLabel('Attachments', { exact: true }).click()
  await page.getByRole('button', { name: 'Add skills' }).click()
  await picker.getByRole('checkbox', { name: `shared at ${second}` }).check()
  await picker.getByRole('button', { name: 'Close', exact: true }).click()
  await page.reload()
  await expect(page.getByRole('region', { name: 'Draft skills' })).toContainText(second)
  await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeEnabled()
}, { onFrame(direction, frame) {
  if (direction !== 'sent') return
  const { method, params } = JSON.parse(String(frame))
  if (method === 'skills/config/write') writes.push(params)
  if (method === 'turn/start') starts.push(params.input)
} })

assert.deepEqual(writes, [{ path: first, enabled: false }, { path: first, enabled: true }])
assert.deepEqual(starts, [[{ type: 'skill', name: 'shared', path: second }]])
console.log('Production Chrome verified path-specific skill settings and a skill-only Send.')
