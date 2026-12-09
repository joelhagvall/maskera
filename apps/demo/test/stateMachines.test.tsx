// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { App } from "../src/App"
import { CopyButton } from "../src/components/CopyButton"
import { isRestoreVisible, transitionRestoreVisibility } from "../src/components/DemoWorkspace"
import { HeroStage } from "../src/components/HeroStage"
import { INITIAL_RESTORE_DEMO_STATE, reduceRestoreDemo } from "../src/components/RestoreDemo"
import { Services } from "../src/components/Services"
import copy from "../src/i18n/sv.json"
import { AUTO_ADVANCE_MS, reduceAutoAdvance } from "../src/useAutoAdvance"
import {
  createInitialNerState,
  deriveIsAnalyzing,
  transitionNerMachine,
} from "../src/useSwedishNer"
import { createViewRegistry, registerViews, type ViewComponents } from "../src/views"

const stage = copy.header.stage

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  window.history.replaceState(null, "", "/")
})

describe("NER worker explicit state machine", () => {
  it("transitions downloading -> initializing -> ready and resets cleanly on WORKER_ERROR", () => {
    let state = createInitialNerState(true)
    expect(state.phase).toEqual({ tag: "downloading", progress: 0 })

    state = transitionNerMachine(state, { type: "WORKER_PROGRESS", progress: 55 }).state
    expect(state.phase).toEqual({ tag: "downloading", progress: 55 })

    state = transitionNerMachine(state, { type: "WORKER_PROGRESS", progress: 100 }).state
    expect(state.phase).toEqual({ tag: "initializing" })

    const ready = transitionNerMachine(state, {
      type: "WORKER_READY",
      prewarm: ["Exempel 1"],
      currentText: "Anna Lind",
    })
    expect(ready.state.phase).toEqual({ tag: "ready" })
    expect(ready.state.scheduler).toEqual({
      tag: "running",
      job: { id: 1, kind: "user", text: "Anna Lind" },
      queuedUser: null,
    })
    expect(ready.effects).toEqual([{ type: "post_job", id: 1, text: "Anna Lind" }])
    expect(deriveIsAnalyzing(ready.state)).toBe(true)

    // Error during an in-flight job must reset scheduler to idle and cancel pending timers
    const errored = transitionNerMachine(ready.state, { type: "WORKER_ERROR" })
    expect(errored.state.phase).toEqual({ tag: "error" })
    expect(errored.state.scheduler).toEqual({ tag: "idle" })
    expect(errored.effects).toEqual([{ type: "cancel_debounce" }])
    expect(deriveIsAnalyzing(errored.state)).toBe(false)
  })

  it("ignores stale worker results and immediately dispatches a due queued user edit", () => {
    let state = createInitialNerState(true)
    state = transitionNerMachine(state, {
      type: "WORKER_READY",
      prewarm: [],
      currentText: "Text A",
    }).state
    state = transitionNerMachine(state, { type: "TEXT_CHANGED", text: "Text B" }).state
    state = transitionNerMachine(state, { type: "DEBOUNCE_FIRED", text: "Text B" }).state

    // Wrong job id is ignored
    const ignored = transitionNerMachine(state, {
      type: "WORKER_RESULT",
      msg: { type: "result", id: 999, ok: false },
    })
    expect(ignored.state).toBe(state)
    expect(ignored.effects).toEqual([])

    // Completing job 1 immediately dispatches queued due Text B as job 2
    const next = transitionNerMachine(state, {
      type: "WORKER_RESULT",
      msg: { type: "result", id: 1, ok: false },
    })
    expect(next.effects).toEqual([{ type: "post_job", id: 2, text: "Text B" }])
    expect(next.state.scheduler).toEqual({
      tag: "running",
      job: { id: 2, kind: "user", text: "Text B" },
      queuedUser: null,
    })

    // Stale JOB_TIMEOUT for an older job id is a no-op
    const staleTimeout = transitionNerMachine(next.state, { type: "JOB_TIMEOUT", id: 1 })
    expect(staleTimeout.state).toBe(next.state)
    expect(staleTimeout.effects).toEqual([])

    // Matching JOB_TIMEOUT terminates the worker and moves to error/idle so liveness holds
    const timedOut = transitionNerMachine(next.state, { type: "JOB_TIMEOUT", id: 2 })
    expect(timedOut.state.phase).toEqual({ tag: "error" })
    expect(timedOut.state.scheduler).toEqual({ tag: "idle" })
    expect(timedOut.effects).toEqual([{ type: "cancel_debounce" }, { type: "terminate_worker" }])
  })
})

