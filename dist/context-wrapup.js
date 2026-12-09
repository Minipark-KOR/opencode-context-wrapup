// Built from src/ by `npm run bundle`. Verifies with context-wrapup.js.sha256.

// src/index.js
import { appendFileSync, existsSync, mkdirSync as mkdirSync2 } from "node:fs";
import { join as join3 } from "node:path";

// src/logic.js
var THRESHOLD = 0.7;
function windowOf(limit) {
  const input = limit?.input;
  const context = limit?.context;
  if (input > 0 && context > 0) return Math.min(input, context);
  return input > 0 ? input : context;
}
function defaultThreshold(window) {
  if (!window || window <= 0) return THRESHOLD;
  const buffer = Math.max(window * 0.15, 16e3);
  const margin = Math.max(window * 0.15, 12e3);
  return Math.min(0.95, Math.max(0.5, (window - buffer - margin) / window));
}
var MIN_REMAINING = 12e3;
var COLD_MARGIN = 0.05;
function isCold(idleMinutes, thresholdMinutes) {
  return idleMinutes !== null && idleMinutes !== void 0 && idleMinutes > thresholdMinutes;
}
function shouldClear(state, clearStages, cold = false, { postNudgeAgeMinutes = 0, pendingAgeMinutes = 0 } = {}) {
  if (!state.limit || state.limit <= 0) return -1;
  const stages = Array.isArray(clearStages) ? clearStages : [clearStages];
  const done = state.clearStage ?? 0;
  if (state.phase === "done") {
    if (postNudgeAgeMinutes <= 0 || done > stages.length) return -1;
    if (!cold && pendingAgeMinutes < postNudgeAgeMinutes) return -1;
    return Math.min(done, stages.length);
  }
  const ratio = state.used / state.limit;
  for (let i = done; i < stages.length; i += 1) {
    const at = stages[i] - (cold ? COLD_MARGIN : 0);
    if (ratio >= at) return i;
  }
  return -1;
}
function shouldArm(used, limit, threshold = THRESHOLD, minRemaining = MIN_REMAINING) {
  if (!limit || limit <= 0) return false;
  if (used >= limit * threshold) return true;
  return limit - used <= minRemaining;
}
function defaultStages(_window) {
  return [0.55];
}
function clampStages(stages, high) {
  return stages.map((at) => Math.min(at, high)).filter((at) => at > 0);
}
function createState(config = {}) {
  return {
    phase: "idle",
    step: 0,
    root: true,
    limit: void 0,
    used: 0,
    // Bumped on every compaction. Nudges carry the cycle they were sent for,
    // so a notice that survives into a newer cycle can be neutralised.
    cycle: 0,
    needRefresh: true,
    // Clears completed in this cycle. The default is one move at 55%; a
    // configured list can have more. A boolean latch made a second move
    // impossible; keeping the count also makes a window switch resettable
    // (setWindow).
    clearStage: 0,
    // True between compaction.started and compaction.ended. A step that ends
    // while compaction is in flight must not arm a handoff notice.
    compacting: false,
    // Last dispatch's pending/saved, so the nudge line can show what the clear
    // stages were doing when the notice fired.
    lastPendingChars: 0,
    lastSavedChars: 0,
    // Undefined means "derive from the window", so a model switch or a window
    // change does not keep a stale fraction.
    threshold: config.threshold,
    minRemaining: config.minRemaining ?? MIN_REMAINING,
    nudges: config.nudges !== false,
    // Wall-clock of the last persisted change, used to notice an idle gap.
    updatedAt: 0,
    // When tool output first started waiting below `clearAtLeast`, or 0. The age
    // is only recorded (see trackPending): the batch still moves on size alone.
    pendingSince: 0,
    // Dispatches that have carried the current pending batch, reset when it
    // moves. Recorded for the same reason as pendingSince.
    pendingRequests: 0
  };
}
function migrateState(saved, state = createState()) {
  Object.assign(state, saved);
  if (typeof saved.clearStage === "number") return state;
  const ratio = saved.limit > 0 ? saved.used / saved.limit : 0;
  if (saved.clearing) {
    state.clearStage = ratio >= 0.6 ? 2 : 1;
  } else if (saved.clearedThrough && ratio >= 0.3) {
    state.clearStage = 1;
  } else {
    state.clearStage = 0;
  }
  return state;
}
function trackPending(state, { pendingChars = 0, moved = false, now = Date.now() } = {}) {
  if (moved) {
    const pendingAgeMinutes = state.pendingSince ? (now - state.pendingSince) / 6e4 : 0;
    const burstRequests = state.pendingRequests + 1;
    state.pendingSince = 0;
    state.pendingRequests = 0;
    return { pendingAgeMinutes, burstRequests };
  }
  if (pendingChars > 0) {
    if (!state.pendingSince) state.pendingSince = now;
    state.pendingRequests += 1;
    return { pendingAgeMinutes: (now - state.pendingSince) / 6e4, burstRequests: state.pendingRequests };
  }
  state.pendingSince = 0;
  state.pendingRequests = 0;
  return { pendingAgeMinutes: 0, burstRequests: 0 };
}
function beginCycle(state) {
  state.phase = "idle";
  state.cycle += 1;
  state.used = 0;
  state.clearStage = 0;
  state.clearedThrough = void 0;
  state.pendingSince = 0;
  state.pendingRequests = 0;
  state.needRefresh = true;
}
function setWindow(state, limit) {
  const next = limit && limit > 0 ? limit : void 0;
  if (state.limit !== next) state.clearStage = 0;
  state.limit = next;
  return state;
}
function clearBudget(window, { clearAtLeast = 0, keepRecentTokens = 0, clearShare = 0, used = 0 } = {}, { cold = false } = {}) {
  const safe = Number.isFinite(window) && window > 0 ? window : 0;
  const suffixTokens = keepRecentTokens > 0 ? Math.min(keepRecentTokens, Math.round(safe * 0.05)) : 0;
  const shareFloor = used > 0 && clearShare > 0 ? Math.round(used * clearShare) * 4 : 0;
  const floor = cold ? 0 : Math.max(clearAtLeast, shareFloor);
  return {
    clearAtLeast: floor,
    keepRecentChars: suffixTokens * 4
  };
}
function reduce(state, event, actions = []) {
  switch (event.type) {
    case "step.started":
      if (state.needRefresh) {
        state.needRefresh = false;
        actions.push("refresh");
      }
      return actions;
    case "step.ended": {
      state.step += 1;
      state.used = event.used ?? 0;
      if (state.compacting) return actions;
      if (!state.root || !state.nudges) return actions;
      if (state.phase !== "idle") return actions;
      if (!state.limit) {
        state.needRefresh = false;
        actions.push("refresh");
        return actions;
      }
      const threshold = state.threshold ?? defaultThreshold(state.limit);
      if (!shouldArm(state.used, state.limit, threshold, state.minRemaining)) return actions;
      state.phase = "done";
      state.armedAt = threshold;
      actions.push(event.finish === "tool-calls" ? "steerSynthetic" : "queueSynthetic");
      return actions;
    }
    case "execution.succeeded":
      state.needRefresh = true;
      return actions;
    case "model.selected":
      state.needRefresh = true;
      actions.push("refresh");
      return actions;
    case "compaction.started":
      state.compacting = true;
      beginCycle(state);
      return actions;
    case "compaction.ended":
      state.compacting = false;
      beginCycle(state);
      return actions;
    // step.failed / execution.failed / execution.interrupted and anything else
    // neither spend nor refund the cycle.
    default:
      return actions;
  }
}

