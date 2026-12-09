import { useCallback, useEffect, useRef, useState } from "react"
import { Footer } from "./components/Footer"
import { DEMO_ANCHOR } from "./constants"
import copy from "./i18n"
import { useRoute, type View } from "./routing"
import { getLoadedView, loadView } from "./views"

type AnchorJumpState = { status: "idle" } | { status: "pending"; view: View; id: string }

interface NavigationIntent {
  readonly view: View
  readonly anchorId?: string
  readonly scenarioId?: string
  readonly skipScrollRestoration?: boolean
}

// initialView is the build-time prerender's route (entry-server.tsx); the
// browser leaves it undefined and derives the view from the URL as before.
export function App({ initialView }: { initialView?: View }) {
  const [anchorJump, setAnchorJump] = useState<AnchorJumpState>({ status: "idle" })
  const [requestedScenarioId, setRequestedScenarioId] = useState<string | null>(null)
  const [, setLoadedTick] = useState(0)
  const navSeqRef = useRef(0)
  const { view, navigate } = useRoute(initialView)

  useEffect(() => {
    if (getLoadedView(view)) return
    let active = true
    void loadView(view)
      .then(() => {
        if (active) setLoadedTick((n) => n + 1)
      })
      .catch(() => {})
    return () => {
      active = false
    }
  }, [view])

  useEffect(() => {
    if (anchorJump.status !== "pending" || anchorJump.view !== view || !getLoadedView(view)) return
    document.getElementById(anchorJump.id)?.scrollIntoView()
    setAnchorJump({ status: "idle" })
  }, [anchorJump, view])

  const consumeRequestedScenario = useCallback(() => {
    setRequestedScenarioId(null)
  }, [])

  const commitIntent = useCallback(
    (intent: NavigationIntent) => {
      const seq = ++navSeqRef.current
      const apply = () => {
        if (navSeqRef.current !== seq) return
        if (intent.scenarioId) setRequestedScenarioId(intent.scenarioId)
        setAnchorJump(
          intent.anchorId
            ? { status: "pending", view: intent.view, id: intent.anchorId }
            : { status: "idle" },
        )
        navigate(intent.view, { skipScrollRestoration: intent.skipScrollRestoration })
      }
      if (getLoadedView(intent.view)) {
        apply()
        return
      }
      void loadView(intent.view)
        .then(apply)
        .catch(() => {})
    },
    [navigate],
  )

  const go = useCallback(
    (next: View, options?: { skipScrollRestoration?: boolean }) => {
      commitIntent({ view: next, skipScrollRestoration: options?.skipScrollRestoration })
    },
    [commitIntent],
  )

  const goSection = useCallback(
    (next: View, id: string) => {
      commitIntent({ view: next, anchorId: id, skipScrollRestoration: true })
    },
    [commitIntent],
  )

  const goCoverage = useCallback(() => goSection("security", "vad-maskeras"), [goSection])

  const goScenario = useCallback(
    (id: string) => {
      commitIntent({
        view: "demo",
        anchorId: DEMO_ANCHOR,
        scenarioId: id,
        skipScrollRestoration: true,
      })
    },
    [commitIntent],
  )
  const goContextDemo = useCallback(() => goScenario("kontext"), [goScenario])
  const goDemo = useCallback(() => goSection("demo", DEMO_ANCHOR), [goSection])

  const DemoView = view === "demo" ? getLoadedView("demo") : undefined
  const ServicesView = view === "services" ? getLoadedView("services") : undefined
  const DocsView = view === "docs" ? getLoadedView("docs") : undefined
  const AccuracyView = view === "accuracy" ? getLoadedView("accuracy") : undefined
  const SecurityView = view === "security" ? getLoadedView("security") : undefined
  const VsPresidioView = view === "vsPresidio" ? getLoadedView("vsPresidio") : undefined
  const PrivacyView = view === "privacy" ? getLoadedView("privacy") : undefined

  return (
    <div className="app">
      <a className="skip-link" href="#main-content">
        {copy.demo.skipLink}
      </a>
      {DemoView && (
        <DemoView
          go={go}
          goSection={goSection}
          onCoverage={goCoverage}
          requestedScenarioId={requestedScenarioId}
          onRequestedScenarioConsumed={consumeRequestedScenario}
        />
      )}
      {ServicesView && <ServicesView go={go} goSection={goSection} onCoverage={goCoverage} />}
      {DocsView && <DocsView go={go} onCoverage={goCoverage} />}
      {AccuracyView && (
        <AccuracyView
          go={go}
          goSection={goSection}
          onTryDemo={goDemo}
          onTryContext={goContextDemo}
        />
      )}
      {SecurityView && <SecurityView go={go} goSection={goSection} />}
      {VsPresidioView && <VsPresidioView go={go} goSection={goSection} onTryDemo={goDemo} />}
      {PrivacyView && <PrivacyView go={go} goSection={goSection} />}
      <Footer go={go} goSection={goSection} />
    </div>
  )
}
