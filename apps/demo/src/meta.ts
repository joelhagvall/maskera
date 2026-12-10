// Single source of truth for locale-aware paths and per-route metadata. The
// runtime router and Vite's generated static HTML shells both read this file,
// so direct landings and client navigation cannot drift.

import benchmarkRelease from "../../../docs/benchmark-release.json"
import productContract from "../../../docs/product-contract.json"
import {
  EXTENSION_BROWSERS,
  EXTENSION_DOWNLOAD_URL,
  EXTENSION_ZIP_VERSION,
  SUPPORTED_EXTENSION_BROWSERS,
} from "./extensionBrowsers"
import { activeLocale, copies } from "./i18n"
import { summary as independentSummary, sizeMb } from "./independentBench"
import { type Locale, markdownPathFor, pathsByLocale, SITE_ORIGIN, type View } from "./paths"

export { pathsByLocale, SITE_ORIGIN, type View }

const REPO_URL = "https://github.com/joelhagvall/maskera"
const MIT_LICENSE_URL = "https://opensource.org/license/mit"
const HF_MODEL_URL = "https://huggingface.co/joelhagvall/maskera-sv-ner"
const LIVE_STORE_URLS: readonly string[] = EXTENSION_BROWSERS.flatMap((browser) =>
  browser.storeUrl ? [browser.storeUrl] : [],
)
const CHROME_STORE_URL =
  EXTENSION_BROWSERS.find((browser) => browser.id === "chrome")?.storeUrl ?? null

const ORG_SAME_AS: readonly string[] = [
  "https://hagvall-labs.com",
  "https://github.com/joelhagvall",
  "https://huggingface.co/joelhagvall",
]

const APP_SAME_AS: readonly string[] = [
  REPO_URL,
  "https://www.npmjs.com/package/maskera",
  "https://www.npmjs.com/package/@maskera/mcp",
  "https://www.npmjs.com/package/@maskera/core",
  HF_MODEL_URL,
  ...LIVE_STORE_URLS,
]

const ARTICLE_VIEWS: ReadonlySet<View> = new Set([
  "accuracy",
  "docs",
  "docsMcp",
  "docsClients",
  "docsSdk",
  "docsTroubleshooting",
  "security",
  "transparency",
  "vsPresidio",
  "vsAvidentifiera",
  "guideChatgptGdpr",
])

const INITIAL_PUBLICATION_DATE = "2026-07-01"

const DOCS_SUB_VIEWS: ReadonlySet<View> = new Set([
  "docsMcp",
  "docsClients",
  "docsSdk",
  "docsTroubleshooting",
])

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

export const PERSON_JSON_LD = {
  "@type": "Person",
  "@id": `${SITE_ORIGIN}/#joel`,
  name: "Joel Hägvall",
  jobTitle: "Founder & Developer",
  url: "https://joelhagvall.com",
  worksFor: { "@id": `${SITE_ORIGIN}/#hagvall-labs` },
  knowsAbout: [
    "Swedish NLP",
    "Named Entity Recognition",
    "PII Redaction",
    "On-device AI",
    "GDPR Data Minimization",
    "Model Context Protocol (MCP)",
  ],
  sameAs: [
    "https://www.linkedin.com/in/joel-h%C3%A4gvall-810601147/",
    "https://github.com/joelhagvall",
    "https://huggingface.co/joelhagvall",
  ],
} as const

/**
 * The operator, as publisher and the about page's main entity. contactPoint
 * URLs match the page's locale so Swedish and English crawlers see consistent
 * internal links without cross-locale drift.
 */
export function organizationJsonLd(locale: Locale) {
  return {
    "@type": "Organization",
    "@id": `${SITE_ORIGIN}/#hagvall-labs`,
    name: "Hägvall Labs AB",
    legalName: "Hägvall Labs AB",
    url: "https://hagvall-labs.com",
    logo: {
      "@type": "ImageObject",
      "@id": `${SITE_ORIGIN}/#logo`,
      url: `${SITE_ORIGIN}/icon-512.png`,
      width: 512,
      height: 512,
    },
    email: "hej@maskera.dev",
    identifier: {
      "@type": "PropertyValue",
      propertyID: "Swedish organisation number",
      value: "559598-0110",
    },
    founder: { "@id": `${SITE_ORIGIN}/#joel` },
    knowsAbout: [
      "Swedish PII redaction",
      "On-device NER",
      "GDPR data minimization",
      "Model Context Protocol (MCP)",
    ],
    address: {
      "@type": "PostalAddress",
      addressLocality: "Stockholm",
      addressCountry: "SE",
    },
    contactPoint: [
      {
        "@type": "ContactPoint",
        contactType: "customer support",
        email: "hej@maskera.dev",
        url: `${viewUrl("about", locale)}#kontakt`,
        availableLanguage: ["sv", "en"],
      },
      {
        "@type": "ContactPoint",
        contactType: "sales",
        email: "hej@maskera.dev",
        url: viewUrl("services", locale),
        availableLanguage: ["sv", "en"],
      },
    ],
    sameAs: ORG_SAME_AS,
  } as const
}

