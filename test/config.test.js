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
