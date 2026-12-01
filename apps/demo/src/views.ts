import type { FunctionComponent } from "react"
import type { DemoWorkspaceProps } from "./components/DemoWorkspace"
import type { View } from "./routing"

export interface ViewComponents {
  demo: FunctionComponent<DemoWorkspaceProps>
  docs: FunctionComponent<{ go: (next: View) => void; onCoverage: () => void }>
  docsMcp: FunctionComponent<{ go: (next: View) => void }>
  docsClients: FunctionComponent<{ go: (next: View) => void }>
  docsSdk: FunctionComponent<{ go: (next: View) => void }>
  docsTroubleshooting: FunctionComponent<{ go: (next: View) => void }>
  transparency: FunctionComponent<{ go: (next: View) => void }>
  testdata: FunctionComponent<{ go: (next: View) => void; onTryDemo: () => void }>
  privacy: FunctionComponent<{ go: (next: View) => void }>
  services: FunctionComponent<{
    go: (next: View) => void
    goSection?: (next: View, id: string) => void
    onCoverage: () => void
  }>
  accuracy: FunctionComponent<{
    go: (next: View) => void
    onTryContext?: () => void
    onTryDemo?: () => void
  }>
  security: FunctionComponent<{
    go: (next: View) => void
    goSection?: (next: View, id: string) => void
  }>
  about: FunctionComponent<{ go: (next: View) => void }>
  faq: FunctionComponent<{ go: (next: View) => void }>
  industries: FunctionComponent<{
    go: (next: View) => void
    goSection?: (next: View, id: string) => void
    onTryScenario: (id: string) => void
  }>
  vsPresidio: FunctionComponent<{
    go: (next: View) => void
    onTryDemo?: () => void
  }>
  vsAvidentifiera: FunctionComponent<{
    go: (next: View) => void
    goSection?: (next: View, id: string) => void
    onTryDemo?: () => void
  }>
  guideChatgptGdpr: FunctionComponent<{
    go: (next: View) => void
    goSection?: (next: View, id: string) => void
    onTryDemo?: () => void
  }>
}

export type ViewLoadState<K extends View = View> =
  | { status: "unloaded" }
  | { status: "loading"; promise: Promise<ViewComponents[K]> }
  | { status: "loaded"; component: ViewComponents[K] }
  | { status: "failed"; error: unknown }

type ViewImporters = { [K in View]: () => Promise<ViewComponents[K]> }

export function createViewRegistry(viewImporters: ViewImporters) {
  const entries = new Map<View, Exclude<ViewLoadState, { status: "unloaded" }>>()

  function getState<K extends View>(view: K): ViewLoadState<K> {
    return (entries.get(view) as ViewLoadState<K> | undefined) ?? { status: "unloaded" }
  }

  function load<K extends View>(view: K): Promise<ViewComponents[K]> {
    const current = getState(view)
    if (current.status === "loaded") return Promise.resolve(current.component)
    if (current.status === "loading") return current.promise

    const promise = viewImporters[view]().then(
      (component) => {
        entries.set(view, { status: "loaded", component })
        return component
      },
      (error: unknown) => {
        entries.set(view, { status: "failed", error })
        throw error
      },
    )
    entries.set(view, { status: "loading", promise })
    return promise
  }

  function register(components: Partial<ViewComponents>): void {
    for (const [view, component] of Object.entries(components) as Array<
      [View, ViewComponents[View] | undefined]
    >) {
      if (component) entries.set(view, { status: "loaded", component })
    }
  }

  function getLoaded<K extends View>(view: K): ViewComponents[K] | undefined {
    const current = getState(view)
    return current.status === "loaded" ? current.component : undefined
  }

  return { load, register, getLoaded, getState }
}

const importers: ViewImporters = {
  demo: () => import("./components/DemoWorkspace").then((m) => m.DemoWorkspace),
  docs: () => import("./components/Docs").then((m) => m.DocsOverview),
  docsMcp: () => import("./components/Docs").then((m) => m.DocsMcp),
  docsClients: () => import("./components/Docs").then((m) => m.DocsClients),
  docsSdk: () => import("./components/Docs").then((m) => m.DocsSdk),
  docsTroubleshooting: () => import("./components/Docs").then((m) => m.DocsTroubleshooting),
  transparency: () => import("./components/Transparency").then((m) => m.Transparency),
  testdata: () => import("./components/TestData").then((m) => m.TestData),
  privacy: () => import("./components/PrivacyPolicy").then((m) => m.PrivacyPolicy),
  services: () => import("./components/Services").then((m) => m.Services),
  accuracy: () => import("./components/Accuracy").then((m) => m.Accuracy),
  security: () => import("./components/Security").then((m) => m.Security),
  about: () => import("./components/About").then((m) => m.About),
  faq: () => import("./components/Faq").then((m) => m.Faq),
  industries: () => import("./components/Industries").then((m) => m.Industries),
  vsPresidio: () => import("./components/ComparePages").then((m) => m.VsPresidio),
  vsAvidentifiera: () => import("./components/ComparePages").then((m) => m.VsAvidentifiera),
  guideChatgptGdpr: () => import("./components/GdprAiGuide").then((m) => m.GdprAiGuide),
}

const registry = createViewRegistry(importers)

export function loadView<K extends View>(view: K): Promise<ViewComponents[K]> {
  return registry.load(view)
}

export function registerViews(components: Partial<ViewComponents>) {
  registry.register(components)
}

export function getLoadedView<K extends View>(view: K): ViewComponents[K] | undefined {
  return registry.getLoaded(view)
}

export function getViewLoadState<K extends View>(view: K): ViewLoadState<K> {
  return registry.getState(view)
}
