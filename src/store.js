// Per-session state that survives a plugin reload.
//
// The plugin instance that serves a session can be replaced (server restart, a
// package update, an added or removed plugin). Everything the wrap-up logic
// needs is small and cheap to keep, so it is written next to the diagnostics in
// the data directory instead of living only in memory. Losing it is safe: the
// session simply starts a fresh cycle.

import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"

const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value)

const number = (value, fallback) => (Number.isFinite(value) ? value : fallback)

export function statePath(dir, sessionID) {
  return join(dir, "sessions", `${sessionID}.json`)
}

// Returns only the fields worth restoring, validated, or undefined when there is
// nothing usable on disk (missing, corrupt, or a different shape).
export function loadState(dir, sessionID) {
  try {
    const parsed = JSON.parse(readFileSync(statePath(dir, sessionID), "utf8"))
    if (!isObject(parsed)) return undefined
    const limit = number(parsed.limit, 0)
    return {
      phase: typeof parsed.phase === "string" ? parsed.phase : "idle",
      step: Math.max(0, Math.floor(number(parsed.step, 0))),
      cycle: Math.max(0, Math.floor(number(parsed.cycle, 0))),
      clearing: parsed.clearing === true,
      // Leave an absent field undefined: the migration in logic.js infers the
      // stage from the old latch/watermark. Defaulting to 0 here would skip it.
      clearStage: Number.isFinite(parsed.clearStage)
        ? Math.max(0, Math.floor(parsed.clearStage))
        : undefined,
      compacting: parsed.compacting === true,
      armedAt: Number.isFinite(parsed.armedAt) ? parsed.armedAt : undefined,
      lastPendingChars: Math.max(0, number(parsed.lastPendingChars, 0)),
      lastSavedChars: Math.max(0, number(parsed.lastSavedChars, 0)),
      clearedThrough: typeof parsed.clearedThrough === "string" ? parsed.clearedThrough : undefined,
      used: Math.max(0, number(parsed.used, 0)),
      limit: limit > 0 ? limit : undefined,
      compactionID: typeof parsed.compactionID === "string" ? parsed.compactionID : undefined,
      updatedAt: Math.max(0, number(parsed.updatedAt, 0)),
      pendingSince: Math.max(0, number(parsed.pendingSince, 0)),
      pendingRequests: Math.max(0, Math.floor(number(parsed.pendingRequests, 0))),
    }
  } catch {
    return undefined
  }
}

// Written to a temporary file first so a crash cannot leave half a document
// behind; a failed write only costs the next reload its memory.
export function saveState(dir, sessionID, state) {
  const target = statePath(dir, sessionID)
  const temporary = `${target}.${process.pid}.tmp`
  try {
    mkdirSync(join(dir, "sessions"), { recursive: true })
    writeFileSync(
      temporary,
      JSON.stringify({
        phase: state.phase,
        step: state.step,
        cycle: state.cycle,
        clearing: state.clearing === true,
        clearStage: state.clearStage ?? 0,
        compacting: state.compacting === true,
        armedAt: state.armedAt,
        lastPendingChars: state.lastPendingChars ?? 0,
        lastSavedChars: state.lastSavedChars ?? 0,
        clearedThrough: state.clearedThrough,
        used: state.used,
        limit: state.limit,
        compactionID: state.compactionID,
        updatedAt: Date.now(),
        pendingSince: state.pendingSince,
        pendingRequests: state.pendingRequests,
      }),
    )
    renameSync(temporary, target)
  } catch {
    try {
      unlinkSync(temporary)
    } catch {
      // Nothing to clean up.
    }
  }
}

export function forgetState(dir, sessionID) {
  try {
    unlinkSync(statePath(dir, sessionID))
  } catch {
    // Already gone.
  }
}
