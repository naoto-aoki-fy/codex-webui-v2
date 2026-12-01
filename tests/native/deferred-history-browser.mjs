import assert from 'node:assert/strict'
import { expect } from '@playwright/test'
import { verifyInChrome } from './browser-relay.mjs'

const [nativeUrl, threadId, baseline, savedItemTypes] = process.argv.slice(2)
const final = 'The saved response is readable.'
const network = { oneWayLatencyMs: 200, bytesPerSecond: 50_000 }

for (let run = 1; run <= 3; run++) {
  for (const [version, outDir] of [['baseline', baseline], ['updated', 'dist']]) {
    const frames = []
    await verifyInChrome(nativeUrl, async (page, origin) => {
      await page.addInitScript(({ text, types }) => {
        window.historyTiming = {}
        function measure() {
          const scroll = document.querySelector('#scroll')
          if (scroll) {
            const replies = Array.from(scroll.querySelectorAll('.markdown p'))
            const viewport = scroll.getBoundingClientRect()
            if (replies.some(reply => {
              const bounds = reply.getBoundingClientRect()
              return bounds.height > 0 && bounds.top < viewport.bottom && bounds.bottom > viewport.top
            })) window.historyTiming.readable ??= { elapsed: performance.now(), at: Date.now() }
            const final = replies.find(node => node.textContent === text)
            const articles = final?.closest('.turn')?.querySelectorAll('.turn-items article[data-type]')
            if (window.historyTiming.readable && articles
              && JSON.stringify(Array.from(articles, article => article.dataset.type)) === JSON.stringify(types)) {
              window.historyTiming.loaded = { elapsed: performance.now(), at: Date.now() }
              return
            }
          }
          requestAnimationFrame(measure)
        }
        requestAnimationFrame(measure)
      }, { text: final, types: JSON.parse(savedItemTypes) })
      await page.goto(`${origin}/#/thread/${threadId}`)
      await page.waitForFunction(() => window.historyTiming?.loaded, undefined, { timeout: 20_000 })
      const timing = await page.evaluate(() => window.historyTiming)
      const initial = frames.filter(frame => frame.at <= timing.loaded.at)
      const incoming = initial.filter(frame => frame.direction === 'received')
      const bytes = incoming.reduce((total, frame) => total + frame.bytes, 0)
      const requests = method => frames.filter(frame => frame.direction === 'sent' && frame.value.method === method)
      assert.equal(requests('thread/resume')[0].value.params.initialTurnsPage.itemsView,
        version === 'baseline' ? 'full' : 'summary')
      assert.equal(requests('thread/items/read').length, 0)
      for (const output of ['c'.repeat(1024), 'm'.repeat(1024)]) {
        assert.equal(incoming.some(frame => frame.raw.includes(output)), version === 'baseline')
      }
      console.log(JSON.stringify({ run, version, readableMs: Math.round(timing.readable.elapsed),
        visibleTurnMs: Math.round(timing.loaded.elapsed), receivedBytes: bytes }))

      if (version === 'updated') {
        assert.equal(requests('thread/items/list').length, 1)
        const tools = page.locator('.turn > .turn-items')
        for (const summary of await tools.locator('.operation-group:not([open]) > summary').all()) {
          await summary.click()
        }
        const command = tools.locator('[data-type=commandExecution]').first()
        const mcp = tools.locator('[data-type=mcpToolCall]').first()
        const failures = tools.locator('[data-type=commandExecution]').last()
        await failures.locator('summary').click()
        await expect(failures.getByLabel('Command output', { exact: true })).toContainText('COMMAND FAILURE')
        for (const label of ['structured', 'failed']) {
          const tool = tools.locator('[data-type=mcpToolCall]').filter({ hasText: new RegExp(`fixture · ${label} ·`) })
          await tool.locator('summary').click()
          await expect(tool.getByLabel('MCP result', { exact: true })).toContainText(label === 'structured' ? '"count": 42' : 'MCP FAILURE')
        }
        assert.equal(requests('thread/items/read').length, 0)
        for (const tool of [command, mcp]) {
          await tool.locator('summary').click()
          await expect(tool.getByLabel(tool === command ? 'Command output' : 'MCP result', { exact: true })).toBeVisible()
          await tool.locator('summary').click()
          await tool.locator('summary').click()
        }
        const reads = requests('thread/items/read')
        assert.equal(reads.length, 2)
        assert(reads.every(read => read.value.params.itemIds.length === 1))
        assert.notEqual(reads[0].value.params.itemIds[0], reads[1].value.params.itemIds[0])
      }
    }, {
      outDir, network,
      onFrame(direction, raw) {
        frames.push({ direction, raw, at: Date.now(), bytes: Buffer.byteLength(raw), value: JSON.parse(raw) })
      },
    })
  }
}
