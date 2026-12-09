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
// notice queued earlier is stale and must not claim a "near X%" warning again. It also
// must not read as a task of its own: after compaction the task lives in the
// checkpoint, not in this notice.
export const OBSOLETE_TEXT = [
  "[wrapup] (obsolete) This notice was queued before the session was compacted,",
  "so it no longer applies. Do not treat it as the current task and do not mention it.",
  "Continue the work described in the conversation above, or ask the user what to do next.",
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

const SECRET_PATTERNS = [
  /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi,
  /\b(?:token|api[_-]?key|password|secret|authorization)\s*[:=]\s*["']?[^\s"']+/gi,
  /\bsk-[A-Za-z0-9_-]{10,}/g,
  /\bghp_[A-Za-z0-9]{20,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/g,
  /:\/\/[^/\s:@]+:[^/\s@]+@/g,
]

const oneLine = (text, max) => {
  const flat = String(text).replace(/\s+/g, " ").trim()
  return flat.length > max ? `${flat.slice(0, max)}…` : flat
}

// The clear note keeps a hint so the model can re-run the tool. That hint must
// not copy a credential out of the command or URL: the output is cleared, but
// the prompt would still carry the secret.
export function redactHint(text) {
  let out = String(text)
  for (const pattern of SECRET_PATTERNS) out = out.replace(pattern, "[redacted]")
  return out
}

// Keep a small, restorable hint (the command, path or URL) next to the cleared
// marker so the model can re-run the tool instead of guessing what it lost.
export function describeInput(input) {
  if (!input || typeof input !== "object") return ""
  for (const key of INPUT_KEYS) {
    const value = input[key]
    if (typeof value === "string" && value.trim()) {
      return `${key}=${oneLine(redactHint(value), 60)}`
    }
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

// Stable identity for a tool result, used as a watermark so the cleared set
// does not move from one request to the next.
const entryID = (entry) => {
  const part = entry.part
  return part?.id ?? part?.toolCallId ?? part?.callID ?? part?.state?.callID
}

// Replace old tool output with a short, restorable note.
//
// The draft is rebuilt from stored history on every request, so the cleared
// prefix has to be reapplied each time. `through` records the last cleared
// result; only when enough *new* output has become eligible (`clearAtLeast`)
// does the boundary move. Moving it every turn would invalidate the prompt
// cache on every turn for a handful of tokens saved — Anthropic's
// `clear_at_least` exists for exactly this.
export function clearToolOutputs(
  messages,
  { keepRecent = 3, keepRecentChars = 0, minChars = 2000, clearAtLeast = 0, through } = {},
) {
  const results = toolResults(messages)
  let end = Math.max(0, results.length - keepRecent)

  // A move re-reads the whole suffix (`end..`), so three large results cost
  // more than the batch itself. Cap the suffix by size as well as count, but
  // never clear the newest result: the model is about to use it.
  if (keepRecentChars > 0 && results.length > 0) {
    const size = (entry) => {
      const value = readOutput(entry)
      return typeof value === "string" ? value.length : 0
    }
    let kept = 0
    for (let i = end; i < results.length; i += 1) kept += size(results[i])
    while (end < results.length - 1 && kept > keepRecentChars) {
      kept -= size(results[end])
      end += 1
    }
  }

  let start = 0
  if (through !== undefined) {
    const at = results.findIndex((entry) => entryID(entry) === through)
    start = at >= 0 && at < end ? at + 1 : 0
  }

  const rewrite = (entry) => {
    const current = readOutput(entry)
    if (typeof current !== "string") return 0
    if (current.startsWith(CLEAR_MARK) || current.length < minChars) return 0
    const hint = describeInput(entry.input)
    const note = [
      `${CLEAR_MARK} ${entry.name}${hint ? ` ${hint}` : ""}:`,
      `${current.length} chars removed from this request.`,
      "Re-run the tool if you need the output again.",
    ].join(" ")
    writeOutput(entry, note)
    return Math.max(0, current.length - note.length)
  }

  // Reapply the settled prefix without counting it as new savings.
  for (let i = 0; i < start; i += 1) rewrite(results[i])

  const batch = results.slice(start, end)
  const pendingChars = batch.reduce((sum, entry) => {
    const current = readOutput(entry)
    if (typeof current !== "string" || current.startsWith(CLEAR_MARK) || current.length < minChars) return sum
    return sum + current.length
  }, 0)

  const advance = batch.length > 0 && (clearAtLeast <= 0 || pendingChars >= clearAtLeast)
  let cleared = 0
  let savedChars = 0
  if (advance) {
    for (const entry of batch) {
      const saved = rewrite(entry)
      if (saved > 0) {
        cleared += 1
        savedChars += saved
      }
    }
  }

  return {
    cleared,
    savedChars,
    pendingChars: advance ? 0 : pendingChars,
    through: (advance && entryID(batch[batch.length - 1])) || through,
    results: results.length,
  }
}

// OpenCode stores a compaction as a *user* message that wraps the summary, and
// the summary begins with a checkpoint sentinel. That message is the only
// durable evidence a compaction happened: the events are missed when the
// plugin instance is replaced, and the server log records nothing about it.
export const COMPACTION_MARKS = ["<conversation-checkpoint>", "<conversation-summary>"]

// A nudge is a message of its own: the tag leads it. The check is anchored so
// the tag merely *appearing* somewhere does not make a text part a nudge — the
// checkpoint quotes one in its `<recent-context>` tail.
const NUDGE_HEAD = /^\s*\[wrapup:(\d+)\]/

// Neutralise nudges from an older cycle (typically one queued when compaction
// preempted the turn). Only the outgoing request changes, so the persisted
// notice stays available if it is ever needed.
//
// Rewriting must be limited to a part that *is* a nudge. A checkpoint is one
// user message that wraps the summary and the kept tail, and that tail quotes
// the stale nudge, so an unanchored match on the whole part replaced the
// checkpoint — summary and recent work included — with the three-line notice.
// Measured live: the first request after compaction dropped from 171,291
// tokens to 9,208, and the model correctly reported that no task was in context.
export function neutralizeStaleNudges(messages, cycle) {
  let neutralized = 0
  for (const message of messages || []) {
    for (const part of partsOf(message)) {
      if (part?.type !== "text" || typeof part.text !== "string") continue
      if (COMPACTION_MARKS.some((mark) => part.text.includes(mark))) continue
      const head = NUDGE_HEAD.exec(part.text)
      if (!head || Number(head[1]) >= cycle) continue
      part.text = OBSOLETE_TEXT
      part.synthetic = true
      neutralized += 1
    }
  }
  return { neutralized }
}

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
