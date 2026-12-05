export class Preferences {
  private readonly memory = new Map<string, string>()

  constructor(private readonly prefix = 'codex-webui.v2.', private readonly inMemory = false) {}

  get(key: string): string {
    if (this.memory.has(key)) return this.memory.get(key)!
    return this.readShared(key) ?? ''
  }

  readShared(key: string): string | undefined {
    if (this.inMemory) return this.memory.get(key) ?? ''
    try { return localStorage.getItem(this.prefix + key) ?? '' } catch { return undefined }
  }

  sharedKeys(prefix: string): string[] | undefined {
    if (this.inMemory) return [...this.memory.keys()].filter(key => key.startsWith(prefix))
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
    if (this.inMemory) return false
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
    if (this.inMemory) {
      if (value) this.memory.set(key, value)
      else this.memory.delete(key)
      return true
    }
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
    if (this.set(key, value) && !this.inMemory) this.memory.delete(key)
  }
}
