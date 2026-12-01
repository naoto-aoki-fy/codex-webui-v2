import { expect } from '@playwright/test'
import { verifyInChrome } from './browser-relay.mjs'

const [nativeUrl, workspace, alphaPort, betaPort] = process.argv.slice(2)
const mutations = []
await verifyInChrome(nativeUrl, async (page, origin) => {
  await page.goto(origin)
  await page.getByRole('button', { name: 'Connection Settings' }).first().click()
  const settings = page.getByRole('dialog', { name: 'Connection Settings' })
  const preview = page.getByRole('dialog', { name: 'Change App Server default provider' })
  for (const [provider, port] of [['alpha', alphaPort], ['beta', betaPort]]) {
    const row = settings.locator('#server-provider-list li').filter({ hasText: `Fixture gateway (${provider})` })
    await expect(row).toContainText(`http://127.0.0.1:${port}`)
    await expect(row).not.toContainText('/v1')
    await expect(row).toContainText('Externally configured authentication · Status unknown')
  }
  for (const [current, next] of [['beta', 'alpha'], ['alpha', 'beta']]) {
    await settings.getByLabel('New server default').selectOption(next)
    await settings.getByRole('button', { name: 'Review default change' }).click()
    await expect(preview.locator('dd')).toHaveText([`Fixture gateway (${current})`, `Fixture gateway (${next})`])
    await preview.getByRole('button', { name: 'Change server default' }).click()
    await expect(settings.locator('#server-provider-status')).toContainText(`Effective default · Fixture gateway (${next})`)
  }
  await settings.getByRole('button', { name: 'Cancel' }).click()
  const creation = page.getByRole('form', { name: 'Composer' })
  const newThread = page.getByRole('link', { name: 'New thread', exact: true }).first()
  for (const [provider, effort] of [['alpha', 'low'], ['beta', 'high']]) {
    await newThread.click()
    await creation.getByLabel('Working directory on the App Server host').fill(workspace)
    await creation.getByLabel('Model provider').selectOption(provider)
    await creation.locator('#pick-model').click()
    await creation.getByRole('button', { name: `Shared on ${provider} (catalog default)`, exact: true }).click()
    await creation.locator('#pick-effort').click()
    await creation.getByRole('group', { name: 'Reasoning effort choices' })
      .getByRole('button', { name: `${effort} (default)`, exact: true }).click()
    const draft = page.getByRole('textbox', { name: 'Message' })
    await draft.fill(`Chrome ${provider}`)
    const start = mutations.length
    if (provider === 'beta') {
      await creation.getByRole('button', { name: 'Create', exact: true }).click()
      await expect(page.locator('#conversation-provider')).toHaveText('Fixture gateway (beta)')
      await expect(draft).toHaveValue('Chrome beta')
      expect(mutations.slice(start)).toEqual(['thread/start'])
    }
    await page.getByRole('button', { name: 'Send', exact: true }).click()
    await expect(page.getByText('Fixture response', { exact: true })).toBeVisible()
    await expect(page.locator('#conversation-provider')).toHaveText(`Fixture gateway (${provider})`)
    expect(mutations.slice(start)).toEqual(['thread/start', 'turn/start'])
  }
  const storage = await page.evaluate(() => JSON.stringify(localStorage))
  expect(storage).not.toMatch(/test-alpha|test-beta/)
}, {
  onFrame(direction, frame) {
    expect(String(frame)).not.toMatch(/test-alpha|test-beta/)
    const { method } = JSON.parse(String(frame))
    if (direction === 'sent' && (method === 'thread/start' || method === 'turn/start')) mutations.push(method)
  },
})
