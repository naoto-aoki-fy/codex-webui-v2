import { expect, test } from '@playwright/test'

test('selects the matching favicon in light and dark color schemes', async ({ page }) => {
  await page.goto('/')

  for (const [colorScheme, filename, color] of [
    ['light', 'favicon-light.svg', '#0d0d0d'],
    ['dark', 'favicon-dark.svg', '#ededed'],
  ] as const) {
    await page.emulateMedia({ colorScheme })

    const selected = await page.locator('link[rel="icon"]').evaluateAll(links =>
      links.filter(link => !link.media || matchMedia(link.media).matches).at(-1)?.getAttribute('href'),
    )
    expect(selected).toBe(`./${filename}`)

    const response = await page.request.get(selected!)
    expect(response.ok()).toBeTruthy()
    expect(await response.text()).toContain(`stroke="${color}"`)
  }
})
