import assert from "node:assert/strict"
import test from "node:test"

import { beginCycle, clampStages, clearBudget, createState, defaultStages, defaultThreshold, migrateState, reduce, setWindow, shouldClear, THRESHOLD, trackPending, windowOf } from "../src/logic.js"

const LIMIT = 200_000 // defaultThreshold(200k) is exactly THRESHOLD

const started = (s) => reduce(s, { type: "step.started" })
const step = (s, used, finish = "tool-calls") => reduce(s, { type: "step.ended", used, finish })
const event = (s, type) => reduce(s, { type })

test("step.started refreshes once, then stays quiet", () => {
  const s = createState()
  assert.deepEqual(started(s), ["refresh"])
  s.limit = LIMIT // the async refresh applied the limit
  assert.deepEqual(started(s), [])
})

test("below the threshold does nothing", () => {
  const s = createState()
  s.limit = LIMIT

  assert.deepEqual(step(s, LIMIT * (THRESHOLD - 0.01), "stop"), [])
  assert.equal(s.phase, "idle")
})

test("crossing the arm point on a tool step sends A by steering", () => {
  const s = createState()
  s.limit = LIMIT

  assert.deepEqual(step(s, LIMIT * THRESHOLD, "tool-calls"), ["steerSynthetic"])
  assert.equal(s.phase, "done")
  // The notice quotes this, so it must be the fraction that armed the turn.
  assert.equal(s.armedAt, THRESHOLD)
  assert.equal(Math.round(s.armedAt * 100), 70)
})

test("the quoted fraction follows the window, not a constant", () => {
  const small = createState()
  small.limit = 64_000
  step(small, 64_000 * defaultThreshold(64_000), "stop")
  assert.equal(Math.round(small.armedAt * 100), 56)
})

test("crossing the arm point on the last step sends B by queueing", () => {
  const s = createState()
  s.limit = LIMIT

  assert.deepEqual(step(s, LIMIT * THRESHOLD, "stop"), ["queueSynthetic"])
  assert.equal(s.phase, "done")
})

test("a small remaining budget arms before an explicit percentage does", () => {
  const s = createState({ threshold: 0.9 })
  s.limit = 40_000

  // 36k would be 90% of 40k, but only 12k may remain: at 28.5k just 11.5k is left.
  assert.ok(28_500 / s.limit < 0.9)
  assert.deepEqual(step(s, 28_500, "stop"), ["queueSynthetic"])
  assert.equal(s.phase, "done")
})

test("pending age starts at the first pending request and holds", () => {
  const s = createState()
  assert.equal(s.pendingSince, 0)

  const first = trackPending(s, { pendingChars: 12_000, now: 1_000_000 })
  assert.equal(s.pendingSince, 1_000_000)
  assert.equal(first.pendingAgeMinutes, 0)
  assert.equal(first.burstRequests, 1)

  // Later requests keep the original start: the batch is the same one.
  const later = trackPending(s, { pendingChars: 14_000, now: 1_000_000 + 12 * 60_000 })
  assert.equal(s.pendingSince, 1_000_000)
  assert.equal(later.pendingAgeMinutes, 12)
  assert.equal(later.burstRequests, 2)
})

test("a move reports the whole burst and resets the clock", () => {
  const s = createState()
  trackPending(s, { pendingChars: 20_000, now: 1_000_000 })
  trackPending(s, { pendingChars: 31_000, now: 1_000_000 + 4 * 60_000 })

  const moved = trackPending(s, { pendingChars: 0, moved: true, now: 1_000_000 + 7 * 60_000 })
  assert.equal(moved.pendingAgeMinutes, 7)
  // Two requests carried the batch, plus the one that moved it.
  assert.equal(moved.burstRequests, 3)
  assert.equal(s.pendingSince, 0)
  assert.equal(s.pendingRequests, 0)

  // The next batch starts its own clock and count.
  const next = trackPending(s, { pendingChars: 9_000, now: 1_000_000 + 8 * 60_000 })
  assert.equal(s.pendingSince, 1_000_000 + 8 * 60_000)
  assert.equal(next.burstRequests, 1)
})

