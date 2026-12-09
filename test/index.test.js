import assert from "node:assert/strict"
import test from "node:test"
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import plugin from "../src/index.js"
import { CLEAR_MARK } from "../src/edit.js"

const tick = () => new Promise((resolve) => setTimeout(resolve, 20))

function eventQueue() {
  const queue = []
  let wake
  return {
    push(event) {
      queue.push(event)
      wake?.()
      wake = undefined
    },
    async *subscribe({ signal }) {
      while (!signal.aborted) {
        if (queue.length) {
          yield queue.shift()
          continue
        }
        await new Promise((resolve) => {
          wake = resolve
          signal.addEventListener("abort", resolve, { once: true })
        })
      }
    },
  }
}

function ctxFor(dataDir, events, { options = {}, limit = { input: 200_000, context: 200_000 } } = {}) {
  let hook
  const ctx = {
    options: { dataDir, stats: false, debug: false, ...options },
    app: { version: "test" },
    session: {
      get: async () => ({ parentID: null, model: { providerID: "p", id: "m" } }),
      hook: async (name, fn) => {
        hook = fn
        return () => {}
      },
      synthetic: async () => {},
    },
    model: {
      list: async () => [
        { providerID: "p", id: "m", limit },
      ],
    },
    event: { subscribe: events.subscribe },
  }
  return { ctx, hook: () => hook }
}

const toolPart = (id, chars) => ({
  type: "tool",
  tool: "bash",
  callID: `call-${id}`,
  state: { status: "completed", input: { command: `echo ${id}` }, output: "x".repeat(chars) },
})

test("setup migrates an old clearing state to clearStage", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "context-wrapup-"))
  const sessionID = "ses_test"
  await mkdir(join(dataDir, "sessions"), { recursive: true })
  await writeFile(
    join(dataDir, "sessions", `${sessionID}.json`),
    JSON.stringify({ phase: "idle", cycle: 1, clearing: true, used: 1000, limit: 200_000 }),
  )

  const events = eventQueue()
  const { ctx, hook } = ctxFor(dataDir, events)
  const dispose = await plugin.setup(ctx)
  events.push({
    type: "session.step.ended",
    data: { sessionID, tokens: { input: 1 }, finish: "stop" },
  })
  await tick()
  dispose()

  const saved = JSON.parse(
    await readFile(join(dataDir, "sessions", `${sessionID}.json`), "utf8"),
  )
  assert.equal(saved.clearStage, 1)
  assert.equal(typeof hook(), "function")
})

test("the context hook clears at the single point and advances it", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "context-wrapup-"))
  const sessionID = "ses_clear"
  const events = eventQueue()
  const { ctx, hook } = ctxFor(dataDir, events)
  const dispose = await plugin.setup(ctx)
  const contextHook = hook()

  events.push({ type: "session.step.started", data: { sessionID } })
  await tick()
  events.push({
    type: "session.step.ended",
    data: { sessionID, tokens: { input: 120_000 }, finish: "stop" },
  })
  await tick()

  const messages = [
    {
      role: "assistant",
      parts: [
        toolPart("a", 30_000),
        toolPart("b", 30_000),
        toolPart("c", 30_000),
      ],
    },
  ]
  contextHook({ sessionID, messages })

  const cleared = messages[0].parts.filter((part) =>
    part.state.output.startsWith(CLEAR_MARK),
  )
  assert.equal(cleared.length, 2)
  const saved = JSON.parse(
    await readFile(join(dataDir, "sessions", `${sessionID}.json`), "utf8"),
  )
  assert.equal(saved.clearStage, 1)
  dispose()
})

test("a cold request clears a batch below the share gate", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "context-wrapup-"))
  const sessionID = "ses_cold"
  await mkdir(join(dataDir, "sessions"), { recursive: true })
  await writeFile(
    join(dataDir, "sessions", `${sessionID}.json`),
    JSON.stringify({
      phase: "idle",
      step: 1,
      root: true,
      limit: 200_000,
      used: 100_000,
      cycle: 0,
      clearStage: 0,
      updatedAt: Date.now() - 40 * 60_000,
    }),
  )

  const events = eventQueue()
  const { ctx, hook } = ctxFor(dataDir, events)
  const dispose = await plugin.setup(ctx)
  const contextHook = hook()

  const messages = [
    {
      role: "assistant",
      parts: ["a", "b", "c", "d", "e"].map((id) => toolPart(id, 10_000)),
    },
  ]
  contextHook({ sessionID, messages })

  // 20k eligible characters sit below the 40k share gate; a cold request
  // already pays a full read, so it clears them instead of waiting.
  const cleared = messages[0].parts.filter((part) =>
    part.state.output.startsWith(CLEAR_MARK),
  )
  assert.equal(cleared.length, 2)
  const saved = JSON.parse(
    await readFile(join(dataDir, "sessions", `${sessionID}.json`), "utf8"),
  )
  assert.equal(saved.clearStage, 1)
  dispose()
})

