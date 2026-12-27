import { type RedactResult, redact, restore } from "@maskera/core"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { demoDetectors } from "./detectors"
import type { NerWorkerMsg } from "./ner.worker"

export type NerStatus = "idle" | "loading" | "ready" | "error"

export type ModelActivation = { status: "dormant" } | { status: "active"; attempt: number }

export type ModelPhase =
  | { tag: "idle" }
  | { tag: "downloading"; progress: number }
  | { tag: "initializing" }
  | { tag: "ready" }
  | { tag: "error" }

export interface InferenceJob {
  readonly id: number
  readonly kind: "user" | "prewarm"
  readonly text: string
  /** Share analyzed, once a long text has run for a while. */
  readonly percent?: number
}

export type SchedulerState =
  | { tag: "idle" }
  | { tag: "debouncing"; text: string }
  | {
      tag: "running"
      job: InferenceJob
      /** An edit inside its typing pause. The running job is dropped when the pause ends. */
      queuedUser: { text: string } | null
    }

export interface NerMachineState {
  readonly phase: ModelPhase
  readonly scheduler: SchedulerState
  readonly answers: ReadonlyMap<string, RedactResult>
  readonly prewarmQueue: readonly string[]
  readonly nextJobId: number
}

export type NerMachineEvent =
  | { type: "ACTIVATE" }
  | { type: "WORKER_PROGRESS"; progress: number }
  | { type: "WORKER_READY"; prewarm: readonly string[]; currentText: string }
  | { type: "WORKER_ERROR" }
  | { type: "WORKER_STALLED" }
  | { type: "JOB_PROGRESS"; id: number; percent: number }
  | { type: "TEXT_CHANGED"; text: string }
  | { type: "DEBOUNCE_FIRED"; text: string }
  | { type: "PREWARM_TICK" }
  | { type: "WORKER_RESULT"; msg: Extract<NerWorkerMsg, { type: "result" }> }

export type NerMachineEffect =
  | { type: "post_job"; id: number; text: string; priority?: "prewarm" }
  | { type: "cancel_job"; id: number }
  | { type: "schedule_debounce"; text: string }
  | { type: "cancel_debounce" }
  | { type: "schedule_prewarm" }
  | { type: "terminate_worker" }

export interface SwedishNer {
  /**
   * Current redaction result: rules-only until the model has analyzed the
   * current text, then the rules+model hybrid.
   */
  result: RedactResult
  /** Explicit model lifecycle phase (discriminated union). */
  phase: ModelPhase
  status: NerStatus
  /** Model download progress (0–100) while loading. */
  progress: number
  /** True while the model is (re)analyzing the current text. */
  analyzing: boolean
  /** Share of a long text analyzed so far (0–100), or null when there is none to show. */
  analyzedPercent: number | null
  /**
   * True when the current `result` was produced by the hybrid AI NER model
   * rather than synchronous rules alone.
   */
  modelUsed: boolean
  /**
   * True from the moment the text changes until the model has answered for
   * it (derived during render, so it is already true on the first render of
   * a new text, before `analyzing` flips). Callers use it to hold layout
   * steady instead of reacting to the interim rules-only result.
   */
  pending: boolean
  /**
   * Runs arbitrary text (e.g. file sub-parts such as DOCX hyperlinks, field
   * instructions, XLSX sheet names, or edited file exports) through the active
   * hybrid NER worker. Fails closed (rejects) if the model is not ready,
   * errors, or times out.
   */
  redactText: (input: string) => Promise<RedactResult>
}

/** Model answers kept per text; the model is deterministic, so they stay valid. */
const ANSWER_LIMIT = 64
const NO_PREWARM: readonly string[] = []
/** Typing pause before a new text is sent to the model. */
const DEBOUNCE_MS = 80
/** Idle pause before background example prewarming starts, so initial typing stays responsive. */
export const PREWARM_DELAY_MS = 400
/**
 * How long a worker with work to do may stay silent before it is terminated and
 * retry is shown. Every message restarts the clock, so a long text can take as
 * long as it needs while a stuck worker is still caught.
 */
