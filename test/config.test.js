import assert from "node:assert/strict"
import test from "node:test"

import { resolveConfig } from "../src/config.js"
import { isCold } from "../src/logic.js"

test("cold idle defaults to the measured Zen/DeepSeek cache lifetime", () => {
  // 29,121 requests measured: >=99% cache-read through 30 minutes, then 31%
  // missed at 30-40. Anthropic's 5-minute cache opts out explicitly.
  assert.equal(resolveConfig({}, {}).coldIdleMinutes, 30)
})

test("a fresh state or a restored snapshot is not a cold pause", () => {
  assert.equal(isCold(null, 30), false)
  assert.equal(isCold(undefined, 30), false)
  assert.equal(isCold(0.2, 30), false)
  assert.equal(isCold(31, 30), true)
})

test("cold idle accepts the measured Zen/DeepSeek choices", () => {
  for (const minutes of [20, 25, 30, 35]) {
    assert.equal(resolveConfig({ coldIdleMinutes: minutes }, {}).coldIdleMinutes, minutes)
  }
})

test("cold idle reads the environment and clamps", () => {
  assert.equal(resolveConfig({}, { CONTEXT_WRAPUP_COLD_IDLE_MINUTES: "25" }).coldIdleMinutes, 25)
  assert.equal(resolveConfig({ coldIdleMinutes: 0 }, {}).coldIdleMinutes, 1)
  assert.equal(resolveConfig({ coldIdleMinutes: 99_999 }, {}).coldIdleMinutes, 1_440)
})

test("an explicit option wins over the environment", () => {
  const config = resolveConfig(
    { coldIdleMinutes: 30 },
    { CONTEXT_WRAPUP_COLD_IDLE_MINUTES: "20" },
  )
  assert.equal(config.coldIdleMinutes, 30)
})

test("clear stages are left to the window unless configured", () => {
  assert.equal(resolveConfig({}, {}).clearStages, undefined)
})

test("clear stages accept an array, a comma string, and clamp below the handoff", () => {
  assert.deepEqual(resolveConfig({ clearStages: [0.5, 0.2] }, {}).clearStages, [0.2, 0.5])
  assert.deepEqual(
    resolveConfig({}, { CONTEXT_WRAPUP_CLEAR_STAGES: "0.25,0.55" }).clearStages,
    [0.25, 0.55],
  )
  assert.deepEqual(
    resolveConfig({ clearStages: [0.4, 0.9] }, { CONTEXT_WRAPUP_THRESHOLD: "0.7" }).clearStages,
    [0.4, 0.7],
  )
})

test("a legacy clearAt is one stage, not two", () => {
  assert.deepEqual(resolveConfig({ clearAt: 0.5 }, {}).clearStages, [0.5])
  assert.deepEqual(resolveConfig({}, { CONTEXT_WRAPUP_CLEAR_AT: "0.55" }).clearStages, [0.55])
})

test("the post-notice clear defaults on after 20 minutes and can be disabled", () => {
  assert.equal(resolveConfig({}, {}).postNudgeAgeMinutes, 20)
  assert.equal(
    resolveConfig({}, { CONTEXT_WRAPUP_POST_NUDGE_AGE_MINUTES: "45" }).postNudgeAgeMinutes,
    45,
  )
  assert.equal(resolveConfig({ postNudgeAgeMinutes: 0 }, {}).postNudgeAgeMinutes, 0)
  assert.equal(resolveConfig({ postNudgeAgeMinutes: 999 }, {}).postNudgeAgeMinutes, 120)
})

test("handoff hint defaults to the project protocol", () => {
  assert.match(resolveConfig({}, {}).handoffHint, /project's handoff protocol/i)
})

test("handoff hint reads an option and the environment", () => {
  assert.equal(resolveConfig({ handoffHint: "custom" }, {}).handoffHint, "custom")
  assert.equal(resolveConfig({}, { CONTEXT_WRAPUP_HANDOFF_HINT: "env" }).handoffHint, "env")
})

test("the clear share defaults to a tenth of the live context", () => {
  assert.equal(resolveConfig({}, {}).clearShare, 0.1)
  assert.equal(resolveConfig({ clearShare: 0.2 }, {}).clearShare, 0.2)
  assert.equal(resolveConfig({}, { CONTEXT_WRAPUP_CLEAR_SHARE: "0.25" }).clearShare, 0.25)
  assert.equal(resolveConfig({ clearShare: 5 }, {}).clearShare, 1)
})