test("pending with nothing eligible clears the bookkeeping", () => {
  const s = createState()
  trackPending(s, { pendingChars: 20_000, now: 1_000_000 })

  const empty = trackPending(s, { pendingChars: 0, now: 1_000_000 + 60_000 })
  assert.equal(empty.pendingAgeMinutes, 0)
  assert.equal(empty.burstRequests, 0)
  assert.equal(s.pendingSince, 0)
  assert.equal(s.pendingRequests, 0)
})

test("compaction restarts the pending clock", () => {
  const s = createState()
  trackPending(s, { pendingChars: 20_000, now: 1_000_000 })

  event(s, "compaction.started")
  assert.equal(s.pendingSince, 0)
  assert.equal(s.pendingRequests, 0)
})

test("compaction bumps the nudge cycle", () => {
  const s = createState()
  assert.equal(s.cycle, 0)

  event(s, "compaction.started")
  assert.equal(s.cycle, 1)

  event(s, "compaction.ended")
  assert.equal(s.cycle, 2)
})

test("a spent cycle stays quiet through later steps", () => {
  const s = createState()
  s.limit = LIMIT
  step(s, LIMIT * THRESHOLD, "tool-calls")

  assert.deepEqual(step(s, LIMIT * 0.8, "tool-calls"), [])
  assert.deepEqual(step(s, LIMIT * 0.82, "stop"), [])
  assert.equal(s.phase, "done")
})

test("a spent cycle stays quiet until compaction, then re-arms", () => {
  const s = createState()
  s.limit = LIMIT
  step(s, LIMIT * THRESHOLD, "stop")
  assert.equal(s.phase, "done")

  assert.deepEqual(step(s, LIMIT * 0.8, "stop"), [])
  assert.equal(s.phase, "done")

  assert.deepEqual(event(s, "compaction.ended"), [])
  assert.equal(s.phase, "idle")

  assert.deepEqual(step(s, LIMIT * THRESHOLD, "tool-calls"), ["steerSynthetic"])
  assert.equal(s.phase, "done")
})

test("compaction resets a cycle without sending a late nudge", () => {
  const s = createState()
  s.limit = LIMIT

  assert.deepEqual(event(s, "compaction.started"), [])
  assert.equal(s.phase, "idle")
})

test("a failure does not spend or un-spend the cycle", () => {
  const s = createState()
  s.limit = LIMIT

  assert.deepEqual(event(s, "step.failed"), [])
  assert.equal(s.phase, "idle")

  step(s, LIMIT * THRESHOLD, "stop")
  assert.equal(s.phase, "done")
  assert.deepEqual(event(s, "execution.failed"), [])
  assert.equal(s.phase, "done")
})

test("subagent sessions are ignored", () => {
  const s = createState()
  s.root = false
  s.limit = LIMIT

  assert.deepEqual(step(s, LIMIT * 0.99, "stop"), [])
  assert.equal(s.phase, "idle")
})

test("a step without a known limit asks for a refresh first", () => {
  const s = createState()
  // No step.started, so the limit is still unknown.
  assert.deepEqual(step(s, LIMIT, "stop"), ["refresh"])
  assert.equal(s.phase, "idle")
})

test("execution.succeeded asks for a model refresh next turn", () => {
  const s = createState()
  s.limit = LIMIT
  started(s)
  assert.deepEqual(event(s, "execution.succeeded"), [])
  assert.deepEqual(started(s), ["refresh"])
})

test("a model switch refreshes now and again on the next step", () => {
  const s = createState()
  s.limit = LIMIT
  started(s)
  // Immediate refresh, because the new window must be in place before the next
  // request; the step refresh stays because the switch may not be persisted yet.
  assert.deepEqual(event(s, "model.selected"), ["refresh"])
  assert.deepEqual(started(s), ["refresh"])
})

test("an execution refresh is lazy: it waits for the next step", () => {
  const s = createState()
  s.limit = LIMIT
  started(s)
  assert.deepEqual(event(s, "execution.succeeded"), [])
  assert.deepEqual(started(s), ["refresh"])
})

