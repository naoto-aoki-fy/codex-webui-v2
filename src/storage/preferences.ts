export class Preferences {
  private readonly memory = new Map<string, string>()

  constructor(private readonly prefix = 'codex-webui.v2.') {}

  get(key: string): string {
    if (this.memory.has(key)) return this.memory.get(key)!
    return this.readShared(key) ?? ''
  }

  readShared(key: string): string | undefined {
    try { return localStorage.getItem(this.prefix + key) ?? '' } catch { return undefined }
  }

  sharedKeys(prefix: string): string[] | undefined {
    try {
      const matches: string[] = []
      const fullPrefix = this.prefix + prefix
      for (let index = 0; index < localStorage.length; index++) {
        const key = localStorage.key(index)
        if (key?.startsWith(fullPrefix)) matches.push(key.slice(this.prefix.length))
      }
      return matches
    } catch { return undefined }
  }

  affects(event: StorageEvent, key: string): boolean {
    try {
      return event.storageArea === localStorage && (event.key === null || event.key === this.prefix + key)
    } catch { return false }
  }

  set(key: string, value: string): boolean {
    const saved = this.setPersistent(key, value)
    if (!saved) this.memory.set(key, value)
    return saved
  }

  setPersistent(key: string, value: string): boolean {
    try {
      if (value) localStorage.setItem(this.prefix + key, value)
      else localStorage.removeItem(this.prefix + key)
      this.memory.set(key, value)
      return true
    } catch {
      return false
    }
  }

  setShared(key: string, value: string) {
    if (this.set(key, value)) this.memory.delete(key)
  }
}
