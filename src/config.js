import { homedir } from "node:os"
import { join } from "node:path"

export const DEFAULTS = Object.freeze({
  threshold: 0.7,
  minRemaining: 12_000,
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
  keepRecentTokens: 10_000,
  // Characters that must become eligible before the clearing boundary moves.
  // A move pays the fixed suffix once, then keeps the batch out of every later
  // request; splitting the output into smaller batches reclaims earlier, while
  // a larger batch re-reads less often. 30k suits a 200k window.
  clearAtLeast: 30_000,
  // A warm move must clear at least this share of the live context, so a small
  // batch never pays the cache invalidation. 0 disables the share gate.
  clearShare: 0.1,
  minChars: 2_000,
  toolClearing: true,
  nudges: true,
  language: "en",
  // Generic by default: the plugin cannot know a project's handoff contract.
  // DevForge overrides this with the AGENTS.md §10 5-section/DB instructions.
  handoffHint:
    "Follow the project's handoff protocol. If it defines a handoff document, use it; do not invent a different section list.",
  debug: false,
  stats: true,
})

const ENV_KEYS = {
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
  stats: "CONTEXT_WRAPUP_STATS",
}

const number = (value, fallback) => {
  if (value === undefined || value === null || value === "") return fallback
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : fallback
}

const bool = (value, fallback) => {
  if (value === undefined || value === null || value === "") return fallback
  if (typeof value === "boolean") return value
  return value === "1" || value === "true" || value === "yes"
}

const clamp = (value, low, high) => Math.min(high, Math.max(low, value))

// `clearStages` accepts a JSON array (opencode.jsonc) or a comma-separated
// string (environment). Invalid entries are dropped, the rest are clamped to
// the handoff point, sorted, and de-duplicated so the state machine sees a
// monotonic list.
const parseStages = (value, high) => {
  const raw = Array.isArray(value) ? value : String(value).split(",")
  const stages = raw
    .map((item) => number(item, Number.NaN))
    .filter((item) => Number.isFinite(item))
    .map((item) => clamp(item, 0, high))
    .sort((a, b) => a - b)
  const unique = [...new Set(stages)]
  return unique.length > 0 ? unique : DEFAULTS.clearStages.map((item) => clamp(item, 0, high))
}

export function defaultDataDir(env = process.env) {
  const base = env.XDG_DATA_HOME || join(homedir(), ".local", "share")
  return join(base, "opencode", "context-wrapup")
}

// Options come from `opencode.jsonc`:
//   { "plugins": [{ "package": "...", "options": { "threshold": 0.8 } }] }
// Environment variables are a shortcut for quick experiments.
export function resolveConfig(raw = {}, env = process.env) {
  const source = (key) => {
    if (raw[key] !== undefined) return raw[key]
    const name = ENV_KEYS[key]
    return name ? env[name] : undefined
  }

  // Left undefined unless set: the arm point is derived from the window so a
  // small window keeps a usable runway (see defaultThreshold).
  const explicit = source("threshold")
  const threshold = explicit === undefined || explicit === "" ? undefined : clamp(number(explicit, DEFAULTS.threshold), 0.05, 0.99)
  // Clearing after the nudge would defeat its purpose, so keep every stage at
  // or below the handoff point.
  const high = threshold ?? DEFAULTS.threshold
  const has = (key) =>
    raw[key] !== undefined ||
    (ENV_KEYS[key] !== undefined && env[ENV_KEYS[key]] !== undefined && env[ENV_KEYS[key]] !== "")
  const clearStages = has("clearStages")
    ? parseStages(source("clearStages"), high)
    : has("clearAt")
      ? [clamp(number(source("clearAt"), DEFAULTS.clearAt), 0, high)]
      : undefined
  const hintValue = source("handoffHint")
  const handoffHint =
    typeof hintValue === "string" && hintValue.trim() ? hintValue.trim() : DEFAULTS.handoffHint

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
    dataDir: raw.dataDir || env.CONTEXT_WRAPUP_DATA_DIR || defaultDataDir(env),
  }
}
