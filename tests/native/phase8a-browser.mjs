import { expect } from '@playwright/test'
import { verifyInChrome } from './browser-relay.mjs'

const [nativeUrl, threadId] = process.argv.slice(2)
await verifyInChrome(nativeUrl, async (page, origin) => {
  const url = `${origin}/#/thread/${threadId}`
  await page.goto(url)
  const responses = page.locator('.item[data-type="agentMessage"]')
  const draft = page.getByRole('textbox', { name: 'Message' })

  async function verifyHistory() {
    await expect(responses).toHaveCount(2)
    await expect(responses.first()).toContainText('Recorded model: gpt-5.4')
    await expect(responses.first()).toContainText('Effort: low')
    await expect(responses.last()).toContainText('Recorded model: gpt-5.2')
    await expect(responses.last()).toContainText('Effort: medium')
    await expect(responses.getByText('Inherited', { exact: true })).toHaveCount(2)
    await expect(responses.first().locator('time')).toHaveAttribute('datetime', /^\d{4}-\d{2}-\d{2}T/)
  }

  await verifyHistory()
  await draft.fill('Draft while reviewing native history')
  await page.reload()
  await verifyHistory()
  await expect(draft).toHaveValue('Draft while reviewing native history')
})
