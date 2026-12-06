// Request-time context editing. Nothing here touches the stored history: the
// session's `context` hook hands us a draft of the outgoing request, so every
// change is visible to the model but restorable afterwards.
//
// The draft uses the AI SDK message shape:
//   { role, content: [{ type: "tool-call", toolCallId, name, input },
//                     { type: "tool-result", id, name, result: { type: "text", value } },
//                     { type: "text", text }] }
// Older runtimes handed OpenCode parts through instead, so both are accepted.

// Default usage share at which old tool output is cleared. Below the wrap-up
// threshold on purpose: reclaiming tokens is the safety net that keeps the
// nudge from being the only thing between the session and compaction.
export const CLEAR_AT = 0.6

export const CLEAR_MARK = "[context-wrapup:cleared]"
export const NUDGE_TAG = "[wrapup:"

// Nudges carry the cycle they belong to. After compaction bumps the cycle, a
// notice queued earlier is stale and must not claim "near 78%" again.
export const OBSOLETE_TEXT = [
  "[wrapup] (obsolete) This notice was queued before the session was compacted,",
  "so it no longer applies. Do not mention it.",
  "Continue with the user's last instruction.",
].join(" ")

export function nudgeTag(cycle) {
  return `${NUDGE_TAG}${cycle}]`
}

export function cycleOf(text) {
  if (typeof text !== "string") return undefined
  const match = /\[wrapup:(\d+)\]/.exec(text)
  return match ? Number(match[1]) : undefined
}

export function partsOf(message) {
  if (!message || typeof message !== "object") return []
  if (Array.isArray(message.parts)) return message.parts
  if (Array.isArray(message.content)) return message.content
  if (typeof message.type === "string") return [message]
  return []
}

const INPUT_KEYS = ["command", "filePath", "path", "pattern", "url", "query", "description", "prompt"]

const oneLine = (text, max) => {
  const flat = String(text).replace(/\s+/g, " ").trim()
  return flat.length > max ? `${flat.slice(0, max)}…` : flat
}

// Keep a small, restorable hint (the command, path or URL) next to the cleared
// marker so the model can re-run the tool instead of guessing what it lost.
export function describeInput(input) {
  if (!input || typeof input !== "object") return ""
  for (const key of INPUT_KEYS) {
    const value = input[key]
    if (typeof value === "string" && value.trim()) return `${key}=${oneLine(value, 60)}`
  }
  return ""
}

const readOutput = (entry) => (entry.legacy ? entry.part.state.output : entry.part.result?.value)

const writeOutput = (entry, text) => {
  if (entry.legacy) {
    entry.part.state.output = text
  } else {
    entry.part.result = { ...entry.part.result, type: "text", value: text }
  }
}

// Every completed tool result in order, paired with the input of its call.
export function toolResults(messages) {
  const calls = new Map()
  const found = []
  for (const message of messages || []) {
    for (const part of partsOf(message)) {
      if (part?.type === "tool-call") {
        const id = part.toolCallId ?? part.id
        if (id) calls.set(id, part.input ?? part.args)
        continue
      }
      if (part?.type === "tool-result") {
        if (typeof part.result?.value !== "string") continue
        found.push({ part, input: calls.get(part.id), name: part.name || part.toolName || "tool" })
        continue
      }
      // Legacy stored-part shape.
      if (part?.type === "tool" && part.state?.status === "completed" && typeof part.state.output === "string") {
        found.push({ part, input: part.state.input, name: part.tool || "tool", legacy: true })
      }
    }
  }
  return found
}

// Replace the output of all but the newest `keepRecent` tool results. The
// mutation is idempotent because the marker is checked first.
export function clearToolOutputs(messages, { keepRecent = 3, minChars = 2000 } = {}) {
  const results = toolResults(messages)
  const targets = results.slice(0, Math.max(0, results.length - keepRecent))
  let cleared = 0
  let skipped = 0
  let savedChars = 0

  for (const entry of targets) {
    const output = readOutput(entry)
    if (output.startsWith(CLEAR_MARK) || output.length < minChars) {
      skipped += 1
      continue
    }
    const hint = describeInput(entry.input)
    const note = [
      `${CLEAR_MARK} ${entry.name}${hint ? ` ${hint}` : ""}:`,
      `${output.length} chars removed from this request.`,
      "Re-run the tool if you need the output again.",
    ].join(" ")
    savedChars += Math.max(0, output.length - note.length)
    writeOutput(entry, note)
    cleared += 1
  }

  return { cleared, skipped, savedChars, results: results.length }
}

// Neutralise nudges from an older cycle (typically one queued when compaction
// preempted the turn). Only the outgoing request changes, so the persisted
// notice stays available if it is ever needed.
export function neutralizeStaleNudges(messages, cycle) {  let neutralized = 0
  for (const message of messages || []) {
    for (const part of partsOf(message)) {
      if (part?.type !== "text" || typeof part.text !== "string") continue
      const found = cycleOf(part.text)
      if (found === undefined || found >= cycle) continue
      part.text = OBSOLETE_TEXT
      part.synthetic = true
      neutralized += 1
    }
  }
  return { neutralized }
}

// OpenCode stores a compaction as a *user* message that wraps the summary, and
// the summary begins with a checkpoint sentinel. That message is the only
// durable evidence a compaction happened: the events are missed when the
// plugin instance is replaced, and the server log records nothing about it.
export const COMPACTION_MARKS = ["<conversation-checkpoint>", "<conversation-summary>"]

// Identity of the newest compaction in the draft, or undefined. Only user
// messages are inspected, so an assistant quoting the sentinel cannot match.
export function compactionMarker(messages) {
  let marker
  for (const message of messages || []) {
    if (message?.role !== "user") continue
    for (const part of partsOf(message)) {
      if (part?.type !== "text" || typeof part.text !== "string") continue
      const head = part.text.slice(0, 200)
      if (!COMPACTION_MARKS.some((mark) => head.includes(mark))) continue
      marker = message.id || part.id || head.slice(0, 64)
    }
  }
  return marker
}
