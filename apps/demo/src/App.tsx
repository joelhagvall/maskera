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
  // The section to jump to and the page it is on. Keyed by page, so a jump
  // waits until that page is shown instead of firing on the page being left
  // while the next page's chunk still loads.
  const [anchorJump, setAnchorJump] = useState<AnchorJumpState>({ status: "idle" })
  const [requestedScenarioId, setRequestedScenarioId] = useState<string | null>(null)
  const [, setLoadedTick] = useState(0)
  const navSeqRef = useRef(0)
  const { view, navigate } = useRoute(initialView)

  // If browser history (popstate) lands on a route whose chunk has not been
  // loaded yet, fetch it on demand and rerender once ready.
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

  // Jump to the requested section (e.g. the footer's "Integritetspolicy"
  // link) as soon as it is set, not on view change: navigate() is a no-op
  // when the target view is already active, and the jump must work then too.
  useEffect(() => {
    if (anchorJump.status !== "pending" || anchorJump.view !== view || !getLoadedView(view)) return
    document.getElementById(anchorJump.id)?.scrollIntoView()
    setAnchorJump({ status: "idle" })
  }, [anchorJump, view])

  const consumeRequestedScenario = useCallback(() => {
    setRequestedScenarioId(null)
  }, [])

  // Preload the destination chunk before committing pushState so in-app view
  // transitions never flash a blank screen, while guarding against stale
  // async chunks overwriting a newer navigation click.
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

  // Navigate to a section on another page: the anchor effect above scrolls
  // to it once the page is rendered.
  const goSection = useCallback(
    (next: View, id: string) => {
      commitIntent({ view: next, anchorId: id, skipScrollRestoration: true })
    },
    [commitIntent],
  )

  const goCoverage = useCallback(() => goSection("transparency", "vad-maskeras"), [goSection])

  // Open the home demo on one example (a scenario id from copy.scenarios),
  // scrolled to the demo itself rather than the top of the home page.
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
  const DocsView = view === "docs" ? getLoadedView("docs") : undefined
  const DocsMcpView = view === "docsMcp" ? getLoadedView("docsMcp") : undefined
  const DocsClientsView = view === "docsClients" ? getLoadedView("docsClients") : undefined
  const DocsSdkView = view === "docsSdk" ? getLoadedView("docsSdk") : undefined
  const DocsTroubleshootingView =
    view === "docsTroubleshooting" ? getLoadedView("docsTroubleshooting") : undefined
  const TransparencyView = view === "transparency" ? getLoadedView("transparency") : undefined
  const TestDataView = view === "testdata" ? getLoadedView("testdata") : undefined
  const PrivacyView = view === "privacy" ? getLoadedView("privacy") : undefined
  const ServicesView = view === "services" ? getLoadedView("services") : undefined
  const AccuracyView = view === "accuracy" ? getLoadedView("accuracy") : undefined
  const SecurityView = view === "security" ? getLoadedView("security") : undefined
  const AboutView = view === "about" ? getLoadedView("about") : undefined
  const FaqView = view === "faq" ? getLoadedView("faq") : undefined
  const IndustriesView = view === "industries" ? getLoadedView("industries") : undefined
  const VsPresidioView = view === "vsPresidio" ? getLoadedView("vsPresidio") : undefined
  const VsAvidentifieraView =
    view === "vsAvidentifiera" ? getLoadedView("vsAvidentifiera") : undefined
  const GuideChatgptGdprView =
    view === "guideChatgptGdpr" ? getLoadedView("guideChatgptGdpr") : undefined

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
      {DocsView && <DocsView go={go} onCoverage={goCoverage} />}
      {DocsMcpView && <DocsMcpView go={go} />}
      {DocsClientsView && <DocsClientsView go={go} />}
      {DocsSdkView && <DocsSdkView go={go} />}
      {DocsTroubleshootingView && <DocsTroubleshootingView go={go} />}
      {TransparencyView && <TransparencyView go={go} />}
      {TestDataView && <TestDataView go={go} onTryDemo={goDemo} />}
      {PrivacyView && <PrivacyView go={go} />}
      {ServicesView && <ServicesView go={go} goSection={goSection} onCoverage={goCoverage} />}
      {AccuracyView && <AccuracyView go={go} onTryDemo={goDemo} onTryContext={goContextDemo} />}
      {SecurityView && <SecurityView go={go} goSection={goSection} />}
      {AboutView && <AboutView go={go} />}
      {FaqView && <FaqView go={go} />}
      {IndustriesView && (
        <IndustriesView go={go} goSection={goSection} onTryScenario={goScenario} />
      )}
      {VsPresidioView && <VsPresidioView go={go} onTryDemo={goDemo} />}
      {VsAvidentifieraView && (
        <VsAvidentifieraView go={go} goSection={goSection} onTryDemo={goDemo} />
      )}
      {GuideChatgptGdprView && (
        <GuideChatgptGdprView go={go} goSection={goSection} onTryDemo={goDemo} />
      )}
      <Footer go={go} />
    </div>
  )
}