export const ORGANIZATION_JSON_LD = organizationJsonLd("en")

function websiteJsonLd(locale: Locale) {
  return {
    "@type": "WebSite",
    "@id": `${SITE_ORIGIN}/#website`,
    name: copies[locale].meta.siteName,
    alternateName: "Maskera",
    url: `${SITE_ORIGIN}/`,
    inLanguage: ["sv", "en"],
    publisher: { "@id": `${SITE_ORIGIN}/#hagvall-labs` },
  } as const
}

function breadcrumbLabel(view: Exclude<View, "demo">, locale: Locale): string {
  const strings = copies[locale]
  switch (view) {
    case "services":
      return strings.navigation.services
    case "docs":
      return strings.navigation.docs
    case "docsMcp":
      return strings.docs.nav.mcp
    case "docsClients":
      return strings.docs.nav.clients
    case "docsSdk":
      return strings.docs.nav.sdk
    case "docsTroubleshooting":
      return strings.docs.nav.troubleshooting
    case "accuracy":
      return strings.navigation.accuracy
    case "security":
      return strings.navigation.security
    case "transparency":
      return strings.navigation.transparency
    case "testdata":
      return strings.navigation.testData
    case "privacy":
      return strings.navigation.privacyPolicy
    case "about":
      return strings.navigation.about
    case "faq":
      return strings.navigation.faq
    case "industries":
      return strings.navigation.industries
    case "vsPresidio":
      return strings.navigation.vsPresidio
    case "vsAvidentifiera":
      return strings.navigation.vsAvidentifiera
    case "guideChatgptGdpr":
      return strings.navigation.guideChatgptGdpr
  }
}

function breadcrumbJsonLd(view: Exclude<View, "demo">, locale: Locale) {
  const strings = copies[locale]
  const items: { "@type": "ListItem"; position: number; name: string; item: string }[] = [
    {
      "@type": "ListItem",
      position: 1,
      name: "Maskera",
      item: viewUrl("demo", locale),
    },
  ]
  if (DOCS_SUB_VIEWS.has(view)) {
    items.push({
      "@type": "ListItem",
      position: 2,
      name: strings.navigation.docs,
      item: viewUrl("docs", locale),
    })
  }
  items.push({
    "@type": "ListItem",
    position: items.length + 1,
    name: breadcrumbLabel(view, locale),
    item: viewUrl(view, locale),
  })
  return {
    "@type": "BreadcrumbList",
    "@id": `${viewUrl(view, locale)}#breadcrumb`,
    itemListElement: items,
  } as const
}

function schemaNameFor(view: View, locale: Locale): string {
  const strings = copies[locale]
  switch (view) {
    case "transparency":
      return strings.transparency.title
    case "testdata":
      return strings.testData.title
    case "privacy":
      return strings.privacy.title
    case "services":
      return strings.meta.servicesSchemaName
    case "accuracy":
      return strings.accuracy.title
    case "security":
      return strings.security.title
    case "about":
      return strings.about.title
    case "faq":
      return strings.faq.title
    case "docs":
      return strings.docs.overview.title
    case "docsMcp":
      return strings.docs.mcp.title
    case "docsClients":
      return strings.docs.clients.title
    case "docsSdk":
      return strings.docs.sdk.title
    case "docsTroubleshooting":
      return strings.docs.troubleshooting.title
    case "industries":
      return strings.industries.title
    case "vsPresidio":
      return strings.comparePresidio.title
    case "vsAvidentifiera":
      return strings.compareAvidentifiera.title
    case "guideChatgptGdpr":
      return strings.gdprAiGuide.title
    default:
      return strings.meta.siteName
  }
}

