import { expect } from '@playwright/test'
import { verifyInChrome } from './browser-relay.mjs'

const [nativeUrl, workspace] = process.argv.slice(2)
await verifyInChrome(nativeUrl, async (page, origin) => {
  await page.goto(origin)
  const creation = page.getByRole('dialog', { name: 'New thread' })
  const newThread = page.getByRole('button', { name: 'New thread', exact: true }).first()
  for (const [provider, effort] of [['alpha', 'low'], ['beta', 'high']]) {
    await newThread.click()
    await creation.getByLabel('Working directory on the App Server host').fill(workspace)
    await creation.getByLabel('Model provider').selectOption(provider)
    await creation.getByLabel('Model', { exact: true }).selectOption({ label: `Shared on ${provider}` })
    await creation.getByLabel('Reasoning effort').selectOption(effort)
    await creation.getByRole('button', { name: 'Create thread', exact: true }).click()
    await expect(page.locator('#conversation-provider')).toHaveText(`Fixture gateway (${provider})`)
    await page.getByRole('textbox', { name: 'Message' }).fill(`Chrome ${provider}`)
    await page.getByRole('button', { name: 'Send', exact: true }).click()
    await expect(page.getByText('Fixture response', { exact: true })).toBeVisible()
  }
  const storage = await page.evaluate(() => JSON.stringify(localStorage))
  expect(storage).not.toMatch(/test-alpha|test-beta/)
}, {
  onFrame(_direction, frame) {
    expect(String(frame)).not.toMatch(/test-alpha|test-beta/)
  },
})
