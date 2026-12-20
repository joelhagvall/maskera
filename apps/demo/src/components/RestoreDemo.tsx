import type { RedactResult } from "@maskera/core"
import { memo, useMemo, useReducer } from "react"
import copy from "../i18n"
import type { SurrogateResult } from "../privacyLab"
import {
  RestoredText,
  SurrogateHighlight,
  SurrogateRestoredText,
  TokenHighlight,
} from "../segments"
import { OverlayEditor } from "./OverlayEditor"
import { TryStep } from "./TryStep"

function fill(template: string, values: Record<string, string | null>): string {
  return template.replace(/\{(\w+)\}/g, (_, key: string) => values[key] ?? "")
}

const SURROGATE_TOKEN_RE = /\[[A-ZÅÄÖ0-9_]+\]/g

const hasOwnProp = Object.prototype.hasOwnProperty

/** First placeholder token in `map` matching any of the given label prefixes. */
function pickToken(map: Record<string, string>, ...labels: string[]): string | null {
  for (const label of labels) {
    const prefix = `[${label}_`
    for (const k in map) {
      if (hasOwnProp.call(map, k) && k.startsWith(prefix)) return k
    }
  }
  return null
}

/** Every placeholder token for `label` in `map`, in the order the text produced them. */
function tokensOf(map: Record<string, string>, label: string): string[] {
  const index = (token: string) => Number(token.slice(label.length + 2, -1))
  return Object.keys(map)
    .filter((k) => k.startsWith(`[${label}_`))
    .sort((a, b) => index(a) - index(b))
}

/**
 * Per-scenario AI replies, each written in its own domain (screening, name
 * disambiguation, support, complaints, journal, litigation, casework) so the answer card follows the scenario the
 * visitor picked. Every reply is built from the live map's placeholders, so it
 * restores end to end and gracefully drops a clause when a token is absent.
 */
const REPLIES: Record<string, (map: Record<string, string>) => string> = {
  hr: (map) => {
    const namn = pickToken(map, "NAMN")
    const email = pickToken(map, "EPOST")
    const who = namn ? fill(copy.restoreDemo.replies.hr.person, { name: namn }) : ""
    const back = namn
      ? fill(copy.restoreDemo.replies.hr.contact, {
          name: namn,
          email: email ? fill(copy.restoreDemo.replies.hr.email, { email }) : "",
        })
      : copy.restoreDemo.replies.hr.fallback
    return `${fill(copy.restoreDemo.replies.hr.lead, { person: who })} ${back}`
  },
  // The reply keeps the ambiguous words (bo, liv, dag, Parkinsons sjukdom) in
  // clear text next to the restored names, which is the point of the scenario.
  kontext: (map) => {
    const names = tokensOf(map, "NAMN")
    const place = pickToken(map, "PLATS")
    const org = pickToken(map, "ORGANISATION")
    const pnr = pickToken(map, "PERSONNUMMER")
    const caller = names.length > 2 ? names[names.length - 1] : null
    const parts = [copy.restoreDemo.replies.kontext.lead]
    if (names[0] && place)
      parts.push(fill(copy.restoreDemo.replies.kontext.home, { name: names[0], place }))
    if (names[1] && org)
      parts.push(fill(copy.restoreDemo.replies.kontext.work, { name: names[1], org }))
    parts.push(
      caller
        ? fill(copy.restoreDemo.replies.kontext.callback, {
            name: caller,
            pnr: pnr ? fill(copy.restoreDemo.replies.kontext.pnr, { pnr }) : "",
          })
        : pnr
          ? fill(copy.restoreDemo.replies.kontext.fallbackPnr, { pnr })
          : copy.restoreDemo.replies.kontext.fallback,
    )
    return parts.join(" ")
  },
  klagomal: (map) => {
    const namn = pickToken(map, "NAMN")
    const card = pickToken(map, "KORTNUMMER")
    const phone = pickToken(map, "TELEFON")
    const who = namn ? fill(copy.restoreDemo.replies.klagomal.person, { name: namn }) : ""
    const parts = [
      fill(copy.restoreDemo.replies.klagomal.lead, { person: who }),
      card
        ? fill(copy.restoreDemo.replies.klagomal.refund, { card })
        : copy.restoreDemo.replies.klagomal.refundFallback,
      copy.restoreDemo.replies.klagomal.compensation,
    ]
    if (phone) parts.push(fill(copy.restoreDemo.replies.klagomal.call, { phone }))
    return parts.join(" ")
  },
  support: (map) => {
    const namn = pickToken(map, "NAMN")
    const card = pickToken(map, "KORTNUMMER")
    const contact = pickToken(map, "TELEFON", "EPOST")
    const who = namn ? fill(copy.restoreDemo.replies.support.person, { name: namn }) : ""
    const sparr = card ? fill(copy.restoreDemo.replies.support.card, { card }) : ""
    const back = contact
      ? fill(copy.restoreDemo.replies.support.contact, {
          person: namn ? fill(copy.restoreDemo.replies.support.contactPerson, { name: namn }) : "",
          contact,
        })
      : copy.restoreDemo.replies.support.fallback
    return `${fill(copy.restoreDemo.replies.support.lead, { person: who, card: sparr })} ${back}`
  },
  vard: (map) => {
    const namn = pickToken(map, "NAMN")
    const email = pickToken(map, "EPOST")
    const phone = pickToken(map, "TELEFON")
    const who = namn ? fill(copy.restoreDemo.replies.vard.person, { name: namn }) : ""
    const parts = [fill(copy.restoreDemo.replies.vard.lead, { person: who })]
    if (email) parts.push(fill(copy.restoreDemo.replies.vard.email, { email }))
    if (phone) parts.push(fill(copy.restoreDemo.replies.vard.phone, { phone }))
    return parts.join(" ")
  },
  juridik: (map) => {
    const namn = pickToken(map, "NAMN")
    const konto = pickToken(map, "BANKGIRO", "IBAN", "PLUSGIRO")
    const who = namn ? fill(copy.restoreDemo.replies.juridik.person, { name: namn }) : ""
    const parts = [fill(copy.restoreDemo.replies.juridik.lead, { person: who })]
    if (konto) parts.push(fill(copy.restoreDemo.replies.juridik.payment, { account: konto }))
    parts.push(copy.restoreDemo.replies.juridik.closing)
    return parts.join(" ")
  },
  kommun: (map) => {
    const namn = pickToken(map, "NAMN")
    const email = pickToken(map, "EPOST")
    const who = namn ? fill(copy.restoreDemo.replies.kommun.person, { name: namn }) : ""
    const parts = [fill(copy.restoreDemo.replies.kommun.lead, { person: who })]
    if (namn && email)
      parts.push(fill(copy.restoreDemo.replies.kommun.contact, { name: namn, email }))
    return parts.join(" ")
  },
}