export function jsonLdFor(view: View, locale: Locale): { "@context": string; "@graph": object[] } {
  const strings = copies[locale]
  const meta = getViewMeta(locale)[view]
  const url = viewUrl(view, locale)
  const name = schemaNameFor(view, locale)
  const dateModified = benchmarkRelease.publishedAt
  const websiteRef = { "@id": `${SITE_ORIGIN}/#website` }
  const orgRef = { "@id": `${SITE_ORIGIN}/#hagvall-labs` }
  const personRef = { "@id": `${SITE_ORIGIN}/#joel` }
  const baseGraph: object[] = [websiteJsonLd(locale), organizationJsonLd(locale), PERSON_JSON_LD]

  if (view === "demo") {
    const featureList =
      locale === "sv"
        ? [
            "Lokal maskering av svenska namn, personnummer, adresser, telefonnummer och e-post",
            "Webbläsartillägg för AI-chattar (text samt PDF-, Word- och Excel-filer)",
            "Lokal LLM-proxy, MCP-server och guard-hooks för AI-agenter (@maskera/mcp)",
            "Öppen källkod (MIT) med npm-paket (maskera, @maskera/core) och svensk NER-modell",
          ]
        : [
            "On-device redaction of Swedish names, personnummer, addresses, phone numbers, and emails",
            "Browser extension for AI chats (text plus PDF, Word, and Excel attachments)",
            "Local LLM proxy, MCP server, and guard hooks for AI agents (@maskera/mcp)",
            "Open-source MIT npm SDK (maskera, @maskera/core) and Swedish NER model",
          ]
    const keywords =
      locale === "sv"
        ? "maskera personuppgifter, svensk PII, GDPR AI, personnummer, anonymisera text AI, Microsoft Copilot GDPR, ChatGPT GDPR, lokal MCP-server, svensk NER-modell"
        : "Swedish PII redaction, GDPR AI privacy, on-device NER, personnummer masking, local MCP server, LLM proxy, Microsoft Presidio alternative Swedish"
    const appRef = { "@id": `${SITE_ORIGIN}/#app` }
    return {
      "@context": "https://schema.org",
      "@graph": [
        ...baseGraph,
        {
          "@type": "WebPage",
          "@id": `${url}#webpage`,
          name: meta.title,
          url,
          description: meta.description,
          inLanguage: locale,
          dateModified,
          isPartOf: websiteRef,
          publisher: orgRef,
          mainEntity: appRef,
          primaryImageOfPage: {
            "@type": "ImageObject",
            url: meta.ogImage,
            width: 1200,
            height: 630,
          },
          speakable: {
            "@type": "SpeakableSpecification",
            cssSelector: ["h1", ".lede"],
          },
        },
        {
          "@type": "WebApplication",
          "@id": `${SITE_ORIGIN}/#app`,
          name: strings.meta.siteName,
          alternateName: "Maskera",
          url,
          description: meta.description,
          applicationCategory: "SecurityApplication",
          operatingSystem: "Any",
          browserRequirements: "Requires JavaScript",
          softwareVersion: productContract.packages.maskera,
          isAccessibleForFree: true,
          license: MIT_LICENSE_URL,
          codeRepository: REPO_URL,
          releaseNotes: `${REPO_URL}/releases`,
          softwareHelp: {
            "@type": "CreativeWork",
            url: viewUrl("docs", locale),
          },
          keywords,
          dateModified,
          screenshot: {
            "@type": "ImageObject",
            url: meta.ogImage,
            width: 1200,
            height: 630,
            caption: meta.ogImageAlt,
          },
          featureList,
          inLanguage: locale,
          isPartOf: websiteRef,
          offers: {
            "@type": "Offer",
            price: "0",
            priceCurrency: "SEK",
            availability: "https://schema.org/InStock",
            url,
          },
          author: personRef,
          publisher: orgRef,
          sameAs: APP_SAME_AS,
        },
      ],
    }
  }

  const breadcrumb = breadcrumbJsonLd(view, locale)
  const breadcrumbRef = { "@id": breadcrumb["@id"] }
  const pageId = `${url}#webpage`
  const pageRef = { "@id": pageId }
  const pageImage = {
    "@type": "ImageObject",
    url: meta.ogImage,
    width: 1200,
    height: 630,
  }
  const pageShared = {
    "@id": pageId,
    name,
    url,
    description: meta.description,
    inLanguage: locale,
    dateModified,
    isPartOf: websiteRef,
    publisher: orgRef,
    breadcrumb: breadcrumbRef,
    primaryImageOfPage: pageImage,
  }
  const articleId = `${url}#article`
  const articleRef = { "@id": articleId }
  const articleShared = {
    "@type": "TechArticle",
    "@id": articleId,
    headline: name,
    name,
    url,
    description: meta.description,
    inLanguage: locale,
    datePublished: INITIAL_PUBLICATION_DATE,
    dateModified,
    mainEntityOfPage: pageRef,
    isPartOf: websiteRef,
    author: personRef,
    publisher: orgRef,
    image: pageImage,
    speakable: {
      "@type": "SpeakableSpecification",
      cssSelector:
        view === "transparency"
          ? ["h1", "#hur-fungerar"]
          : view === "docsTroubleshooting"
            ? ["h1", ".docs-verify"]
            : ["h1", ".prose-lede"],
    },
  }

  if (view === "faq") {
    return {
      "@context": "https://schema.org",
      "@graph": [
        ...baseGraph,
        breadcrumb,
        {
          ...pageShared,
          "@type": "FAQPage",
          mainEntity: strings.faq.groups.flatMap((group) =>
            group.items.map((item) => ({
              "@type": "Question",
              name: item.q,
              acceptedAnswer: { "@type": "Answer", text: item.a },
            })),
          ),
        },
      ],
    }
  }

  if (view === "services") {
    const [extensionTrack, agentsTrack, sdkTrack] = strings.services.tracks
    const inStock = "https://schema.org/InStock"
    return {
      "@context": "https://schema.org",
      "@graph": [
        ...baseGraph,
        breadcrumb,
        {
          ...pageShared,
          "@type": "WebPage",
          mainEntity: {
            "@type": "ItemList",
            itemListElement: [
              {
                "@type": "ListItem",
                position: 1,
                item: {
                  "@type": "SoftwareApplication",
                  name: `Maskera ${extensionTrack.title}`,
                  description: extensionTrack.summary,
                  applicationCategory: "SecurityApplication",
                  operatingSystem: SUPPORTED_EXTENSION_BROWSERS,
                  softwareVersion: EXTENSION_ZIP_VERSION,
                  isAccessibleForFree: true,
                  url: `${url}#tillagg`,
                  ...(CHROME_STORE_URL ? { installUrl: CHROME_STORE_URL } : {}),
                  ...(LIVE_STORE_URLS.length ? { sameAs: LIVE_STORE_URLS } : {}),
                  downloadUrl: EXTENSION_DOWNLOAD_URL,
                  provider: orgRef,
                  offers: [
                    {
                      "@type": "Offer",
                      name: strings.services.compare.freeTitle,
                      price: String(productContract.plans.free.priceSek),
                      priceCurrency: "SEK",
                      availability: inStock,
                      url: CHROME_STORE_URL ?? `${url}#tillagg`,
                    },
                    {
                      "@type": "Offer",
                      name: strings.services.compare.proTitle,
                      price: String(productContract.plans.pro.priceSekMonthly),
                      priceCurrency: "SEK",
                      availability: inStock,
                      url: `${url}#jamfor`,
                      priceSpecification: {
                        "@type": "UnitPriceSpecification",
                        price: String(productContract.plans.pro.priceSekMonthly),
                        priceCurrency: "SEK",
                        unitText: "MONTH",
                        referenceQuantity: {
                          "@type": "QuantitativeValue",
                          value: 1,
                          unitCode: "MON",
                        },
                        valueAddedTaxIncluded: productContract.plans.pro.vatIncluded,
                      },
                    },
                    {
                      "@type": "Offer",
                      name: strings.services.compare.teamTitle,
                      price: String(productContract.plans.team.priceSekMonthly),
                      priceCurrency: "SEK",
                      availability: inStock,
                      url: `${url}#jamfor`,
                      eligibleQuantity: {
                        "@type": "QuantitativeValue",
                        minValue: productContract.plans.team.minSeats,
                      },
                      priceSpecification: {
                        "@type": "UnitPriceSpecification",
                        price: String(productContract.plans.team.priceSekMonthly),
                        priceCurrency: "SEK",
                        unitText: "MONTH",
                        referenceQuantity: {
                          "@type": "QuantitativeValue",
                          value: 1,
                          unitCode: "MON",
                        },
                        valueAddedTaxIncluded: productContract.plans.team.vatIncluded,
                      },
                    },
                  ],
                },
              },
              {
                "@type": "ListItem",
                position: 2,
                item: {
                  "@type": "SoftwareApplication",
                  name: `Maskera ${agentsTrack.title}`,
                  description: agentsTrack.summary,
                  applicationCategory: "DeveloperApplication",
                  operatingSystem: "macOS, Linux, Windows",
                  softwareVersion: productContract.packages.mcp,
                  isAccessibleForFree: true,
                  license: MIT_LICENSE_URL,
                  codeRepository: REPO_URL,
                  url: `${url}#agenter`,
                  sameAs: "https://www.npmjs.com/package/@maskera/mcp",
                  provider: orgRef,
                  offers: {
                    "@type": "Offer",
                    price: "0",
                    priceCurrency: "SEK",
                    availability: inStock,
                    url: viewUrl("docsMcp", locale),
                  },
                },
              },
              {
                "@type": "ListItem",
                position: 3,
                item: {
                  "@type": "SoftwareApplication",
                  name: `Maskera ${sdkTrack.title}`,
                  description: sdkTrack.summary,
                  applicationCategory: "DeveloperApplication",
                  operatingSystem: "Web browser, Node.js 18+",
                  softwareVersion: productContract.packages.maskera,
                  isAccessibleForFree: true,
                  license: MIT_LICENSE_URL,
                  codeRepository: REPO_URL,
                  url: `${url}#kod`,
                  sameAs: "https://www.npmjs.com/package/maskera",
                  provider: orgRef,
                  offers: {
                    "@type": "Offer",
                    price: "0",
                    priceCurrency: "SEK",
                    availability: inStock,
                    url: viewUrl("docsSdk", locale),
                  },
                },
              },
            ],
          },
        },
      ],
    }
  }

  if (view === "accuracy") {
    const datasetId = `${url}#benchmark-dataset`
    const modelId = `${SITE_ORIGIN}/#model`
    const maskeraBench = independentSummary.maskera
    const modelSizeMb = Math.round(sizeMb("maskera"))
    const variableMeasured = [
      ...(maskeraBench.names
        ? [
            {
              "@type": "PropertyValue",
              name: "Swedish names hidden (zero-overlap independent corpora)",
              value: `${maskeraBench.names.maskedPct.toFixed(1)}%`,
              description: `${maskeraBench.names.masked} of ${maskeraBench.names.total} names hidden`,
            },
          ]
        : []),
      ...(maskeraBench.namesLowercase
        ? [
            {
              "@type": "PropertyValue",
              name: "Lowercase Swedish names hidden",
              value: `${maskeraBench.namesLowercase.maskedPct.toFixed(1)}%`,
              description: `${maskeraBench.namesLowercase.masked} of ${maskeraBench.namesLowercase.total} lowercase names hidden`,
            },
          ]
        : []),
      ...(maskeraBench.places
        ? [
            {
              "@type": "PropertyValue",
              name: "Swedish places hidden",
              value: `${maskeraBench.places.maskedPct.toFixed(1)}%`,
              description: `${maskeraBench.places.masked} of ${maskeraBench.places.total} places hidden`,
            },
          ]
        : []),
      ...(maskeraBench.addresses
        ? [
            {
              "@type": "PropertyValue",
              name: "Swedish street addresses and postcodes hidden",
              value: `${maskeraBench.addresses.maskedPct.toFixed(1)}%`,
              description: `${maskeraBench.addresses.masked} of ${maskeraBench.addresses.total} addresses and postcodes hidden`,
            },
          ]
        : []),
      ...(maskeraBench.overMasking
        ? [
            {
              "@type": "PropertyValue",
              name: "Detection rate on entity-free Swedish sentences (lower is better)",
              value: `${maskeraBench.overMasking.pct.toFixed(1)}%`,
              description: `${maskeraBench.overMasking.withDetection} of ${maskeraBench.overMasking.sentences} entity-free sentences`,
            },
          ]
        : []),
      {
        "@type": "PropertyValue",
        name: "On-device ONNX model download size (q4)",
        value: `${modelSizeMb} MB`,
      },
    ]
    return {
      "@context": "https://schema.org",
      "@graph": [
        ...baseGraph,
        breadcrumb,
        {
          ...pageShared,
          "@type": "WebPage",
          mainEntity: articleRef,
        },
        {
          ...articleShared,
          about: { "@id": modelId },
          mainEntity: { "@id": datasetId },
          citation: `${SITE_ORIGIN}/whitepaper.pdf`,
        },
        {
          "@type": "SoftwareSourceCode",
          "@id": modelId,
          name: "maskera-sv-ner",
          description:
            locale === "sv"
              ? `Öppen svensk NER-modell (${modelSizeMb} MB q4 ONNX, MIT) som maskerar namn, platser, organisationer och gatuadresser lokalt.`
              : `Open-source Swedish NER model (${modelSizeMb} MB q4 ONNX, MIT) that masks names, places, organisations and street addresses on-device.`,
          version: benchmarkRelease.release,
          codeRepository: HF_MODEL_URL,
          sameAs: HF_MODEL_URL,
          runtimePlatform: "ONNX Runtime (WebGPU, WASM, CPU)",
          license: MIT_LICENSE_URL,
          author: personRef,
          creator: orgRef,
        },
        {
          "@type": "Dataset",
          "@id": datasetId,
          name:
            locale === "sv"
              ? `Maskera ${benchmarkRelease.release} oberoende svensk PII-benchmark`
              : `Maskera ${benchmarkRelease.release} independent Swedish PII benchmark`,
          description: meta.description,
          url,
          version: benchmarkRelease.release,
          dateModified,
          inLanguage: locale,
          license: MIT_LICENSE_URL,
          creator: orgRef,
          about: { "@id": modelId },
          variableMeasured,
          measurementTechnique:
            "Zero-overlap CPU evaluation across SUC 3.0 test, SIC2 Swedish blogs, MultiCoNER v2 Swedish persons, and ai4privacy openpii Swedish rows (23,980 texts).",
          distribution: [
            {
              "@type": "DataDownload",
              encodingFormat: "application/json",
              contentUrl: `${SITE_ORIGIN}/benchmark-release.json`,
            },
            {
              "@type": "DataDownload",
              encodingFormat: "application/json",
              contentUrl: `https://raw.githubusercontent.com/joelhagvall/maskera/main/docs/benchmark-independent-${benchmarkRelease.release}.json`,
            },
            {
              "@type": "DataDownload",
              encodingFormat: "application/pdf",
              contentUrl: `${SITE_ORIGIN}/whitepaper.pdf`,
            },
          ],
        },
      ],
    }
  }

  if (view === "docs") {
    return {
      "@context": "https://schema.org",
      "@graph": [
        ...baseGraph,
        breadcrumb,
        {
          ...pageShared,
          "@type": "CollectionPage",
          hasPart: (["docsMcp", "docsClients", "docsSdk", "docsTroubleshooting"] as const).map(
            (sub) => ({
              "@type": "TechArticle",
              headline: schemaNameFor(sub, locale),
              name: schemaNameFor(sub, locale),
              url: viewUrl(sub, locale),
              description: getViewMeta(locale)[sub].description,
            }),
          ),
        },
      ],
    }
  }

  if (view === "docsMcp") {
    const appId = `${url}#mcp-app`
    return {
      "@context": "https://schema.org",
      "@graph": [
        ...baseGraph,
        breadcrumb,
        {
          ...pageShared,
          "@type": "WebPage",
          mainEntity: articleRef,
        },
        {
          ...articleShared,
          about: { "@id": appId },
        },
        {
          "@type": "SoftwareApplication",
          "@id": appId,
          name: "@maskera/mcp",
          description: meta.description,
          applicationCategory: "DeveloperApplication",
          operatingSystem: "macOS, Linux, Windows",
          softwareVersion: productContract.packages.mcp,
          isAccessibleForFree: true,
          license: MIT_LICENSE_URL,
          codeRepository: REPO_URL,
          url,
          sameAs: "https://www.npmjs.com/package/@maskera/mcp",
          author: personRef,
          publisher: orgRef,
          offers: {
            "@type": "Offer",
            price: "0",
            priceCurrency: "SEK",
            availability: "https://schema.org/InStock",
            url,
          },
        },
      ],
    }
  }

  if (view === "docsSdk") {
    const codeId = `${url}#sdk-code`
    return {
      "@context": "https://schema.org",
      "@graph": [
        ...baseGraph,
        breadcrumb,
        {
          ...pageShared,
          "@type": "WebPage",
          mainEntity: articleRef,
        },
        {
          ...articleShared,
          about: { "@id": codeId },
        },
        {
          "@type": "SoftwareSourceCode",
          "@id": codeId,
          name: "maskera",
          description: meta.description,
          version: productContract.packages.maskera,
          programmingLanguage: ["TypeScript", "JavaScript"],
          runtimePlatform: "Web browser, Node.js 18+",
          codeRepository: REPO_URL,
          license: MIT_LICENSE_URL,
          author: personRef,
          sameAs: [
            "https://www.npmjs.com/package/maskera",
            "https://www.npmjs.com/package/@maskera/core",
          ],
        },
      ],
    }
  }

  if (view === "docsClients") {
    const steps =
      locale === "sv"
        ? [
            {
              "@type": "HowToStep",
              position: 1,
              name: "Installera eller starta lokal proxy",
              text: "Kör npx -y @maskera/mcp wrap -- claude eller npx -y @maskera/mcp install claude-code --root . --no-raw-restore.",
            },
            {
              "@type": "HowToStep",
              position: 2,
              name: "Verifiera noll läckor med påhittad svensk data",
              text: "Kör npx -y @maskera/mcp doctor --root . för att få ett verifierat maskera-setup-receipt/v1 utan personuppgifter.",
            },
            {
              "@type": "HowToStep",
              position: 3,
              name: "Läs och skriv känsliga filer via Maskera MCP",
              text: "Använd maskera_read_file och maskera_write_file så att originaltexten stannar lokalt och återställs på disk.",
            },
          ]
        : [
            {
              "@type": "HowToStep",
              position: 1,
              name: "Install or start the local proxy",
              text: "Run npx -y @maskera/mcp wrap -- claude or npx -y @maskera/mcp install claude-code --root . --no-raw-restore.",
            },
            {
              "@type": "HowToStep",
              position: 2,
              name: "Verify zero leaks with fictional Swedish data",
              text: "Run npx -y @maskera/mcp doctor --root . to generate a zero-PII maskera-setup-receipt/v1.",
            },
            {
              "@type": "HowToStep",
              position: 3,
              name: "Read and write sensitive files via Maskera MCP",
              text: "Use maskera_read_file and maskera_write_file so raw text stays local and restores on disk.",
            },
          ]
    const howToId = `${url}#howto`
    return {
      "@context": "https://schema.org",
      "@graph": [
        ...baseGraph,
        breadcrumb,
        {
          ...pageShared,
          "@type": "WebPage",
          mainEntity: { "@id": howToId },
        },
        {
          "@type": "HowTo",
          "@id": howToId,
          name,
          description: meta.description,
          inLanguage: locale,
          image: pageImage,
          step: steps,
        },
      ],
    }
  }

  if (
    view === "docsTroubleshooting" ||
    view === "security" ||
    view === "transparency" ||
    view === "vsPresidio" ||
    view === "vsAvidentifiera" ||
    view === "guideChatgptGdpr"
  ) {
    return {
      "@context": "https://schema.org",
      "@graph": [
        ...baseGraph,
        breadcrumb,
        {
          ...pageShared,
          "@type": "WebPage",
          mainEntity: articleRef,
        },
        {
          ...articleShared,
          ...(view === "security" || view === "transparency" || view === "vsPresidio"
            ? { citation: `${SITE_ORIGIN}/whitepaper.pdf` }
            : {}),
        },
      ],
    }
  }

  if (view === "industries") {
    return {
      "@context": "https://schema.org",
      "@graph": [
        ...baseGraph,
        breadcrumb,
        {
          ...pageShared,
          "@type": "CollectionPage",
          mainEntity: {
            "@type": "ItemList",
            itemListElement: strings.industries.sections.map((section, index) => ({
              "@type": "ListItem",
              position: index + 1,
              name: section.title,
              description: section.body,
              url: `${url}#${section.id}`,
            })),
          },
        },
      ],
    }
  }

  if (view === "about") {
    return {
      "@context": "https://schema.org",
      "@graph": [
        ...baseGraph,
        breadcrumb,
        {
          ...pageShared,
          "@type": ["AboutPage", "ContactPage"],
          mainEntity: orgRef,
        },
      ],
    }
  }

  return {
    "@context": "https://schema.org",
    "@graph": [
      ...baseGraph,
      breadcrumb,
      {
        ...pageShared,
        "@type": "WebPage",
      },
    ],
  }
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
}

