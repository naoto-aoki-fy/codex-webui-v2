import { expect, expectFavicon, iconPath, test, type Page, type WebSocketRoute } from '../fixtures/browser.ts'

const badgePath = 'M3.85 8.62a4 4 0 0 1 4.78-4.77 4 4 0 0 1 6.74 0 4 4 0 0 1 4.78 4.78 4 4 0 0 1 0 6.74 4 4 0 0 1-4.77 4.78 4 4 0 0 1-6.75 0 4 4 0 0 1-4.78-4.77 4 4 0 0 1 0-6.76'

const faviconUrl = (page: Page, format: string) =>
  page.locator(`#favicon-${format}`).evaluate((link: HTMLLinkElement) => link.href)

async function openFaviconPage(page: Page, colorScheme: 'light' | 'dark') {
  await page.emulateMedia({ colorScheme })
  const thread = { id: 'favicon-thread', name: 'Favicon thread', cwd: '/fixture', createdAt: 1, status: { type: 'idle' } }
  let session: WebSocketRoute
  await page.routeWebSocket('**/codex/ws', socket => {
    session = socket
    socket.onMessage(raw => {
      const { id, method } = JSON.parse(String(raw))
      if (id === undefined) return
      const emptyPage = { data: [], nextCursor: null }
      const result = method === 'initialize' ? { userAgent: 'fixture' }
        : method === 'thread/list' ? { ...emptyPage, data: [thread] }
        : method === 'thread/read' ? { thread }
        : method === 'thread/resume' ? { thread, initialTurnsPage: emptyPage } : emptyPage
      socket.send(JSON.stringify({ id, result }))
    })
  })
  await page.goto(`/#/thread/${thread.id}`)
  await expect(page.locator('#status .connection-state-label')).toHaveText('Connected')
  await expect(page.locator('#title')).toHaveText(thread.name)
  return async () => {
    await page.evaluate(() => Object.defineProperty(document, 'hidden', { value: true }))
    session.send(JSON.stringify({
      method: 'turn/completed',
      params: { threadId: thread.id, turn: { id: 'favicon-turn', status: 'completed', error: null, items: [] } },
    }))
    await expectFavicon(page, `${colorScheme}-notification`)
  }
}

test.describe('', { tag: '@notifications' }, () => {
  for (const [colorScheme, color, ink] of [
    ['light', '#0d0d0d', 13],
    ['dark', '#ededed', 237],
  ] as const) {
    test(`uses the ${colorScheme} favicons at startup and serves both states`, async ({ page }) => {
      const lightBadge = await openFaviconPage(page, colorScheme)

      const icons = page.locator('link[rel="icon"]')
      await expect(icons).toHaveCount(2)
      await expect(icons.nth(0)).toHaveAttribute('id', 'favicon-png')
      await expect(icons.nth(0)).toHaveAttribute('type', 'image/png')
      await expect(icons.nth(0)).toHaveAttribute('sizes', '192x192')
      await expect(icons.nth(1)).toHaveAttribute('id', 'favicon-svg')
      await expect(icons.nth(1)).toHaveAttribute('type', 'image/svg+xml')
      await expect(icons.nth(1)).toHaveAttribute('sizes', 'any')
      await expectFavicon(page, colorScheme)

      for (const notification of [false, true]) {
        if (notification) await lightBadge()
        const png = await page.request.get(await faviconUrl(page, 'png'))
        expect(png.ok()).toBeTruthy()
        expect(png.headers()['content-type']).toContain('image/png')
        const response = await page.request.get(await faviconUrl(page, 'svg'))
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
          expect(svg).toContain('</g>\n  <circle cx="18.343145751" cy="5.656854249" r="5.656854249" fill="#2979f1" stroke="none" />')
        } else {
          expect(svg).not.toContain('<circle')
        }
      }
    })

    test(`renders the ${colorScheme} notification SVG and PNG at 16, 32, and 192 px`, async ({ page }) => {
      const lightBadge = await openFaviconPage(page, colorScheme)
      await lightBadge()
      for (const [format, intrinsicSize] of [['svg', 24], ['png', 192]] as const) {
        const rendered = await page.evaluate(async url => {
          const results = []
          for (const size of [16, 32, 192]) {
            const image = new Image(size, size)
            image.src = url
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
              center: pixel(18.34, 5.66), chevron: pixel(11, 11.55), underscore: pixel(13, 15.15),
              topRight: pixel(23.9, 0)[3], corners: [pixel(0, 0)[3], pixel(0, 23.9)[3], pixel(23.9, 23.9)[3]],
              northEdge: pixel(18.34, 0), eastEdge: pixel(23.9, 5.66),
            })
          }
          return results
        }, await faviconUrl(page, format))
        for (const sample of rendered) {
          expect(sample.dimensions).toEqual([intrinsicSize, intrinsicSize])
          expect(sample.displaySize).toEqual([sample.size, sample.size])
          expect(sample.center).toEqual([41, 121, 241, 255])
          for (const [red, green, blue, alpha] of [sample.chevron, sample.underscore]) {
            expect(alpha).toBeGreaterThan(64)
            for (const channel of [red, green, blue]) expect(Math.abs(channel - ink)).toBeLessThanOrEqual(3)
          }
          expect(sample.corners).toEqual([0, 0, 0])
          // Resampling the PNG can bleed a few alpha levels into the nearest corner at 16 px.
          expect(sample.topRight).toBeLessThanOrEqual(format === 'png' && sample.size === 16 ? 8 : 0)
          for (const [red, green, blue, alpha] of [sample.northEdge, sample.eastEdge]) {
            expect(alpha).toBeGreaterThan(128)
            expect(Math.abs(red - 41)).toBeLessThanOrEqual(2)
            expect(Math.abs(green - 121)).toBeLessThanOrEqual(2)
            expect(Math.abs(blue - 241)).toBeLessThanOrEqual(2)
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
    await expect(touchIcon).toHaveAttribute('href', iconPath('apple-touch-icon', 'png'))
    const touchHref = await touchIcon.getAttribute('href')
    const touchIconSize = await touchIcon.evaluate(async (link: HTMLLinkElement) => {
      const image = new Image()
      image.src = link.href
      await image.decode()
      return [image.naturalWidth, image.naturalHeight]
    })
    expect(touchIconSize).toEqual([180, 180])
    await expectFavicon(page, 'light')

    for (const colorScheme of ['dark', 'light'] as const) {
      await page.emulateMedia({ colorScheme })
      await expectFavicon(page, colorScheme)
      await expect(touchIcon).toHaveAttribute('href', touchHref!)
      expect(await page.evaluate(() => performance.timeOrigin)).toBe(pageTimeOrigin)
    }
  })
})