test("a dispatch result records the cold flag of the request it follows", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "context-wrapup-"))
  const sessionID = "ses_result"
  const events = eventQueue()
  const { ctx, hook } = ctxFor(dataDir, events)
  ctx.options.stats = true
  const dispose = await plugin.setup(ctx)
  const contextHook = hook()

  events.push({ type: "session.step.started", data: { sessionID } })
  await tick()
  events.push({
    type: "session.step.ended",
    data: { sessionID, tokens: { input: 120_000 }, finish: "stop" },
  })
  await tick()

  const messages = [
    {
      role: "assistant",
      parts: ["a", "b", "c", "d"].map((id) => toolPart(id, 30_000)),
    },
  ]
  contextHook({ sessionID, messages })
  await tick()

  events.push({ type: "session.step.started", data: { sessionID } })
  await tick()
  events.push({
    type: "session.step.ended",
    data: { sessionID, tokens: { input: 60_000 }, finish: "stop" },
  })
  await tick()

  const lines = (await readFile(join(dataDir, "stats.jsonl"), "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
  const result = lines.find((line) => line.kind === "dispatchResult")
  assert.ok(result)
  assert.equal(result.cold, false)
  assert.equal(typeof result.idleMinutes, "number")
  dispose()
})

test("the notice waits for a fresh batch instead of clearing at once", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "context-wrapup-"))
  const sessionID = "ses_nudge"
  const events = eventQueue()
  const synthetic = []
  const { ctx, hook } = ctxFor(dataDir, events)
  ctx.session.synthetic = async (message) => {
    synthetic.push(message)
  }
  const dispose = await plugin.setup(ctx)
  const contextHook = hook()

  events.push({ type: "session.step.started", data: { sessionID } })
  await tick()
  events.push({
    type: "session.step.ended",
    data: { sessionID, tokens: { input: 141_000 }, finish: "stop" },
  })
  await tick()

  assert.equal(synthetic.length, 1)
  assert.match(synthetic[0].text, /70%/)

  const messages = [
    {
      role: "assistant",
      parts: [
        toolPart("a", 20_000),
        toolPart("b", 20_000),
        toolPart("c", 20_000),
        toolPart("d", 20_000),
      ],
    },
  ]
  contextHook({ sessionID, messages })
  const cleared = messages[0].parts.filter((part) =>
    part.state.output.startsWith(CLEAR_MARK),
  )
  assert.equal(cleared.length, 0)
  dispose()
})

test("a declined notice clears a stale batch once, not on every request", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "context-wrapup-"))
  const sessionID = "ses_post_notice"
  await mkdir(join(dataDir, "sessions"), { recursive: true })
  await writeFile(
    join(dataDir, "sessions", `${sessionID}.json`),
    JSON.stringify({
      phase: "done", // the notice fired and the session kept working
      step: 8,
      root: true,
      limit: 200_000,
      used: 100_000,
      cycle: 0,
      clearStage: 1, // the 55% stage already moved
      pendingSince: Date.now() - 25 * 60_000,
      updatedAt: Date.now(),
    }),
  )

  const events = eventQueue()
  const { ctx, hook } = ctxFor(dataDir, events)
  ctx.options.stats = true
  const dispose = await plugin.setup(ctx)
  const contextHook = hook()
  const draft = () => [
    { role: "assistant", parts: ["a", "b", "c", "d", "e"].map((id) => toolPart(id, 20_000)) },
  ]

  const first = draft()
  contextHook({ sessionID, messages: first })
  // 60k eligible characters clear against the 40k share gate; the batch waited
  // 25 minutes past the notice, so this one extra move is allowed.
  assert.equal(
    first[0].parts.filter((part) => part.state.output.startsWith(CLEAR_MARK)).length,
    3,
  )
  const saved = JSON.parse(
    await readFile(join(dataDir, "sessions", `${sessionID}.json`), "utf8"),
  )
  assert.equal(saved.clearStage, 2)

  // The next request replays the cleared prefix but does not move again: the
  // dispatch line records no stage and no new savings.
  const second = draft()
  contextHook({ sessionID, messages: second })
  const dispatches = (await readFile(join(dataDir, "stats.jsonl"), "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
    .filter((line) => line.kind === "dispatch" && line.sessionID === sessionID)
  assert.equal(dispatches.length, 1)
  assert.equal(dispatches[0].stage, 1)
  assert.equal(dispatches[0].cleared, 3)
  const after = JSON.parse(
    await readFile(join(dataDir, "sessions", `${sessionID}.json`), "utf8"),
  )
  assert.equal(after.clearStage, 2)
  dispose()
})

