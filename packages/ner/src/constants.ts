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
export const defaultLabelMap: LabelMap = (group) => {
  const key = group
    .replace(/^[BI]-/, "")
    .replace(/[\s_]/g, "")
    .toUpperCase()
  const mapped = DEFAULT_LABEL_MAP[key]
  if (mapped) return mapped
  const safe = key.replace(/[^A-Z0-9-]/g, "")
  return safe === "" ? "PII" : safe
}

/**
 * Common Swedish words the model can tag as PII in name-like positions.
 * Matched case-insensitively against the whole surface form.
 */
export const DEFAULT_DENYLIST: ReadonlySet<string> = new Set([
  // role words that precede a name
  "kund",
  "kunden",
  "patient",
  "patienten",
  "klient",
  "klienten",
  "kandidat",
  "kandidaten",
  "sökande",
  "sökanden",
  "anhörig",
  "anhöriga",
  "sambo",
  "sambon",
  "make",
  "maken",
  "maka",
  "makan",
  "referens",
  "referensen",
  "motpart",
  "motparten",
  "handläggare",
  "handläggaren",
  "dotter",
  "dottern",
  // generic modifiers and service nouns
  "gamla",
  "olåst",
  "butik",
  "butiken",
  "vårdcentral",
  "vårdcentralen",
  "ombud",
  "ombudet",
  "byrå",
  "byrån",
  // contact channels
  "mail",
  "mailen",
  "maila",
  "mailar",
  "mailade",
  "mejl",
  "mejlen",
  "mejla",
  "mejlar",
  "mejlade",
  "epost",
  "e-post",
  "tel",
  "telefon",
  "telefonnummer",
  "mobil",
  "mobilnummer",
  // payment rails
  "bankgiro",
  "bankgirot",
  "plusgiro",
  "plusgirot",
  "postgiro",
  "iban",
  "swish",
  "konto",
  "kontot",
  "kontonummer",
  "betalkonto",
  "clearing",
  "clearingnummer",
  "clearingnr",
  "betalkonto iban",
  "kortnummer",
  "personnummer",
  "organisationsnummer",
  // greetings and sign-offs
  "hej",
  "hejhej",
  "hejsan",
  "tjena",
  "tjenare",
  "halloj",
  "goddag",
  "mvh",
  "hälsningar",
  // time words and transport/tech nouns
  "imorgon",
  "idag",
  "igår",
  "imorse",
  "inatt",
  "buss",
  "bussen",
  "tåg",
  "tåget",
  "ip",
  // short high-confidence model false positives
  "aw",
  "dr",
  "vd",
  "ekonomi",
  "oss",
  "vaken",
  "penicillin",
])

export const LETTER = /\p{L}/u
export const DIGIT = /\p{N}/u
export const WHITESPACE = /\s/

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
