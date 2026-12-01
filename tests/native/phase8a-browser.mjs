import { expect } from '@playwright/test'
import { verifyInChrome } from './browser-relay.mjs'

const [nativeUrl, threadId, planThread, planTurn, planCompleted] = process.argv.slice(2)
await verifyInChrome(nativeUrl, async (page, origin) => {
  const url = `${origin}/#/thread/${threadId}`
  await page.goto(url)
  const responses = page.locator('.item[data-type="agentMessage"]')
  const draft = page.getByRole('textbox', { name: 'Message' })

  async function verifyHistory() {
    await expect(responses).toHaveCount(2)
    const footers = page.locator('.turn-footer')
    await expect(footers.first()).toContainText('Turn model: gpt-5.4')
    await expect(footers.first()).toContainText('Effort: low')
    await expect(footers.last()).toContainText('Turn model: gpt-5.2')
    await expect(footers.last()).toContainText('Effort: medium')
    await expect(footers.getByText('Inherited', { exact: true })).toHaveCount(2)
    await expect(responses.first().locator('time')).toHaveAttribute('datetime', /^\d{4}-\d{2}-\d{2}T/)
  }

  await verifyHistory()
  await draft.fill('Draft while reviewing native history')
  await page.reload()
  await verifyHistory()
  await expect(draft).toHaveValue('Draft while reviewing native history')

  if (planThread) {
    await page.goto(`${origin}/#/thread/${planThread}`)
    const turn = page.locator(`[data-turn-id="${planTurn}"]`)
    const verifyPlan = async () => {
      await expect(turn.locator('[data-type=plan] time')).toHaveAttribute('datetime', new Date(Number(planCompleted)).toISOString())
      await expect(turn.locator('.turn-attribution')).toContainText('Turn model: gpt-5.4')
      await expect(turn.locator('.turn-attribution')).toContainText('Effort: low')
    }
    await verifyPlan()
    await page.reload()
    await verifyPlan()
  }
})
