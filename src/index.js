import { appendFileSync, existsSync, mkdirSync } from "node:fs"
import { join } from "node:path"

import { beginCycle, clampStages, clearBudget, createState, defaultStages, defaultThreshold, isCold, migrateState, reduce, setWindow, shouldClear, trackPending, windowOf } from "./logic.js"
import { clearToolOutputs, compactionMarker, neutralizeStaleNudges, nudgeTag } from "./edit.js"
import { resolveConfig } from "./config.js"
import { claimInstance, contextHookHandler, releaseInstance, settleInstance } from "./instance.js"
import { forgetState, loadState, saveState } from "./store.js"
import { usedTokens } from "./tokens.js"

const EN = {
  steer: (tag, percent = 70, hint = "Follow the project's handoff protocol.") =>
    [
      nudgeTag(tag),
      `[context-wrapup] This session is near ${percent}% of its context window.`,
      "Do not start new work. Finish the task you are on now.",
      "Then, in your final message:",
      "1) briefly report what you just finished,",
      "2) ask the user whether to write the handoff and end the session, or keep working.",
      hint,
      "Do not write the handoff until the user answers.",
    ].join("\n"),
  queue: (tag, percent = 70, hint = "Follow the project's handoff protocol.") =>
    [
      nudgeTag(tag),
      `[context-wrapup] This session is near ${percent}% of its context window and the turn just ended.`,
      "In your next message, briefly report the result of the work you just finished,",
      "then ask the user whether to write the handoff and end the session, or keep working.",
      hint,
      "Do not write the handoff until the user answers.",
    ].join(" "),
}

const KO = {
  steer: (tag, percent = 70, hint = "프로젝트의 핸드오프 규약을 따르세요.") =>
    [
      nudgeTag(tag),
      `[context-wrapup] 이 세션은 컨텍스트 창의 ${percent}%에 가깝습니다.`,
      "새 작업을 시작하지 말고, 지금 하던 작업을 끝내세요.",
      "그런 다음 마지막 메시지에서:",
      "1) 방금 끝낸 일을 간단히 보고하고,",
      "2) 핸드오프를 작성하고 세션을 끝낼지, 계속 작업할지 사용자에게 물으세요.",
      hint,
      "사용자가 답하기 전에는 핸드오프를 작성하지 마세요.",
    ].join("\n"),
  queue: (tag, percent = 70, hint = "프로젝트의 핸드오프 규약을 따르세요.") =>
    [
      nudgeTag(tag),
      `[context-wrapup] 이 세션은 컨텍스트 창의 ${percent}%에 가깝고 방금 턴이 끝났습니다.`,
      "다음 메시지에서 방금 끝낸 일의 결과를 간단히 보고한 뒤,",
      "핸드오프를 작성하고 세션을 끝낼지, 계속 작업할지 사용자에게 물으세요.",
      hint,
      "사용자가 답하기 전에는 핸드오프를 작성하지 마세요.",
    ].join(" "),
}

export const messagesFor = (language) => (language === "ko" ? KO : EN)

// The notice quotes the fraction that armed it. `armedAt` is recorded by the
// state machine when it fires; the derived value covers a state restored from a
// snapshot written by an older version, which has no `armedAt`.
export const percentOf = (s) => Math.round((s.armedAt ?? s.threshold ?? defaultThreshold(s.limit ?? 0)) * 100)

const EVENT_TYPES = [
  "session.step.started",
  "session.step.ended",
  "session.step.failed",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.model.selected",
  "session.compaction.started",
  "session.compaction.ended",
  "session.deleted",
]

// Token accounting lives in ./tokens.js so the UI-parity rule is tested.

