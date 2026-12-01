export function diagnosticLogFile(prefix: string, discardedEntries: number, entries: readonly unknown[]) {
  const now = new Date()
  const pad = (part: number) => String(part).padStart(2, '0')
  const date = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`
  const time = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
  return {
    name: `${prefix}-${date}-${time}.json`,
    json: JSON.stringify({ discardedEntries, entries }, null, 2),
  }
}
