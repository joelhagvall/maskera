import { renderToString } from "react-dom/server"
import { App } from "./App"
import { Accuracy } from "./components/Accuracy"
import { VsPresidio } from "./components/ComparePages"
import { DemoWorkspace } from "./components/DemoWorkspace"
import { DocsOverview } from "./components/Docs"
import { PrivacyPolicy } from "./components/PrivacyPolicy"
import { Security } from "./components/Security"
import { Services } from "./components/Services"
import { HERO_PREVIEW_SIZES, HERO_SCENE, heroScenePath, heroSceneSrcSet } from "./heroScenes"
import { localeFromPath, registerLocales, setActiveLocale } from "./i18n"
import en from "./i18n/en.json"
import sv from "./i18n/sv.json"
import { getViewMeta, viewUrl } from "./meta"
import { markdownPathFor } from "./paths"
import { viewFromPath } from "./routing"
import { registerViews } from "./views"

registerLocales({ sv, en })
registerViews({
  demo: DemoWorkspace,
  services: Services,
  docs: DocsOverview,
  accuracy: Accuracy,
  security: Security,
  vsPresidio: VsPresidio,
  privacy: PrivacyPolicy,
})

export const heroPreviewPath = heroScenePath(HERO_SCENE.id)
export const heroPreviewSrcSet = heroSceneSrcSet(HERO_SCENE.id)
export const heroPreviewSizes = HERO_PREVIEW_SIZES

export function renderRoute(pathname: string): string {
  setActiveLocale(localeFromPath(pathname))
  return renderToString(<App initialView={viewFromPath(pathname)} />)
}

export function routeInfo(pathname: string) {
  const locale = localeFromPath(pathname)
  const view = viewFromPath(pathname)
  const alternateLocale = locale === "sv" ? "en" : "sv"
  const url = viewUrl(view, locale)
  return {
    view,
    url,
    lang: locale,
    alternateLang: alternateLocale,
    alternateUrl: viewUrl(view, alternateLocale),
    markdownUrl: new URL(markdownPathFor(new URL(url).pathname), url).href,
    description: getViewMeta(locale)[view].description,
  }
}
