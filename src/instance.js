// One live plugin instance per server process.
//
// OpenCode 2.4.3 hot-reloads the config for every CLI command that touches the
// server (`plugin list`, `plugin check`, `plugin update`, `reload`): it stops
// the watchers, loads the plugin again, and starts them. The previous instance
// is never disposed, so its event subscription keeps running. Measured on the
// live log: after one reload every `step.ended` was handled twice, after two
// more it was three times, and it stayed that way for hours.
//
// The newest setup retires the previous one through a process-wide slot. Loads
// can race (two `loading plugin` lines four milliseconds apart), so a setup that
// loses the slot does not just disappear: it disposes itself when it finishes,
// because the token it holds is already inactive.
//
// The context hook is not shared through that slot. OpenCode tears a plugin's
// hooks down when it reloads it, so a process-wide "already installed" flag
// survived the teardown and left the plugin with no hook after its second
// reload (measured live). Each load registers its own hook after it wins the
// slot, and the handler is inert once its instance is retired: a load that
// loses a race registers nothing.

const SLOT = Symbol.for("opencode-context-wrapup.instance")

export function claimInstance(host = globalThis) {
  const previous = host[SLOT]
  const token = {
    active: true,
    dispose: undefined,
    // The context hook registered by this load, for the owner's cleanup only.
    hook: undefined,
    // Set when this claim displaced a previous instance, for the debug log.
    retiredPrevious: Boolean(previous),
    retire() {
      if (!this.active) return
      this.active = false
      if (typeof this.dispose === "function") {
        try {
          this.dispose()
        } catch {
          // An old instance that fails to clean up must not block the new one.
        }
      }
    },
  }
  host[SLOT] = token
  if (previous && typeof previous.retire === "function") previous.retire()
  return token
}

// Hand the finished cleanup to the token. Returns false when this setup lost the
// slot while it was still starting: the cleanup has already run and the caller
// must not begin any work.
export function settleInstance(token, dispose, host = globalThis) {
  token.dispose = dispose
  if (!token.active) {
    try {
      dispose()
    } catch {
      // Already stopped.
    }
    return false
  }
  return true
}

// Drop the slot when the harness disposes the owner, without touching a newer
// instance that may already hold it.
export function releaseInstance(token, host = globalThis) {
  token.active = false
  if (host[SLOT] !== token) return
  host[SLOT] = undefined
  // Only the current holder owns the live registration: a cleanup that arrives
  // after a reload must not dispose the hook the new instance just made.
  if (token.hook && typeof token.hook.dispose === "function") {
    try {
      void token.hook.dispose()
    } catch {
      // Already gone.
    }
  }
}
