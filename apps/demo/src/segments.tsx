import type { Redaction } from "@maskera/core"
import { memo, type ReactNode } from "react"
import { hlStyle, type LabelMeta, labelMeta, pillStyle } from "./labels"
import type { SurrogateReplacement } from "./privacyLab"

/** A placeholder token such as [NAMN_1]; group 1 is its label. */
export const TOKEN_RE = /\[([A-ZÅÄÖ_]+)_\d+\]/g

/** Original text with detected PII marked, colour-coded by category. */
export const HighlightedText = memo(function HighlightedText({
  text,
  redactions,
}: {
  text: string
  redactions: Redaction[]
}) {
  const nodes: ReactNode[] = []
  let last = 0
  for (let i = 0; i < redactions.length; i++) {
    const r = redactions[i] as Redaction
    if (r.start > last) nodes.push(text.slice(last, r.start))
    nodes.push(
      <mark key={`${r.start}-${r.label}`} className="hl" style={hlStyle(labelMeta(r.label))}>
        {text.slice(r.start, r.end)}
      </mark>,
    )
    last = r.end
  }
  if (last < text.length) nodes.push(text.slice(last))
  return (
    <>
      {nodes}
      {"\n"}
    </>
  )
})

/**
 * Placeholder tokens marked per category with the same underline style as the
 * input highlights. Unlike RedactedText's pills, this adds no width, so it can
 * sit in a backdrop overlay behind a transparent textarea and stay aligned.
 */
export const TokenHighlight = memo(function TokenHighlight({ text }: { text: string }) {
  const nodes: ReactNode[] = []
  let last = 0
  TOKEN_RE.lastIndex = 0
  for (let m = TOKEN_RE.exec(text); m !== null; m = TOKEN_RE.exec(text)) {
    const start = m.index
    const tok = m[0]
    if (start > last) nodes.push(text.slice(last, start))
    nodes.push(
      <mark key={`${start}-${tok}`} className="hl" style={hlStyle(labelMeta(m[1] ?? ""))}>
        {tok}
      </mark>,
    )
    last = start + tok.length
  }
  if (last < text.length) nodes.push(text.slice(last))
  return (
    <>
      {nodes}
      {"\n"}
    </>
  )
})

/** Redacted text with placeholder tokens styled per category. */
export const RedactedText = memo(function RedactedText({ text }: { text: string }) {
  const nodes: ReactNode[] = []
  let last = 0
  TOKEN_RE.lastIndex = 0
  for (let m = TOKEN_RE.exec(text); m !== null; m = TOKEN_RE.exec(text)) {
    const start = m.index
    const tok = m[0]
    if (start > last) nodes.push(text.slice(last, start))
    nodes.push(
      <span key={`${start}-${tok}`} className="token" style={pillStyle(labelMeta(m[1] ?? ""))}>
        {tok}
      </span>,
    )
    last = start + tok.length
  }
  if (last < text.length) nodes.push(text.slice(last))
  return <>{nodes}</>
})

/**
 * The reverse of RedactedText: text that still contains placeholder tokens,
 * rendered with each known token swapped back to its original value and marked
 * so the restored values stand out. Unknown tokens (no map entry) are left as
 * literal text. This is the "close the loop" view: what maskera hands back
 * after the AI has replied with the placeholders.
 */
export const RestoredText = memo(function RestoredText({
  text,
  map,
}: {
  text: string
  map: Record<string, string>
}) {
  const nodes: ReactNode[] = []
  let last = 0
  let i = 0
  for (const m of text.matchAll(TOKEN_RE)) {
    const token = m[0]
    const value = map[token]
    if (value == null) continue // not one of ours; leave it in the plain text
    const start = m.index
    if (start > last) nodes.push(text.slice(last, start))
    nodes.push(
      <mark key={`${start}-${token}-${i++}`} className="hl" style={hlStyle(labelMeta(m[1]))}>
        {value}
      </mark>,
    )
    last = start + token.length
  }
  if (last < text.length) nodes.push(text.slice(last))
  return <>{nodes}</>
})

interface CompiledSurrogates {
  readonly regex: RegExp
  readonly bySurrogate: ReadonlyMap<string, { readonly token: string; readonly meta: LabelMeta }>
}

const surrogateMatcherCache = new WeakMap<
  Readonly<Record<string, string>>,
  CompiledSurrogates | null
>()

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

