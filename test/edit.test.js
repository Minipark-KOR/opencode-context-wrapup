import assert from "node:assert/strict"
import test from "node:test"

import {
  CLEAR_MARK,
  OBSOLETE_TEXT,
  clearToolOutputs,
  cycleOf,
  compactionMarker,
  describeInput,
  neutralizeStaleNudges,
  nudgeTag,
  partsOf,
  redactHint,
} from "../src/edit.js"

const output = (chars) => "x".repeat(chars)

const toolPart = (id, chars, input = {}) => ({
  type: "tool",
  tool: "bash",
  callID: `call-${id}`,
  state: { status: "completed", input, output: output(chars), title: "t", metadata: {} },
})

const wrapped = (...parts) => [{ info: { role: "assistant" }, parts }]

test("partsOf accepts both wrapped messages and bare parts", () => {
  assert.equal(partsOf({ parts: [1, 2] }).length, 2)
  assert.equal(partsOf({ content: [1] }).length, 1)
  assert.equal(partsOf({ type: "text", text: "hi" }).length, 1)
  assert.deepEqual(partsOf(undefined), [])
})

test("clearToolOutputs keeps the newest tool results intact", () => {
  const old = toolPart("old", 5000, { command: "cat big.log" })
  const newA = toolPart("a", 5000)
  const newB = toolPart("b", 5000)
  const newC = toolPart("c", 5000)
  const messages = wrapped(old, newA, newB, newC)

  const result = clearToolOutputs(messages, { keepRecent: 3, minChars: 1000 })

  assert.equal(result.cleared, 1)
  assert.ok(result.savedChars > 4000)
  assert.ok(old.state.output.startsWith(CLEAR_MARK))
  assert.match(old.state.output, /command=cat big\.log/)
  for (const part of [newA, newB, newC]) assert.equal(part.state.output.length, 5000)
})

test("keepRecentChars shrinks the kept suffix instead of keeping three large outputs", () => {
  const a = toolPart("a", 10_000)
  const b = toolPart("b", 10_000)
  const c = toolPart("c", 10_000)
  const d = toolPart("d", 10_000)
  const messages = wrapped(a, b, c, d)

  // Count alone would keep 3 results (30k chars); the 25k budget keeps c and d.
  const result = clearToolOutputs(messages, { keepRecent: 3, keepRecentChars: 25_000, minChars: 1000 })

  assert.ok(a.state.output.startsWith(CLEAR_MARK))
  assert.ok(b.state.output.startsWith(CLEAR_MARK))
  assert.equal(c.state.output.length, 10_000)
  assert.equal(d.state.output.length, 10_000)
  assert.equal(result.cleared, 2)
})

test("a newest result over the budget is still kept", () => {
  const old = toolPart("old", 10_000)
  const newest = toolPart("newest", 50_000)
  const messages = wrapped(old, newest)

  const result = clearToolOutputs(messages, { keepRecent: 3, keepRecentChars: 25_000, minChars: 1000 })

  assert.ok(old.state.output.startsWith(CLEAR_MARK))
  assert.equal(newest.state.output.length, 50_000)
  assert.equal(result.cleared, 1)
})

test("clearToolOutputs leaves short outputs and non-completed tools alone", () => {
  const small = toolPart("small", 900)
  const running = toolPart("running", 9000)
  running.state.status = "running"
  const messages = wrapped(small, running)

  // With no keepRecent budget the short/running parts are the only candidates.
  const result = clearToolOutputs(messages, { keepRecent: 0, minChars: 1000 })

  assert.equal(result.cleared, 0)
  assert.equal(small.state.output.length, 900)
  assert.equal(running.state.output.length, 9000)
})

test("clearing is idempotent", () => {
  const old = toolPart("old", 4000)
  const keep = [toolPart("a", 4000), toolPart("b", 4000), toolPart("c", 4000)]
  const messages = wrapped(old, ...keep)

  const first = clearToolOutputs(messages, { keepRecent: 3, minChars: 500 })
  const second = clearToolOutputs(messages, { keepRecent: 3, minChars: 500 })

  assert.equal(first.cleared, 1)
  assert.equal(second.cleared, 0)
  assert.equal(second.savedChars, 0)
})

test("clearToolOutputs reads bare part arrays too", () => {
  const messages = [toolPart("a", 4000), toolPart("b", 4000), toolPart("c", 4000), toolPart("d", 4000)]
  const result = clearToolOutputs(messages, { keepRecent: 1, minChars: 1000 })
  assert.equal(result.cleared, 3)
  assert.equal(messages[3].state.output.length, 4000)
})

test("cycle tags round-trip", () => {
  assert.equal(cycleOf(`${nudgeTag(7)} hello`), 7)
  assert.equal(cycleOf("no tag here"), undefined)
})

test("neutralizeStaleNudges rewrites only older cycles", () => {
  const stale = { type: "text", text: `${nudgeTag(1)} near 70%` }
  const current = { type: "text", text: `${nudgeTag(2)} near 70%` }
  const plain = { type: "text", text: "unrelated" }

  const result = neutralizeStaleNudges(wrapped(stale, current, plain), 2)

  assert.equal(result.neutralized, 1)
  assert.equal(stale.text, OBSOLETE_TEXT)
  assert.equal(stale.synthetic, true)
  assert.match(current.text, /near 70%/)
  assert.equal(plain.text, "unrelated")
})