test("the window is the input limit capped at the context limit", () => {
  assert.equal(windowOf({ context: 200_000, input: 160_000 }), 160_000)
  assert.equal(windowOf({ context: 200_000 }), 200_000)
  assert.equal(windowOf({ input: 160_000 }), 160_000)
  assert.equal(windowOf({}), undefined)
  assert.equal(windowOf(undefined), undefined)
})

test("the default arm point follows the documented compaction buffer", () => {
  // 15% buffer plus a 15% handoff margin lands on 70% for the large windows.
  assert.equal(defaultThreshold(200_000), THRESHOLD)
  assert.equal(defaultThreshold(160_000), THRESHOLD) // big-pickle: input 160k
  assert.equal(defaultThreshold(1_048_576), THRESHOLD)
  // A 16k buffer floor is a much larger share of a small window, so the notice
  // has to come earlier than a flat 70% would put it.
  assert.ok(defaultThreshold(64_000) < 0.6)
  assert.ok(defaultThreshold(64_000) > 0.5)
  // Degenerate windows never fire on the first turn.
  assert.equal(defaultThreshold(16_000), 0.5)
  assert.equal(defaultThreshold(0), THRESHOLD)
})

test("a small window arms earlier than a flat 70%", () => {
  const s = createState()
  s.limit = 64_000

  // 70% of 64k is 44.8k, but compaction starts at 48k (64k - 16k buffer).
  assert.deepEqual(step(s, 46_000, "tool-calls"), ["steerSynthetic"])
  assert.equal(s.phase, "done")
})

test("an explicit threshold still overrides the derived one", () => {
  const s = createState({ threshold: 0.9 })
  s.limit = 200_000

  assert.deepEqual(step(s, 180_000, "tool-calls"), ["steerSynthetic"])
})

test("clearing runs once at 30% and once at 60%, then stays quiet", () => {
  const s = createState()
  s.limit = 200_000
  const stages = [0.3, 0.6]

  s.used = 50_000 // 25%: quiet
  assert.equal(shouldClear(s, stages), -1)

  s.used = 61_000 // 30.5%: first stage
  assert.equal(shouldClear(s, stages), 0)
  s.clearStage = 1 // the caller advances after the batch moved
  s.used = 100_000 // 50%: between stages, quiet
  assert.equal(shouldClear(s, stages), -1)

  s.used = 121_000 // 60.5%: second stage
  assert.equal(shouldClear(s, stages), 1)
  s.clearStage = 2
  s.used = 150_000 // 75%: both stages done, quiet until compaction
  assert.equal(shouldClear(s, stages), -1)
})

test("clearing stops once the nudge is armed", () => {
  const s = createState()
  s.limit = 200_000
  s.used = 130_000 // 65%: the 60% stage is still pending
  s.clearStage = 1
  assert.equal(shouldClear(s, [0.3, 0.6]), 1)

  s.phase = "done" // the nudge was delivered
  assert.equal(shouldClear(s, [0.3, 0.6]), -1)
})

test("after the notice, a stale batch clears once", () => {
  const s = createState()
  s.limit = 200_000
  s.used = 150_000
  s.clearStage = 1 // the 55% stage already moved
  s.phase = "done"
  assert.equal(
    shouldClear(s, [0.55], false, { postNudgeAgeMinutes: 20, pendingAgeMinutes: 21 }),
    1,
  )
})

test("after the notice, a fresh batch waits", () => {
  const s = createState()
  s.limit = 200_000
  s.used = 150_000
  s.clearStage = 1
  s.phase = "done"
  assert.equal(
    shouldClear(s, [0.55], false, { postNudgeAgeMinutes: 20, pendingAgeMinutes: 5 }),
    -1,
  )
})

test("after the notice, a cold request clears without waiting", () => {
  const s = createState()
  s.limit = 200_000
  s.used = 150_000
  s.clearStage = 1
  s.phase = "done"
  assert.equal(
    shouldClear(s, [0.55], true, { postNudgeAgeMinutes: 20, pendingAgeMinutes: 0 }),
    1,
  )
})

