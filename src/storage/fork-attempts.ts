import type { Preferences } from './preferences.ts'

export class ForkAttempts {
  private readonly prefix: string

  constructor(private readonly preferences: Preferences, private readonly marker: string) {
    // The encoded quotes delimit the entire endpoint and source key.
    this.prefix = `fork-attempt.${encodeURIComponent(JSON.stringify(marker))}.`
  }

  read() {
    const marker = this.preferences.readShared(this.marker)
    const pending = this.preferences.sharedKeys(this.prefix)
    if (marker === undefined || pending === undefined) return
    return { marked: marker === 'true', pending }
  }

  start(covered: readonly string[] = []) {
    const attempt = this.prefix + crypto.getRandomValues(new Uint32Array(4)).join('-')
    if (!this.preferences.setPersistent(attempt, 'true')) return
    if (!this.preferences.setPersistent(this.marker, 'true')) {
      this.preferences.setPersistent(attempt, '')
      return
    }
    // Keep the replacement as evidence if any covered entry was removed before a storage failure.
    for (const previous of covered) {
      if (!this.preferences.setPersistent(previous, '')) return
    }
    return attempt
  }

  settle(attempt: string) {
    if (!this.preferences.setPersistent(attempt, '')) return
    // An attempt written by another tab can survive even if it races this marker clear.
    if (this.preferences.sharedKeys(this.prefix)?.length === 0) this.preferences.setPersistent(this.marker, '')
  }
}
