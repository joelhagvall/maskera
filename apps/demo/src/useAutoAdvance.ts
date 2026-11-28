import { useCallback, useEffect, useReducer } from "react"

/** How long each hero scene shows before the next one fades in. */
export const AUTO_ADVANCE_MS = 7000

export type AutoAdvanceHoldReason = "hover" | "focus"

export interface AutoAdvanceHolds {
  readonly hover: boolean
  readonly focus: boolean
}

export type AutoAdvanceState =
  | { readonly mode: "stopped"; readonly index: number; readonly holds: AutoAdvanceHolds }
  | { readonly mode: "playing"; readonly index: number; readonly holds: AutoAdvanceHolds }

export type AutoAdvanceAction =
  | { type: "INIT"; autoPlay: boolean }
  | { type: "TICK"; count: number }
  | { type: "SELECT"; index: number }
  | { type: "TOGGLE" }
  | { type: "SET_HOLD"; reason: AutoAdvanceHoldReason; active: boolean }

const INITIAL_STATE: AutoAdvanceState = {
  mode: "stopped",
  index: 0,
  holds: { hover: false, focus: false },
}

export function reduceAutoAdvance(
  state: AutoAdvanceState,
  action: AutoAdvanceAction,
): AutoAdvanceState {
  switch (action.type) {
    case "INIT":
      return { ...state, mode: action.autoPlay ? "playing" : "stopped" }
    case "TICK":
      if (state.mode !== "playing" || action.count < 2) return state
      if (state.holds.hover || state.holds.focus) return state
      return { ...state, index: (state.index + 1) % action.count }
    case "SELECT":
      return { ...state, mode: "stopped", index: action.index }
    case "TOGGLE":
      return { ...state, mode: state.mode === "playing" ? "stopped" : "playing" }
    case "SET_HOLD":
      if (state.holds[action.reason] === action.active) return state
      return {
        ...state,
        holds: { ...state.holds, [action.reason]: action.active },
      }
  }
}

function matches(query: string): boolean {
  return typeof matchMedia === "function" && matchMedia(query).matches
}

/**
 * A rotating index for a small set of scenes, with the controls WCAG 2.2.2
 * asks of moving content: it pauses while the visitor hovers or focuses the
 * scenes (`setHold` tracks hover and focus independently so leaving one never
 * drops the other), stops for good when they pick a scene or press pause, and
 * never starts for visitors who prefer reduced motion or on screens matching
 * `stillOn` (where a switch would move the page). Starts at 0 on the server
 * and the first client render, so hydration matches.
 */
export function useAutoAdvance(
  count: number,
  { stillOn, intervalMs = AUTO_ADVANCE_MS }: { stillOn?: string; intervalMs?: number } = {},
) {
  const [state, dispatch] = useReducer(reduceAutoAdvance, INITIAL_STATE)

  useEffect(() => {
    const autoPlay = !matches("(prefers-reduced-motion: reduce)") && !(stillOn && matches(stillOn))
    dispatch({ type: "INIT", autoPlay })
  }, [stillOn])

  const playing = state.mode === "playing"
  const held = state.holds.hover || state.holds.focus

  useEffect(() => {
    if (!playing || held || count < 2) return
    const timer = setInterval(() => dispatch({ type: "TICK", count }), intervalMs)
    return () => clearInterval(timer)
  }, [playing, held, count, intervalMs])

  /** The visitor picked a scene: show it and stop rotating. */
  const select = useCallback((index: number) => {
    dispatch({ type: "SELECT", index })
  }, [])

  const toggle = useCallback(() => {
    dispatch({ type: "TOGGLE" })
  }, [])

  const setHold = useCallback((reason: AutoAdvanceHoldReason, active: boolean) => {
    dispatch({ type: "SET_HOLD", reason, active })
  }, [])

  return { index: state.index, select, playing, held, toggle, setHold }
}