/** Renders a localized static HTML shell (see vite.config.ts). */
export function renderRouteHtml(view: View, locale: Locale = activeLocale): string {
  const meta = getViewMeta(locale)[view]
  const title = escapeHtml(meta.title)
  const description = escapeHtml(meta.description)
  const ogImage = meta.ogImage
  const ogImageAlt = escapeHtml(meta.ogImageAlt)
  const url = viewUrl(view, locale)
  const alternateSv = viewUrl(view, "sv")
  const alternateEn = viewUrl(view, "en")
  const structuredData = JSON.stringify(jsonLdFor(view, locale), null, 2)
    .replace(/</g, "\\u003c")
    .replace(/\n/g, "\n      ")
  // Only the docs pages show mono text above the fold (home page placeholders
  // use sans and the code tab is hidden until clicked).
  const isDocsView =
    view === "docs" ||
    view === "docsMcp" ||
    view === "docsClients" ||
    view === "docsSdk" ||
    view === "docsTroubleshooting"
  const monoPreload = isDocsView
    ? `
    <link rel="preload" href="/fonts/geist-mono-latin.woff2" as="font" type="font/woff2" crossorigin />`
    : ""

  const isArticleView = ARTICLE_VIEWS.has(view)
  const ogType = isArticleView ? "article" : "website"
  const articleMeta = isArticleView
    ? `
    <meta property="article:modified_time" content="${benchmarkRelease.publishedAt}" />
    <meta property="article:author" content="https://joelhagvall.com" />`
    : ""
  const llmsFullPath = locale === "sv" ? "/llms-full-sv.txt" : "/llms-full.txt"
  const llmsFullTitle =
    locale === "sv"
      ? "Maskera komplett svensk dokumentation (LLMs)"
      : "Maskera full English documentation (LLMs)"

  return `<!doctype html>
<html lang="${locale}">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <link rel="icon" type="image/svg+xml" href="/favicon.svg" />
    <link rel="icon" type="image/png" sizes="96x96" href="/favicon-96.png" />
    <link rel="apple-touch-icon" href="/apple-touch-icon.png" />
    <link rel="manifest" href="${manifestPath(locale)}" />
    <title>${title}</title>
    <meta name="description" content="${description}" />
    <meta name="robots" content="${ROBOTS_DIRECTIVE}" />
    <link rel="canonical" href="${url}" />
    <link rel="alternate" hreflang="sv" href="${alternateSv}" />
    <link rel="alternate" hreflang="en" href="${alternateEn}" />
    <link rel="alternate" hreflang="x-default" href="${alternateSv}" />
    <link rel="alternate" type="text/markdown" href="${markdownPathFor(viewPath(view, locale))}" />
    <link rel="describedby" type="text/plain" href="/llms.txt" />
    <link rel="alternate" type="text/plain" href="${llmsFullPath}" title="${llmsFullTitle}" />
    <meta name="theme-color" content="#ffffff" />
    <script src="/theme-init.js"></script>

    <meta property="og:type" content="${ogType}" />${articleMeta}
    <meta property="og:site_name" content="maskera" />
    <meta property="og:locale" content="${locale === "sv" ? "sv_SE" : "en_GB"}" />
    <meta property="og:locale:alternate" content="${locale === "sv" ? "en_GB" : "sv_SE"}" />
    <meta property="og:url" content="${url}" />
    <meta property="og:title" content="${title}" />
    <meta property="og:description" content="${description}" />
    <meta property="og:image" content="${ogImage}" />
    <meta property="og:image:width" content="1200" />
    <meta property="og:image:height" content="630" />
    <meta property="og:image:type" content="image/png" />
    <meta property="og:image:alt" content="${ogImageAlt}" />
    <meta name="twitter:card" content="summary_large_image" />
    <meta name="twitter:title" content="${title}" />
    <meta name="twitter:description" content="${description}" />
    <meta name="twitter:image" content="${ogImage}" />
    <meta name="twitter:image:alt" content="${ogImageAlt}" />

    <script type="application/ld+json">
      ${structuredData}
    </script>
    <link rel="preload" href="/fonts/geist-latin.woff2" as="font" type="font/woff2" crossorigin />${monoPreload}
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/src/main.tsx"></script>
  </body>
</html>
`
}
