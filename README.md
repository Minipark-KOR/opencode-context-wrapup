# opencode-context-wrapup

An [OpenCode](https://opencode.ai) v2 plugin that keeps a long session from
sliding into auto-compaction unnoticed.

- At **70%** of the context window it asks the agent to wrap up: report what it
  finished, then ask the user whether to write a handoff and end the session.
  The point is derived so a small window arms earlier; the notice quotes the
  fraction that actually armed it.
- **Steers** the notice into the running turn when a tool call follows, and
  **queues** it at the turn boundary otherwise.
- At **55%** of the window it moves the clearing boundary: old tool output is
  replaced in the outgoing request, and the cleared prefix is re-applied on
  every later request so it cannot reappear. A warm move rewrites the prompt
  and invalidates the cached prefix, so it only moves when the stale batch is at
  least **10% of the live context**; a cold request (the cache already expired)
  skips that gate and fires five points early. After the wrap-up notice the
  stages close, with one exception: a session that declines the handoff may
  clear one more batch once it has waited 20 minutes (`postNudgeAgeMinutes`).
  Clearing is hygiene, not token payback: measured 2026-12-09, a warm move cost
  3–5 cents, while stale tool output is what degrades focus as the context grows.

Why 70% and not 78%: measured live on a 200k window, auto-compaction fired at
84% (168k). A 78% notice (156k) left 12k tokens, two to four minutes at the
observed burn rate — too little to finish a task and write a handoff. `used`
grows mostly from the model's own reasoning tokens in that zone, which clearing
cannot reclaim, so the notice is the only lever that acts there.
- Resets at compaction; a notice that was queued when compaction preempted the
  turn is neutralised instead of arriving late with a stale "near X%" claim.

Nothing is automatic: the plugin never writes a handoff and never ends a session.
The user decides.

### What a move costs

A clear rewrites the prompt, so the next request pays for the suffix again. The
bill depends on the provider's cache multipliers:

| Provider | Cache read | Cache write | TTL |
|---|---|---|---|
| Anthropic ([docs](https://platform.claude.com/docs/en/build-with-claude/prompt-caching)) | 0.1× (0.025–0.05× on the newest models) | 1.25× (5m), 2× (1h) | 5m / 1h |
| OpenAI ([docs](https://platform.openai.com/docs/guides/prompt-caching)) | 0.1× (0.05× on some models) | 1.25× (30m), 2.5× (12h) | 30m / 12h |
| Gemini 4 ([docs](https://ai.google.dev/gemini-api/docs/caching)) | 0.05× | none | up to 24h, best effort |
| DeepSeek / this gateway ([docs](https://api-docs.deepseek.com/guides/kv_cache)) | 0.02× | none | hours to days |

At 2% a warm move costs a few cents; at 10% it costs five times more, so raise
`clearShare` there. Anthropic's own tool-result clearing recommends the same
shape: clear at least enough tokens that the cache invalidation is worth it
([context editing](https://platform.claude.com/docs/en/build-with-claude/context-editing)).

## Install

```sh
opencode plugin add github:Minipark-KOR/opencode-context-wrapup
```

Or drop the directory into `~/.config/opencode/plugins/`. If you already have a
local copy, remove it first — two plugins with the same id will conflict.

Requires OpenCode **v2.x** (tested with 2.4.2–2.4.5). The plugin imports only `node:*`
builtins, so it also runs where packages cannot be installed.

### Root-owned servers

Some servers deny every package spec (`plugin.use: *` → deny, with an allowlist
for `/etc/opencode/plugins/*`). Deploy the single-file bundle there:

```sh
npm run bundle                 # dist/context-wrapup.js + .sha256
sha256sum -c dist/context-wrapup.js.sha256
```

1. root installs the file as `/etc/opencode/plugins/context-wrapup.js`
2. a user or root config enables it by id: `"plugins": ["context-wrapup"]`

A file in a config directory's `plugins/` folder is loaded directly, so the
single file is enough. A configured **path to a file** is skipped by OpenCode —
only directories are accepted as configured paths. Options still work through
the object form (`{ "package": "/etc/opencode/plugins/context-wrapup.js",
"options": { ... } }`) when the path is allowed by policy.

## Options

`opencode plugin add` writes an entry to `opencode.json(c)`. Replace it with the
object form to pass options:

```jsonc
{
  "plugins": [
    {
      "package": "opencode-context-wrapup",
      "options": {
        "threshold": 0.7,
        "clearStages": [0.55],
        "keepRecent": 3,
        "language": "en"
      }
    }
  ]
}
```

| Option | Default | Meaning |
|---|---|---|
| `threshold` | derived | Share of the window that triggers the notice; omit to derive it from `compaction.buffer` (0.70 on 160k, 200k and 1M windows) |
| `minRemaining` | `12000` | Also trigger when fewer tokens than this remain |
| `clearStages` | `[0.55]` | Window shares at which the clearing boundary may move, one batch per step; the default is a single move at 55% |
| `clearShare` | `0.1` | A warm move must clear at least this share of the live context; `0` disables the gate. It bounds the cache loss; it does not guarantee payback |
| `clearAt` | — | Legacy single-stage override; when set, it replaces `clearStages` |
| `coldIdleMinutes` | `30` | Idle minutes before a request counts as cold; 30 matches the measured Zen/DeepSeek cache lifetime, and Anthropic's 5-minute cache should set `5` |
| `postNudgeAgeMinutes` | `20` | After the wrap-up notice, allow one extra move once the pending batch has waited this long (0 disables it; a cold request skips the wait) |
| `keepRecent` | `3` | Most newest tool results kept verbatim |
| `keepRecentTokens` | `10000` | Size budget (estimated tokens, 4 chars each) for those newest results; the effective suffix is capped at 5% of the window |
| `clearAtLeast` | `30000` | Absolute floor of new characters that must become eligible before the clearing boundary moves; the live-context share above applies on top. `0` drops only this floor, not the share |
| `minChars` | `2000` | Results shorter than this are never cleared |
| `toolClearing` | `true` | Set `false` to keep full tool history |
| `nudges` | `true` | Set `false` to disable the wrap-up notice |
| `language` | `"en"` | `"en"` or `"ko"` for the notice text |
| `handoffHint` | generic | Instruction appended to the wrap-up notice; set it to the project's handoff contract (DevForge: the 5-section `AGENTS.md` §10 handoff) |
| `debug` | `false` | Write `debug.log` in the data directory |
| `stats` | `true` | Write `stats.jsonl` in the data directory |
| `dataDir` | XDG data dir | Override the diagnostics directory |

Environment shortcuts exist for experiments, e.g. `CONTEXT_WRAPUP_THRESHOLD`,
`CONTEXT_WRAPUP_CLEAR_STAGES=0.55`, `CONTEXT_WRAPUP_CLEAR_SHARE=0.1`,
`CONTEXT_WRAPUP_POST_NUDGE_AGE_MINUTES=20`, `CONTEXT_WRAPUP_DEBUG=1`,
`CONTEXT_WRAPUP_LANGUAGE=ko`.

## How it decides

```
idle ──55%──> move the boundary once (warm: ≥10% of the live context)
     ──threshold──┬─ finish = "tool-calls" ─> steer (inside this turn)
                  └─ finish = anything else ─> queue (right after this turn)

(one move per cycle) ──> done: boundary closed until compaction
done ──compaction──> idle: arm again at the next threshold
```

- **A (`steer`)**: delivered before the next model call, so the model can finish
  the current task and ask about the handoff in the same turn.
- **B (`queue`)**: delivered after the turn ends, so the ask happens in the next
  turn.
- **One nudge per cycle**: after A or B the plugin stays quiet until compaction,
  even if the user keeps working.
- **Subagent sessions are ignored.**

## Compaction detection

The plugin needs to know when a compaction happened: the cycle has to advance, and
`used` has to drop to zero before the first request of the new cycle (otherwise
that request would clear tool output based on the old, pre-compaction ratio).

Two independent sources are used:

1. **Events** — `session.compaction.started` / `session.compaction.ended`. Fast,
   and they also reset the phase. They are missed when the plugin instance is
   replaced (server restart, `plugin update`, adding or removing a plugin).
2. **History** — OpenCode stores the compaction as a **user** message whose text
   starts with `<conversation-checkpoint>` and carries the summary. The `context`
   hook sees it on every request, so the plugin compares its message id with the
   one it last recorded. A different id means a new compaction, whether or not the
   events were seen.

`opencode.log` is not a useful source: it records nothing about compaction.

Because both sources can fire for the same compaction, `cycle` is a monotonic
counter rather than an exact count — that is all the stale-nudge check needs.

### Stale notices

A notice queued when compaction preempted the turn is neutralised in the
request instead of arriving late with a stale "near X%" claim. That rewriting has
to be surgical: a checkpoint is **one user message** that wraps the summary and
the ~15k-token tail of recent messages, and that tail quotes the stale nudge.
Replacing the whole text part therefore deletes the summary and the kept tail —
all the previous work — in the first request after compaction. Neutralisation
only rewrites a part that *is* a nudge (its text starts with the tag); a quoted
tag stays as history, where the checkpoint already frames it as "not new
instructions". Measured live: without the guard the first post-compaction
request fell from 171,291 tokens to 9,208, and the model reported that no task
was in context. With the guard, the same session compacted at 152,382 tokens
and the first request of the new cycle carried 34,036 — summary and kept tail
intact, `neutralized=0` on every request after it.

## Saved state

Per-session state (`phase`, `cycle`, `used`, `limit`, `clearStage`, `armedAt`,
`compacting`, last compaction id and last pending/saved sizes) is written to
`sessions/<sessionID>.json` in the data directory, atomically, after every
event and every compaction observation. A reload therefore keeps the cycle, the
window reading, and the clear stage instead of starting blind; if the file is
missing or corrupt, the plugin starts a fresh, safe cycle.

A snapshot from v0.12.x has a boolean `clearing` latch and no `clearStage`. It
is migrated by ratio: a latch at or above 60% becomes stage 2, one below it
stage 1, and a watermark past 30% without a latch stage 1. With the current
single-stage default, stage 2 is already past the end, so that cycle waits for
compaction instead of clearing again.

## Context measurement

```
used   = input + output + reasoning + cache.read + cache.write
window = min(limit.input, limit.context)   (whichever exists)
ratio  = used / window
```

`window` is OpenCode's own compaction window ("the model's input limit, capped
at its context limit"). Using `context` alone is wrong on models whose input
budget is smaller: big-pickle has `input: 160k` and `context: 200k`, so a flat
78% of 200k (156k) would land *after* compaction at 136k, and a flat 70% of
200k would too — which is why the point is derived from the window, not fixed.

The notice is due when `used` reaches the compaction line minus a margin:

```
buffer = max(15% of window, 16000)   // compaction.buffer default, with its floor
margin = max(15% of window, 12000)   // room for the handoff itself
armAt  = window - buffer - margin
```

Giving the margin the same share as the buffer yields 70% for 160k, 200k and 1M
windows — half of the pre-compaction space goes to the wrap-up. Small windows
land earlier still (69% at 100k, 56% at 64k), because the 16k buffer floor is a
much larger share of them.
Set `threshold` explicitly to override.

**If you change `compaction.buffer`, set `threshold` too** — plugins cannot read
the resolved config (the plugin context has no config domain, and `/api/config`
returns only raw files), so the derived point assumes the default. For a
percentage buffer `B`, use `threshold = 1 - B - 0.07` (e.g. `"20%"` → `0.73`,
`"10%"` → `0.83`); for a token buffer, use `1 - (tokens + margin) / window`.

This is the same number and denominator the OpenCode UI shows, including
`reasoning`, which the UI counts towards the window. Omitting it under-reports
by exactly the step's reasoning tokens (seen live: 168,252 counted vs 168,662
shown). The plugin reads per-step tokens from `session.step.ended`. The formula
reproduced the provider's numbers exactly on a compaction step: 226,653 input +
74 output + 351 reasoning + 2,816 cache.read = 229,894, the same value the
plugin reported.

The denominator follows the session's model. `session.model.selected` refreshes
it immediately (and the next step refreshes again, in case the switch had not
been persisted when the event arrived), while `session.execution.succeeded`
refreshes lazily before the next step. Verified live: 200,000 → 1,048,576 →
262,144 across two switches, with `ratio` recomputed from the new window. A
switch is still one step behind in one respect: `used` is the previous model's
reading until the next `step.ended`.

A window switch also resets the clear stage, because the stage is a fraction of
the old window; the `clearedThrough` watermark stays, so already-cleared output
is not cleared again.

## Tool-output clearing

The `context` hook edits the **draft request only**; stored history is untouched.
Completed tool results other than the newest `keepRecent` are replaced with a
short note that keeps a restorable hint (the command, path or URL) so the model
can re-run the tool. The edit is idempotent.

The boundary first moves at 55% of the window (`clearStages`), once per cycle
plus the conditional post-notice move described below. A warm
move rewrites the prompt and invalidates the cached prefix, so it only moves
when the stale batch would remove at least `clearShare` (10%) of the live
context; a batch below the gate keeps its stage and retries on a later request,
and a moved batch advances the stage so the same threshold cannot clear again at
the post-clear ratio. A cold request already pays a full read, so it skips the
gate and fires five points early. After the move the plugin does not move the
boundary again in that cycle, with one exception for a session that declines the
notice (below), but it re-applies the cleared prefix on every request: the draft
is rebuilt from stored history, so skipping that pass would bring the output
back on the next request.

Clearing is hygiene rather than token payback: at a 2% cache-read price a move
costs a few cents, while stale tool output is what degrades focus as the
conversation grows. The gate keeps a warm move from paying a cache invalidation
for a batch too small to matter. (The old 30/45/60 stages were sized by token
payback and cleared three times per cycle; they are gone.)

The cleared set is also **stable between batches**. The first clear is a big
jump; afterwards the plugin records the last cleared result (`clearedThrough`)
and only moves that boundary once `clearAtLeast` new characters have become
eligible. Moving it every turn would rewrite the request prefix and invalidate
the prompt cache for a handful of tokens saved — the reason Anthropic's
`clear_tool_uses` has `clear_at_least`. A missing watermark (after compaction)
restarts the batch.

Both compaction paths share one reset. The history marker matters here: a
reload that missed the events must still drop the previous cycle's clear stage
and watermark, otherwise the new cycle would begin clearing tool output at its
first request instead of at `clearStages[0]`.

A move pays the suffix after the first cleared result at full input and saves
the batch at the provider's cache-read price on every later request. The
balance is the suffix-to-batch ratio, not the batch size alone: at the measured
2% read price, a move repays after `suffix / (0.02 * batch)` requests.
`clearShare` bounds that: with a 10% share the suffix is at most the live
context, so a move repays within `1 / (0.02 * 0.1) = 500` warm requests. The
gate caps the loss; it does not make the move cheap. On a 1M
window a 30% clear of 60-100k tokens re-read ~200k input tokens, so it needed
99-170 warm requests; both observed clears were the session's last request.
Clearing pays when the request is already cold (the full read happens anyway)
or when it avoids compaction, not as a per-request token saving.

The suffix is therefore capped by size as well as count. `keepRecentTokens`
(default 10k, ~40k characters) keeps the newest results verbatim up to that
budget and pushes the rest into the batch, so three large outputs stop inflating
every move. The newest result is always kept even if it alone exceeds the
budget — clearing what the model just received would be worse than the extra
suffix.

That is why the suffix is capped at 5% of the window and why a cold request
drops the floor instead of waiting: a small first batch pays the whole suffix
for little, and a cold request pays that suffix anyway. The stage itself is
55% on every window; a configured stage above the window's derived handoff
point is clamped at runtime, so it cannot sit behind the notice and never fire.

Once the notice fires, the stages close: a cache-invalidating move on a session
that is about to hand off is wasted. A session that declines the handoff and
keeps working is the exception — otherwise it would run from 70% to compaction
without clearing the stale output that degrades it. With `postNudgeAgeMinutes`
(default 20) one more move is allowed once the pending batch has waited that
long, or immediately when the request is cold. It still has to pass the share
gate, and it advances `clearStage` past the last stage, so it happens at most
once per cycle; a step that jumped over 55% gets the stage it skipped.

The plugin also records how long the pending batch has been waiting, starting
at its first request rather than only after 55% (`pendingSince` in the session
state, `pendingAgeMinutes` in `dispatch` lines), and how many requests carried
it (`pendingRequests` / `burstRequests`). The post-notice move is the one rule
that reads the age; the share gate still decides whether the batch is worth the
move. The burst length is recorded for the same reason, and each `dispatch`
line is paired with the `dispatchResult` line for the next step — the request
that actually carries the moved boundary — which reports that step's `input`,
`cacheRead`, `cacheWrite`, and `output`. Together they show whether pending
output sat through a warm window and whether clearing it saved more than the
extra `input` the move cost.

Clearing invalidates the KV-cache prefix from the first cleared result: that one
request shows more `input` and less `cache.read`, while the total context drops.
The draft is deterministic, so later requests re-form the cache.

A long pause can delete the provider cache. Waiting for `clearAt` then puts the
clear on the request *after* the cache has been rebuilt, and the same prefix is
paid for twice (measured live after an overnight pause: 74k extra input tokens).
When the last request is older than `coldIdleMinutes`, the plugin treats it as
cold and clears up to 5 points early.

The right value is the provider's cache lifetime, not a universal constant.
Measuring 29,121 requests (excluding the ones the plugin itself edited, since
those miss by construction) locates the boundary: the median request read at
least 99% of its prompt from cache through 30 minutes of idle, and none of the
23 requests in the 20-30 minute bucket missed. Then 31% missed at 30-40 minutes,
53% at 40-60, 57% at one to two hours and 94% beyond two hours. **30 is that
boundary, so it is the default.** Anthropic's ephemeral cache is 5 minutes;
set `coldIdleMinutes: 5` there, because the default would skip the pre-emptive
clear on a cache that is already gone.

The flag is a small trade in either direction — it moves the clearing window by
5 points (55-60%) — so a wrong value costs about one re-read of the batch and
suffix, not the whole prompt. Erring low pays that read while the cache is
still warm; erring high skips the clear that would have been free because the
request already pays a full read. Measure before changing it: a single clear
looks like a cache expiry, because clearing invalidates the prefix itself.

Turning clearing off mid-session shows what it was carrying. The draft returns
to the full history, so every result the plugin had been hiding comes back at
once: measured live, switching `toolClearing` off restored 222,078 characters
(42 results, four batches) and took `used` from 160,017 to 229,894 (+69,877
tokens, 3.18 characters/token), 115% of the 200k window. OpenCode then
auto-compacted. The previous step was at 79%; compaction is checked after a
step, so one large jump can skip past the 85% line. With clearing on, the same
session had stayed at 156–160k (78–80%) and never compacted. Clearing is not
only a cache optimization: on a long session it is what keeps the sent prompt
below the window while the stored history is much larger.

## Diagnostics

Written to `${XDG_DATA_HOME:-~/.local/share}/opencode/context-wrapup/`:

- `stats.jsonl`: one JSON line per `nudge`, `compaction`, and `dispatch`
  (with `used`, `limit`, `ratio`, `cold`, `idleMinutes` — the pause that earned
  the cold flag — `neutralized`, `cleared`,
  `savedChars`, `pendingChars` — output that is eligible but waiting for the
  next batch — `pendingAgeMinutes` and `burstRequests`, how long that batch has
  waited and how many requests carried it; `stage` / `clearStage` record which
  move armed and how many are done).
  A `dispatch` line is followed by a `dispatchResult` line for the step that
  starts after it (the request that actually carries the moved boundary), with
  that step's `input`, `cacheRead`, `cacheWrite`, and `output`, which is what
  shows the cache miss a move costs, next to `usedBefore` — the size at
  dispatch. It also carries `cold` and `idleMinutes`, the cache state of the
  request before the move, so a result can be priced without guessing whether
  the prefix would have been a cache read. `usedBefore - (input + cacheRead + cacheWrite)` is the drop; it is
  *at least* `savedChars / 3.4`, plus the previous step's own output and
  reasoning, which ride into the next prompt. A drop that is missing or far
  too small means the result did not carry the move and must not be read as its
  cost. The hook runs while that request is being assembled, so the step that
  ends first was sent before the move and is skipped.
  A `compaction` line carries `source: "event" | "history"`; the
  `compaction.started` line also records `usedBefore`, i.e. the ratio the
  session reached before it compacted.
- `sessions/`: the saved per-session state described above.
- `debug.log`: only when `debug` is enabled or the file exists.

## Reloads

OpenCode 2.4.x hot-reloads the config for any CLI command that touches the
server (`plugin list`, `plugin check`, `plugin update`, `reload`): watchers
stop, the plugin is loaded again, watchers start. The previous instance is not
disposed, so its event subscription keeps running — measured live, every
`step.ended` was handled twice after one reload and three times after two more,
for hours. The plugin therefore keeps one instance per process: a new `setup()`
retires the old one through a process-wide slot, and a setup that loses the
race (two loads a few milliseconds apart) disposes itself when it finishes.

The context hook is registered by each load. The server tears a plugin's hooks
down when it reloads it, so a process-wide "already installed" flag outlived
that teardown and left the plugin with no `context` hook at all after its
second reload — measured live, requests kept arriving with no `context` line
while the event loop still ran, so clearing and the stale-notice check silently
stopped. The registered handler resolves the current instance through the slot
at call time, because in a load race the registration the server keeps can
belong to the setup that has just been retired; a retired instance handles
nothing, and an event seen by two live registrations is handled once.

## Limitations

- There is no plugin API to cancel a queued inbox item; late notices are
  neutralised in the request instead, and only when the part is the notice
  itself — never the checkpoint that quotes it.
- `cycle` can advance more than once per compaction (event plus history marker).
  It only ever grows, and that is all the stale check needs.
- Compaction is recognised by the `<conversation-checkpoint>` sentinel in the
  stored summary. If a future version changes that format, the event path still
  works; only the reload-proof path degrades.
- Thresholds assume the default `compaction.buffer` (`"15%"`, at least 16k).
  A different buffer needs a `threshold` override, since the plugin cannot read
  the resolved config.
- Only OpenCode: this is not a Claude Code or Codex plugin.

## Development

```sh
npm test        # node --test, no build step
```

MIT licensed.
