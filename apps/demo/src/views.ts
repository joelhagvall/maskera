import type { FunctionComponent } from "react"
import type { DemoWorkspaceProps } from "./components/DemoWorkspace"
import type { View } from "./routing"

export interface ViewComponents {
  demo: FunctionComponent<DemoWorkspaceProps>
  services: FunctionComponent<{
    go: (next: View) => void
    goSection?: (next: View, id: string) => void
    onCoverage: () => void
  }>
  docs: FunctionComponent<{ go: (next: View) => void; onCoverage: () => void }>
  accuracy: FunctionComponent<{
    go: (next: View) => void
    goSection?: (next: View, id: string) => void
    onTryContext?: () => void
    onTryDemo?: () => void
  }>
  security: FunctionComponent<{
    go: (next: View) => void
    goSection?: (next: View, id: string) => void
  }>
  vsPresidio: FunctionComponent<{
    go: (next: View) => void
    goSection?: (next: View, id: string) => void
    onTryDemo?: () => void
  }>
  privacy: FunctionComponent<{
    go: (next: View) => void
    goSection?: (next: View, id: string) => void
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
  services: () => import("./components/Services").then((m) => m.Services),
  docs: () => import("./components/Docs").then((m) => m.DocsOverview),
  accuracy: () => import("./components/Accuracy").then((m) => m.Accuracy),
  security: () => import("./components/Security").then((m) => m.Security),
  vsPresidio: () => import("./components/ComparePages").then((m) => m.VsPresidio),
  privacy: () => import("./components/PrivacyPolicy").then((m) => m.PrivacyPolicy),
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
