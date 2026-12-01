let active = false
const deferred = new Set<() => void>()

export const standby = {
  get active() { return active },
  enter() { active = true },
  leave() { active = false },
  render(update: () => void) {
    if (active) deferred.add(update)
    else update()
  },
  flush() {
    for (const update of deferred) {
      deferred.delete(update)
      update()
    }
  },
}
