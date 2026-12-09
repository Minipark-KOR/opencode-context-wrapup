import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"

import { forgetState, loadState, saveState, statePath } from "../src/store.js"

const withDir = (run) => {
  const dir = mkdtempSync(join(tmpdir(), "wrapup-store-"))
  try {
    return run(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test("a saved state round-trips", () => {
  withDir((dir) => {
    const state = { phase: "done", step: 4, cycle: 2, used: 161000, limit: 200000, compactionID: "msg_1", clearing: true, clearStage: 1, compacting: false, armedAt: 0.7, lastPendingChars: 12, lastSavedChars: 34, clearedThrough: "call-7", pendingSince: 1796636408312, pendingRequests: 3 }
    saveState(dir, "ses_test", state)

    const loaded = loadState(dir, "ses_test")
    // written by saveState, not part of the logical state
    assert.ok(loaded.updatedAt > 0)
    delete loaded.updatedAt
    assert.deepEqual(loaded, state)
  })
})

test("a session with nothing saved has no state", () => {
  withDir((dir) => {
    assert.equal(loadState(dir, "ses_missing"), undefined)
  })
})

test("a corrupt file is ignored instead of throwing", () => {
  withDir((dir) => {
    saveState(dir, "ses_test", { phase: "idle", step: 0, cycle: 1, used: 0 })
    writeFileSync(statePath(dir, "ses_test"), "{ not json")

    assert.equal(loadState(dir, "ses_test"), undefined)
  })
})

test("an old file without clearStage stays undefined for migration", () => {
  withDir((dir) => {
    mkdirSync(join(dir, "sessions"), { recursive: true })
    writeFileSync(
      statePath(dir, "ses_test"),
      JSON.stringify({
        phase: "idle",
        cycle: 1,
        clearing: false,
        clearedThrough: "call-1",
        used: 130000,
        limit: 200000,
      }),
    )

    const loaded = loadState(dir, "ses_test")
    assert.equal(loaded.clearStage, undefined)
  })
})

test("values are validated and clamped on load", () => {
  withDir((dir) => {
    saveState(dir, "ses_test", {
      phase: 12,
      step: -3,
      cycle: 2.7,
      used: "high",
      limit: 0,
      compactionID: 42,
      pendingSince: -5,
      pendingRequests: -1,
    })

    const loaded = loadState(dir, "ses_test")
    assert.ok(loaded.updatedAt > 0)
    delete loaded.updatedAt
    assert.deepEqual(loaded, {
      phase: "idle",
      step: 0,
      cycle: 2,
      used: 0,
      limit: undefined,
      compactionID: undefined,
      clearing: false,
      clearStage: 0,
      compacting: false,
      armedAt: undefined,
      lastPendingChars: 0,
      lastSavedChars: 0,
      clearedThrough: undefined,
      pendingSince: 0,
      pendingRequests: 0,
    })
  })
})

test("state is written atomically and leaves no temporary file", () => {
  withDir((dir) => {
    saveState(dir, "ses_test", { phase: "idle", step: 0, cycle: 0, used: 0 })
    const raw = readFileSync(statePath(dir, "ses_test"), "utf8")

    assert.equal(JSON.parse(raw).cycle, 0)
    assert.deepEqual(readdirSync(join(dir, "sessions")), ["ses_test.json"])
  })
})

test("forgetting a state is safe when it was never written", () => {
  withDir((dir) => {
    saveState(dir, "ses_test", { phase: "idle", step: 1, cycle: 1, used: 10 })
    forgetState(dir, "ses_test")
    forgetState(dir, "ses_test")

    assert.equal(loadState(dir, "ses_test"), undefined)
  })
})
