import { expect, expectFavicon, test } from '../fixtures/browser.ts'

const badgePath = 'M3.85 8.62a4 4 0 0 1 4.78-4.77 4 4 0 0 1 6.74 0 4 4 0 0 1 4.78 4.78 4 4 0 0 1 0 6.74 4 4 0 0 1-4.77 4.78 4 4 0 0 1-6.75 0 4 4 0 0 1-4.78-4.77 4 4 0 0 1 0-6.76'

for (const [colorScheme, color, circleStroke] of [
  ['light', '#0d0d0d', 'stroke="none"'],
  ['dark', '#ededed', 'stroke="#0e0e0e" stroke-width="4"'],
] as const) {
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
      expect(svg).toContain('width="24" height="24" viewBox="0 0 24 24"')
      expect(svg).toContain(`stroke="${color}"`)
      expect(svg).toContain('stroke-linecap="round"')
      expect(svg).toContain(`<path transform="translate(1.5 1.5) scale(.875)" stroke-width="1.1" d="${badgePath}"`)
      expect(svg).toContain('<g transform="translate(6.6 6.6) scale(.45)" stroke-width="2">')
      expect(svg).toContain('d="M12 19h8"')
      expect(svg).toContain('d="m4 17 6-6-6-6"')
      if (notification) {
        expect(svg).toContain(`</g>\n  <circle cx="13.9" cy="10.1" r="8" fill="#2979f1" ${circleStroke} />`)
      } else {
        expect(svg).not.toContain('<circle')
      }
    }
  })

  test(`renders the ${colorScheme} notification SVG and PNG at 16, 32, and 192 px`, async ({ page }) => {
    await page.route('**/favicon-preview', route => route.fulfill({
      contentType: 'text/html', body: '<!doctype html><title>Favicon preview</title>',
    }))
    await page.goto('/favicon-preview')
    for (const [format, intrinsicSize] of [['svg', 24], ['png', 192]] as const) {
      const rendered = await page.evaluate(async ({ format, colorScheme }) => {
        const results = []
        for (const size of [16, 32, 192]) {
          const image = new Image(size, size)
          image.src = `/favicon-${colorScheme}-notification.${format}`
          await image.decode()
          document.body.append(image)
          const { width, height } = image.getBoundingClientRect()
          const canvas = document.createElement('canvas')
          canvas.width = canvas.height = size
          const context = canvas.getContext('2d')!
          context.drawImage(image, 0, 0, size, size)
          const pixel = (x: number, y: number) => Array.from(context.getImageData(
            Math.floor(x * size / 24), Math.floor(y * size / 24), 1, 1,
          ).data)
          results.push({
            size, displaySize: [width, height], dimensions: [image.naturalWidth, image.naturalHeight],
            center: pixel(13.9, 10.1), chevron: pixel(8.4, 9.3), underscore: pixel(13, 15.15),
            border: pixel(4.9, 10.1), corners: [pixel(0, 0)[3], pixel(23.9, 0)[3], pixel(23.9, 23.9)[3]],
            formerBorder: [pixel(13.9, 1.2)[3], pixel(22.9, 10.1)[3]],
            northEdge: pixel(13.9, 0)[3], eastEdge: pixel(23.9, 10.1)[3],
          })
        }
        return results
      }, { format, colorScheme })
      for (const sample of rendered) {
        expect(sample.dimensions).toEqual([intrinsicSize, intrinsicSize])
        expect(sample.displaySize).toEqual([sample.size, sample.size])
        expect(sample.center).toEqual([41, 121, 241, 255])
        for (const [red, green, blue, alpha] of [sample.chevron, sample.underscore]) {
          expect(alpha).toBe(255)
          expect(blue).toBeGreaterThan(green)
          expect(green).toBeGreaterThan(red)
        }
        expect(sample.corners).toEqual([0, 0, 0])
        if (colorScheme === 'light') {
          expect(sample.formerBorder).toEqual([0, 0])
          expect([sample.northEdge, sample.eastEdge]).toEqual([0, 0])
        } else {
          if (sample.size === 192) expect(sample.border).toEqual([14, 14, 14, 255])
          for (const alpha of [sample.northEdge, sample.eastEdge]) {
            expect(alpha).toBeGreaterThan(0)
            expect(alpha).toBeLessThan(255)
          }
        }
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