// A plain object, not `Plugin.define(...)`: that helper is an identity function,
// and importing `@opencode/plugin` fails when the plugin is installed from a
// config directory (measured on 2.4.2: ERR_MODULE_NOT_FOUND), which is the only
// install channel a root-owned server config allows.
export default {
  id: "context-wrapup",
  async setup(ctx) {
    // Claim the process-wide slot before anything awaits: a reload can start a
    // second setup a few milliseconds later, and only the newest may run.
    const slot = claimInstance()
    const config = resolveConfig(ctx.options || {})
    const texts = messagesFor(config.language)
    const states = new Map()
    // Dispatch -> the step it affects. The context hook runs while the next
    // request is assembled, a few milliseconds *before* the step that just
    // completed reports its tokens, so the step that ends first was sent
    // before the move. Measured live: dispatch at 10:25:24.330 with
    // cleared=20, the step ending 3ms later reported 120,377 tokens (no clear),
    // and the next step reported 96,296. Pair only with a step that started
    // after the dispatch.
    const awaiting = new Map()
    const startedAt = new Map()
    const controller = new AbortController()

    try {
      mkdirSync(config.dataDir, { recursive: true })
    } catch {
      // A read-only data dir only disables diagnostics.
    }
    const debugFile = join(config.dataDir, "debug.log")
    const statsFile = join(config.dataDir, "stats.jsonl")

    const debug = (message) => {
      if (!config.debug && !existsSync(debugFile)) return
      try {
        appendFileSync(debugFile, `${new Date().toISOString()} ${message}\n`)
      } catch {
        // Diagnostics must never break the plugin.
      }
    }
    const stats = (entry) => {
      if (!config.stats) return
      try {
        appendFileSync(statsFile, `${JSON.stringify({ t: new Date().toISOString(), ...entry })}\n`)
      } catch {
        // Observability must never break the plugin.
      }
    }

    debug(`loaded opencode=${ctx.app?.version} dataDir=${config.dataDir}`)
    if (slot.retiredPrevious) debug("retired the previous instance left by a reload")

    const state = (sessionID) => {
      let s = states.get(sessionID)
      if (!s) {
        s = createState({
          threshold: config.threshold,
          minRemaining: config.minRemaining,
          nudges: config.nudges,
        })
        // A reload must not reset the cycle (late nudges would stop being
        // neutralised) or forget that this window was already nearly full.
        const saved = loadState(config.dataDir, sessionID)
        if (saved) {
          migrateState(saved, s)
        }
        states.set(sessionID, s)
      }
      return s
    }

    const persist = (sessionID, s) => {
      s.updatedAt = Date.now()
      saveState(config.dataDir, sessionID, s)
    }

    // Resolve the context window once per turn. A model switch changes it, so a
    // spent cycle / compaction sets needRefresh again.
    const refresh = async (sessionID, s) => {
      try {
        const info = await ctx.session.get({ sessionID })
        s.root = !info.parentID

        let model
        if (info.model) {
          const ref = info.model
          const listed = await ctx.model.list()
          const models = Array.isArray(listed) ? listed : listed?.data ?? []
          model = models.find(
            (m) => m.providerID === ref.providerID && (m.id === ref.id || m.modelID === ref.id),
          )
        } else {
          const fallback = await ctx.model.default({ directory: info.location?.directory })
          model = fallback?.data ?? fallback
        }

        // Match OpenCode's own window: the input limit capped at the context
        // limit. Using context alone puts the notice after compaction on models
        // whose input budget is smaller (big-pickle: 160k of 200k).
        const limit = windowOf(model?.limit)
        // A model switch changes the denominator; reset the clear stage with it.
        setWindow(s, limit)
        debug(
          `refresh ${sessionID} root=${s.root} model=${model?.id} ` +
            `context=${model?.limit?.context} input=${model?.limit?.input} window=${s.limit}`,
        )
      } catch (error) {
        debug(`refresh failed ${sessionID} ${String(error)}`)
      }
    }

    const synthetic = async (sessionID, delivery, text) => {
      try {
        await ctx.session.synthetic({
          sessionID,
          description: "Context wrap-up",
          delivery,
          resume: true,
          text,
        })
      } catch (error) {
        debug(`synthetic failed ${sessionID} ${delivery} ${String(error)}`)
      }
    }

    const run = async (sessionID, s, action) => {
      switch (action) {
        case "refresh":
          await refresh(sessionID, s)
          // The window is part of the saved state, so persist the new limit now
          // rather than at the next event.
          return persist(sessionID, s)
        case "steerSynthetic":
          stats({ kind: "nudge", sessionID, delivery: "steer", cycle: s.cycle, clearStage: s.clearStage, used: s.used, limit: s.limit, ratio: s.limit ? Number((s.used / s.limit).toFixed(3)) : null, pendingChars: s.lastPendingChars ?? 0, savedChars: s.lastSavedChars ?? 0 })
          return synthetic(sessionID, "steer", texts.steer(s.cycle, percentOf(s), config.handoffHint))
        case "queueSynthetic":
          stats({ kind: "nudge", sessionID, delivery: "queue", cycle: s.cycle, clearStage: s.clearStage, used: s.used, limit: s.limit, ratio: s.limit ? Number((s.used / s.limit).toFixed(3)) : null, pendingChars: s.lastPendingChars ?? 0, savedChars: s.lastSavedChars ?? 0 })
          return synthetic(sessionID, "queue", texts.queue(s.cycle, percentOf(s), config.handoffHint))
        default:
          return undefined
      }
    }

    // Request-time editing: the draft is discarded after dispatch, so the
    // stored history is untouched and nothing is lost permanently.
    const onContext = (event) => {
      const draft = event?.messages
      if (!Array.isArray(draft)) return

      const sessionID = event?.sessionID
      if (!sessionID) return
      // Create-or-restore: after a reload this is the first chance to see the
      // session, and a persisted cycle must not be lost.
      const s = state(sessionID)
      debug(`context ${sessionID} messages=${draft.length} root=${s.root} stage=${s.clearStage} used=${s.used}`)

      // Compaction evidence that outlives the events: the summary is stored as
      // a user message, so a marker we have not seen means a new cycle. This
      // also zeroes `used`, which otherwise stays at the pre-compaction ratio
      // and would clear tool output on the first request of the new cycle.
      const marker = compactionMarker(draft)
      if (marker && marker !== s.compactionID) {
        s.compactionID = marker
        // Same reset as the event path, including the clearing latch: after a
        // reload that missed the events this marker is the only boundary.
        beginCycle(s)
        s.compacting = false
        persist(sessionID, s)
        stats({ kind: "compaction", source: "history", sessionID, cycle: s.cycle })
        debug(`compaction observed ${sessionID} cycle=${s.cycle}`)
      }

      // A long pause may mean the provider cache is gone: this request already
      // pays a full read, so clear now instead of on the next request, after
      // the cache has been rebuilt. See coldIdleMinutes in config.js.
      // `updatedAt` is the last event, and the context hook runs before the
      // `step.started` that opens a new turn, so this measures the real pause.
      // A fresh state has no timestamp; it is not a long pause.
      const idleMinutes = s.updatedAt ? (Date.now() - s.updatedAt) / 60_000 : null
      const cold = isCold(idleMinutes, config.coldIdleMinutes)

      const stale = neutralizeStaleNudges(draft, s.cycle)
      let cleared = 0
      let savedChars = 0
      let pendingChars = 0
      let pendingAgeMinutes = 0
      let burstRequests = 0
      let stage = -1
      if (config.toolClearing && s.root && !s.compacting) {
        // One point per cycle. A batch smaller than the context share keeps the
        // stage and retries on a later request; a moved batch advances it so the
        // same threshold does not clear again at the lower post-clear ratio.
        const high = s.threshold ?? defaultThreshold(s.limit)
        const stages = clampStages(config.clearStages ?? defaultStages(s.limit), high)
        // The batch age is measured from `pendingSince` before this request's
        // pass, so a session that declined the notice can clear once the batch
        // goes stale. `trackPending` below derives the same value and records it.
        pendingAgeMinutes = s.pendingSince ? (Date.now() - s.pendingSince) / 60_000 : 0
        stage = shouldClear(s, stages, cold, {
          postNudgeAgeMinutes: config.postNudgeAgeMinutes,
          pendingAgeMinutes,
        })
        const wasPendingSince = s.pendingSince
        const wasPendingRequests = s.pendingRequests
        const budget = clearBudget(
          s.limit,
          {
            clearAtLeast: config.clearAtLeast,
            keepRecentTokens: config.keepRecentTokens,
            clearShare: config.clearShare,
            used: s.used,
          },
          { cold },
        )
        // Run the pass on every request, not only once a stage is armed: the
        // draft is rebuilt from stored history, so the settled prefix has to be
        // re-applied or the cleared output reappears on the next request. With
        // no stage the boundary never moves (`Infinity`), so the pass only
        // restores the prefix and measures the waiting batch.
        const result = clearToolOutputs(draft, {
          keepRecent: config.keepRecent,
          keepRecentChars: budget.keepRecentChars,
          minChars: config.minChars,
          clearAtLeast: stage >= 0 ? budget.clearAtLeast : Number.POSITIVE_INFINITY,
          through: s.clearedThrough,
        })
        cleared = result.cleared
        savedChars = result.savedChars
        pendingChars = result.pendingChars
        // Record only: the batch still moves on `clearAtLeast` alone. Tracking
        // before the stage keeps the age from the batch's first request; after
        // the move it restarts, so a flush rule can be chosen from real cycles.
        const tracked = trackPending(s, { pendingChars, moved: cleared > 0 })
        pendingAgeMinutes = tracked.pendingAgeMinutes
        burstRequests = tracked.burstRequests
        s.lastPendingChars = pendingChars
        s.lastSavedChars = savedChars
        if (cleared > 0) {
          s.clearStage = Math.max(s.clearStage ?? 0, stage + 1)
        }
        if (
          result.through !== s.clearedThrough ||
          s.pendingSince !== wasPendingSince ||
          s.pendingRequests !== wasPendingRequests ||
          cleared > 0
        ) {
          s.clearedThrough = result.through
          persist(sessionID, s)
        }
      }

      if (stale.neutralized || cleared || pendingChars || stage >= 0) {
        const age = Number(pendingAgeMinutes.toFixed(1))
        stats({ kind: "dispatch", sessionID, cycle: s.cycle, used: s.used, limit: s.limit, ratio: s.limit ? Number((s.used / s.limit).toFixed(3)) : null, cold, idleMinutes: idleMinutes === null ? null : Number(idleMinutes.toFixed(1)), neutralized: stale.neutralized, stage: stage >= 0 ? stage : null, clearStage: s.clearStage, cleared, savedChars, pendingChars, clearShare: config.clearShare, pendingAgeMinutes: age, burstRequests })
        // Pair this request with the step it produces, so the next
        // `dispatchResult` line shows what the move actually cost in input
        // tokens. Analysis only; it never feeds back into the decision.
        awaiting.set(sessionID, { cycle: s.cycle, used: s.used, cleared, savedChars, pendingChars, pendingAgeMinutes: age, burstRequests, stage: stage >= 0 ? stage : null, clearStage: s.clearStage, cold, idleMinutes: idleMinutes === null ? null : Number(idleMinutes.toFixed(1)), at: Date.now() })
        debug(`dispatch ${sessionID} cycle=${s.cycle} cold=${cold} idle=${idleMinutes === null ? "-" : idleMinutes.toFixed(1)}m stale=${stale.neutralized} stage=${stage} clearStage=${s.clearStage} cleared=${cleared} saved=${savedChars} pending=${pendingChars} pendingAge=${age}m burst=${burstRequests}`)
      }
    }

    // The hook handler resolves this through the process-wide slot, so a
    // registration kept from a load race still reaches the instance that won.
    slot.handleContext = onContext

    const dispose = () => {
      controller.abort()
    }

    // A newer setup may have claimed the slot while this one was starting; if
    // so the cleanup has already run and this instance must not begin work.
    if (!settleInstance(slot, dispose)) return () => {}

    // Register on every load: OpenCode tears the previous registration down when
    // it reloads the plugin, so a process-wide "already installed" flag left the
    // plugin with no hook after its second reload (measured live: every request
    // kept arriving without a `context` line while the event loop still ran).
    // The handler routes to the slot, so the registration kept from a load race
    // still reaches the instance that won it.
    try {
      slot.hook = await ctx.session.hook("context", contextHookHandler())
      debug("context hook installed")
    } catch (error) {
      // Older runtimes may not expose the hook; the nudge still works without it.
      debug(`context hook unavailable ${String(error)}`)
    }

    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({ signal: controller.signal, types: EVENT_TYPES })) {
          const sessionID = event.data?.sessionID
          if (!sessionID) continue

          const type = event.type.replace(/^session\./, "")
          if (type === "deleted") {
            states.delete(sessionID)
            awaiting.delete(sessionID)
            startedAt.delete(sessionID)
            forgetState(config.dataDir, sessionID)
            continue
          }
          if (type === "step.started") startedAt.set(sessionID, Date.now())

          const s = state(sessionID)
          try {
            const used = usedTokens(event.data?.tokens)
            const finish = event.data?.finish
            const before = s.used
            const actions = reduce(s, { type, used, finish })
            persist(sessionID, s)
            // Log every event: model.selected and execution.succeeded feed no
            // action of their own but are exactly what turns the refresh flag.
            debug(`${type} ${sessionID} used=${used} finish=${finish} -> ${actions.join(",") || "none"}`)
            if (type.startsWith("compaction.")) {
              stats({ kind: "compaction", source: "event", sessionID, type, cycle: s.cycle, usedBefore: before, limit: s.limit })
            }
            if (type === "step.ended") {
              // A step that ends while compaction is in flight is the summary
              // call. Record its usage once per cycle: nothing else measured what
              // compaction costs on this provider.
              if (s.compacting && s.compactionUsageCycle !== s.cycle) {
                s.compactionUsageCycle = s.cycle
                const t = event.data?.tokens || {}
                stats({
                  kind: "compactionUsage",
                  sessionID,
                  cycle: s.cycle,
                  used,
                  input: t.input ?? 0,
                  cacheRead: t.cacheRead ?? 0,
                  cacheWrite: t.cacheWrite ?? 0,
                  output: t.output ?? 0,
                  reasoning: t.reasoning ?? 0,
                })
              }
              const sent = awaiting.get(sessionID)
              // Only a step that began after the dispatch carries the moved
              // boundary; the one that ends immediately after the hook was
              // sent before it.
              if (sent && (startedAt.get(sessionID) || 0) > sent.at) {
                awaiting.delete(sessionID)
                // Drop the pairing when compaction or a long gap makes it stale.
                if (Date.now() - sent.at < 5 * 60_000) {
                  const t = event.data?.tokens || {}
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
                    output: Number(t.output || 0) + Number(t.reasoning || 0),
                  })
                }
              }
            }
            for (const action of actions) await run(sessionID, s, action)
          } catch (error) {
            debug(`handler error ${type} ${sessionID} ${String(error)}`)
          }
        }
      } catch (error) {
        debug(`loop ended ${String(error)}`)
      }
    })()

    return () => {
      releaseInstance(slot)
      dispose()
    }
  },
}