describe("HeroStage / useAutoAdvance independent hover and focus holds", () => {
  it("keeps rotation paused while focus remains after mouse leaves, and vice versa", () => {
    vi.useFakeTimers()
    vi.stubGlobal("matchMedia", () => ({ matches: false }))

    const { container } = render(<HeroStage />)
    const figure = container.querySelector(".hero-product") as HTMLElement
    const firstTab = screen.getByRole("button", { name: stage.tabs.browser })
    const secondTab = screen.getByRole("button", { name: stage.tabs.agent })

    // Hover + focus active simultaneously
    fireEvent.mouseEnter(figure)
    fireEvent.focus(firstTab)

    // Mouse leaves while focus is still inside -> must stay paused
    fireEvent.mouseLeave(figure)
    act(() => vi.advanceTimersByTime(AUTO_ADVANCE_MS * 2))
    expect(firstTab.getAttribute("aria-pressed")).toBe("true")

    // Focus moves to another button inside the same figure -> must stay paused
    fireEvent.blur(firstTab, { relatedTarget: secondTab })
    act(() => vi.advanceTimersByTime(AUTO_ADVANCE_MS * 2))
    expect(firstTab.getAttribute("aria-pressed")).toBe("true")

    // Focus finally leaves the figure -> rotation resumes
    fireEvent.blur(secondTab, { relatedTarget: document.body })
    act(() => vi.advanceTimersByTime(AUTO_ADVANCE_MS))
    expect(secondTab.getAttribute("aria-pressed")).toBe("true")
  })

  it("reducer blocks ticks while either hold reason is active", () => {
    let state = reduceAutoAdvance(
      { mode: "stopped", index: 0, holds: { hover: false, focus: false } },
      { type: "INIT", autoPlay: true },
    )
    state = reduceAutoAdvance(state, { type: "SET_HOLD", reason: "hover", active: true })
    state = reduceAutoAdvance(state, { type: "SET_HOLD", reason: "focus", active: true })
    state = reduceAutoAdvance(state, { type: "SET_HOLD", reason: "hover", active: false })
    expect(reduceAutoAdvance(state, { type: "TICK", count: 3 }).index).toBe(0)
    state = reduceAutoAdvance(state, { type: "SET_HOLD", reason: "focus", active: false })
    expect(reduceAutoAdvance(state, { type: "TICK", count: 3 }).index).toBe(1)
  })
})

