import { expect, test } from '../fixtures/browser.ts'

for (const [colorScheme, color] of [['light', '#0d0d0d'], ['dark', '#ededed']] as const) {
  test(`uses the ${colorScheme} favicon at startup`, async ({ page }) => {
    await page.emulateMedia({ colorScheme })
    await page.goto('/')

    const icon = page.locator('link[rel="icon"]')
    await expect(icon).toHaveCount(1)
    await expect(icon).toHaveAttribute('href', `./favicon-${colorScheme}.svg`)

    const href = await icon.evaluate((link: HTMLLinkElement) => link.href)
    const response = await page.request.get(href)
    expect(response.ok()).toBeTruthy()
    const svg = await response.text()
    expect(svg).toContain(`stroke="${color}"`)
    expect(svg).toContain('stroke-linecap="round"')
    expect(svg).toContain('stroke-width="1.6" d="M9.8 10 L12.5 12.2 L9.8 14.4 M14 14.4 H16.5"')
  })
}

test('updates the favicon as the color scheme changes without reloading', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'light' })
  await page.goto('/')
  const icon = page.locator('link[rel="icon"]')
  const pageTimeOrigin = await page.evaluate(() => performance.timeOrigin)
  await expect(icon).toHaveAttribute('href', './favicon-light.svg')

  for (const colorScheme of ['dark', 'light'] as const) {
    await page.emulateMedia({ colorScheme })
    await expect(icon).toHaveAttribute('href', `./favicon-${colorScheme}.svg`)
    expect(await page.evaluate(() => performance.timeOrigin)).toBe(pageTimeOrigin)
  }
})