/** "a, b och c" - comma-joined clauses with "och" before the last. */
function joinClauses(parts: string[]): string {
  if (parts.length <= 1) return parts[0]
  return `${parts.slice(0, -1).join(", ")} ${copy.restoreDemo.joinWord} ${parts[parts.length - 1]}`
}

/**
 * A believable AI reply for the current redaction, written with the very
 * placeholders the model would have received. Restoring it demonstrates the
 * round trip end to end without asking the visitor to actually call an AI.
 * Derived from the live map, so it gains the person's name the moment the
 * model layer adds it. When a scenario id is given, its domain-specific reply
 * is used; otherwise (e.g. "Egen text") a generic reply woven from whichever
 * token types the visitor's own text produced.
 */
export function sampleAiReply(map: Record<string, string>, scenarioId?: string): string {
  const builder = scenarioId ? REPLIES[scenarioId] : undefined
  if (builder) return builder(map)

  const namn = pickToken(map, "NAMN")
  const adress = pickToken(map, "ADRESS")
  const plats = pickToken(map, "PLATS")
  const id = pickToken(map, "PERSONNUMMER", "SAMORDNINGSNUMMER", "ORGANISATIONSNUMMER", "REGNUMMER")
  const contact = pickToken(map, "TELEFON", "EPOST")
  const konto = pickToken(map, "KORTNUMMER", "IBAN", "BANKGIRO", "PLUSGIRO")
  const org = pickToken(map, "ORGANISATION")

  // Weave in at most four placeholders, claimed in demonstrativeness order:
  // enough for the restore card to show several round trips, few enough that
  // the reply still reads as an answer rather than an inventory.
  let budget = namn ? 3 : 4
  const spend = (token: string | null): boolean => {
    if (!token || budget === 0) return false
    budget--
    return true
  }
  const hasAdress = spend(adress)
  const hasPlats = spend(plats)
  const hasId = spend(id)
  const hasContact = spend(contact)
  const hasKonto = spend(konto)
  const hasOrg = spend(org)

  const clauses = [
    `${copy.restoreDemo.generic.case}${namn ? ` ${copy.restoreDemo.generic.for} ${namn}` : ""}${hasOrg ? ` ${copy.restoreDemo.generic.atOrganization} ${org}` : ""}`,
  ]
  if (hasAdress) {
    clauses.push(
      `${copy.restoreDemo.generic.address} ${adress}${hasPlats ? ` ${copy.restoreDemo.generic.inPlace} ${plats}` : ""}`,
    )
  } else if (hasPlats) {
    clauses.push(`${copy.restoreDemo.generic.place} ${plats}`)
  }
  if (hasId) clauses.push(`${copy.restoreDemo.generic.checked} ${id}`)

  // Catch-all: the text can mask only types no clause above covers (URL,
  // IP-adress, postnummer, lägenhetsnummer). Rather than reply without a
  // single placeholder, weave the first tokens in generically so the restore
  // card always has something to demonstrate.
  const anyToken = namn || hasAdress || hasPlats || hasId || hasContact || hasKonto || hasOrg
  if (!anyToken) {
    const rest = Object.keys(map).slice(0, 2)
    if (rest.length > 0) clauses.push(`${copy.restoreDemo.generic.noted} ${joinClauses(rest)}`)
  }

  const pay = hasKonto ? fill(copy.restoreDemo.generic.payment, { token: konto }) : ""
  const back = hasContact
    ? fill(copy.restoreDemo.generic.contact, {
        person: namn ? fill(copy.restoreDemo.generic.contactPerson, { name: namn }) : "",
        contact,
      })
    : copy.restoreDemo.generic.fallback
  return [fill(copy.restoreDemo.generic.lead, { clauses: joinClauses(clauses) }), pay, back]
    .filter(Boolean)
    .join(" ")
}