// The regression: OpenCode renders the summary and the kept ~15k-token tail as
// ONE user message, and that tail quotes the stale nudge. Replacing the whole
// part with the notice deleted the summary and every kept message, so the first
// request after compaction asked the model to continue a task that was no
// longer in context (measured: 171,291 tokens -> 9,208).
test("neutralizeStaleNudges never rewrites a checkpoint that quotes a stale nudge", () => {
  const checkpoint = [
    "<conversation-checkpoint>",
    "The following is a summary and serialized record of earlier conversation.",
    "<summary>",
    "## Objective",
    "- Finish the auth migration.",
    "</summary>",
    "<recent-context>",
    `[User]: ${nudgeTag(0)} [context-wrapup] This session is near 70% of its context window.`,
    "[Assistant]: Checking the callback handler now.",
    "</recent-context>",
    "</conversation-checkpoint>",
  ].join("\n")
  const part = { type: "text", text: checkpoint }

  const result = neutralizeStaleNudges(wrapped(part), 3)

  assert.equal(result.neutralized, 0)
  assert.equal(part.text, checkpoint)
  assert.equal(part.synthetic, undefined)
})

test("neutralizeStaleNudges leaves a tag that is quoted mid-text alone", () => {
  const part = { type: "text", text: `The plugin sent ${nudgeTag(0)} earlier.` }

  const result = neutralizeStaleNudges(wrapped(part), 3)

  assert.equal(result.neutralized, 0)
  assert.match(part.text, /The plugin sent/)
})

test("compactionMarker finds the summary message and its identity", () => {
  const messages = [
    { role: "user", id: "msg_user", content: [{ type: "text", text: "hello" }] },
    {
      role: "user",
      id: "msg_summary",
      metadata: { keepID: "msg_user" },
      content: [{ type: "text", text: "<conversation-checkpoint> Summary of the conversation..." }],
    },
    { role: "assistant", id: "msg_bot", content: [{ type: "text", text: "ok" }] },
  ]

  assert.equal(compactionMarker(messages), "msg_summary")
  assert.equal(compactionMarker([messages[0], messages[2]]), undefined)
  assert.equal(compactionMarker([]), undefined)
})

test("compactionMarker ignores an assistant quoting the sentinel", () => {
  const messages = [
    {
      role: "assistant",
      id: "msg_bot",
      content: [{ type: "text", text: "The stored message starts with <conversation-checkpoint> and ..." }],
    },
  ]

  assert.equal(compactionMarker(messages), undefined)
})

test("compactionMarker keeps the newest summary", () => {
  const summary = (id, text = "<conversation-checkpoint> ...") => ({
    role: "user",
    id,
    content: [{ type: "text", text }],
  })

  assert.equal(compactionMarker([summary("old"), summary("new")]), "new")
})

// The draft is rebuilt from stored history on every request, so each call below
// gets fresh objects, exactly like the real hook.
const draft = (parts) => wrapped(...parts.map(([id, chars]) => toolPart(id, chars)))

test("clearing keeps the settled prefix and only moves the boundary in batches", () => {
  const first = clearToolOutputs(draft([["a", 20000], ["b", 20000], ["c", 5000], ["d", 5000]]), {
    keepRecent: 2,
    minChars: 1000,
    clearAtLeast: 20000,
  })
  assert.equal(first.cleared, 2)
  assert.equal(first.through, "call-b")

  // Same history, one new small result: below the batch size, so the boundary
  // must not move and the prefix stays byte-identical.
  const second = clearToolOutputs(
    draft([["a", 20000], ["b", 20000], ["c", 5000], ["d", 5000], ["e", 3000]]),
    { keepRecent: 2, minChars: 1000, clearAtLeast: 20000, through: first.through },
  )
  assert.equal(second.cleared, 0)
  assert.equal(second.through, "call-b")
  assert.equal(second.pendingChars, 5000)

  // Another batch accumulates: now it is worth breaking the cache once.
  const third = clearToolOutputs(
    draft([["a", 20000], ["b", 20000], ["c", 5000], ["d", 5000], ["e", 3000], ["f", 12000]]),
    { keepRecent: 2, minChars: 1000, clearAtLeast: 10000, through: second.through },
  )
  assert.equal(third.cleared, 2)
  assert.equal(third.through, "call-d")
})

test("a missing watermark (after compaction) restarts the batch", () => {
  const result = clearToolOutputs(draft([["x", 20000], ["y", 20000], ["z", 5000]]), {
    keepRecent: 1,
    minChars: 1000,
    clearAtLeast: 20000,
    through: "call-does-not-exist",
  })
  assert.equal(result.cleared, 2)
  assert.equal(result.through, "call-y")
})

test("the clear hint redacts a bearer token", () => {
  const hint = describeInput({ command: "curl -H 'Authorization: Bearer abc123' https://x" })
  assert.equal(hint.includes("abc123"), false)
  assert.equal(hint.includes("[redacted]"), true)
})

test("the clear hint redacts a password in a URL", () => {
  const hint = describeInput({ url: "https://user:pass@example.com/x" })
  assert.equal(hint.includes("pass"), false)
  assert.equal(hint.includes("[redacted]"), true)
})

test("the clear hint keeps a plain command", () => {
  assert.equal(describeInput({ command: "git status" }), "command=git status")
})
