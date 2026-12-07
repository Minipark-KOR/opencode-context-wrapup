// Pure wrap-up state machine. No I/O: the plugin feeds events in and runs the
// returned actions.

export const THRESHOLD = 0.7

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
// handoff needs room of its own on top of that. Measured live on a 200k window:
// compaction fired at 84% (168k), and the old 22% margin put the notice at 78%
// (156k) — 12k tokens, two to four minutes at the observed burn rate. A margin
// equal to the buffer gives the notice as much room as compaction keeps in
// reserve: 70% on 200k and 1M windows, so 30k tokens (5-10 minutes) on 200k.
// Below roughly 60k there is no room for both, so the floor keeps a small
// window from firing on turn one.
export function defaultThreshold(window) {
  if (!window || window <= 0) return THRESHOLD
  const buffer = Math.max(window * 0.15, 16_000)
  const margin = Math.max(window * 0.15, 12_000)
  return Math.min(0.95, Math.max(0.5, (window - buffer - margin) / window))
}

// A fixed percentage alone is weak on small windows: 22% of 32k is only 7k.
// Arm when fewer than this many tokens remain, whichever comes first.
export const MIN_REMAINING = 12_000

// When a request looks cold, clearing starts this far below `clearAt` instead
// of waiting for the next request to rebuild the cache. The idle threshold
// itself is `coldIdleMinutes` in config.js: it depends on the provider's cache
// lifetime (5 minutes for Anthropic, longer for Zen/DeepSeek).
export const COLD_MARGIN = 0.05

// A state restored from a snapshot written by an older version has no
// timestamp, and neither has a brand-new one; neither is a long pause, so the
// ratio keeps deciding. Kept pure so the boundary is testable.
export function isCold(idleMinutes, thresholdMinutes) {
  return idleMinutes !== null && idleMinutes !== undefined && idleMinutes > thresholdMinutes
}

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
    // When tool output first started waiting below `clearAtLeast`, or 0. The age
    // is only recorded (see trackPending): the batch still moves on size alone.
    pendingSince: 0,
    // Dispatches that have carried the current pending batch, reset when it
    // moves. Recorded for the same reason as pendingSince.
    pendingRequests: 0,
  }
}

// Measure how long the pending batch has waited and how many requests carried
// it. Instrumentation only: `clearAtLeast` still decides when the boundary
// moves. The age and burst length are persisted and logged so a flush rule can
// be chosen from real cycles (where pending age lands, and whether flushing
// saved more than the cache miss cost) instead of guessing. `now` is injectable
// so this is testable without timers.
export function trackPending(state, { pendingChars = 0, moved = false, now = Date.now() } = {}) {
  if (moved) {
    // The request that moved the boundary carried the batch too.
    const pendingAgeMinutes = state.pendingSince ? (now - state.pendingSince) / 60_000 : 0
    const burstRequests = state.pendingRequests + 1
    state.pendingSince = 0
    state.pendingRequests = 0
    return { pendingAgeMinutes, burstRequests }
  }
  if (pendingChars > 0) {
    if (!state.pendingSince) state.pendingSince = now
    state.pendingRequests += 1
    return { pendingAgeMinutes: (now - state.pendingSince) / 60_000, burstRequests: state.pendingRequests }
  }
  state.pendingSince = 0
  state.pendingRequests = 0
  return { pendingAgeMinutes: 0, burstRequests: 0 }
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
  // The batch was measured against the old history; age starts over.
  state.pendingSince = 0
  state.pendingRequests = 0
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
      // Record what was used, so the notice quotes the same fraction that armed
      // it instead of a hard-coded one.
      state.armedAt = threshold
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
      // was never seen; do not send a late one. Start again from the next arm point.
      beginCycle(state)
      return actions

    // step.failed / execution.failed / execution.interrupted and anything else
    // neither spend nor refund the cycle.
    default:
      return actions
  }
}
