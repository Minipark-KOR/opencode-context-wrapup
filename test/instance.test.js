import assert from "node:assert/strict"
import test from "node:test"

import { claimInstance, contextHookHandler, releaseInstance, settleInstance } from "../src/instance.js"

const host = () => ({})
const slotOf = (h) => h[Symbol.for("opencode-context-wrapup.instance")]

test("a new setup retires the running instance", () => {
  const h = host()
  const first = claimInstance(h)
  let disposed = 0
  settleInstance(first, () => { disposed += 1 }, h)

  const second = claimInstance(h)
  assert.equal(disposed, 1)
  assert.equal(first.active, false)
  assert.equal(second.retiredPrevious, true)
  assert.equal(slotOf(h), second)
})

test("a setup that loses the race disposes itself when it settles", () => {
  const h = host()
  const slow = claimInstance(h) // still starting
  const fast = claimInstance(h) // claimed four milliseconds later

  let slowDisposed = 0
  assert.equal(settleInstance(slow, () => { slowDisposed += 1 }, h), false)
  assert.equal(slowDisposed, 1)
  assert.equal(slotOf(h), fast)

  let fastDisposed = 0
  assert.equal(settleInstance(fast, () => { fastDisposed += 1 }, h), true)
  assert.equal(fastDisposed, 0)
})

test("disposing an old instance leaves the newer slot alone", () => {
  const h = host()
  const first = claimInstance(h)
  settleInstance(first, () => {}, h)
  const second = claimInstance(h)
  settleInstance(second, () => {}, h)

  releaseInstance(first, h)
  assert.equal(slotOf(h), second)
})

test("retiring twice runs the cleanup once", () => {
  const h = host()
  const first = claimInstance(h)
  let disposed = 0
  settleInstance(first, () => { disposed += 1 }, h)

  claimInstance(h)
  claimInstance(h)
  assert.equal(disposed, 1)
})

test("a throwing cleanup does not block the next instance", () => {
  const h = host()
  const first = claimInstance(h)
  settleInstance(first, () => { throw new Error("boom") }, h)

  assert.doesNotThrow(() => claimInstance(h))
  assert.equal(first.active, false)
})

test("a retired instance that never settles is still retired once", () => {
  const h = host()
  const first = claimInstance(h)
  first.retire() // no cleanup yet
  assert.equal(first.active, false)

  let disposed = 0
  settleInstance(first, () => { disposed += 1 }, h)
  assert.equal(disposed, 1)
})

// The registration belongs to the plugin load, and OpenCode tears it down when
// it reloads that plugin. Retiring must not dispose it: both setups of a race
// shared one handler slot, so the loser's dispose removed the winner's hook.
test("retiring leaves the context hook to the server", () => {
  const h = host()
  const first = claimInstance(h)
  settleInstance(first, () => {}, h)
  let disposed = 0
  first.hook = { dispose: () => { disposed += 1 } }

  claimInstance(h)

  assert.equal(disposed, 0)
})

test("the context handler follows the instance that holds the slot", () => {
  const h = host()
  const seen = []

  const first = claimInstance(h)
  settleInstance(first, () => {}, h)
  first.handleContext = (event) => seen.push(["first", event.id])

  // The registration the server keeps from a race can belong to the setup that
  // was just retired; routing through the slot still reaches the winner.
  const keptHandler = contextHookHandler(h)
  const second = claimInstance(h)
  settleInstance(second, () => {}, h)
  second.handleContext = (event) => seen.push(["second", event.id])

  keptHandler({ id: "a" })
  contextHookHandler(h)({ id: "b" })

  assert.deepEqual(seen, [
    ["second", "a"],
    ["second", "b"],
  ])
})

test("a retired instance handles no request", () => {
  const h = host()
  const first = claimInstance(h)
  settleInstance(first, () => {}, h)
  let handled = 0
  first.handleContext = () => { handled += 1 }
  const handler = contextHookHandler(h)

  claimInstance(h) // retires first, no replacement handler yet
  handler({ id: "a" })

  assert.equal(handled, 0)
})

test("two live registrations handle an event once", () => {
  const h = host()
  const token = claimInstance(h)
  settleInstance(token, () => {}, h)
  let handled = 0
  token.handleContext = () => { handled += 1 }

  const event = { id: "a" }
  contextHookHandler(h)(event)
  contextHookHandler(h)(event)

  assert.equal(handled, 1)
})

test("the owner's cleanup disposes its context hook", () => {
  const h = host()
  const token = claimInstance(h)
  settleInstance(token, () => {}, h)
  let disposed = 0
  token.hook = { dispose: () => { disposed += 1 } }

  releaseInstance(token, h)

  assert.equal(disposed, 1)
  assert.equal(slotOf(h), undefined)
})

test("a late cleanup does not dispose the hook a newer instance owns", () => {
  const h = host()
  const first = claimInstance(h)
  settleInstance(first, () => {}, h)
  let firstDisposed = 0
  first.hook = { dispose: () => { firstDisposed += 1 } }

  const second = claimInstance(h)
  settleInstance(second, () => {}, h)
  let secondDisposed = 0
  second.hook = { dispose: () => { secondDisposed += 1 } }

  releaseInstance(first, h)

  assert.equal(firstDisposed, 0)
  assert.equal(secondDisposed, 0)
  assert.equal(slotOf(h), second)
})
