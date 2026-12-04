import { expect } from '@playwright/test'
import { verifyInChrome } from './browser-relay.mjs'

const [nativeUrl, threadId] = process.argv.slice(2)
const startModes = []
const startRequests = new Set()
const acknowledged = []
await verifyInChrome(nativeUrl, async (page, origin) => {
  await page.goto(`${origin}/#/thread/${threadId}`)
  const planText = 'Plan post held across reload'
  const defaultText = 'Default post after Plan'
  const posts = page.locator('[data-type=userMessage]')
  const planPost = posts.filter({ hasText: planText })
  const defaultPost = posts.filter({ hasText: defaultText })
  const badge = post => post.locator(':scope > .message-footer > .message-time + .message-plan-mode')
  const turnOf = post => page.locator('.turn').filter({ has: post })
  const notice = turn => turn.locator(':scope > .turn-mode-notice')
  const draft = page.getByRole('textbox', { name: 'Message' })
  const send = page.getByRole('button', { name: 'Send', exact: true })
  const tools = page.getByLabel('Attachments', { exact: true })
  const plan = page.getByRole('button', { name: 'Plan mode', exact: true })
  const response = page.getByText('Fixture response', { exact: true })

  await expect(response).toHaveCount(1)
  await tools.click()
  await expect(plan).toBeEnabled()
  await plan.click()
  await draft.fill(planText)
  await send.click()
  await expect(badge(planPost)).toHaveText('Plan', { useInnerText: true })
  await expect(badge(planPost)).toBeVisible()
  await expect(notice(turnOf(planPost))).toBeHidden()
  const originalId = await planPost.evaluate(node => node.closest('.turn').dataset.turnId)
  const originalTime = await planPost.locator('time').getAttribute('datetime')
  await expect(response).toHaveCount(1)
  expect(startModes).toEqual(['plan'])
  expect(acknowledged).toEqual([originalId])

  await page.reload()
  await expect(badge(planPost)).toBeVisible()
  await expect(badge(planPost)).toHaveText('Plan', { useInnerText: true })
  await expect(notice(turnOf(planPost))).toBeHidden()
  expect(await planPost.evaluate(node => node.closest('.turn').dataset.turnId)).toBe(originalId)
  await expect(planPost.locator('time')).toHaveAttribute('datetime', originalTime)
  await expect(page.locator(`[data-turn-id="${originalId}"]`)).toHaveAttribute('data-status', 'inProgress')
  await expect(response).toHaveCount(1)
  console.log('Plan badge restored before response release')
  await expect(response).toHaveCount(2)

  await tools.click()
  await page.getByRole('button', { name: 'Execution settings', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Execution settings' })
  await dialog.getByLabel('Collaboration mode').selectOption('default')
  await dialog.getByRole('button', { name: 'Done' }).click()
  await draft.fill(defaultText)
  await send.click()
  await expect(response).toHaveCount(3)
  expect(startModes).toEqual(['plan', 'default'])
  expect(acknowledged).toHaveLength(2)
  await page.reload()
  await expect(response).toHaveCount(3)
  await expect(badge(planPost)).toBeVisible()
  const defaultTurn = turnOf(defaultPost)
  await expect(defaultTurn.locator('.turn-attribution')).toContainText('gpt-5.5')
  await expect(badge(defaultPost)).toBeHidden()
  await expect(notice(defaultTurn)).toBeHidden()
  await expect(notice(turnOf(planPost))).toBeHidden()
  await expect(page.locator('.message-plan-mode:visible')).toHaveCount(1)
  await expect(page.getByText('Turn details', { exact: true })).toHaveCount(0)
}, {
  onFrame(direction, raw) {
    const { id, method, params, result } = JSON.parse(raw)
    if (direction === 'sent' && method === 'turn/start') {
      startRequests.add(id)
      startModes.push(params.collaborationMode?.mode)
    }
    if (direction === 'received' && startRequests.delete(id) && result?.turn?.id) acknowledged.push(result.turn.id)
  },
})