test("a fresh batch after the notice still waits", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "context-wrapup-"))
  const sessionID = "ses_post_notice_fresh"
  await mkdir(join(dataDir, "sessions"), { recursive: true })
  await writeFile(
    join(dataDir, "sessions", `${sessionID}.json`),
    JSON.stringify({
      phase: "done",
      step: 8,
      root: true,
      limit: 200_000,
      used: 100_000,
      cycle: 0,
      clearStage: 1,
      pendingSince: Date.now() - 60_000,
      updatedAt: Date.now(),
    }),
  )

  const events = eventQueue()
  const { ctx, hook } = ctxFor(dataDir, events)
  const dispose = await plugin.setup(ctx)
  const contextHook = hook()
  const messages = [
    { role: "assistant", parts: ["a", "b", "c", "d", "e"].map((id) => toolPart(id, 20_000)) },
  ]
  contextHook({ sessionID, messages })

  const cleared = messages[0].parts.filter((part) =>
    part.state.output.startsWith(CLEAR_MARK),
  )
  assert.equal(cleared.length, 0)
  const saved = JSON.parse(
    await readFile(join(dataDir, "sessions", `${sessionID}.json`), "utf8"),
  )
  assert.equal(saved.clearStage, 1)
  dispose()
})

test("the context hook does not clear while compaction is running", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "context-wrapup-"))
  const sessionID = "ses_compact"
  const events = eventQueue()
  const { ctx, hook } = ctxFor(dataDir, events)
  const dispose = await plugin.setup(ctx)
  const contextHook = hook()

  events.push({ type: "session.step.started", data: { sessionID } })
  await tick()
  events.push({ type: "session.compaction.started", data: { sessionID } })
  await tick()
  // A step during compaction may report a large used count; it must not clear
  // the draft that is being summarised.
  events.push({
    type: "session.step.ended",
    data: { sessionID, tokens: { input: 141_000 }, finish: "stop" },
  })
  await tick()

  const messages = [
    {
      role: "assistant",
      parts: [
        toolPart("a", 20_000),
        toolPart("b", 20_000),
        toolPart("c", 20_000),
        toolPart("d", 20_000),
      ],
    },
  ]
  contextHook({ sessionID, messages })
  const cleared = messages[0].parts.filter((part) =>
    part.state.output.startsWith(CLEAR_MARK),
  )
  assert.equal(cleared.length, 0)
  dispose()
})

test("a step that ends during compaction records its usage once", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "context-wrapup-"))
  const sessionID = "ses_compaction_usage"
  const events = eventQueue()
  const { ctx } = ctxFor(dataDir, events)
  ctx.options.stats = true
  const dispose = await plugin.setup(ctx)

  events.push({ type: "session.compaction.started", data: { sessionID } })
  await tick()
  events.push({
    type: "session.step.ended",
    data: {
      sessionID,
      tokens: { input: 30_000, cacheRead: 300_000, output: 1_200, reasoning: 100 },
    },
  })
  await tick()
  events.push({
    type: "session.step.ended",
    data: { sessionID, tokens: { input: 1, cacheRead: 1, output: 1 } },
  })
  await tick()
  events.push({ type: "session.compaction.ended", data: { sessionID } })
  await tick()

  const lines = (await readFile(join(dataDir, "stats.jsonl"), "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
  const usage = lines.filter((line) => line.kind === "compactionUsage")
  assert.equal(usage.length, 1)
  assert.equal(usage[0].input, 30_000)
  assert.equal(usage[0].cacheRead, 300_000)
  dispose()
})

test("a batch below the context share keeps the stage for a later request", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "context-wrapup-"))
  const sessionID = "ses_small_batch"
  const events = eventQueue()
  const { ctx, hook } = ctxFor(dataDir, events)
  ctx.options.stats = true
  const dispose = await plugin.setup(ctx)
  const contextHook = hook()

  events.push({ type: "session.step.started", data: { sessionID } })
  await tick()
  events.push({
    type: "session.step.ended",
    data: { sessionID, tokens: { input: 120_000 }, finish: "stop" },
  })
  await tick()

  const messages = [
    {
      role: "assistant",
      parts: [
        toolPart("a", 20_000),
        toolPart("b", 20_000),
        toolPart("c", 20_000),
        toolPart("d", 20_000),
      ],
    },
  ]
  contextHook({ sessionID, messages })
  await tick()

  const lines = (await readFile(join(dataDir, "stats.jsonl"), "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
  const dispatch = lines.find((line) => line.kind === "dispatch")
  assert.ok(dispatch)
  assert.equal(dispatch.cleared, 0)
  assert.equal(dispatch.clearShare, 0.1)
  assert.equal(dispatch.clearStage, 0)
  dispose()
})

