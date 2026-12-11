// Client-runtime route metadata and locale-aware paths. Kept free of build-time
// benchmark JSON and JSON-LD builders so the main browser entry stays small.

import { activeLocale, copies } from "./i18n"
import { type Locale, pathsByLocale, SITE_ORIGIN, type View } from "./paths"

export { pathsByLocale, SITE_ORIGIN, type View }

/** Search and AI-overview indexing directive emitted on every HTML page. */
export const ROBOTS_DIRECTIVE =
  "index, follow, max-snippet:-1, max-image-preview:large, max-video-preview:-1"

export function viewPath(view: View, locale: Locale = activeLocale): string {
  return pathsByLocale[locale][view]
}

export function getViewPaths(locale: Locale): Record<View, string> {
  return pathsByLocale[locale]
}

// Existing components read this record during render. The proxy follows the
// active locale after an in-page language switch while keeping ordinary
// property access and real hrefs throughout the component tree.
export const viewPaths = new Proxy(pathsByLocale.sv, {
  get(_target, property: keyof Record<View, string>) {
    return pathsByLocale[activeLocale][property]
  },
})

export function viewUrl(view: View, locale: Locale = activeLocale): string {
  return new URL(viewPath(view, locale), SITE_ORIGIN).href
}

/**
 * The link-preview card per page and locale, rendered by
 * scripts/render-social-images.mjs: the home page shows the hero title with a
 * masked sample, every other page its own title and description, so a shared
 * link shows the page and the language it points to.
 */
export function ogImagePath(view: View, locale: Locale): string {
  if (view === "demo") return locale === "sv" ? "/og.png" : "/og-en.png"
  return `/og/${locale}/${view}.png`
}

/** The web app manifest per locale: same app, localized name and start page. */
export function manifestPath(locale: Locale): string {
  return locale === "sv" ? "/manifest.webmanifest" : "/manifest-en.webmanifest"
}

export type ViewMeta = { title: string; description: string }

/** A page's metadata as the head carries it: brand-suffixed title and its preview card. */
export type PageHead = ViewMeta & { ogImage: string; ogImageAlt: string }

/** The brand suffix every page title carries; the i18n files hold only the page part. */
export const TITLE_SUFFIX = " · Maskera"

/** Page titles stay short enough to read in a browser tab and in search results. */
export const MAX_TITLE_LENGTH = 50

/** Meta descriptions stay rich enough for SERP snippets without getting truncated. */
export const MIN_DESCRIPTION_LENGTH = 90
export const MAX_DESCRIPTION_LENGTH = 160

export function getViewMeta(locale: Locale): Record<View, PageHead> {
  const pages = pageMeta(locale)
  const result = {} as Record<View, PageHead>
  for (const view of Object.keys(pages) as View[]) {
    const title = pages[view].title + TITLE_SUFFIX
    result[view] = {
      ...pages[view],
      title,
      ogImage: `${SITE_ORIGIN}${ogImagePath(view, locale)}`,
      ogImageAlt: view === "demo" ? copies[locale].meta.ogImageAlt : title,
    }
  }
  return result
}

/** The page part of every title and description, before the brand suffix. */
export function pageMeta(locale: Locale): Record<View, ViewMeta> {
  const strings = copies[locale]
  return {
    demo: {
      title: strings.meta.demoTitle,
      description: strings.meta.demoDescription,
    },
    docs: {
      title: strings.docs.overview.metaTitle,
      description: strings.docs.overview.metaDescription,
    },
    docsMcp: {
      title: strings.docs.mcp.metaTitle,
      description: strings.docs.mcp.metaDescription,
    },
    docsClients: {
      title: strings.docs.clients.metaTitle,
      description: strings.docs.clients.metaDescription,
    },
    docsSdk: {
      title: strings.docs.sdk.metaTitle,
      description: strings.docs.sdk.metaDescription,
    },
    docsTroubleshooting: {
      title: strings.docs.troubleshooting.metaTitle,
      description: strings.docs.troubleshooting.metaDescription,
    },
    transparency: {
      title: strings.transparency.metaTitle,
      description: strings.transparency.metaDescription,
    },
    testdata: {
      title: strings.testData.metaTitle,
      description: strings.testData.metaDescription,
    },
    privacy: {
      title: strings.privacy.metaTitle,
      description: strings.privacy.metaDescription,
    },
    services: {
      title: strings.meta.servicesTitle,
      description: strings.meta.servicesDescription,
    },
    accuracy: {
      title: strings.accuracy.metaTitle,
      description: strings.accuracy.metaDescription,
    },
    security: {
      title: strings.security.metaTitle,
      description: strings.security.metaDescription,
    },
    about: {
      title: strings.about.metaTitle,
      description: strings.about.metaDescription,
    },
    faq: {
      title: strings.faq.metaTitle,
      description: strings.faq.metaDescription,
    },
    industries: {
      title: strings.industries.metaTitle,
      description: strings.industries.metaDescription,
    },
    vsPresidio: {
      title: strings.comparePresidio.metaTitle,
      description: strings.comparePresidio.metaDescription,
    },
    vsAvidentifiera: {
      title: strings.compareAvidentifiera.metaTitle,
      description: strings.compareAvidentifiera.metaDescription,
    },
    guideChatgptGdpr: {
      title: strings.gdprAiGuide.metaTitle,
      description: strings.gdprAiGuide.metaDescription,
    },
  }
}

export const viewMeta = new Proxy({} as Record<View, PageHead>, {
  get(_target, property: View) {
    return getViewMeta(activeLocale)[property]
  },
})

export const routeHtmlViews = [
  "docs",
  "docsMcp",
  "docsClients",
  "docsSdk",
  "docsTroubleshooting",
  "transparency",
  "testdata",
  "privacy",
  "services",
  "accuracy",
  "security",
  "about",
  "faq",
  "industries",
  "vsPresidio",
  "vsAvidentifiera",
  "guideChatgptGdpr",
] as const
export type RouteHtmlView = (typeof routeHtmlViews)[number]
