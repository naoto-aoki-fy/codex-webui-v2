import { expect, test } from '../fixtures/browser.ts'

const badgePath = 'M3.85 8.62a4 4 0 0 1 4.78-4.77 4 4 0 0 1 6.74 0 4 4 0 0 1 4.78 4.78 4 4 0 0 1 0 6.74 4 4 0 0 1-4.77 4.78 4 4 0 0 1-6.75 0 4 4 0 0 1-4.78-4.77 4 4 0 0 1 0-6.76'

for (const [colorScheme, color, border] of [['light', '#0d0d0d', '#fcfcfc'], ['dark', '#ededed', '#0e0e0e']] as const) {
  test(`uses the ${colorScheme} favicon at startup and serves both variants`, async ({ page }) => {
    await page.emulateMedia({ colorScheme })
    await page.goto('/')

    const icon = page.locator('link[rel="icon"]')
    await expect(icon).toHaveCount(1)
    await expect(icon).toHaveAttribute('href', `./favicon-${colorScheme}.svg`)

    const href = await icon.evaluate((link: HTMLLinkElement) => link.href)
    for (const notification of [false, true]) {
      const file = `favicon-${colorScheme}${notification ? '-notification' : ''}.svg`
      const response = await page.request.get(new URL(file, href).href)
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
  const icon = page.locator('link[rel="icon"]')
  const pageTimeOrigin = await page.evaluate(() => performance.timeOrigin)
  await expect(icon).toHaveAttribute('href', './favicon-light.svg')

  for (const colorScheme of ['dark', 'light'] as const) {
    await page.emulateMedia({ colorScheme })
    await expect(icon).toHaveAttribute('href', `./favicon-${colorScheme}.svg`)
    expect(await page.evaluate(() => performance.timeOrigin)).toBe(pageTimeOrigin)
  }
})
