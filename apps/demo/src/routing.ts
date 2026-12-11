import { type MouseEvent, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react"
import {
  activeLocale,
  hasLocale,
  loadLocale,
  localeFromPath,
  setActiveLocale,
  useLocale,
} from "./i18n"
import { markdownPathFor } from "./paths"
import { getViewMeta, getViewPaths, manifestPath, type View, viewPaths, viewUrl } from "./routeMeta"

// Titles/descriptions live in meta.ts, shared with the generated static HTML
// shells for the sub-pages (see vite.config.ts).
export { type View, viewPaths }

export type ScrollPolicy = "none" | "top" | "restore_home"

interface RouteState {
  readonly view: View
  readonly homeScrollY: number
  readonly pendingScroll: ScrollPolicy
  readonly seq: number
}

function transitionRoute(
  current: RouteState,
  next: View,
  currentScrollY: number,
  skipScrollRestoration: boolean,
): RouteState {
  const viewChanged = current.view !== next
  if (!viewChanged) return current
  const homeScrollY = current.view === "demo" ? currentScrollY : current.homeScrollY
  const pendingScroll: ScrollPolicy = skipScrollRestoration
    ? "none"
    : next === "demo"
      ? "restore_home"
      : "top"
  return {
    view: next,
    homeScrollY,
    pendingScroll,
    seq: current.seq + 1,
  }
}

function setMetaContent(selector: string, content: string) {
  const element = document.querySelector<HTMLMetaElement>(selector)
  if (element) element.content = content
}

export function applyViewMeta(view: View, locale = activeLocale) {
  const meta = getViewMeta(locale)[view]
  const url = viewUrl(view, locale)

  document.documentElement.lang = locale
  document.title = meta.title
  document.querySelector<HTMLLinkElement>('link[rel="canonical"]')?.setAttribute("href", url)
  document
    .querySelector<HTMLLinkElement>('link[rel="alternate"][hreflang="sv"]')
    ?.setAttribute("href", viewUrl(view, "sv"))
  document
    .querySelector<HTMLLinkElement>('link[rel="alternate"][hreflang="en"]')
    ?.setAttribute("href", viewUrl(view, "en"))
  document
    .querySelector<HTMLLinkElement>('link[rel="alternate"][hreflang="x-default"]')
    ?.setAttribute("href", viewUrl(view, "sv"))
  setMetaContent('meta[name="description"]', meta.description)
  setMetaContent('meta[property="og:url"]', url)
  setMetaContent('meta[property="og:title"]', meta.title)
  setMetaContent('meta[property="og:description"]', meta.description)
  setMetaContent('meta[name="twitter:title"]', meta.title)
  setMetaContent('meta[name="twitter:description"]', meta.description)
  setMetaContent('meta[property="og:locale"]', locale === "sv" ? "sv_SE" : "en_GB")
  setMetaContent('meta[property="og:locale:alternate"]', locale === "sv" ? "en_GB" : "sv_SE")
  setMetaContent('meta[property="og:image"]', meta.ogImage)
  setMetaContent('meta[name="twitter:image"]', meta.ogImage)
  setMetaContent('meta[property="og:image:alt"]', meta.ogImageAlt)
  setMetaContent('meta[name="twitter:image:alt"]', meta.ogImageAlt)
  document
    .querySelector<HTMLLinkElement>('link[rel="manifest"]')
    ?.setAttribute("href", manifestPath(locale))
  document
    .querySelector<HTMLLinkElement>('link[rel="alternate"][type="text/markdown"]')
    ?.setAttribute("href", markdownPathFor(getViewPaths(locale)[view]))
  document
    .querySelector<HTMLLinkElement>('link[rel="alternate"][type="text/plain"]')
    ?.setAttribute("href", locale === "sv" ? "/llms-full-sv.txt" : "/llms-full.txt")
}

export function viewFromPath(pathname: string): View {
  const path = pathname.replace(/\/+$/, "") || "/"
  const paths = getViewPaths(localeFromPath(path))
  if (path === paths.docs) return "docs"
  if (path === paths.docsMcp) return "docsMcp"
  if (path === paths.docsClients) return "docsClients"
  if (path === paths.docsSdk) return "docsSdk"
  if (path === paths.docsTroubleshooting) return "docsTroubleshooting"
  if (path === paths.transparency) return "transparency"
  if (path === paths.testdata) return "testdata"
  if (path === paths.privacy) return "privacy"
  if (path === paths.services) return "services"
  if (path === paths.accuracy) return "accuracy"
  if (path === paths.security) return "security"
  if (path === paths.about) return "about"
  if (path === paths.faq) return "faq"
  if (path === paths.industries) return "industries"
  if (path === paths.vsPresidio) return "vsPresidio"
  if (path === paths.vsAvidentifiera) return "vsAvidentifiera"
  if (path === paths.guideChatgptGdpr) return "guideChatgptGdpr"
  return "demo"
}

export function useRoute(initialView?: View) {
  const locale = useLocale()
  // initialView lets the build-time prerender (entry-server.tsx) pick the
  // route without a window; the browser derives it from the URL.
  const [route, setRoute] = useState<RouteState>(() => ({
    view: initialView ?? viewFromPath(window.location.pathname),
    homeScrollY: 0,
    pendingScroll: "none",
    seq: 0,
  }))
  const routeRef = useRef(route)
  const appliedSeqRef = useRef(0)

  const commitRoute = useCallback((next: View, skipScrollRestoration: boolean) => {
    const updated = transitionRoute(routeRef.current, next, window.scrollY, skipScrollRestoration)
    if (updated !== routeRef.current) {
      routeRef.current = updated
      setRoute(updated)
    }
  }, [])

  useEffect(() => {
    const onPop = () => {
      const nextLocale = localeFromPath(window.location.pathname)
      const nextView = viewFromPath(window.location.pathname)
      const commit = () => {
        setActiveLocale(nextLocale)
        commitRoute(nextView, false)
      }
      if (hasLocale(nextLocale)) {
        commit()
        return
      }
      void loadLocale(nextLocale)
        .then(commit)
        .catch(() => {})
    }
    window.addEventListener("popstate", onPop)
    return () => window.removeEventListener("popstate", onPop)
  }, [commitRoute])

  // Browser history cannot restore the home position for the new history
  // entry created by the in-app "back to start" link, so route transitions own
  // scroll restoration. Only an incremented `seq` scrolls: the initial page
  // load stays at seq 0 so the browser keeps #section landings and StrictMode's
  // repeated effect is a no-op.
  useLayoutEffect(() => {
    if (appliedSeqRef.current === route.seq) return
    appliedSeqRef.current = route.seq
    switch (route.pendingScroll) {
      case "none":
        return
      case "top":
        window.scrollTo(0, 0)
        return
      case "restore_home":
        window.scrollTo(0, route.homeScrollY)
        return
    }
  }, [route])

  useEffect(() => {
    if (!("scrollRestoration" in window.history)) return
    const previous = window.history.scrollRestoration
    window.history.scrollRestoration = "manual"
    return () => {
      window.history.scrollRestoration = previous
    }
  }, [])

  // The home title is the descriptive one from index.html, not the bare
  // brand: Google indexes the rendered title, so a swap to "maskera" on mount
  // would replace the tagline in search results.
  useEffect(() => {
    applyViewMeta(route.view, locale)
  }, [route.view, locale])

  const navigate = useCallback(
    (next: View, options?: { skipScrollRestoration?: boolean }) => {
      if (viewFromPath(window.location.pathname) !== next) {
        window.history.pushState(null, "", getViewPaths(locale)[next])
      }
      commitRoute(next, options?.skipScrollRestoration === true)
    },
    [locale, commitRoute],
  )

  return { view: route.view, navigate }
}

// Wraps an in-app navigation on a real <a href>: plain left-clicks route via
// pushState, while modifier clicks and middle clicks keep native behaviour
// (open in new tab, copy link, etc).
export function navClick(go: () => void) {
  return (e: MouseEvent<HTMLAnchorElement>) => {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) {
      return
    }
    e.preventDefault()
    go()
  }
}