export const WORKER_SILENCE_TIMEOUT_MS = 30_000

function normalizeActivation(activation: ModelActivation | number): ModelActivation {
  if (typeof activation === "number") {
    return activation > 0 ? { status: "active", attempt: activation } : { status: "dormant" }
  }
  return activation
}

export function createInitialNerState(active: boolean): NerMachineState {
  return {
    phase: active ? { tag: "downloading", progress: 0 } : { tag: "idle" },
    scheduler: { tag: "idle" },
    answers: new Map(),
    prewarmQueue: [],
    nextJobId: 0,
  }
}

function rememberAnswer(
  current: ReadonlyMap<string, RedactResult>,
  forText: string,
  answer: RedactResult,
): ReadonlyMap<string, RedactResult> {
  const next = new Map(current)
  next.delete(forText)
  next.set(forText, answer)
  while (next.size > ANSWER_LIMIT) {
    const oldest = next.keys().next().value
    if (oldest === undefined) break
    next.delete(oldest)
  }
  return next
}

function pumpPrewarm(
  state: NerMachineState,
  effects: NerMachineEffect[],
): { state: NerMachineState; effects: NerMachineEffect[] } {
  if (state.phase.tag !== "ready" || state.scheduler.tag !== "idle") {
    return { state, effects }
  }
  let idx = 0
  while (idx < state.prewarmQueue.length) {
    const candidate = state.prewarmQueue[idx]
    idx += 1
    if (candidate && !state.answers.has(candidate)) {
      const id = state.nextJobId + 1
      effects.push({ type: "post_job", id, text: candidate, priority: "prewarm" })
      return {
        state: {
          ...state,
          nextJobId: id,
          prewarmQueue: state.prewarmQueue.slice(idx),
          scheduler: {
            tag: "running",
            job: { id, kind: "prewarm", text: candidate },
            queuedUser: null,
          },
        },
        effects,
      }
    }
  }
  return {
    state: idx > 0 ? { ...state, prewarmQueue: [] } : state,
    effects,
  }
}

function requestPrewarm(
  state: NerMachineState,
  effects: NerMachineEffect[],
): { state: NerMachineState; effects: NerMachineEffect[] } {
  if (state.phase.tag !== "ready" || state.scheduler.tag !== "idle") {
    return { state, effects }
  }
  let idx = 0
  while (idx < state.prewarmQueue.length) {
    const candidate = state.prewarmQueue[idx]
    if (candidate && !state.answers.has(candidate)) {
      effects.push({ type: "schedule_prewarm" })
      return {
        state: idx > 0 ? { ...state, prewarmQueue: state.prewarmQueue.slice(idx) } : state,
        effects,
      }
    }
    idx += 1
  }
  return {
    state: idx > 0 ? { ...state, prewarmQueue: [] } : state,
    effects,
  }
}

