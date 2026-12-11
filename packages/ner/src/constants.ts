import type { PiiLabel } from "@maskera/core"

export type LabelMap = (entityGroup: string) => PiiLabel | null

const DEFAULT_LABEL_MAP: Record<string, PiiLabel> = {
  PER: "NAMN",
  LOC: "PLATS",
  ORG: "ORGANISATION",
  ADR: "ADRESS",
}

/**
 * Default {@link LabelMap}: maps maskera-sv-ner groups (PER, LOC, ORG, ADR)
 * to Swedish placeholder labels and sanitizes unknown third-party groups.
 */
export const defaultLabelMap: LabelMap = (g) => {
  const d = DEFAULT_LABEL_MAP[g]
  if (d) return d
  const k = g
    .replace(/^[BI]-/, "")
    .replace(/[\s_]/g, "")
    .toUpperCase()
  return DEFAULT_LABEL_MAP[k] ?? (k.replace(/[^A-Z0-9-]/g, "") || "PII")
}

/**
 * Common Swedish words the model can tag as PII in name-like positions.
 * Matched case-insensitively against the whole surface form.
 */
export const DEFAULT_DENYLIST: ReadonlySet<string> = new Set(
  (
    "kund,kunden,patient,patienten,klient,klienten,kandidat,kandidaten,sökande,sökanden," +
    "anhörig,anhöriga,sambo,sambon,make,maken,maka,makan,referens,referensen,motpart,motparten," +
    "handläggare,handläggaren,dotter,dottern,gamla,olåst,butik,butiken,vårdcentral,vårdcentralen," +
    "ombud,ombudet,byrå,byrån,mail,mailen,maila,mailar,mailade,mejl,mejlen,mejla,mejlar,mejlade," +
    "epost,e-post,tel,telefon,telefonnummer,mobil,mobilnummer,bankgiro,bankgirot,plusgiro,plusgirot," +
    "postgiro,iban,swish,konto,kontot,kontonummer,betalkonto,clearing,clearingnummer,clearingnr," +
    "betalkonto iban,kortnummer,personnummer,organisationsnummer,hej,hejhej,hejsan,tjena,tjenare," +
    "halloj,goddag,mvh,hälsningar,imorgon,idag,igår,imorse,inatt,buss,bussen,tåg,tåget,ip," +
    "aw,dr,vd,ekonomi,oss,vaken,penicillin"
  ).split(","),
)

export const LETTER = /\p{L}/u
export const DIGIT = /\p{N}/u
export const WHITESPACE = /\s/

export const isWhitespaceAt = (text: string, i: number): boolean => {
  if (i < 0 || i >= text.length) return false
  const c = text.charCodeAt(i)
  return c === 32 || (c >= 9 && c <= 13) || (c >= 128 && WHITESPACE.test(text[i] as string))
}

export const hasMoreThanOneCodePoint = (s: string): boolean => {
  const n = s.length
  if (n <= 1) return false
  if (n > 2) return true
  const hi = s.charCodeAt(0)
  const lo = s.charCodeAt(1)
  return !(hi >= 0xd800 && hi <= 0xdbff && lo >= 0xdc00 && lo <= 0xdfff)
}

export const prevCodePoint = (text: string, i: number): string => {
  if (i <= 0) return ""
  const unit = text.charCodeAt(i - 1)
  if (i >= 2 && unit >= 0xdc00 && unit <= 0xdfff) {
    const high = text.charCodeAt(i - 2)
    if (high >= 0xd800 && high <= 0xdbff) return text.slice(i - 2, i)
  }
  return text.slice(i - 1, i)
}

export const nextCodePoint = (text: string, i: number): string => {
  const cp = text.codePointAt(i)
  return cp === undefined ? "" : String.fromCodePoint(cp)
}
