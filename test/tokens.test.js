import assert from "node:assert/strict"
import test from "node:test"
import { usedTokens } from "../src/tokens.js"

// Regression: the UI showed 168,662 tokens while the plugin counted 168,252.
// The difference was exactly the step's reasoning tokens, which the UI adds.
test("usedTokens counts reasoning as part of the context", () => {
  const tokens = { input: 1174, output: 678, reasoning: 410, cache: { read: 166400, write: 0 } }
  assert.equal(usedTokens(tokens), 168662)
  assert.equal(usedTokens({ ...tokens, reasoning: 0 }), 168252)
})

test("usedTokens tolerates missing pieces", () => {
  assert.equal(usedTokens(undefined), 0)
  assert.equal(usedTokens({}), 0)
  assert.equal(usedTokens({ input: 5, reasoning: undefined, cache: null }), 5)
})
