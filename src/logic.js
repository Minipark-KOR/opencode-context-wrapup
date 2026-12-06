// Pure wrap-up state machine. No I/O: the plugin feeds events in and runs the
// returned actions.

export const THRESHOLD = 0.78

// A fixed percentage alone is weak on small windows: 22% of 32k is only 7k.
// Arm when fewer than this many tokens remain, whichever comes first.
export const MIN_REMAINING = 12_000

export function shouldArm(used, limit, threshold = THRESHOLD, minRemaining = MIN_REMAINING) {
  if (!limit || limit <= 0) return false
  if (used >= limit * threshold) return true
  return limit - used <= minRemaining
}

export function createState(config = {}) {
  return {
    phase: "idle",
    step: 0,
    root: true,
    limit: undefined,
    used: 0,
    // Bumped on every compaction. Nudges carry the cycle they were sent for,
    // so a notice that survives into a newer cycle can be neutralised.
    cycle: 0,
    needRefresh: true,
    threshold: config.threshold ?? THRESHOLD,
    minRemaining: config.minRemaining ?? MIN_REMAINING,
    nudges: config.nudges !== false,
  }
}

export function reduce(state, event, actions = []) {
  switch (event.type) {
    case "step.started":
      if (state.needRefresh) {
        state.needRefresh = false
        actions.push("refresh")
      }
      return actions

    case "step.ended": {
      state.step += 1
      state.used = event.used ?? 0
      if (!state.root || !state.nudges) return actions
      if (state.phase !== "idle") return actions

      if (!state.limit) {
        state.needRefresh = false
        actions.push("refresh")
        return actions
      }
      if (!shouldArm(state.used, state.limit, state.threshold, state.minRemaining)) return actions

      state.phase = "done"
      // "tool-calls" means another model call is coming in this turn, so the
      // nudge can ride along inside the turn. Anything else ends the turn.
      actions.push(event.finish === "tool-calls" ? "steerSynthetic" : "queueSynthetic")
      return actions
    }

    case "execution.succeeded":
      // A model may have changed without a selection event (provider fallback,
      // a resumed session). Re-read it before the next step.
      state.needRefresh = true
      return actions

    case "model.selected":
      // Refresh right away so the new window is in place before the next
      // request, and keep the flag: the switch may not have been persisted yet
      // when this runs, in which case the next step reads it again.
      state.needRefresh = true
      actions.push("refresh")
      return actions

    case "compaction.started":
    case "compaction.ended":
      // Compaction is the cycle boundary. If it preempted the turn, the nudge
      // was never seen; do not send a late one. Start again from the next 78%.
      state.phase = "idle"
      state.cycle += 1
      // The window shrank; do not clear tool output based on the old size.
      state.used = 0
      state.needRefresh = true
      return actions

    // step.failed / execution.failed / execution.interrupted and anything else
    // neither spend nor refund the cycle.
    default:
      return actions
  }
}
