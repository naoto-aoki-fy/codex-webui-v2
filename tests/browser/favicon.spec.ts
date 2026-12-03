import { expect, expectFavicon, test } from '../fixtures/browser.ts'

const badgePath = 'M3.85 8.62a4 4 0 0 1 4.78-4.77 4 4 0 0 1 6.74 0 4 4 0 0 1 4.78 4.78 4 4 0 0 1 0 6.74 4 4 0 0 1-4.77 4.78 4 4 0 0 1-6.75 0 4 4 0 0 1-4.78-4.77 4 4 0 0 1 0-6.76'

for (const [colorScheme, color, border] of [['light', '#0d0d0d', '#fcfcfc'], ['dark', '#ededed', '#0e0e0e']] as const) {
  test(`uses the ${colorScheme} favicons at startup and serves both states`, async ({ page }) => {
    await page.emulateMedia({ colorScheme })
    await page.goto('/')

    const icons = page.locator('link[rel="icon"]')
    await expect(icons).toHaveCount(2)
    await expect(icons.nth(0)).toHaveAttribute('id', 'favicon-png')
    await expect(icons.nth(0)).toHaveAttribute('type', 'image/png')
    await expect(icons.nth(0)).toHaveAttribute('sizes', '192x192')
    await expect(icons.nth(1)).toHaveAttribute('id', 'favicon-svg')
    await expect(icons.nth(1)).toHaveAttribute('type', 'image/svg+xml')
    await expect(icons.nth(1)).toHaveAttribute('sizes', 'any')
    await expectFavicon(page, colorScheme)

    const href = await page.locator('#favicon-svg').evaluate((link: HTMLLinkElement) => link.href)
    for (const notification of [false, true]) {
      const stem = `favicon-${colorScheme}${notification ? '-notification' : ''}`
      const png = await page.request.get(new URL(`${stem}.png`, href).href)
      expect(png.ok()).toBeTruthy()
      expect(png.headers()['content-type']).toContain('image/png')
      const response = await page.request.get(new URL(`${stem}.svg`, href).href)
      expect(response.ok()).toBeTruthy()
      expect(response.headers()['content-type']).toContain('image/svg+xml')
      const svg = await response.text()
      expect(svg).toContain('viewBox="0 0 24 24"')
      expect(svg).toContain(`stroke="${color}"`)
      expect(svg).toContain('stroke-linecap="round"')
      expect(svg).toContain(`<path transform="translate(1.5 1.5) scale(.875)" stroke-width="1.1" d="${badgePath}"`)
      expect(svg).toContain('<g transform="translate(6.6 6.6) scale(.45)" stroke-width="2">')
      expect(svg).toContain('d="M12 19h8"')
      expect(svg).toContain('d="m4 17 6-6-6-6"')
      if (notification) {
        expect(svg).toContain(`<circle cx="21.4" cy="2.6" r="2" fill="#2979f1" stroke="${border}" stroke-width="1" />`)
      } else {
        expect(svg).not.toContain('<circle')
      }
    }
  })
}

test('updates the favicon as the color scheme changes without reloading', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'light' })
  await page.goto('/')
  const pageTimeOrigin = await page.evaluate(() => performance.timeOrigin)
  const touchIcon = page.locator('link[rel="apple-touch-icon"]')
  await expect(touchIcon).toHaveAttribute('sizes', '180x180')
  await expect(touchIcon).toHaveAttribute('href', './apple-touch-icon.png')
  await expectFavicon(page, 'light')

  for (const colorScheme of ['dark', 'light'] as const) {
    await page.emulateMedia({ colorScheme })
    await expectFavicon(page, colorScheme)
    await expect(touchIcon).toHaveAttribute('href', './apple-touch-icon.png')
    expect(await page.evaluate(() => performance.timeOrigin)).toBe(pageTimeOrigin)
  }
})
