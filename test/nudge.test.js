import assert from "node:assert/strict"
import test from "node:test"

import { messagesFor, percentOf } from "../src/index.js"

// The notice is the only user-visible output, and it embeds a fraction that now
// depends on the window. A missing argument would default to 70 and silently
// mislabel a 64k session, so the text is pinned here.
test("the English notice quotes the fraction that armed it", () => {
  const text = messagesFor("en").steer(3, 56)
  const lines = text.split("\n")
  assert.equal(lines[0], "[wrapup:3]")
  assert.match(lines[1], /near 56% of its context window/)
  assert.doesNotMatch(text, /78%/)
})

test("the Korean notice quotes the same fraction", () => {
  const text = messagesFor("ko").queue(4, 70)
  // The queue variant is one line, so the tag leads rather than owning a line.
  assert.ok(text.startsWith("[wrapup:4] "))
  assert.match(text, /70%에 가깝고 방금 턴이 끝났습니다/)
})

test("percentOf prefers the recorded arm point", () => {
  assert.equal(percentOf({ armedAt: 0.5625, limit: 200_000 }), 56)
  assert.equal(percentOf({ armedAt: 0.7, limit: 64_000 }), 70)
})

test("percentOf falls back to the window for a restored snapshot", () => {
  assert.equal(percentOf({ limit: 200_000 }), 70)
  assert.equal(percentOf({ limit: 64_000 }), 56)
})

test("the notice carries the configured handoff hint", () => {
  const text = messagesFor("en").steer(1, 70, "Use the 5-section handoff.")
  assert.match(text, /Use the 5-section handoff\./)
})