describe("View chunk loader state machine", () => {
  it("transitions unloaded -> loading -> failed -> loading -> loaded so failures can retry", async () => {
    let attempts = 0
    const FakeView = () => null
    const importers = new Proxy(
      {},
      {
        get: () => async () => {
          attempts += 1
          if (attempts === 1) throw new Error("chunk 503")
          return FakeView
        },
      },
    ) as unknown as Parameters<typeof createViewRegistry>[0]

    const registry = createViewRegistry(importers)
    expect(registry.getState("security")).toEqual({ status: "unloaded" })

    await expect(registry.load("security")).rejects.toThrow("chunk 503")
    expect(registry.getState("security").status).toBe("failed")
    expect(registry.getLoaded("security")).toBeUndefined()

    const loaded = await registry.load("security")
    expect(loaded).toBe(FakeView)
    expect(registry.getState("security")).toEqual({ status: "loaded", component: FakeView })
    expect(attempts).toBe(2)
  })

  it("prevents a stale slow route chunk from hijacking a newer navigation", async () => {
    vi.spyOn(window, "scrollTo").mockImplementation(() => {})
    const viewsMod = await import("../src/views")
    const SecurityStub = () => <main>Security stub</main>
    const PrivacyStub = () => <main>Privacy stub</main>
    registerViews({ services: Services, security: SecurityStub as ViewComponents["security"] })
    window.history.replaceState(null, "", "/tjanster")

    let resolveSlowPrivacy: ((v: ViewComponents["privacy"]) => void) | null = null
    const slowPrivacyPromise = new Promise<ViewComponents["privacy"]>((resolve) => {
      resolveSlowPrivacy = resolve
    })
    const loadSpy = vi.spyOn(viewsMod, "loadView").mockImplementation((view) => {
      if (view === "privacy") return slowPrivacyPromise
      return Promise.resolve(SecurityStub as ViewComponents[typeof view])
    })
    const getLoadedSpy = vi.spyOn(viewsMod, "getLoadedView").mockImplementation((view) => {
      if (view === "services") return Services as ViewComponents[typeof view]
      if (view === "security") return SecurityStub as ViewComponents[typeof view]
      return undefined
    })

    try {
      render(<App />)
      // Click unloaded slow route first ("Integritetspolicy")
      fireEvent.click(screen.getByRole("link", { name: copy.navigation.privacyPolicy }))
      // Before it resolves, click already-loaded route ("Säkerhet")
      fireEvent.click(screen.getAllByRole("link", { name: copy.navigation.security })[0])
      expect(window.location.pathname).toBe("/sakerhet")

      // Now the slow chunk finally resolves: it must NOT hijack the URL back to /integritetspolicy
      await act(async () => {
        resolveSlowPrivacy?.(PrivacyStub as ViewComponents["privacy"])
        await slowPrivacyPromise
      })
      expect(window.location.pathname).toBe("/sakerhet")
    } finally {
      loadSpy.mockRestore()
      getLoadedSpy.mockRestore()
    }
  })
})

describe("DemoWorkspace restore visibility and RestoreDemo mode state machines", () => {
  it("holds restore visibility while pending and hides only after a settled empty result", () => {
    let state = transitionRestoreVisibility("hidden", { hasTokens: false, pending: true })
    expect(state).toBe("hidden")
    expect(isRestoreVisible(state)).toBe(false)

    state = transitionRestoreVisibility(state, { hasTokens: true, pending: false })
    expect(state).toBe("visible")
    expect(isRestoreVisible(state)).toBe(true)

    // Switching to a text whose interim rules-only result has 0 tokens while NER is pending
    state = transitionRestoreVisibility(state, { hasTokens: false, pending: true })
    expect(state).toBe("holding_visible")
    expect(isRestoreVisible(state)).toBe(true)

    // Settling with 0 tokens hides it
    state = transitionRestoreVisibility(state, { hasTokens: false, pending: false })
    expect(state).toBe("hidden")
    expect(isRestoreVisible(state)).toBe(false)
  })

  it("preserves custom draft across RestoreDemo view switches and resets back to auto", () => {
    let state = INITIAL_RESTORE_DEMO_STATE
    state = reduceRestoreDemo(state, { type: "SHOW_REPLY" })
    state = reduceRestoreDemo(state, { type: "EDIT_DRAFT", text: "Eget svar [NAMN_1]" })
    expect(state).toEqual({
      view: "reply",
      draft: { kind: "custom", text: "Eget svar [NAMN_1]" },
    })

    state = reduceRestoreDemo(state, { type: "SHOW_RESTORED" })
    expect(state).toEqual({
      view: "restored",
      draft: { kind: "custom", text: "Eget svar [NAMN_1]" },
    })

    state = reduceRestoreDemo(state, { type: "RESET_DRAFT" })
    expect(state).toEqual({
      view: "restored",
      draft: { kind: "auto" },
    })
  })

  it("CopyButton ignores late clipboard resolution after unmount", async () => {
    let resolveCopy: (() => void) | null = null
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: () =>
          new Promise<void>((resolve) => {
            resolveCopy = resolve
          }),
      },
    })

    const { unmount } = render(<CopyButton text="hej" className="copy-btn" />)
    fireEvent.click(screen.getByRole("button"))
    unmount()

    await act(async () => {
      resolveCopy?.()
      await Promise.resolve()
    })
  })
})