export type RestoreDraftSource = { kind: "auto" } | { kind: "custom"; text: string }

export interface RestoreDemoState {
  view: "restored" | "reply"
  draft: RestoreDraftSource
}

export type RestoreDemoEvent =
  | { type: "SHOW_RESTORED" }
  | { type: "SHOW_REPLY" }
  | { type: "EDIT_DRAFT"; text: string }
  | { type: "RESET_DRAFT" }

export const INITIAL_RESTORE_DEMO_STATE: RestoreDemoState = {
  view: "restored",
  draft: { kind: "auto" },
}

export function reduceRestoreDemo(
  state: RestoreDemoState,
  event: RestoreDemoEvent,
): RestoreDemoState {
  switch (event.type) {
    case "SHOW_RESTORED":
      return state.view === "restored" ? state : { ...state, view: "restored" }
    case "SHOW_REPLY":
      return state.view === "reply" ? state : { ...state, view: "reply" }
    case "EDIT_DRAFT":
      return { ...state, draft: { kind: "custom", text: event.text } }
    case "RESET_DRAFT":
      return state.draft.kind === "auto" ? state : { ...state, draft: { kind: "auto" } }
  }
}

/**
 * Step three of the demo: the AI answers with the placeholders still in place,
 * and maskera swaps the originals back in locally, using the key that never
 * left the device. The restored reply shows by default; a toggle shows the
 * AI's own reply with placeholders, which the visitor can edit. Only rendered
 * when there is something to restore.
 */
export const RestoreDemo = memo(function RestoreDemo({
  result,
  scenarioId,
  surrogateResult = null,
}: {
  result: RedactResult
  scenarioId?: string
  surrogateResult?: SurrogateResult | null
}) {
  const { map } = result
  const autoPlaceholderReply = useMemo(() => sampleAiReply(map, scenarioId), [map, scenarioId])
  const auto = useMemo(() => {
    if (!surrogateResult) return autoPlaceholderReply
    const tokenMap = surrogateResult.tokenToSurrogate
    return autoPlaceholderReply.replace(SURROGATE_TOKEN_RE, (token) =>
      hasOwnProp.call(tokenMap, token) ? (tokenMap[token] ?? token) : token,
    )
  }, [autoPlaceholderReply, surrogateResult])
  const [state, dispatch] = useReducer(reduceRestoreDemo, INITIAL_RESTORE_DEMO_STATE)
  const reply = state.draft.kind === "custom" ? state.draft.text : auto
  const showingReply = state.view === "reply"

  const toggle = (
    <fieldset className="try-toggle">
      <legend className="sr-only">{copy.restoreDemo.stepTitle}</legend>
      <button
        type="button"
        aria-pressed={!showingReply}
        onClick={() => dispatch({ type: "SHOW_RESTORED" })}
      >
        {copy.restoreDemo.showRestored}
      </button>
      <button
        type="button"
        aria-pressed={showingReply}
        onClick={() => dispatch({ type: "SHOW_REPLY" })}
      >
        {copy.restoreDemo.showReply}
      </button>
    </fieldset>
  )

  return (
    <TryStep
      n={3}
      label={
        <>
          {copy.restoreDemo.stepTitle} {toggle}
        </>
      }
      action={
        showingReply && state.draft.kind === "custom" ? (
          <button type="button" className="clear" onClick={() => dispatch({ type: "RESET_DRAFT" })}>
            {copy.restoreDemo.resetExample}
          </button>
        ) : null
      }
    >
      {showingReply ? (
        <OverlayEditor
          value={reply}
          onChange={(text) => dispatch({ type: "EDIT_DRAFT", text })}
          name="ai-response"
          ariaLabel={copy.restoreDemo.replyAria}
          className="editor reply-editor"
          language="sv"
          highlight={
            surrogateResult ? (
              <SurrogateHighlight
                text={reply}
                tokenToSurrogate={surrogateResult.tokenToSurrogate}
              />
            ) : (
              <TokenHighlight text={reply} />
            )
          }
        />
      ) : (
        <div className="output restored" lang="sv" translate="no">
          {surrogateResult ? (
            <SurrogateRestoredText
              text={reply}
              tokenToSurrogate={surrogateResult.tokenToSurrogate}
              map={map}
            />
          ) : (
            <RestoredText text={reply} map={map} />
          )}
        </div>
      )}
    </TryStep>
  )
})
