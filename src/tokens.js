// The token count OpenCode reports for a step, and the number the UI turns into
// a percentage.
//
// `input` is the non-cached part, `cache` the reused prefix, and `output` and
// `reasoning` both ride along with the next request. Leaving `reasoning` out
// under-reported the window by exactly the reasoning tokens in a live session
// (168,252 counted vs 168,662 shown), so it is included here.

export function usedTokens(tokens) {
  const t = tokens || {}
  return (
    Number(t.input || 0) +
    Number(t.output || 0) +
    Number(t.reasoning || 0) +
    Number(t.cache?.read || 0) +
    Number(t.cache?.write || 0)
  )
}