function scheduleUserText(
  state: NerMachineState,
  text: string,
  effects: NerMachineEffect[],
): { state: NerMachineState; effects: NerMachineEffect[] } {
  if (state.phase.tag !== "ready") return { state, effects }

  if (!text || state.answers.has(text)) {
    switch (state.scheduler.tag) {
      case "idle":
        return requestPrewarm(state, effects)
      case "debouncing":
        effects.push({ type: "cancel_debounce" })
        return requestPrewarm({ ...state, scheduler: { tag: "idle" } }, effects)
      case "running":
        if (state.scheduler.queuedUser !== null) effects.push({ type: "cancel_debounce" })
        if (state.scheduler.job.kind === "user") {
          effects.push({ type: "cancel_job", id: state.scheduler.job.id })
          return requestPrewarm({ ...state, scheduler: { tag: "idle" } }, effects)
        }
        if (state.scheduler.queuedUser === null) return { state, effects }
        return {
          state: { ...state, scheduler: { ...state.scheduler, queuedUser: null } },
          effects,
        }
    }
  }

  switch (state.scheduler.tag) {
    case "idle":
      effects.push({ type: "schedule_debounce", text })
      return { state: { ...state, scheduler: { tag: "debouncing", text } }, effects }
    case "debouncing":
      if (state.scheduler.text === text) return { state, effects }
      effects.push({ type: "schedule_debounce", text })
      return { state: { ...state, scheduler: { tag: "debouncing", text } }, effects }
    case "running":
      if (state.scheduler.job.text === text) {
        const { job, queuedUser } = state.scheduler
        if (job.kind === "user" && queuedUser === null) return { state, effects }
        if (queuedUser !== null) effects.push({ type: "cancel_debounce" })
        // An example picked while it is prewarmed is now what the user waits for.
        return {
          state: {
            ...state,
            scheduler: { ...state.scheduler, job: { ...job, kind: "user" }, queuedUser: null },
          },
          effects,
        }
      }
      if (state.scheduler.queuedUser?.text === text) {
        return { state, effects }
      }
      effects.push({ type: "schedule_debounce", text })
      return {
        state: {
          ...state,
          scheduler: { ...state.scheduler, queuedUser: { text } },
        },
        effects,
      }
  }
}

/** Ends in a visible error with a retry: the text on screen has no answer from the model. */
function stopWorker(
  state: NerMachineState,
  effects: NerMachineEffect[],
): { state: NerMachineState; effects: NerMachineEffect[] } {
  effects.push({ type: "cancel_debounce" }, { type: "terminate_worker" })
  return {
    state: {
      ...state,
      phase: { tag: "error" },
      scheduler: { tag: "idle" },
      prewarmQueue: [],
    },
    effects,
  }
}

/**
 * Pure state-machine transition for the browser NER worker and single-slot
 * inference scheduler. Every worker lifecycle phase and job transition is
 * explicit so impossible combinations (e.g. stale in-flight flags after an
 * error or concurrent jobs) cannot exist.
 */