test("the post-notice move is allowed only once", () => {
  const s = createState()
  s.limit = 200_000
  s.used = 150_000
  s.clearStage = 2 // the post-notice move already advanced the stage
  s.phase = "done"
  assert.equal(
    shouldClear(s, [0.55], true, { postNudgeAgeMinutes: 20, pendingAgeMinutes: 99 }),
    -1,
  )
})

test("postNudgeAgeMinutes 0 keeps the stages closed", () => {
  const s = createState()
  s.limit = 200_000
  s.used = 150_000
  s.clearStage = 1
  s.phase = "done"
  assert.equal(
    shouldClear(s, [0.55], true, { postNudgeAgeMinutes: 0, pendingAgeMinutes: 99 }),
    -1,
  )
})

test("a step that jumps past the arm point still gets its skipped stage", () => {
  const s = createState()
  s.limit = 200_000
  s.used = 150_000
  s.clearStage = 0 // the 55% stage never armed: one step crossed it
  s.phase = "done"
  assert.equal(
    shouldClear(s, [0.55], false, { postNudgeAgeMinutes: 20, pendingAgeMinutes: 25 }),
    0,
  )
})

test("a cold cache arms the next stage five points early", () => {
  const s = createState()
  s.limit = 200_000
  const stages = [0.3, 0.6]
  s.clearStage = 1 // the 30% stage already moved

  s.used = 112_000 // 56%: below 60%, inside the 5% margin
  assert.equal(shouldClear(s, stages), -1)
  assert.equal(shouldClear(s, stages, true), 1)

  s.used = 100_000 // 50%: outside the margin
  assert.equal(shouldClear(s, stages, true), -1)
})

test("a window change resets the clear stage but keeps the watermark", () => {
  const s = createState()
  s.limit = 200_000
  s.clearStage = 1
  s.clearedThrough = "call-7"

  setWindow(s, 1_000_000)

  assert.equal(s.limit, 1_000_000)
  assert.equal(s.clearStage, 0)
  assert.equal(s.clearedThrough, "call-7")

  s.clearStage = 1
  setWindow(s, 1_000_000)
  assert.equal(s.clearStage, 1) // an unchanged window keeps the stage
})

test("the recent suffix stays scaled to the window", () => {
  assert.equal(clearBudget(1_000_000, { keepRecentTokens: 10_000 }).keepRecentChars, 40_000)
  assert.equal(clearBudget(64_000, { keepRecentTokens: 10_000 }).keepRecentChars, 12_800)
})

test("an explicit zero keeps only the absolute floor off", () => {
  assert.deepEqual(clearBudget(1_000_000, { clearAtLeast: 0, clearShare: 0.1, used: 550_000 }), {
    clearAtLeast: 220_000,
    keepRecentChars: 0,
  })
})

test("an unknown context falls back to the absolute floor", () => {
  assert.equal(
    clearBudget(1_000_000, { clearAtLeast: 30_000, clearShare: 0.1, used: 0 }).clearAtLeast,
    30_000,
  )
})

test("an old clearing latch migrates to the 60% stage", () => {
  const old = migrateState({ phase: "idle", cycle: 2, clearing: true, used: 130_000, limit: 200_000 })
  assert.equal(old.clearStage, 2)

  const fresh = migrateState({ phase: "idle", clearing: false })
  assert.equal(fresh.clearStage, 0)

  const current = migrateState({ phase: "idle", clearStage: 2 })
  assert.equal(current.clearStage, 2)
})

test("an old clear watermark above 30% migrates to stage 1", () => {
  const s = migrateState({
    phase: "idle",
    clearing: false,
    clearedThrough: "call-1",
    used: 130_000,
    limit: 200_000,
  })
  assert.equal(s.clearStage, 1)
})

