// Pure wrap-up state machine. No I/O: the plugin feeds events in and runs the
// returned actions.

export const THRESHOLD = 0.78

// OpenCode documents its compaction window as "the model's input limit, capped
// at its context limit". Using `context` alone over-estimates the window on
// models such as big-pickle (input 160k, context 200k), which would put the
// notice after compaction instead of before it.
export function windowOf(limit) {
  const input = limit?.input
  const context = limit?.context
  if (input > 0 && context > 0) return Math.min(input, context)
  return input > 0 ? input : context
}

// `compaction.buffer` defaults to 15% of the window with a 16k floor, and the
// handoff needs room of its own on top of that. Deriving the fraction keeps 78%
// on 200k and 1M windows (the cases measured live) while giving small windows a
// usable runway instead of a flat percentage that leaves 7k tokens.
export function defaultThreshold(window) {
  if (!window || window <= 0) return THRESHOLD
  const buffer = Math.max(window * 0.15, 16_000)
  const margin = Math.max(window * 0.07, 12_000)
  // Below roughly 60k there is no room for both, so do not fire on turn one.
  return Math.min(0.95, Math.max(0.5, (window - buffer - margin) / window))
}

// A fixed percentage alone is weak on small windows: 22% of 32k is only 7k.
// Arm when fewer than this many tokens remain, whichever comes first.
export const MIN_REMAINING = 12_000

// A provider cache does not survive a long pause. When the first request after
// one already pays a full read, waiting for `clearAt` puts the clear on the
// *next* request, after the cache has been rebuilt — and pays for the same
// prefix twice. Five minutes covers the measured cache gaps; the exact value
// only matters near the threshold.
export const COLD_IDLE_MS = 5 * 60_000
export const COLD_MARGIN = 0.05

export function shouldClear(state, clearAt, cold = false) {
  if (!state.limit || state.limit <= 0) return false
  if (state.clearing) return true
  const ratio = state.used / state.limit
  if (ratio >= clearAt) return true
  // The cache is gone, so clearing now costs nothing extra. Clear a little
  // before the threshold instead of invalidating the fresh cache next request.
  return cold && ratio >= clearAt - COLD_MARGIN
}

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
    // Once cleaning has started it stays on for the cycle. Deciding on the
    // *cleared* size would turn it off again immediately (clear at 60% reports
    // 57%), and the next uncleared request would jump back over the line,
    // producing a visible 72% <-> 57% oscillation.
    clearing: false,
    // Undefined means "derive from the window", so a model switch or a window
    // change does not keep a stale fraction.
    threshold: config.threshold,
    minRemaining: config.minRemaining ?? MIN_REMAINING,
    nudges: config.nudges !== false,
    // Wall-clock of the last persisted change, used to notice an idle gap.
    updatedAt: 0,
  }
}

// Shared compaction boundary. The event path and the history-marker path must
// reset exactly the same fields: a reload that missed the events still has to
// drop the previous cycle's clearing latch and its watermark.
export function beginCycle(state) {
  state.phase = "idle"
  state.cycle += 1
  // The window shrank; do not clear tool output based on the old size.
  state.used = 0
  state.clearing = false
  state.clearedThrough = undefined
  state.needRefresh = true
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
      const threshold = state.threshold ?? defaultThreshold(state.limit)
      if (!shouldArm(state.used, state.limit, threshold, state.minRemaining)) return actions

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
      beginCycle(state)
      return actions

    // step.failed / execution.failed / execution.interrupted and anything else
    // neither spend nor refund the cycle.
    default:
      return actions
  }
}