export function transitionNerMachine(
  state: NerMachineState,
  event: NerMachineEvent,
): { state: NerMachineState; effects: NerMachineEffect[] } {
  const effects: NerMachineEffect[] = []

  switch (event.type) {
    case "ACTIVATE":
      effects.push({ type: "cancel_debounce" })
      return {
        state: {
          ...state,
          phase: { tag: "downloading", progress: 0 },
          scheduler: { tag: "idle" },
          prewarmQueue: [],
        },
        effects,
      }

    case "WORKER_PROGRESS": {
      if (state.phase.tag !== "downloading" && state.phase.tag !== "initializing") {
        return { state, effects }
      }
      const clamped = Math.max(0, Math.min(100, event.progress))
      if (
        (state.phase.tag === "downloading" && state.phase.progress === clamped) ||
        (state.phase.tag === "initializing" && clamped >= 100)
      ) {
        return { state, effects }
      }
      const phase: ModelPhase =
        clamped >= 100 ? { tag: "initializing" } : { tag: "downloading", progress: clamped }
      return { state: { ...state, phase }, effects }
    }

    case "WORKER_READY": {
      if (state.phase.tag !== "downloading" && state.phase.tag !== "initializing") {
        return { state, effects }
      }
      const readyState: NerMachineState = {
        ...state,
        phase: { tag: "ready" },
        scheduler: { tag: "idle" },
        prewarmQueue: [...event.prewarm],
      }
      if (event.currentText && !readyState.answers.has(event.currentText)) {
        const id = readyState.nextJobId + 1
        effects.push({ type: "post_job", id, text: event.currentText })
        return {
          state: {
            ...readyState,
            nextJobId: id,
            scheduler: {
              tag: "running",
              job: { id, kind: "user", text: event.currentText },
              queuedUser: null,
            },
          },
          effects,
        }
      }
      return requestPrewarm(readyState, effects)
    }

    case "WORKER_ERROR":
      effects.push({ type: "cancel_debounce" })
      return {
        state: {
          ...state,
          phase: { tag: "error" },
          scheduler: { tag: "idle" },
          prewarmQueue: [],
        },
        effects,
      }

    case "JOB_PROGRESS": {
      const { scheduler } = state
      if (
        scheduler.tag !== "running" ||
        scheduler.job.kind !== "user" ||
        scheduler.job.id !== event.id ||
        scheduler.job.percent === event.percent
      ) {
        return { state, effects }
      }
      const job = { ...scheduler.job, percent: event.percent }
      return { state: { ...state, scheduler: { ...scheduler, job } }, effects }
    }

    case "WORKER_STALLED":
      if (state.phase.tag !== "ready") return { state, effects }
      return stopWorker(state, effects)

    case "TEXT_CHANGED":
      return scheduleUserText(state, event.text, effects)

    case "DEBOUNCE_FIRED": {
      if (state.phase.tag !== "ready") return { state, effects }
      if (state.scheduler.tag === "debouncing" && state.scheduler.text === event.text) {
        if (state.answers.has(event.text)) {
          return requestPrewarm({ ...state, scheduler: { tag: "idle" } }, effects)
        }
        const id = state.nextJobId + 1
        effects.push({ type: "post_job", id, text: event.text })
        return {
          state: {
            ...state,
            nextJobId: id,
            scheduler: {
              tag: "running",
              job: { id, kind: "user", text: event.text },
              queuedUser: null,
            },
          },
          effects,
        }
      }
      if (state.scheduler.tag === "running" && state.scheduler.queuedUser?.text === event.text) {
        const { job } = state.scheduler
        const id = state.nextJobId + 1
        effects.push({ type: "cancel_job", id: job.id })
        effects.push({ type: "post_job", id, text: event.text })
        return {
          state: {
            ...state,
            nextJobId: id,
            prewarmQueue:
              job.kind === "prewarm" ? [job.text, ...state.prewarmQueue] : state.prewarmQueue,
            scheduler: {
              tag: "running",
              job: { id, kind: "user", text: event.text },
              queuedUser: null,
            },
          },
          effects,
        }
      }
      return { state, effects }
    }

    case "PREWARM_TICK":
      return pumpPrewarm(state, effects)

    case "WORKER_RESULT": {
      if (state.phase.tag !== "ready" || state.scheduler.tag !== "running") {
        return { state, effects }
      }
      if (state.scheduler.job.id !== event.msg.id) {
        return { state, effects }
      }

      const { job, queuedUser } = state.scheduler
      if (!event.msg.ok && job.kind === "user" && queuedUser === null) {
        return stopWorker(state, effects)
      }
      let answers = state.answers
      if (event.msg.ok) {
        const map = event.msg.map
        answers = rememberAnswer(answers, job.text, {
          text: event.msg.text,
          map,
          redactions: event.msg.redactions,
          restore: (s) => restore(s, map),
        })
      }

      if (queuedUser !== null) {
        if (answers.has(queuedUser.text)) {
          return requestPrewarm({ ...state, answers, scheduler: { tag: "idle" } }, effects)
        }
        return {
          state: {
            ...state,
            answers,
            scheduler: { tag: "debouncing", text: queuedUser.text },
          },
          effects,
        }
      }

      return requestPrewarm({ ...state, answers, scheduler: { tag: "idle" } }, effects)
    }
  }
}

function deriveNerStatus(phase: ModelPhase): NerStatus {
  switch (phase.tag) {
    case "idle":
      return "idle"
    case "downloading":
    case "initializing":
      return "loading"
    case "ready":
      return "ready"
    case "error":
      return "error"
  }
}

function deriveNerProgress(phase: ModelPhase): number {
  switch (phase.tag) {
    case "downloading":
      return phase.progress
    case "initializing":
      return 100
    default:
      return 0
  }
}