test("the history-marker boundary resets the clear stage and the watermark too", () => {
  const s = createState()
  s.limit = 200_000
  s.phase = "done"
  s.used = 170_000
  s.clearStage = 2
  s.clearedThrough = "call-7"

  // A reload can miss the compaction events; the summary marker is then the
  // only boundary, and it has to perform the same reset.
  beginCycle(s)

  assert.equal(s.cycle, 1)
  assert.equal(s.phase, "idle")
  assert.equal(s.used, 0)
  assert.equal(s.clearStage, 0)
  assert.equal(s.clearedThrough, undefined)
  assert.equal(s.needRefresh, true)
  assert.equal(shouldClear(s, [0.3, 0.6]), -1)
})

test("a session clears at 30 and 60, nudges at 70, and re-arms after compaction", () => {
  const s = createState()
  s.limit = 200_000
  const stages = [0.3, 0.6]

  // 20%: quiet.
  assert.deepEqual(step(s, 40_000), [])
  assert.equal(shouldClear(s, stages), -1)

  // 31%: first clear stage.
  assert.deepEqual(step(s, 62_000), [])
  assert.equal(shouldClear(s, stages), 0)
  s.clearStage = 1

  // 45%: between stages, quiet.
  assert.deepEqual(step(s, 90_000), [])
  assert.equal(shouldClear(s, stages), -1)

  // 61%: second clear stage.
  assert.deepEqual(step(s, 122_000), [])
  assert.equal(shouldClear(s, stages), 1)
  s.clearStage = 2

  // 70%: one nudge; 75%: still quiet until compaction.
  assert.deepEqual(step(s, 140_000), ["steerSynthetic"])
  assert.deepEqual(step(s, 150_000), [])

  // Compaction starts a new cycle: used and the clear stage reset.
  assert.deepEqual(event(s, "compaction.ended"), [])
  assert.equal(s.cycle, 1)
  assert.equal(s.used, 0)
  assert.equal(s.clearStage, 0)

  // The next threshold arms a new nudge.
  assert.deepEqual(step(s, 140_000), ["steerSynthetic"])
})

test("a step during compaction does not arm a nudge", () => {
  const s = createState()
  s.limit = 200_000

  event(s, "compaction.started")
  assert.equal(s.compacting, true)
  assert.deepEqual(step(s, 180_000), [])
  assert.equal(s.phase, "idle")

  event(s, "compaction.ended")
  assert.equal(s.compacting, false)
  assert.deepEqual(step(s, 180_000), ["steerSynthetic"])
})

test("the quality policy clears once at 55% on every window", () => {
  assert.deepEqual(defaultStages(1_000_000), [0.55])
  assert.deepEqual(defaultStages(200_000), [0.55])
  assert.deepEqual(defaultStages(64_000), [0.55])
})

test("a warm clear waits for a share of the live context, not of the window", () => {
  assert.equal(
    clearBudget(1_000_000, {
      used: 550_000,
      clearAtLeast: 30_000,
      keepRecentTokens: 10_000,
      clearShare: 0.1,
    }).clearAtLeast,
    220_000,
  )
  assert.equal(
    clearBudget(200_000, {
      used: 110_000,
      clearAtLeast: 30_000,
      keepRecentTokens: 10_000,
      clearShare: 0.1,
    }).clearAtLeast,
    44_000,
  )
})

test("a cold clear skips the share gate", () => {
  assert.equal(
    clearBudget(
      1_000_000,
      {
        used: 550_000,
        clearAtLeast: 30_000,
        keepRecentTokens: 10_000,
        clearShare: 0.1,
      },
      { cold: true },
    ).clearAtLeast,
    0,
  )
})

test("a configured stage above the derived threshold is clamped at runtime", () => {
  assert.deepEqual(clampStages([0.65], 0.56), [0.56])
  assert.deepEqual(clampStages([0.3, 0.65], 0.56), [0.3, 0.56])
})

test("clearAtLeast 0 keeps the share gate", () => {
  const budget = clearBudget(200_000, { used: 110_000, clearAtLeast: 0, clearShare: 0.1 })
  assert.equal(budget.clearAtLeast, 44_000)
})

test("clearShare 0 disables the share gate", () => {
  const budget = clearBudget(200_000, { used: 110_000, clearAtLeast: 0, clearShare: 0 })
  assert.equal(budget.clearAtLeast, 0)
})
