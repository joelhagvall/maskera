import type { CSSProperties } from "react"
import copy from "./i18n"

export interface LabelMeta {
  sv: string
  /**
   * A distinct, readable hue per PII type, picked far apart so neighbours
   * never blend, and dark enough for 4.5:1 (WCAG AA) as small text on the
   * tinted token backgrounds. This is the light-mode value.
   */
  color: string
  /**
   * Dark-mode value, DERIVED not eyeballed: same hue, lightness raised until
   * the colour clears 4.5:1 against its own tinted pill on a dark surface
   * (ratios in the comments, computed with the WCAG formula). Ported back
   * from maskera-cloud's apps/web/src/lib/labels.ts, which was ported from
   * this file - the two repos share one visual language, so edit them
   * together and do not hand-tune either column without re-measuring.
   */
  dark: string
}

function labelEntry(key: keyof typeof copy.labels, color: string, dark: string): LabelMeta {
  return {
    get sv() {
      return copy.labels[key]
    },
    color,
    dark,
  }
}

// The trailing comments carry the measured contrasts "light | dark", kept in
// sync with the sibling file in maskera-cloud (see the `dark` doc above).
export const LABEL_META: Readonly<Record<string, LabelMeta>> = {
  // names
  NAMN: labelEntry("NAMN", "#1d4ed8", "#5e82e8"), // blue - 5.72 | 4.66
  // places & addresses
  PLATS: labelEntry("PLATS", "#166534", "#29bc61"), // green - 6.14 | 6.45
  ADRESS: labelEntry("ADRESS", "#b8420a", "#db5c1f"), // orange (kept apart from ORGANISATION's brown by lightness, measured) - 4.75 | 4.52
  POSTNUMMER: labelEntry("POSTNUMMER", "#3f6212", "#7dc224"), // lime - 6.09 | 7.14
  LAGENHETSNUMMER: labelEntry("LAGENHETSNUMMER", "#065f46", "#1dc998"), // emerald - 6.56 | 7.27
  FASTIGHETSBETECKNING: labelEntry("FASTIGHETSBETECKNING", "#9a3412", "#fb923c"), // rust - 5.96 | 7.19
  // organisations
  ORGANISATION: labelEntry("ORGANISATION", "#713f12", "#c66e20"), // dark brown - 7.39 | 4.54
  ORGANISATIONSNUMMER: labelEntry("ORGANISATIONSNUMMER", "#854d0e", "#c9781d"), // yellow - 5.90 | 4.89
  // structured ids & contact
  PERSONNUMMER: labelEntry("PERSONNUMMER", "#b91c1c", "#e55252"), // red - 5.45 | 4.57
  SAMORDNINGSNUMMER: labelEntry("SAMORDNINGSNUMMER", "#be123c", "#e64d72"), // rose - 5.29 | 4.59
  FODELSEDATUM: labelEntry("FODELSEDATUM", "#9f1239", "#fb7185"), // crimson - 6.40 | 6.15
  EPOST: labelEntry("EPOST", "#0369a1", "#1d8cc9"), // sky blue (kept apart from TELEFON's teal, measured) - 5.13 | 4.54
  TELEFON: labelEntry("TELEFON", "#115e59", "#23c2b8"), // teal - 6.49 | 7.09
  IBAN: labelEntry("IBAN", "#6d28d9", "#9b6ce5"), // violet - 6.04 | 4.53
  BANKGIRO: labelEntry("BANKGIRO", "#7e22ce", "#aa66e6"), // purple - 5.92 | 4.59
  PLUSGIRO: labelEntry("PLUSGIRO", "#a21caf", "#d23ee0"), // fuchsia - 5.36 | 4.51
  KORTNUMMER: labelEntry("KORTNUMMER", "#be185d", "#e54889"), // pink - 5.12 | 4.57
  KONTONUMMER: labelEntry("KONTONUMMER", "#6b21a8", "#a965dc"), // deep purple - 7.30 | 4.83
  JOURNALNUMMER: labelEntry("JOURNALNUMMER", "#4c1d95", "#9c72df"), // deep violet - 9.10 | 5.03
  REGNUMMER: labelEntry("REGNUMMER", "#4338ca", "#817adc"), // indigo - 6.71 | 4.58
  IP_ADRESS: labelEntry("IP_ADRESS", "#334155", "#7087a9"), // slate - 8.76 | 4.57
  URL: labelEntry("URL", "#075985", "#1d8dc9"), // sky - 6.44 | 4.58
}

const FALLBACK: LabelMeta = { sv: "", color: "#334155", dark: "#7087a9" }
const FALLBACK_CACHE = new Map<string, LabelMeta>()

export function labelMeta(label: string): LabelMeta {
  const meta = LABEL_META[label]
  if (meta) return meta
  if (!label) {
    return {
      get sv() {
        return copy.labels.fallback
      },
      color: FALLBACK.color,
      dark: FALLBACK.dark,
    }
  }
  let cached = FALLBACK_CACHE.get(label)
  if (!cached) {
    cached = Object.freeze({ sv: label, color: FALLBACK.color, dark: FALLBACK.dark })
    FALLBACK_CACHE.set(label, cached)
  }
  return cached
}

type PiiVariables = CSSProperties & Record<`--pii-${string}`, string>

const STYLE_CACHE = new Map<string, Readonly<PiiVariables>>()

function piiVariables(meta: LabelMeta): Readonly<PiiVariables> {
  const key = `${meta.color}|${meta.dark}`
  let style = STYLE_CACHE.get(key)
  if (!style) {
    style = Object.freeze({
      "--pii-light": meta.color,
      "--pii-dark": meta.dark,
      "--pii-light-bg": `${meta.color}1a`,
      "--pii-dark-bg": `${meta.dark}1a`,
      "--pii-light-border": `${meta.color}73`,
      "--pii-dark-border": `${meta.dark}73`,
      "--pii-light-highlight": `${meta.color}29`,
      "--pii-dark-highlight": `${meta.dark}29`,
    })
    STYLE_CACHE.set(key, style)
  }
  return style
}

/**
 * Underline-highlight recipe for marked text in the editors. Adds no width,
 * so it can sit in a backdrop layer behind a transparent textarea.
 */
export function hlStyle(meta: LabelMeta) {
  return piiVariables(meta)
}

/** Tinted pill recipe, shared by placeholder tokens and the stats tags. */
export function pillStyle(meta: LabelMeta) {
  return piiVariables(meta)
}