export function deriveIsAnalyzing(state: NerMachineState): boolean {
  if (state.phase.tag !== "ready") return false
  switch (state.scheduler.tag) {
    case "idle":
      return false
    case "debouncing":
      return true
    case "running":
      return state.scheduler.job.kind === "user" || state.scheduler.queuedUser !== null
  }
}

function deriveAnalyzedPercent(state: NerMachineState): number | null {
  const { scheduler } = state
  if (scheduler.tag !== "running" || scheduler.queuedUser !== null) return null
  return scheduler.job.percent ?? null
}

/**
 * Redacts `text` with the rule layer instantly, then upgrades to the
 * rules+model hybrid once maskera's model is ready.
 *
 * All model work (Transformers.js, WASM, inference) runs in a web worker so
 * the main thread never blocks, and the worker is spawned only after the
 * first paint so the page renders before the heavy loading starts.
 *
 * Answers are remembered per text, so a text seen before (an example picked
 * again) is shown at once without another inference. `prewarm` texts are
 * analyzed in the background once the model is ready and nothing else is
 * waiting, so even the first pick of an example needs no wait: examples whose
 * personal data only the model finds (names, places) would otherwise show an
 * empty result for the debounce plus one inference.
 */
export function useSwedishNer(
  text: string,
  activation: ModelActivation | number,
  prewarm: readonly string[] = NO_PREWARM,
): SwedishNer {
  const normalized = normalizeActivation(activation)
  const activationAttempt = normalized.status === "active" ? normalized.attempt : 0

  const [machine, setMachine] = useState<NerMachineState>(() =>
    createInitialNerState(activationAttempt > 0),
  )
  const machineRef = useRef(machine)
  const workerRef = useRef<Worker | null>(null)
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const prewarmTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const watchdogTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const nextRpcIdRef = useRef(-1)
  const pendingRpcRef = useRef<
    Map<
      number,
      {
        resolve: (result: RedactResult) => void
        reject: (err: Error) => void
      }
    >
  >(new Map())
  const prewarmRef = useRef(prewarm)
  const textRef = useRef(text)

  const clearPrewarmTimer = useCallback(() => {
    if (prewarmTimerRef.current !== null) {
      clearTimeout(prewarmTimerRef.current)
      prewarmTimerRef.current = null
    }
  }, [])

  const clearWatchdog = useCallback(() => {
    if (watchdogTimerRef.current !== null) {
      clearTimeout(watchdogTimerRef.current)
      watchdogTimerRef.current = null
    }
  }, [])

  const rejectPendingRpcs = useCallback((reason: string) => {
    for (const entry of pendingRpcRef.current.values()) {
      entry.reject(new Error(reason))
    }
    pendingRpcRef.current.clear()
  }, [])

  const terminateActiveWorker = useCallback(
    (reason: string) => {
      clearWatchdog()
      clearPrewarmTimer()
      rejectPendingRpcs(reason)
      workerRef.current?.terminate()
      workerRef.current = null
    },
    [clearPrewarmTimer, clearWatchdog, rejectPendingRpcs],
  )

  /** Restarts the silence clock while the worker owes an answer, and stops it otherwise. */
  const restartWatchdog = useCallback(
    (onStalled: () => void) => {
      clearWatchdog()
      const owesAnswer =
        machineRef.current.scheduler.tag === "running" || pendingRpcRef.current.size > 0
      if (!owesAnswer) return
      watchdogTimerRef.current = setTimeout(() => {
        watchdogTimerRef.current = null
        onStalled()
      }, WORKER_SILENCE_TIMEOUT_MS)
    },
    [clearWatchdog],
  )

  useEffect(() => {
    prewarmRef.current = prewarm
  }, [prewarm])

  useEffect(() => {
    textRef.current = text
  }, [text])

  const dispatch = useCallback(
    (event: NerMachineEvent) => {
      const prev = machineRef.current
      const { state: next, effects } = transitionNerMachine(prev, event)
      if (next !== prev) {
        machineRef.current = next
        const curText = textRef.current
        const isSilentPrewarmTransition =
          (event.type === "PREWARM_TICK" || event.type === "WORKER_RESULT") &&
          prev.phase === next.phase &&
          deriveIsAnalyzing(prev) === deriveIsAnalyzing(next) &&
          prev.answers.get(curText) === next.answers.get(curText)
        if (!isSilentPrewarmTransition) {
          setMachine(next)
        }
      } else if (event.type === "TEXT_CHANGED") {
        // Ensure any answers populated during silent background prewarm transitions
        // become visible as soon as the user selects that text.
        setMachine((rendered) => (rendered === next ? rendered : next))
      }
      if (event.type === "WORKER_ERROR" || event.type === "ACTIVATE") {
        clearWatchdog()
        clearPrewarmTimer()
        rejectPendingRpcs("AI model worker unavailable")
      } else if (event.type === "TEXT_CHANGED") {
        clearPrewarmTimer()
      }
      for (const effect of effects) {
        switch (effect.type) {
          case "cancel_debounce":
            if (debounceTimerRef.current !== null) {
              clearTimeout(debounceTimerRef.current)
              debounceTimerRef.current = null
            }
            break
          case "schedule_debounce":
            clearPrewarmTimer()
            if (debounceTimerRef.current !== null) {
              clearTimeout(debounceTimerRef.current)
            }
            debounceTimerRef.current = setTimeout(() => {
              debounceTimerRef.current = null
              dispatch({ type: "DEBOUNCE_FIRED", text: effect.text })
            }, DEBOUNCE_MS)
            break
          case "schedule_prewarm":
            clearPrewarmTimer()
            prewarmTimerRef.current = setTimeout(() => {
              prewarmTimerRef.current = null
              dispatch({ type: "PREWARM_TICK" })
            }, PREWARM_DELAY_MS)
            break
          case "terminate_worker":
            terminateActiveWorker("AI model inference timed out")
            break
          case "post_job":
            clearPrewarmTimer()
            // Only the worker's own messages restart a running clock: edits must not
            // keep a stuck worker alive.
            if (watchdogTimerRef.current === null) {
              restartWatchdog(() => dispatch({ type: "WORKER_STALLED" }))
            }
            workerRef.current?.postMessage(
              effect.priority
                ? { id: effect.id, text: effect.text, priority: effect.priority }
                : { id: effect.id, text: effect.text },
            )
            break
          case "cancel_job":
            workerRef.current?.postMessage({ type: "cancel", id: effect.id })
            break
        }
      }
    },
    [clearPrewarmTimer, clearWatchdog, rejectPendingRpcs, restartWatchdog, terminateActiveWorker],
  )

  const redactText = useCallback(
    (input: string): Promise<RedactResult> => {
      if (input === "") {
        return Promise.resolve(redact("", { detectors: demoDetectors }))
      }
      const cached = machineRef.current.answers.get(input)
      if (cached) {
        return Promise.resolve(cached)
      }
      const worker = workerRef.current
      if (machineRef.current.phase.tag !== "ready" || !worker) {
        return Promise.reject(new Error("AI model is not ready"))
      }
      const id = nextRpcIdRef.current
      nextRpcIdRef.current -= 1
      return new Promise<RedactResult>((resolve, reject) => {
        pendingRpcRef.current.set(id, { resolve, reject })
        if (watchdogTimerRef.current === null) {
          restartWatchdog(() => dispatch({ type: "WORKER_STALLED" }))
        }
        worker.postMessage({ id, text: input })
      })
    },
    [dispatch, restartWatchdog],
  )

  // Spawn the worker after the first paint (double rAF fires after the
  // browser has rendered the initial frame), so hero and cards are visible
  // before the model download and WASM init begin. Dormant (attempt === 0)
  // keeps rules working with zero worker or model fetch until activated.
  useEffect(() => {
    if (activationAttempt === 0) return

    dispatch({ type: "ACTIVATE" })

    let raf2 = 0
    const raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(() => {
        if (typeof Worker === "undefined") {
          dispatch({ type: "WORKER_ERROR" })
          return
        }
        const worker = new Worker(new URL("./ner.worker.ts", import.meta.url), { type: "module" })
        workerRef.current = worker
        // A worker whose script fails to fetch or evaluate (e.g. deploy skew:
        // a stale tab requesting a hashed chunk that no longer exists) never
        // posts a message, so without this the UI stays on "loading" forever.
        worker.onerror = () => {
          dispatch({ type: "WORKER_ERROR" })
        }
        worker.onmessage = (e: MessageEvent<NerWorkerMsg>) => {
          const msg = e.data
          switch (msg.type) {
            case "progress":
              dispatch({ type: "WORKER_PROGRESS", progress: msg.progress })
              break
            case "ready":
              dispatch({
                type: "WORKER_READY",
                prewarm: prewarmRef.current,
                currentText: textRef.current,
              })
              break
            case "error":
              dispatch({ type: "WORKER_ERROR" })
              break
            case "job-progress":
              dispatch({ type: "JOB_PROGRESS", id: msg.id, percent: msg.percent })
              break
            case "result": {
              const rpc = pendingRpcRef.current.get(msg.id)
              if (rpc) {
                pendingRpcRef.current.delete(msg.id)
                if (msg.ok) {
                  const map = msg.map
                  rpc.resolve({
                    text: msg.text,
                    map,
                    redactions: msg.redactions,
                    restore: (s) => restore(s, map),
                  })
                } else {
                  rpc.reject(new Error("AI model inference failed"))
                }
                break
              }
              dispatch({ type: "WORKER_RESULT", msg })
              break
            }
          }
          restartWatchdog(() => dispatch({ type: "WORKER_STALLED" }))
        }
      })
    })
    return () => {
      cancelAnimationFrame(raf1)
      cancelAnimationFrame(raf2)
      if (debounceTimerRef.current !== null) {
        clearTimeout(debounceTimerRef.current)
        debounceTimerRef.current = null
      }
      terminateActiveWorker("AI model worker restarted")
    }
  }, [activationAttempt, dispatch, restartWatchdog, terminateActiveWorker])

  // Ask the worker to analyze (debounced) whenever the text changes while ready.
  useEffect(() => {
    if (machine.phase.tag !== "ready") return
    dispatch({ type: "TEXT_CHANGED", text })
  }, [text, machine.phase.tag, dispatch])

  // Check the deterministic worker cache before running synchronous rules so
  // cache hits (switching back to an example or prewarmed text) skip rule work.
  const cachedAnswer = machine.answers.get(text)
  const ruleResult = useMemo(
    () => (cachedAnswer ? null : redact(text, { detectors: demoDetectors })),
    [text, cachedAnswer],
  )
  const status = deriveNerStatus(machine.phase)
  const progress = deriveNerProgress(machine.phase)
  const analyzing = deriveIsAnalyzing(machine)
  const analyzedPercent = deriveAnalyzedPercent(machine)

  // Derive during render: the hybrid result when the model has answered for
  // this exact text, otherwise the rule result for the text as typed. This
  // keeps highlight offsets in sync while the worker is still analyzing,
  // instead of showing a stale result for the previous text.
  const result = cachedAnswer ?? ruleResult ?? redact(text, { detectors: demoDetectors })
  const modelUsed = cachedAnswer !== undefined
  const pending = machine.phase.tag === "ready" && text !== "" && !cachedAnswer

  return {
    result,
    phase: machine.phase,
    status,
    progress,
    analyzing,
    analyzedPercent,
    modelUsed,
    pending,
    redactText,
  }
}