function getSurrogateMatcher(
  tokenToSurrogate: Readonly<Record<string, string>>,
): CompiledSurrogates | null {
  if (surrogateMatcherCache.has(tokenToSurrogate)) {
    return surrogateMatcherCache.get(tokenToSurrogate) ?? null
  }
  const entries = Object.entries(tokenToSurrogate)
    .filter(([, sur]) => sur.length > 0)
    .sort(([, a], [, b]) => b.length - a.length)
  if (entries.length === 0) {
    surrogateMatcherCache.set(tokenToSurrogate, null)
    return null
  }
  const bySurrogate = new Map<string, { readonly token: string; readonly meta: LabelMeta }>()
  const patterns: string[] = []
  for (const [token, sur] of entries) {
    if (bySurrogate.has(sur)) continue
    const labelMatch = token.match(/^\[([A-ZÅÄÖ_]+)_\d+\]$/)
    bySurrogate.set(sur, { token, meta: labelMeta(labelMatch?.[1] ?? "NAMN") })
    patterns.push(escapeRegExp(sur))
  }
  const compiled: CompiledSurrogates = {
    regex: new RegExp(patterns.join("|"), "g"),
    bySurrogate,
  }
  surrogateMatcherCache.set(tokenToSurrogate, compiled)
  return compiled
}

/** Find non-overlapping ranges of known Ghost Twin surrogates inside an AI reply in O(N). */
/**
 * Redacted text rendered in Ghost Twins mode: each Swedish surrogate span is
 * styled in the exact WCAG category colour of the PII it replaced.
 */
export const SurrogateText = memo(function SurrogateText({
  text,
  replacements,
  tokenToSurrogate,
}: {
  text: string
  replacements?: readonly SurrogateReplacement[]
  tokenToSurrogate?: Readonly<Record<string, string>>
}) {
  const nodes: ReactNode[] = []
  let last = 0
  if (replacements && replacements.length > 0) {
    for (let i = 0; i < replacements.length; i++) {
      const r = replacements[i] as SurrogateReplacement
      if (r.start < 0 || r.end > text.length || r.end <= r.start) continue
      if (r.start > last) nodes.push(text.slice(last, r.start))
      nodes.push(
        <span
          key={`${r.start}-${r.placeholder}`}
          className="token"
          style={pillStyle(labelMeta(r.label))}
        >
          {text.slice(r.start, r.end)}
        </span>,
      )
      last = r.end
    }
  } else if (tokenToSurrogate) {
    const compiled = getSurrogateMatcher(tokenToSurrogate)
    if (compiled) {
      compiled.regex.lastIndex = 0
      for (let m = compiled.regex.exec(text); m !== null; m = compiled.regex.exec(text)) {
        const matched = m[0]
        const info = compiled.bySurrogate.get(matched)
        if (!info) continue
        if (m.index > last) nodes.push(text.slice(last, m.index))
        nodes.push(
          <span key={`${m.index}-${info.token}`} className="token" style={pillStyle(info.meta)}>
            {matched}
          </span>,
        )
        last = m.index + matched.length
      }
    }
  }
  if (last < text.length) nodes.push(text.slice(last))
  return <>{nodes}</>
})

/** Underline-highlight Ghost Twin surrogates inside the editable Step 3 reply box. */
export const SurrogateHighlight = memo(function SurrogateHighlight({
  text,
  tokenToSurrogate,
}: {
  text: string
  tokenToSurrogate: Readonly<Record<string, string>>
}) {
  const compiled = getSurrogateMatcher(tokenToSurrogate)
  const nodes: ReactNode[] = []
  let last = 0
  if (compiled) {
    compiled.regex.lastIndex = 0
    for (let m = compiled.regex.exec(text); m !== null; m = compiled.regex.exec(text)) {
      const matched = m[0]
      const info = compiled.bySurrogate.get(matched)
      if (!info) continue
      if (m.index > last) nodes.push(text.slice(last, m.index))
      nodes.push(
        <mark key={`${m.index}-${info.token}`} className="hl" style={hlStyle(info.meta)}>
          {matched}
        </mark>,
      )
      last = m.index + matched.length
    }
  }
  if (last < text.length) nodes.push(text.slice(last))
  return (
    <>
      {nodes}
      {"\n"}
    </>
  )
})

/**
 * Restore an AI reply written with Ghost Twins back to original values,
 * underlining each restored value in its category colour.
 */
export const SurrogateRestoredText = memo(function SurrogateRestoredText({
  text,
  tokenToSurrogate,
  map,
}: {
  text: string
  tokenToSurrogate: Readonly<Record<string, string>>
  map: Readonly<Record<string, string>>
}) {
  const compiled = getSurrogateMatcher(tokenToSurrogate)
  const nodes: ReactNode[] = []
  let last = 0
  let i = 0
  if (compiled) {
    compiled.regex.lastIndex = 0
    for (let m = compiled.regex.exec(text); m !== null; m = compiled.regex.exec(text)) {
      const matched = m[0]
      const info = compiled.bySurrogate.get(matched)
      if (!info) continue
      const original = map[info.token]
      if (original == null) continue
      if (m.index > last) nodes.push(text.slice(last, m.index))
      nodes.push(
        <mark key={`${m.index}-${info.token}-${i++}`} className="hl" style={hlStyle(info.meta)}>
          {original}
        </mark>,
      )
      last = m.index + matched.length
    }
  }
  if (last < text.length) nodes.push(text.slice(last))
  return <>{nodes}</>
})
