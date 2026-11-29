import { useSyncExternalStore } from "react"
import type svType from "./sv.json"

export type Locale = "sv" | "en"
export type Copy = typeof svType

const loaded: Partial<Record<Locale, Copy>> = {}
const pending: Partial<Record<Locale, Promise<Copy>>> = {}

export function registerLocales(entries: Partial<Record<Locale, Copy>>): void {
  if (entries.sv) loaded.sv = entries.sv
  if (entries.en) loaded.en = entries.en
}

export function hasLocale(locale: Locale): boolean {
  return loaded[locale] !== undefined
}

export function loadLocale(locale: Locale): Promise<Copy> {
  const existing = loaded[locale]
  if (existing) return Promise.resolve(existing)
  const inflight = pending[locale]
  if (inflight) return inflight
  const promise = (locale === "en" ? import("./en.json") : import("./sv.json")).then((mod) => {
    loaded[locale] = mod.default
    delete pending[locale]
    return mod.default
  })
  pending[locale] = promise
  return promise
}

function getLocaleCopy(locale: Locale): Copy {
  const data = loaded[locale]
  if (!data) {
    throw new Error(`Locale "${locale}" is not loaded yet; call loadLocale("${locale}") first`)
  }
  return data
}

export const copies: Record<Locale, Copy> = new Proxy({} as Record<Locale, Copy>, {
  get(_target, property: string | symbol) {
    if (property === "sv" || property === "en") return getLocaleCopy(property)
    return undefined
  },
  ownKeys() {
    return (["sv", "en"] as const).filter((locale) => loaded[locale] !== undefined)
  },
  getOwnPropertyDescriptor(_target, property: string | symbol) {
    if ((property === "sv" || property === "en") && loaded[property] !== undefined) {
      return { enumerable: true, configurable: true, value: loaded[property] }
    }
    return undefined
  },
})

export function localeFromPath(pathname: string): Locale {
  return pathname === "/en" || pathname.startsWith("/en/") ? "en" : "sv"
}

export let activeLocale: Locale =
  typeof window === "undefined" ? "sv" : localeFromPath(window.location.pathname)

const listeners = new Set<() => void>()

export function setActiveLocale(locale: Locale) {
  if (locale === activeLocale) return
  activeLocale = locale
  // The build-time prerender runs this in Node, where there is no document.
  if (typeof document !== "undefined") document.documentElement.lang = locale
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function useLocale(): Locale {
  return useSyncExternalStore(
    subscribe,
    () => activeLocale,
    // Server snapshot: the build-time prerender sets activeLocale per route
    // before rendering, and the browser derives it from the URL at module
    // load, so both sides hydrate against the same locale.
    () => activeLocale,
  )
}

// Components read copy during render. The proxy keeps those reads localized
// after an in-page language switch without forcing every leaf component to
// subscribe separately; useRoute's locale subscription rerenders the App tree.
const copy = new Proxy({} as Copy, {
  get(_target, property: keyof Copy) {
    return getLocaleCopy(activeLocale)[property]
  },
})

/** Fills `{name}` slots in a copy string. */
export function fill(template: string, values: Record<string, string>): string {
  return template.replace(/\{(\w+)\}/g, (_, key: string) => values[key] ?? "")
}

export default copy
