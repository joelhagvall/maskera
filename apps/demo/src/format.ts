import { activeLocale } from "./i18n"

export function formatPct(pct: number): string {
  const fixed = pct.toFixed(1)
  return activeLocale === "sv" ? `${fixed.replace(".", ",")} %` : `${fixed}%`
}

export function formatMs(ms: number): string {
  const fixed = ms.toFixed(1)
  return activeLocale === "sv" ? `${fixed.replace(".", ",")} ms` : `${fixed} ms`
}

export function formatCount(n: number): string {
  return n.toLocaleString(activeLocale === "sv" ? "sv-SE" : "en-GB")
}

export function formatMb(mb: number): string {
  return `${Math.round(mb)} MB`
}
