import assert from 'node:assert/strict'
import { expect } from '@playwright/test'
import { verifyInChrome } from './browser-relay.mjs'

const [nativeUrl, parent, launchJson, itemsJson, agentPath] = process.argv.slice(2)
const launches = JSON.parse(launchJson)
const eventIds = JSON.parse(itemsJson)
const count = Object.keys(launches).length
const descendants = []
const resumed = new Set()

await verifyInChrome(nativeUrl, async (page, origin) => {
  await page.goto(`${origin}/#/thread/${parent}`)
  const toggle = page.getByRole('button', { name: 'Subagents', exact: true })
  await toggle.click()
  const panel = page.getByRole('region', { name: 'Subagents' })
  const listLinks = () => panel.getByRole('link').evaluateAll(links => links.map(link => link.hash.split('/').at(-1)).sort())
  await expect.poll(listLinks).toEqual(Object.keys(launches).sort())
  assert.deepEqual([...resumed], [parent])
  await expect(panel.getByText('Completed', { exact: true })).toHaveCount(count)
  if (agentPath) await expect(panel.getByRole('link', { name: agentPath })).toBeVisible()
  const history = page.getByLabel('Conversation history')
  const result = prompt => prompt.replace('task', 'finished its task.')
  for (const [id, prompt] of Object.entries(launches)) {
    await expect(panel.getByText(result(prompt), { exact: true })).toBeVisible()
    await panel.locator(`a[href="#/thread/${id}"]`).click()
    await expect(page).toHaveURL(`${origin}/#/thread/${id}`)
    await expect(history.getByText(result(prompt), { exact: true })).toBeVisible()
    if (agentPath) await expect(page.locator('#draft')).toBeDisabled()
    await page.getByRole('link', { name: 'Back to parent' }).click()
    await page.getByRole('button', { name: 'Subagents', exact: true }).click()
  }
  await page.getByRole('button', { name: `Subagents (${count})`, exact: true }).click()
  const events = page.locator(agentPath ? '[data-type=subAgentActivity]' : '[data-type=collabAgentToolCall]')
  await expect(events.first()).toBeAttached()
  const operations = page.locator('.operation-group').filter({ has: events })
  for (const group of await operations.all()) await group.locator('summary').click()
  const wait = events.filter({ has: page.locator('.operation-metadata').filter({ hasText: /^wait\s+completed$/ }) })
  for (const [itemId, ids] of Object.entries(eventIds)) {
    const operation = itemId === 'wait'
      ? wait
      : events.filter({ hasText: /spawnAgent/ }).filter({ has: page.locator(`a[href="#/thread/${ids[0]}"]`) })
    for (const id of ids) await expect(operation.locator(`a[href="#/thread/${id}"]`)).toBeVisible()
  }
  const target = agentPath ? Object.keys(launches)[0] : eventIds.wait[0]
  const source = agentPath ? events : wait
  await source.locator(`a[href="#/thread/${target}"]`).first().click()
  await expect(history.getByText(result(launches[target]), { exact: true })).toBeVisible()
  await expect(page.getByRole('link', { name: 'Back to parent' })).toHaveAttribute('href', `#/thread/${parent}`)
}, { onFrame(direction, frame) {
  if (direction !== 'sent') return
  const { method, params } = JSON.parse(String(frame))
  if (method === 'thread/list' && params.ancestorThreadId) descendants.push(params)
  if (method === 'thread/resume') resumed.add(params.threadId)
} })

assert(descendants.length > 0 && descendants.every(params => params.ancestorThreadId === parent
  && params.archived === false && params.sourceKinds.length === 1 && params.sourceKinds[0] === 'subAgentThreadSpawn'))
assert.deepEqual([...resumed].sort(), [parent, ...Object.keys(launches)].sort())
console.log('Production Chrome opened the native child IDs from the descendant list and saved delegation events.')