test("a configured stage above the window's handoff point is clamped, not skipped", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "context-wrapup-"))
  const sessionID = "ses_clamp"
  await mkdir(join(dataDir, "sessions"), { recursive: true })
  await writeFile(
    join(dataDir, "sessions", `${sessionID}.json`),
    JSON.stringify({
      phase: "idle",
      step: 1,
      root: true,
      limit: 64_000,
      used: 36_000,
      cycle: 0,
      clearStage: 0,
      updatedAt: Date.now(),
    }),
  )

  const events = eventQueue()
  const { ctx, hook } = ctxFor(dataDir, events, {
    options: { clearStages: [0.65] },
    limit: { input: 64_000, context: 64_000 },
  })
  const dispose = await plugin.setup(ctx)
  const contextHook = hook()

  const messages = [
    {
      role: "assistant",
      parts: [toolPart("a", 30_000), toolPart("b", 30_000), toolPart("c", 30_000)],
    },
  ]
  contextHook({ sessionID, messages })

  // 36k of 64k is 56.25%; the derived handoff point is 0.5625, below the
  // configured 0.65. Without the runtime clamp the stage would never fire.
  const cleared = messages[0].parts.filter((part) =>
    part.state.output.startsWith(CLEAR_MARK),
  )
  assert.ok(cleared.length > 0)
  const saved = JSON.parse(
    await readFile(join(dataDir, "sessions", `${sessionID}.json`), "utf8"),
  )
  assert.equal(saved.clearStage, 1)
  dispose()
})

test("the cleared prefix stays cleared on the next request", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "context-wrapup-"))
  const sessionID = "ses_prefix"
  const events = eventQueue()
  const { ctx, hook } = ctxFor(dataDir, events)
  const dispose = await plugin.setup(ctx)
  const contextHook = hook()

  const history = () => [
    {
      role: "assistant",
      parts: [toolPart("a", 30_000), toolPart("b", 30_000), toolPart("c", 30_000)],
    },
  ]

  events.push({ type: "session.step.started", data: { sessionID } })
  await tick()
  events.push({
    type: "session.step.ended",
    data: { sessionID, tokens: { input: 120_000 }, finish: "stop" },
  })
  await tick()

  const first = history()
  contextHook({ sessionID, messages: first })
  assert.ok(first[0].parts.some((part) => part.state.output.startsWith(CLEAR_MARK)))

  // The draft is rebuilt from stored history on every request, so the next one
  // arrives with the original output again. The settled prefix must be
  // re-applied; otherwise the clear only lasts a single request.
  const second = history()
  contextHook({ sessionID, messages: second })
  assert.ok(second[0].parts.some((part) => part.state.output.startsWith(CLEAR_MARK)))
  dispose()
})

test("the pending batch is measured before the clear stage", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "context-wrapup-"))
  const sessionID = "ses_pending"
  const events = eventQueue()
  const { ctx, hook } = ctxFor(dataDir, events)
  const dispose = await plugin.setup(ctx)
  const contextHook = hook()

  events.push({ type: "session.step.started", data: { sessionID } })
  await tick()
  events.push({
    type: "session.step.ended",
    data: { sessionID, tokens: { input: 60_000 }, finish: "stop" },
  })
  await tick()

  const messages = [
    {
      role: "assistant",
      parts: [toolPart("a", 30_000), toolPart("b", 30_000), toolPart("c", 30_000)],
    },
  ]
  // 30% of a 200k window: below the 55% stage, so nothing is cleared, but the
  // waiting batch is already visible to the flush-rule telemetry.
  contextHook({ sessionID, messages })

  assert.equal(
    messages[0].parts.some((part) => part.state.output.startsWith(CLEAR_MARK)),
    false,
  )
  const saved = JSON.parse(
    await readFile(join(dataDir, "sessions", `${sessionID}.json`), "utf8"),
  )
  assert.equal(saved.clearStage, 0)
  assert.ok(saved.pendingSince > 0)
  assert.ok(saved.lastPendingChars > 0)
  assert.equal(saved.pendingRequests, 1)
  dispose()
})
