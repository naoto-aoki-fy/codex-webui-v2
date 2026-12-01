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

  affects(event: StorageEvent, key: string): boolean {
    try {
      return event.storageArea === localStorage && (event.key === null || event.key === this.prefix + key)
    } catch { return false }
  }

  set(key: string, value: string): boolean {
    this.memory.set(key, value)
    try {
      if (value) localStorage.setItem(this.prefix + key, value)
      else localStorage.removeItem(this.prefix + key)
      return true
    } catch {
      return false
    }
  }

  setShared(key: string, value: string) {
    if (this.set(key, value)) this.memory.delete(key)
  }
}
