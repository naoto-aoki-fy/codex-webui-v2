import { expect } from '@playwright/test'
import { verifyInChrome } from './browser-relay.mjs'

const [nativeUrl, threadId, pastId, liveId] = process.argv.slice(2)
const commands = new Map()
const stdout = new Map()
const indexedThreads = new Set()
const indexedTurns = new Set()
const inProgress = new Set()

function record(direction, raw) {
  const frame = JSON.parse(raw.toString())
  if (direction === 'sent' && frame.method === 'command/exec'
    && (frame.params.disableTimeout || frame.params.timeoutMs === 10_000)
    && frame.params.sandboxPolicy?.type === 'dangerFullAccess') {
    const { processId } = frame.params
    commands.set(frame.id, processId)
    stdout.set(processId, [])
  }
  if (direction === 'received' && frame.method === 'command/exec/outputDelta' && frame.params.stream === 'stdout') {
    stdout.get(frame.params.processId)?.push(Buffer.from(frame.params.deltaBase64, 'base64'))
  }
  if (direction === 'received' && commands.has(frame.id)) {
    const processId = commands.get(frame.id)
    const output = Buffer.concat(stdout.get(processId)).toString('utf8').replace(/^ready\r?\n/, '')
    commands.delete(frame.id)
    stdout.delete(processId)
    if (frame.result?.exitCode === 0 && output) {
      const reply = JSON.parse(output)
      for (const row of reply.rows ?? []) {
        if (Array.isArray(row)) indexedThreads.add(row[0])
      }
      if (reply.threadId === threadId && reply.status === 'ok') {
        if (reply.indexUsed) for (const turn of reply.turns) indexedTurns.add(turn.id)
        if (reply.inProgress) inProgress.add(reply.inProgress.id)
      }
    }
  }
}

await verifyInChrome(nativeUrl, async (page, origin) => {
  await page.goto(origin + '/#/thread/' + threadId)
  const turn = id => page.locator('[data-turn-id="' + id + '"]')
  await expect(turn(pastId).locator('.turn-attribution')).toContainText('Turn model: gpt-5.4')
  await expect(turn(pastId).locator('.turn-attribution')).toContainText('Effort: low')
  await expect(turn(pastId).locator('[data-type="agentMessage"] time')).toBeVisible()
  await expect(turn(liveId).locator('.turn-attribution')).toContainText('Turn model: gpt-5.2')
  await expect(turn(liveId).locator('.turn-attribution')).toContainText('Effort: high')
  await expect(page.locator('[data-thread-id="' + threadId + '"]').first()).toBeVisible()
  // The DOM can show the same values via fallback. Verify how the app
  // recovered them from the native command replies.
  await expect.poll(() => indexedThreads.has(threadId)).toBe(true)
  await expect.poll(() => indexedTurns.has(pastId)).toBe(true)
  await expect.poll(() => inProgress.has(liveId)).toBe(true)
}, { onFrame: record })
