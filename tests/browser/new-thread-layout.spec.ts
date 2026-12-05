import { expect, test } from '../fixtures/browser.ts'

test.describe('', { tag: ['@threads', '@composer'] }, () => {
  test.beforeEach(async ({ page }) => {
    await page.routeWebSocket('**/codex/ws', socket => {
      socket.onMessage(raw => {
        const { id, method } = JSON.parse(String(raw))
        if (id === undefined) return
        const page = { data: [], nextCursor: null }
        if (method === 'initialize') socket.send(JSON.stringify({ id, result: { userAgent: 'codex_cli_rs/0.171.0' } }))
        else if (['thread/list', 'project/list', 'thread/loaded/list'].includes(method)) {
          socket.send(JSON.stringify({ id, result: page }))
        } else socket.send(JSON.stringify({ id, error: { code: -32601, message: 'Unsupported fixture method' } }))
      })
    })
  })

  test('opens New thread without a Back button in the toolbar', async ({ page }) => {
    await page.goto('/#/new')
    await expect(page.getByRole('heading', { name: 'New thread', exact: true })).toBeVisible()
    await expect(page.locator('#back-from-new')).toHaveCount(0)
    await expect(page.locator('main').getByRole('button', { name: 'Back', exact: true, includeHidden: true })).toHaveCount(0)
  })

  for (const width of [1280, 390]) {
    test(`positions the New thread composer at the bottom at ${width}px`, { tag: ['@providers', ...(width < 768 ? ['@mobile'] : [])] }, async ({ page }) => {
      await page.setViewportSize({ width, height: 760 })
      await page.goto('/#/new')
      const composer = page.getByRole('form', { name: 'Composer' })
      await expect(composer).toBeVisible()
      const bottomOffset = () => composer.evaluate(node => {
        const main = node.closest('main')!
        const gap = main.getBoundingClientRect().bottom - node.getBoundingClientRect().bottom
        const baseline = document.createElement('div')
        baseline.style.marginBlockEnd = 'max(.65rem, env(safe-area-inset-bottom))'
        main.append(baseline)
        const margin = parseFloat(getComputedStyle(baseline).marginBlockEnd)
        baseline.remove()
        return Math.abs(gap - margin)
      })
      await expect.poll(bottomOffset).toBeLessThan(1)
      if (width < 768) {
        await page.getByRole('button', { name: 'Thread settings' }).click()
        await expect(page.getByLabel('Working directory on the App Server host')).toBeVisible()
        await expect.poll(bottomOffset).toBeLessThan(1)
      }
    })
  }
})
