import assert from "node:assert/strict"
import test from "node:test"

import { resolveConfig } from "../src/config.js"

test("cold idle defaults to five minutes for Anthropic", () => {
  assert.equal(resolveConfig({}, {}).coldIdleMinutes, 5)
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