// src/edit.js
var CLEAR_MARK = "[context-wrapup:cleared]";
var NUDGE_TAG = "[wrapup:";
var OBSOLETE_TEXT = [
  "[wrapup] (obsolete) This notice was queued before the session was compacted,",
  "so it no longer applies. Do not treat it as the current task and do not mention it.",
  "Continue the work described in the conversation above, or ask the user what to do next."
].join(" ");
function nudgeTag(cycle) {
  return `${NUDGE_TAG}${cycle}]`;
}
function partsOf(message) {
  if (!message || typeof message !== "object") return [];
  if (Array.isArray(message.parts)) return message.parts;
  if (Array.isArray(message.content)) return message.content;
  if (typeof message.type === "string") return [message];
  return [];
}
var INPUT_KEYS = ["command", "filePath", "path", "pattern", "url", "query", "description", "prompt"];
var SECRET_PATTERNS = [
  /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi,
  /\b(?:token|api[_-]?key|password|secret|authorization)\s*[:=]\s*["']?[^\s"']+/gi,
  /\bsk-[A-Za-z0-9_-]{10,}/g,
  /\bghp_[A-Za-z0-9]{20,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/g,
  /:\/\/[^/\s:@]+:[^/\s@]+@/g
];
var oneLine = (text, max) => {
  const flat = String(text).replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}\u2026` : flat;
};
function redactHint(text) {
  let out = String(text);
  for (const pattern of SECRET_PATTERNS) out = out.replace(pattern, "[redacted]");
  return out;
}
function describeInput(input) {
  if (!input || typeof input !== "object") return "";
  for (const key of INPUT_KEYS) {
    const value = input[key];
    if (typeof value === "string" && value.trim()) {
      return `${key}=${oneLine(redactHint(value), 60)}`;
    }
  }
  return "";
}
var readOutput = (entry) => entry.legacy ? entry.part.state.output : entry.part.result?.value;
var writeOutput = (entry, text) => {
  if (entry.legacy) {
    entry.part.state.output = text;
  } else {
    entry.part.result = { ...entry.part.result, type: "text", value: text };
  }
};
function toolResults(messages) {
  const calls = /* @__PURE__ */ new Map();
  const found = [];
  for (const message of messages || []) {
    for (const part of partsOf(message)) {
      if (part?.type === "tool-call") {
        const id = part.toolCallId ?? part.id;
        if (id) calls.set(id, part.input ?? part.args);
        continue;
      }
      if (part?.type === "tool-result") {
        if (typeof part.result?.value !== "string") continue;
        found.push({ part, input: calls.get(part.id), name: part.name || part.toolName || "tool" });
        continue;
      }
      if (part?.type === "tool" && part.state?.status === "completed" && typeof part.state.output === "string") {
        found.push({ part, input: part.state.input, name: part.tool || "tool", legacy: true });
      }
    }
  }
  return found;
}
var entryID = (entry) => {
  const part = entry.part;
  return part?.id ?? part?.toolCallId ?? part?.callID ?? part?.state?.callID;
};
function clearToolOutputs(messages, { keepRecent = 3, keepRecentChars = 0, minChars = 2e3, clearAtLeast = 0, through } = {}) {
  const results = toolResults(messages);
  let end = Math.max(0, results.length - keepRecent);
  if (keepRecentChars > 0 && results.length > 0) {
    const size = (entry) => {
      const value = readOutput(entry);
      return typeof value === "string" ? value.length : 0;
    };
    let kept = 0;
    for (let i = end; i < results.length; i += 1) kept += size(results[i]);
    while (end < results.length - 1 && kept > keepRecentChars) {
      kept -= size(results[end]);
      end += 1;
    }
  }
  let start = 0;
  if (through !== void 0) {
    const at = results.findIndex((entry) => entryID(entry) === through);
    start = at >= 0 && at < end ? at + 1 : 0;
  }
  const rewrite = (entry) => {
    const current = readOutput(entry);
    if (typeof current !== "string") return 0;
    if (current.startsWith(CLEAR_MARK) || current.length < minChars) return 0;
    const hint = describeInput(entry.input);
    const note = [
      `${CLEAR_MARK} ${entry.name}${hint ? ` ${hint}` : ""}:`,
      `${current.length} chars removed from this request.`,
      "Re-run the tool if you need the output again."
    ].join(" ");
    writeOutput(entry, note);
    return Math.max(0, current.length - note.length);
  };
  for (let i = 0; i < start; i += 1) rewrite(results[i]);
  const batch = results.slice(start, end);
  const pendingChars = batch.reduce((sum, entry) => {
    const current = readOutput(entry);
    if (typeof current !== "string" || current.startsWith(CLEAR_MARK) || current.length < minChars) return sum;
    return sum + current.length;
  }, 0);
  const advance = batch.length > 0 && (clearAtLeast <= 0 || pendingChars >= clearAtLeast);
  let cleared = 0;
  let savedChars = 0;
  if (advance) {
    for (const entry of batch) {
      const saved = rewrite(entry);
      if (saved > 0) {
        cleared += 1;
        savedChars += saved;
      }
    }
  }
  return {
    cleared,
    savedChars,
    pendingChars: advance ? 0 : pendingChars,
    through: advance && entryID(batch[batch.length - 1]) || through,
    results: results.length
  };
}
var COMPACTION_MARKS = ["<conversation-checkpoint>", "<conversation-summary>"];
var NUDGE_HEAD = /^\s*\[wrapup:(\d+)\]/;
function neutralizeStaleNudges(messages, cycle) {
  let neutralized = 0;
  for (const message of messages || []) {
    for (const part of partsOf(message)) {
      if (part?.type !== "text" || typeof part.text !== "string") continue;
      if (COMPACTION_MARKS.some((mark) => part.text.includes(mark))) continue;
      const head = NUDGE_HEAD.exec(part.text);
      if (!head || Number(head[1]) >= cycle) continue;
      part.text = OBSOLETE_TEXT;
      part.synthetic = true;
      neutralized += 1;
    }
  }
  return { neutralized };
}
function compactionMarker(messages) {
  let marker;
  for (const message of messages || []) {
    if (message?.role !== "user") continue;
    for (const part of partsOf(message)) {
      if (part?.type !== "text" || typeof part.text !== "string") continue;
      const head = part.text.slice(0, 200);
      if (!COMPACTION_MARKS.some((mark) => head.includes(mark))) continue;
      marker = message.id || part.id || head.slice(0, 64);
    }
  }
  return marker;
}

// src/config.js
import { homedir } from "node:os";
import { join } from "node:path";
var DEFAULTS = Object.freeze({
  threshold: 0.7,
  minRemaining: 12e3,
  // Fallback when a configured stage list is empty or invalid. The live default
  // comes from logic.defaultStages: one move at 55%.
  clearStages: [0.55],
  // Legacy single-stage override (CONTEXT_WRAPUP_CLEAR_AT). Kept so an old
  // config or experiment does not silently become two passes.
  clearAt: 0.6,
  // Minutes of idle before a request counts as cold. The flag only widens the
  // clearing window by COLD_MARGIN, so it trades one suffix re-read either way:
  // too short clears into a warm cache, too long skips the clear that would
  // have been free because the request already pays a full read. Measured over
  // 29,121 requests on the Zen/DeepSeek free path: requests were >=99%
  // cache-read through 30 minutes of idle (0 misses in the 20-30 minute
  // bucket), then 31% missed at 30-40 minutes, 53% at 40-60 and 94% beyond two
  // hours. Anthropic's ephemeral cache is 5 minutes and has its own TTL, so
  // set it explicitly there instead of relying on this default.
  coldIdleMinutes: 30,
  // After the notice, the stages are normally closed: the session is about to
  // hand off, so another cache-invalidating clear would be wasted. A session
  // that declines the handoff keeps working, so allow one more move once the
  // pending batch has waited this long. 0 keeps the old behavior.
  postNudgeAgeMinutes: 20,
  keepRecent: 3,
  // Size budget for the newest results that stay verbatim, in estimated
  // tokens (4 chars each). A move re-reads this suffix, so three large outputs
  // can cost more than the batch that triggered the move.
  keepRecentTokens: 1e4,
  // Characters that must become eligible before the clearing boundary moves.
  // A move pays the fixed suffix once, then keeps the batch out of every later
  // request; splitting the output into smaller batches reclaims earlier, while
  // a larger batch re-reads less often. 30k suits a 200k window.
  clearAtLeast: 3e4,
  // A warm move must clear at least this share of the live context, so a small
  // batch never pays the cache invalidation. 0 disables the share gate.
  clearShare: 0.1,
  minChars: 2e3,
  toolClearing: true,
  nudges: true,
  language: "en",
  // Generic by default: the plugin cannot know a project's handoff contract.
  // DevForge overrides this with the AGENTS.md §10 5-section/DB instructions.
  handoffHint: "Follow the project's handoff protocol. If it defines a handoff document, use it; do not invent a different section list.",
  debug: false,
  stats: true
});
var ENV_KEYS = {
  threshold: "CONTEXT_WRAPUP_THRESHOLD",
  minRemaining: "CONTEXT_WRAPUP_MIN_REMAINING",
  clearStages: "CONTEXT_WRAPUP_CLEAR_STAGES",
  clearAt: "CONTEXT_WRAPUP_CLEAR_AT",
  coldIdleMinutes: "CONTEXT_WRAPUP_COLD_IDLE_MINUTES",
  postNudgeAgeMinutes: "CONTEXT_WRAPUP_POST_NUDGE_AGE_MINUTES",
  keepRecent: "CONTEXT_WRAPUP_KEEP_RECENT",
  keepRecentTokens: "CONTEXT_WRAPUP_KEEP_RECENT_TOKENS",
  clearAtLeast: "CONTEXT_WRAPUP_CLEAR_AT_LEAST",
  clearShare: "CONTEXT_WRAPUP_CLEAR_SHARE",
  minChars: "CONTEXT_WRAPUP_MIN_CHARS",
  toolClearing: "CONTEXT_WRAPUP_TOOL_CLEARING",
  nudges: "CONTEXT_WRAPUP_NUDGES",
  language: "CONTEXT_WRAPUP_LANGUAGE",
  handoffHint: "CONTEXT_WRAPUP_HANDOFF_HINT",
  debug: "CONTEXT_WRAPUP_DEBUG",
  stats: "CONTEXT_WRAPUP_STATS"
};
var number = (value, fallback) => {
  if (value === void 0 || value === null || value === "") return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
};
var bool = (value, fallback) => {
  if (value === void 0 || value === null || value === "") return fallback;
  if (typeof value === "boolean") return value;
  return value === "1" || value === "true" || value === "yes";
};
var clamp = (value, low, high) => Math.min(high, Math.max(low, value));
var parseStages = (value, high) => {
  const raw = Array.isArray(value) ? value : String(value).split(",");
  const stages = raw.map((item) => number(item, Number.NaN)).filter((item) => Number.isFinite(item)).map((item) => clamp(item, 0, high)).sort((a, b) => a - b);
  const unique = [...new Set(stages)];
  return unique.length > 0 ? unique : DEFAULTS.clearStages.map((item) => clamp(item, 0, high));
};
function defaultDataDir(env = process.env) {
  const base = env.XDG_DATA_HOME || join(homedir(), ".local", "share");
  return join(base, "opencode", "context-wrapup");
}
function resolveConfig(raw = {}, env = process.env) {
  const source = (key) => {
    if (raw[key] !== void 0) return raw[key];
    const name = ENV_KEYS[key];
    return name ? env[name] : void 0;
  };
  const explicit = source("threshold");
  const threshold = explicit === void 0 || explicit === "" ? void 0 : clamp(number(explicit, DEFAULTS.threshold), 0.05, 0.99);
  const high = threshold ?? DEFAULTS.threshold;
  const has = (key) => raw[key] !== void 0 || ENV_KEYS[key] !== void 0 && env[ENV_KEYS[key]] !== void 0 && env[ENV_KEYS[key]] !== "";
  const clearStages = has("clearStages") ? parseStages(source("clearStages"), high) : has("clearAt") ? [clamp(number(source("clearAt"), DEFAULTS.clearAt), 0, high)] : void 0;
  const hintValue = source("handoffHint");
  const handoffHint = typeof hintValue === "string" && hintValue.trim() ? hintValue.trim() : DEFAULTS.handoffHint;
  return {
    threshold,
    minRemaining: Math.max(0, number(source("minRemaining"), DEFAULTS.minRemaining)),
    clearStages,
    coldIdleMinutes: clamp(number(source("coldIdleMinutes"), DEFAULTS.coldIdleMinutes), 1, 24 * 60),
    postNudgeAgeMinutes: clamp(number(source("postNudgeAgeMinutes"), DEFAULTS.postNudgeAgeMinutes), 0, 120),
    keepRecent: Math.max(0, Math.floor(number(source("keepRecent"), DEFAULTS.keepRecent))),
    keepRecentTokens: Math.max(0, Math.floor(number(source("keepRecentTokens"), DEFAULTS.keepRecentTokens))),
    clearAtLeast: Math.max(0, Math.floor(number(source("clearAtLeast"), DEFAULTS.clearAtLeast))),
    clearShare: clamp(number(source("clearShare"), DEFAULTS.clearShare), 0, 1),
    minChars: Math.max(0, Math.floor(number(source("minChars"), DEFAULTS.minChars))),
    toolClearing: bool(source("toolClearing"), DEFAULTS.toolClearing),
    nudges: bool(source("nudges"), DEFAULTS.nudges),
    language: source("language") === "ko" ? "ko" : "en",
    handoffHint,
    debug: bool(source("debug"), DEFAULTS.debug),
    stats: bool(source("stats"), DEFAULTS.stats),
    dataDir: raw.dataDir || env.CONTEXT_WRAPUP_DATA_DIR || defaultDataDir(env)
  };
}

// src/instance.js
var SLOT = /* @__PURE__ */ Symbol.for("opencode-context-wrapup.instance");
var SEEN = /* @__PURE__ */ Symbol.for("opencode-context-wrapup.context-seen");
function contextHookHandler(host = globalThis) {
  return (event) => {
    const token = host[SLOT];
    if (!token || !token.active || typeof token.handleContext !== "function") return;
    if (event && typeof event === "object") {
      const seen = host[SEEN] || (host[SEEN] = /* @__PURE__ */ new WeakSet());
      if (seen.has(event)) return;
      seen.add(event);
    }
    token.handleContext(event);
  };
}
function claimInstance(host = globalThis) {
  const previous = host[SLOT];
  const token = {
    active: true,
    dispose: void 0,
    // The context hook registered by this load, for the owner's cleanup only.
    hook: void 0,
    // Set when this claim displaced a previous instance, for the debug log.
    retiredPrevious: Boolean(previous),
    retire() {
      if (!this.active) return;
      this.active = false;
      if (typeof this.dispose === "function") {
        try {
          this.dispose();
        } catch {
        }
      }
    }
  };
  host[SLOT] = token;
  if (previous && typeof previous.retire === "function") previous.retire();
  return token;
}
function settleInstance(token, dispose, host = globalThis) {
  token.dispose = dispose;
  if (!token.active) {
    try {
      dispose();
    } catch {
    }
    return false;
  }
  return true;
}
function releaseInstance(token, host = globalThis) {
  token.active = false;
  if (host[SLOT] !== token) return;
  host[SLOT] = void 0;
  if (token.hook && typeof token.hook.dispose === "function") {
    try {
      void token.hook.dispose();
    } catch {
    }
  }
}

// src/store.js
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join as join2 } from "node:path";
var isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
var number2 = (value, fallback) => Number.isFinite(value) ? value : fallback;
function statePath(dir, sessionID) {
  return join2(dir, "sessions", `${sessionID}.json`);
}
function loadState(dir, sessionID) {
  try {
    const parsed = JSON.parse(readFileSync(statePath(dir, sessionID), "utf8"));
    if (!isObject(parsed)) return void 0;
    const limit = number2(parsed.limit, 0);
    return {
      phase: typeof parsed.phase === "string" ? parsed.phase : "idle",
      step: Math.max(0, Math.floor(number2(parsed.step, 0))),
      cycle: Math.max(0, Math.floor(number2(parsed.cycle, 0))),
      clearing: parsed.clearing === true,
      // Leave an absent field undefined: the migration in logic.js infers the
      // stage from the old latch/watermark. Defaulting to 0 here would skip it.
      clearStage: Number.isFinite(parsed.clearStage) ? Math.max(0, Math.floor(parsed.clearStage)) : void 0,
      compacting: parsed.compacting === true,
      armedAt: Number.isFinite(parsed.armedAt) ? parsed.armedAt : void 0,
      lastPendingChars: Math.max(0, number2(parsed.lastPendingChars, 0)),
      lastSavedChars: Math.max(0, number2(parsed.lastSavedChars, 0)),
      clearedThrough: typeof parsed.clearedThrough === "string" ? parsed.clearedThrough : void 0,
      used: Math.max(0, number2(parsed.used, 0)),
      limit: limit > 0 ? limit : void 0,
      compactionID: typeof parsed.compactionID === "string" ? parsed.compactionID : void 0,
      updatedAt: Math.max(0, number2(parsed.updatedAt, 0)),
      pendingSince: Math.max(0, number2(parsed.pendingSince, 0)),
      pendingRequests: Math.max(0, Math.floor(number2(parsed.pendingRequests, 0)))
    };
  } catch {
    return void 0;
  }
}
function saveState(dir, sessionID, state) {
  const target = statePath(dir, sessionID);
  const temporary = `${target}.${process.pid}.tmp`;
  try {
    mkdirSync(join2(dir, "sessions"), { recursive: true });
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
        pendingRequests: state.pendingRequests
      })
    );
    renameSync(temporary, target);
  } catch {
    try {
      unlinkSync(temporary);
    } catch {
    }
  }
}
function forgetState(dir, sessionID) {
  try {
    unlinkSync(statePath(dir, sessionID));
  } catch {
  }
}

// src/tokens.js
function usedTokens(tokens) {
  const t = tokens || {};
  return Number(t.input || 0) + Number(t.output || 0) + Number(t.reasoning || 0) + Number(t.cache?.read || 0) + Number(t.cache?.write || 0);
}

// src/index.js
var EN = {
  steer: (tag, percent = 70, hint = "Follow the project's handoff protocol.") => [
    nudgeTag(tag),
    `[context-wrapup] This session is near ${percent}% of its context window.`,
    "Do not start new work. Finish the task you are on now.",
    "Then, in your final message:",
    "1) briefly report what you just finished,",
    "2) ask the user whether to write the handoff and end the session, or keep working.",
    hint,
    "Do not write the handoff until the user answers."
  ].join("\n"),
  queue: (tag, percent = 70, hint = "Follow the project's handoff protocol.") => [
    nudgeTag(tag),
    `[context-wrapup] This session is near ${percent}% of its context window and the turn just ended.`,
    "In your next message, briefly report the result of the work you just finished,",
    "then ask the user whether to write the handoff and end the session, or keep working.",
    hint,
    "Do not write the handoff until the user answers."
  ].join(" ")
};
var KO = {
  steer: (tag, percent = 70, hint = "\uD504\uB85C\uC81D\uD2B8\uC758 \uD578\uB4DC\uC624\uD504 \uADDC\uC57D\uC744 \uB530\uB974\uC138\uC694.") => [
    nudgeTag(tag),
    `[context-wrapup] \uC774 \uC138\uC158\uC740 \uCEE8\uD14D\uC2A4\uD2B8 \uCC3D\uC758 ${percent}%\uC5D0 \uAC00\uAE5D\uC2B5\uB2C8\uB2E4.`,
    "\uC0C8 \uC791\uC5C5\uC744 \uC2DC\uC791\uD558\uC9C0 \uB9D0\uACE0, \uC9C0\uAE08 \uD558\uB358 \uC791\uC5C5\uC744 \uB05D\uB0B4\uC138\uC694.",
    "\uADF8\uB7F0 \uB2E4\uC74C \uB9C8\uC9C0\uB9C9 \uBA54\uC2DC\uC9C0\uC5D0\uC11C:",
    "1) \uBC29\uAE08 \uB05D\uB0B8 \uC77C\uC744 \uAC04\uB2E8\uD788 \uBCF4\uACE0\uD558\uACE0,",
    "2) \uD578\uB4DC\uC624\uD504\uB97C \uC791\uC131\uD558\uACE0 \uC138\uC158\uC744 \uB05D\uB0BC\uC9C0, \uACC4\uC18D \uC791\uC5C5\uD560\uC9C0 \uC0AC\uC6A9\uC790\uC5D0\uAC8C \uBB3C\uC73C\uC138\uC694.",
    hint,
    "\uC0AC\uC6A9\uC790\uAC00 \uB2F5\uD558\uAE30 \uC804\uC5D0\uB294 \uD578\uB4DC\uC624\uD504\uB97C \uC791\uC131\uD558\uC9C0 \uB9C8\uC138\uC694."
  ].join("\n"),
  queue: (tag, percent = 70, hint = "\uD504\uB85C\uC81D\uD2B8\uC758 \uD578\uB4DC\uC624\uD504 \uADDC\uC57D\uC744 \uB530\uB974\uC138\uC694.") => [
    nudgeTag(tag),
    `[context-wrapup] \uC774 \uC138\uC158\uC740 \uCEE8\uD14D\uC2A4\uD2B8 \uCC3D\uC758 ${percent}%\uC5D0 \uAC00\uAE5D\uACE0 \uBC29\uAE08 \uD134\uC774 \uB05D\uB0AC\uC2B5\uB2C8\uB2E4.`,
    "\uB2E4\uC74C \uBA54\uC2DC\uC9C0\uC5D0\uC11C \uBC29\uAE08 \uB05D\uB0B8 \uC77C\uC758 \uACB0\uACFC\uB97C \uAC04\uB2E8\uD788 \uBCF4\uACE0\uD55C \uB4A4,",
    "\uD578\uB4DC\uC624\uD504\uB97C \uC791\uC131\uD558\uACE0 \uC138\uC158\uC744 \uB05D\uB0BC\uC9C0, \uACC4\uC18D \uC791\uC5C5\uD560\uC9C0 \uC0AC\uC6A9\uC790\uC5D0\uAC8C \uBB3C\uC73C\uC138\uC694.",
    hint,
    "\uC0AC\uC6A9\uC790\uAC00 \uB2F5\uD558\uAE30 \uC804\uC5D0\uB294 \uD578\uB4DC\uC624\uD504\uB97C \uC791\uC131\uD558\uC9C0 \uB9C8\uC138\uC694."
  ].join(" ")
};
var messagesFor = (language) => language === "ko" ? KO : EN;
var percentOf = (s) => Math.round((s.armedAt ?? s.threshold ?? defaultThreshold(s.limit ?? 0)) * 100);
var EVENT_TYPES = [
  "session.step.started",
  "session.step.ended",
  "session.step.failed",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.model.selected",
  "session.compaction.started",
  "session.compaction.ended",
  "session.deleted"
];
var index_default = {
  id: "context-wrapup",
  async setup(ctx) {
    const slot = claimInstance();
    const config = resolveConfig(ctx.options || {});
    const texts = messagesFor(config.language);
    const states = /* @__PURE__ */ new Map();
    const awaiting = /* @__PURE__ */ new Map();
    const startedAt = /* @__PURE__ */ new Map();
    const controller = new AbortController();
    try {
      mkdirSync2(config.dataDir, { recursive: true });
    } catch {
    }
    const debugFile = join3(config.dataDir, "debug.log");
    const statsFile = join3(config.dataDir, "stats.jsonl");
    const debug = (message) => {
      if (!config.debug && !existsSync(debugFile)) return;
      try {
        appendFileSync(debugFile, `${(/* @__PURE__ */ new Date()).toISOString()} ${message}
`);
      } catch {
      }
    };
    const stats = (entry) => {
      if (!config.stats) return;
      try {
        appendFileSync(statsFile, `${JSON.stringify({ t: (/* @__PURE__ */ new Date()).toISOString(), ...entry })}
`);
      } catch {
      }
    };
    debug(`loaded opencode=${ctx.app?.version} dataDir=${config.dataDir}`);
    if (slot.retiredPrevious) debug("retired the previous instance left by a reload");
    const state = (sessionID) => {
      let s = states.get(sessionID);
      if (!s) {
        s = createState({
          threshold: config.threshold,
          minRemaining: config.minRemaining,
          nudges: config.nudges
        });
        const saved = loadState(config.dataDir, sessionID);
        if (saved) {
          migrateState(saved, s);
        }
        states.set(sessionID, s);
      }
      return s;
    };
    const persist = (sessionID, s) => {
      s.updatedAt = Date.now();
      saveState(config.dataDir, sessionID, s);
    };
    const refresh = async (sessionID, s) => {
      try {
        const info = await ctx.session.get({ sessionID });
        s.root = !info.parentID;
        let model;
        if (info.model) {
          const ref = info.model;
          const listed = await ctx.model.list();
          const models = Array.isArray(listed) ? listed : listed?.data ?? [];
          model = models.find(
            (m) => m.providerID === ref.providerID && (m.id === ref.id || m.modelID === ref.id)
          );
        } else {
          const fallback = await ctx.model.default({ directory: info.location?.directory });
          model = fallback?.data ?? fallback;
        }
        const limit = windowOf(model?.limit);
        setWindow(s, limit);
        debug(
          `refresh ${sessionID} root=${s.root} model=${model?.id} context=${model?.limit?.context} input=${model?.limit?.input} window=${s.limit}`
        );
      } catch (error) {
        debug(`refresh failed ${sessionID} ${String(error)}`);
      }
    };
    const synthetic = async (sessionID, delivery, text) => {
      try {
        await ctx.session.synthetic({
          sessionID,
          description: "Context wrap-up",
          delivery,
          resume: true,
          text
        });
      } catch (error) {
        debug(`synthetic failed ${sessionID} ${delivery} ${String(error)}`);
      }
    };
    const run = async (sessionID, s, action) => {
      switch (action) {
        case "refresh":
          await refresh(sessionID, s);
          return persist(sessionID, s);
        case "steerSynthetic":
          stats({ kind: "nudge", sessionID, delivery: "steer", cycle: s.cycle, clearStage: s.clearStage, used: s.used, limit: s.limit, ratio: s.limit ? Number((s.used / s.limit).toFixed(3)) : null, pendingChars: s.lastPendingChars ?? 0, savedChars: s.lastSavedChars ?? 0 });
          return synthetic(sessionID, "steer", texts.steer(s.cycle, percentOf(s), config.handoffHint));
        case "queueSynthetic":
          stats({ kind: "nudge", sessionID, delivery: "queue", cycle: s.cycle, clearStage: s.clearStage, used: s.used, limit: s.limit, ratio: s.limit ? Number((s.used / s.limit).toFixed(3)) : null, pendingChars: s.lastPendingChars ?? 0, savedChars: s.lastSavedChars ?? 0 });
          return synthetic(sessionID, "queue", texts.queue(s.cycle, percentOf(s), config.handoffHint));
        default:
          return void 0;
      }
    };
    const onContext = (event) => {
      const draft = event?.messages;
      if (!Array.isArray(draft)) return;
      const sessionID = event?.sessionID;
      if (!sessionID) return;
      const s = state(sessionID);
      debug(`context ${sessionID} messages=${draft.length} root=${s.root} stage=${s.clearStage} used=${s.used}`);
      const marker = compactionMarker(draft);
      if (marker && marker !== s.compactionID) {
        s.compactionID = marker;
        beginCycle(s);
        s.compacting = false;
        persist(sessionID, s);
        stats({ kind: "compaction", source: "history", sessionID, cycle: s.cycle });
        debug(`compaction observed ${sessionID} cycle=${s.cycle}`);
      }
      const idleMinutes = s.updatedAt ? (Date.now() - s.updatedAt) / 6e4 : null;
      const cold = isCold(idleMinutes, config.coldIdleMinutes);
      const stale = neutralizeStaleNudges(draft, s.cycle);
      let cleared = 0;
      let savedChars = 0;
      let pendingChars = 0;
      let pendingAgeMinutes = 0;
      let burstRequests = 0;
      let stage = -1;
      if (config.toolClearing && s.root && !s.compacting) {
        const high = s.threshold ?? defaultThreshold(s.limit);
        const stages = clampStages(config.clearStages ?? defaultStages(s.limit), high);
        pendingAgeMinutes = s.pendingSince ? (Date.now() - s.pendingSince) / 6e4 : 0;
        stage = shouldClear(s, stages, cold, {
          postNudgeAgeMinutes: config.postNudgeAgeMinutes,
          pendingAgeMinutes
        });
        const wasPendingSince = s.pendingSince;
        const wasPendingRequests = s.pendingRequests;
        const budget = clearBudget(
          s.limit,
          {
            clearAtLeast: config.clearAtLeast,
            keepRecentTokens: config.keepRecentTokens,
            clearShare: config.clearShare,
            used: s.used
          },
          { cold }
        );
        const result = clearToolOutputs(draft, {
          keepRecent: config.keepRecent,
          keepRecentChars: budget.keepRecentChars,
          minChars: config.minChars,
          clearAtLeast: stage >= 0 ? budget.clearAtLeast : Number.POSITIVE_INFINITY,
          through: s.clearedThrough
        });
        cleared = result.cleared;
        savedChars = result.savedChars;
        pendingChars = result.pendingChars;
        const tracked = trackPending(s, { pendingChars, moved: cleared > 0 });
        pendingAgeMinutes = tracked.pendingAgeMinutes;
        burstRequests = tracked.burstRequests;
        s.lastPendingChars = pendingChars;
        s.lastSavedChars = savedChars;
        if (cleared > 0) {
          s.clearStage = Math.max(s.clearStage ?? 0, stage + 1);
        }
        if (result.through !== s.clearedThrough || s.pendingSince !== wasPendingSince || s.pendingRequests !== wasPendingRequests || cleared > 0) {
          s.clearedThrough = result.through;
          persist(sessionID, s);
        }
      }
      if (stale.neutralized || cleared || pendingChars || stage >= 0) {
        const age = Number(pendingAgeMinutes.toFixed(1));
        stats({ kind: "dispatch", sessionID, cycle: s.cycle, used: s.used, limit: s.limit, ratio: s.limit ? Number((s.used / s.limit).toFixed(3)) : null, cold, idleMinutes: idleMinutes === null ? null : Number(idleMinutes.toFixed(1)), neutralized: stale.neutralized, stage: stage >= 0 ? stage : null, clearStage: s.clearStage, cleared, savedChars, pendingChars, clearShare: config.clearShare, pendingAgeMinutes: age, burstRequests });
        awaiting.set(sessionID, { cycle: s.cycle, used: s.used, cleared, savedChars, pendingChars, pendingAgeMinutes: age, burstRequests, stage: stage >= 0 ? stage : null, clearStage: s.clearStage, cold, idleMinutes: idleMinutes === null ? null : Number(idleMinutes.toFixed(1)), at: Date.now() });
        debug(`dispatch ${sessionID} cycle=${s.cycle} cold=${cold} idle=${idleMinutes === null ? "-" : idleMinutes.toFixed(1)}m stale=${stale.neutralized} stage=${stage} clearStage=${s.clearStage} cleared=${cleared} saved=${savedChars} pending=${pendingChars} pendingAge=${age}m burst=${burstRequests}`);
      }
    };
    slot.handleContext = onContext;
    const dispose = () => {
      controller.abort();
    };
    if (!settleInstance(slot, dispose)) return () => {
    };
    try {
      slot.hook = await ctx.session.hook("context", contextHookHandler());
      debug("context hook installed");
    } catch (error) {
      debug(`context hook unavailable ${String(error)}`);
    }
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({ signal: controller.signal, types: EVENT_TYPES })) {
          const sessionID = event.data?.sessionID;
          if (!sessionID) continue;
          const type = event.type.replace(/^session\./, "");
          if (type === "deleted") {
            states.delete(sessionID);
            awaiting.delete(sessionID);
            startedAt.delete(sessionID);
            forgetState(config.dataDir, sessionID);
            continue;
          }
          if (type === "step.started") startedAt.set(sessionID, Date.now());
          const s = state(sessionID);
          try {
            const used = usedTokens(event.data?.tokens);
            const finish = event.data?.finish;
            const before = s.used;
            const actions = reduce(s, { type, used, finish });
            persist(sessionID, s);
            debug(`${type} ${sessionID} used=${used} finish=${finish} -> ${actions.join(",") || "none"}`);
            if (type.startsWith("compaction.")) {
              stats({ kind: "compaction", source: "event", sessionID, type, cycle: s.cycle, usedBefore: before, limit: s.limit });
            }
            if (type === "step.ended") {
              if (s.compacting && s.compactionUsageCycle !== s.cycle) {
                s.compactionUsageCycle = s.cycle;
                const t = event.data?.tokens || {};
                stats({
                  kind: "compactionUsage",
                  sessionID,
                  cycle: s.cycle,
                  used,
                  input: t.input ?? 0,
                  cacheRead: t.cacheRead ?? 0,
                  cacheWrite: t.cacheWrite ?? 0,
                  output: t.output ?? 0,
                  reasoning: t.reasoning ?? 0
                });
              }
              const sent = awaiting.get(sessionID);
              if (sent && (startedAt.get(sessionID) || 0) > sent.at) {
                awaiting.delete(sessionID);
                if (Date.now() - sent.at < 5 * 6e4) {
                  const t = event.data?.tokens || {};
                  stats({
                    kind: "dispatchResult",
                    sessionID,
                    cycle: sent.cycle,
                    // The pre-move size, so the drop is visible in this line
                    // instead of requiring a join with the `dispatch` line that
                    // carries it. A result whose total did not fall by roughly
                    // `savedChars / 3.4` belongs to a step sent before the move.
                    usedBefore: sent.used,
                    cleared: sent.cleared,
                    savedChars: sent.savedChars,
                    pendingChars: sent.pendingChars,
                    pendingAgeMinutes: sent.pendingAgeMinutes,
                    burstRequests: sent.burstRequests,
                    stage: sent.stage,
                    clearStage: sent.clearStage,
                    // The cache state of the request before the move: without it
                    // the result line cannot be priced (a warm read costs 2% of
                    // the input it replaced).
                    cold: sent.cold,
                    idleMinutes: sent.idleMinutes,
                    input: Number(t.input || 0),
                    cacheRead: Number(t.cache?.read || 0),
                    cacheWrite: Number(t.cache?.write || 0),
                    output: Number(t.output || 0) + Number(t.reasoning || 0)
                  });
                }
              }
            }
            for (const action of actions) await run(sessionID, s, action);
          } catch (error) {
            debug(`handler error ${type} ${sessionID} ${String(error)}`);
          }
        }
      } catch (error) {
        debug(`loop ended ${String(error)}`);
      }
    })();
    return () => {
      releaseInstance(slot);
      dispose();
    };
  }
};
export {
  index_default as default,
  messagesFor,
  percentOf
};
