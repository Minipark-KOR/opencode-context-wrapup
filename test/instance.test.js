import assert from "node:assert/strict"
import test from "node:test"

import { claimInstance, installContextHook, releaseInstance, settleInstance } from "../src/instance.js"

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

test("the context hook is installed once and follows the current instance", async () => {
  const h = host()
  let registrations = 0
  let handler
  const register = async (next) => {
    registrations += 1
    handler = next
    return { dispose: async () => {} }
  }

  await installContextHook(register, h)
  await installContextHook(register, h)
  assert.equal(registrations, 1)

  const seen = []
  const first = claimInstance(h)
  first.handleContext = (event) => seen.push(["first", event])
  handler({ sessionID: "a" })

  const second = claimInstance(h)
  second.handleContext = (event) => seen.push(["second", event])
  handler({ sessionID: "b" })

  assert.deepEqual(seen, [
    ["first", { sessionID: "a" }],
    ["second", { sessionID: "b" }],
  ])
})

test("a failed hook install can be retried", async () => {
  const h = host()
  let attempts = 0
  const register = async () => {
    attempts += 1
    if (attempts === 1) throw new Error("no hook support")
    return { dispose: async () => {} }
  }

  assert.equal(await installContextHook(register, h), undefined)
  assert.equal(typeof (await installContextHook(register, h)), "object")
  assert.equal(attempts, 2)
})
