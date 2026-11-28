export class Preferences {
  private readonly memory = new Map<string, string>()

  constructor(private readonly prefix = 'codex-webui.v2.') {}

  get(key: string): string {
    if (this.memory.has(key)) return this.memory.get(key)!
    try { return localStorage.getItem(this.prefix + key) ?? '' } catch { return '' }
  }

  set(key: string, value: string): void {
    this.memory.set(key, value)
    try {
      if (value) localStorage.setItem(this.prefix + key, value)
      else localStorage.removeItem(this.prefix + key)
    } catch {
      // Drafts remain available for the current page if storage is blocked or full.
    }
  }
}
