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

// `clearStages` is an ascending list of window ratios. Each stage clears at
// most one batch; the state records how many stages are done. Returning the
// stage index (or -1) lets the caller advance only after a batch actually moved,
// so a small batch waits inside its stage instead of retrying forever.
//
// The notice normally closes the stages: a cache-invalidating clear after the
// handoff signal spends tokens on a session that is about to end. A session that
// declines the handoff and keeps working is the exception — it would otherwise
// run from the notice to compaction without clearing the stale output that
// degrades focus. With `postNudgeAgeMinutes > 0`, one extra move is allowed once
// the pending batch has waited that long, or immediately on a cold request.
// The returned index is `stages.length`, past every ratio stage, so the caller
// records a move that the loop below cannot arm again; a `clearStage` above
// `stages.length` means that one post-notice move already happened.
export function shouldClear(
  state,
  clearStages,
  cold = false,
  { postNudgeAgeMinutes = 0, pendingAgeMinutes = 0 } = {},
) {
  if (!state.limit || state.limit <= 0) return -1
  const stages = Array.isArray(clearStages) ? clearStages : [clearStages]
  const done = state.clearStage ?? 0
  if (state.phase === "done") {
    if (postNudgeAgeMinutes <= 0 || done > stages.length) return -1
    if (!cold && pendingAgeMinutes < postNudgeAgeMinutes) return -1
    return Math.min(done, stages.length)
  }
  const ratio = state.used / state.limit
  for (let i = done; i < stages.length; i += 1) {
    const at = stages[i] - (cold ? COLD_MARGIN : 0)
    if (ratio >= at) return i
  }
  return -1
}

export function shouldArm(used, limit, threshold = THRESHOLD, minRemaining = MIN_REMAINING) {
  if (!limit || limit <= 0) return false
  if (used >= limit * threshold) return true
  return limit - used <= minRemaining
}

// One clear per cycle, at 55% of the window. The old 30/45/60 stages were
// chosen by token payback; measured 2026-12-09, a warm move costs a few cents
// while stale tool output degrades focus (Anthropic: quality degrades as the
// conversation grows). `clearBudget` gates the move on the live context, so the
// point only has to be late enough that the stale tail is worth clearing.
export function defaultStages(_window) {
  return [0.55]
}

// `clearStages` from config is clamped to the handoff point when it is parsed,
// but the handoff point itself is derived from the window unless configured.
// A stage above that derived point would never fire (the nudge arms first), so
// clamp again against the window the session actually reports.
export function clampStages(stages, high) {
  return stages.map((at) => Math.min(at, high)).filter((at) => at > 0)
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
    // Clears completed in this cycle. The default is one move at 55%; a
    // configured list can have more. A boolean latch made a second move
    // impossible; keeping the count also makes a window switch resettable
    // (setWindow).
    clearStage: 0,
    // True between compaction.started and compaction.ended. A step that ends
    // while compaction is in flight must not arm a handoff notice.
    compacting: false,
    // Last dispatch's pending/saved, so the nudge line can show what the clear
    // stages were doing when the notice fired.
    lastPendingChars: 0,
    lastSavedChars: 0,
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

// Older snapshots only had a boolean latch. Treat it as the stage that had
// already run: a latch at or above the 60% point means both stages, a latch
// below it means the 30% stage. A cleared watermark above 30% without a latch
// means the old 30% clear already ran, so a reload must not clear it again.
export function migrateState(saved, state = createState()) {
  Object.assign(state, saved)
  if (typeof saved.clearStage === "number") return state
  const ratio = saved.limit > 0 ? saved.used / saved.limit : 0
  if (saved.clearing) {
    state.clearStage = ratio >= 0.6 ? 2 : 1
  } else if (saved.clearedThrough && ratio >= 0.3) {
    state.clearStage = 1
  } else {
    state.clearStage = 0
  }
  return state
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
  state.clearStage = 0
  state.clearedThrough = undefined
  // The batch was measured against the old history; age starts over.
  state.pendingSince = 0
  state.pendingRequests = 0
  state.needRefresh = true
}

// A model switch changes the denominator. A stage is a fraction of the old
// window; keeping it would clear at a much lower ratio in the new one (seen
// live: a 200k latch survived into a 1M window and cleared at 7-30%). Reset
// only the stage; already-cleared results keep their watermark.
export function setWindow(state, limit) {
  const next = limit && limit > 0 ? limit : undefined
  if (state.limit !== next) state.clearStage = 0
  state.limit = next
  return state
}

// [WHY] The 30k-character floor was measured on a 200k window. On a 1M window
// the same floor is a much smaller share of the live context, so `clearShare`
// supplies the floor that scales: a move must remove at least 10% of the tokens
// the session carries. A warm move invalidates the cached prefix back to the
// first cleared result, so it has to remove enough context to be worth that
// re-read. Anthropic's documented example clears 5k of a 30k trigger (about
// 17%), and this provider's cache read is 2%, five times cheaper than the 10%
// multiplier. `clearAtLeast` is the absolute character floor; `clearShare` is a
// second, relative floor. A configured 0 turns off only the absolute floor, so
// a share can still keep a tiny batch from paying the cache invalidation. A
// cold request already pays the full read, so it skips both.
export function clearBudget(
  window,
  { clearAtLeast = 0, keepRecentTokens = 0, clearShare = 0, used = 0 } = {},
  { cold = false } = {},
) {
  const safe = Number.isFinite(window) && window > 0 ? window : 0
  const suffixTokens = keepRecentTokens > 0 ? Math.min(keepRecentTokens, Math.round(safe * 0.05)) : 0
  const shareFloor = used > 0 && clearShare > 0 ? Math.round(used * clearShare) * 4 : 0
  const floor = cold ? 0 : Math.max(clearAtLeast, shareFloor)
  return {
    clearAtLeast: floor,
    keepRecentChars: suffixTokens * 4,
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
      // A compaction is in flight; its own step must not arm a handoff notice.
      if (state.compacting) return actions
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
      // Compaction is the cycle boundary. If it preempted the turn, the nudge
      // was never seen; do not send a late one. Start again from the next arm point.
      state.compacting = true
      beginCycle(state)
      return actions
    case "compaction.ended":
      state.compacting = false
      beginCycle(state)
      return actions

    // step.failed / execution.failed / execution.interrupted and anything else
    // neither spend nor refund the cycle.
    default:
      return actions
  }
}
