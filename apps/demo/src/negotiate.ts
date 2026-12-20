// RFC 9110 §12.5.1 Accept negotiation, dependency-free so the routing
// middleware (edge bundle) and the tests share one implementation.

export type MediaRange = {
  type: string
  subtype: string
  q: number
  /** Number of media-type parameters other than q (more = more specific). */
  params: number
  /** Position in the Accept header; earlier wins ties between equal q. */
  position: number
}

/**
 * Parses an Accept header into media ranges. A missing or empty header means
 * any media type (RFC 9110: "A request without any Accept header field
 * implies that the user agent will accept any media type in response").
 */
export function parseAccept(header: string | null | undefined): MediaRange[] {
  const value = (header ?? "").trim()
  if (!value) return [{ type: "*", subtype: "*", q: 1, params: 0, position: 0 }]
  const ranges: MediaRange[] = []
  value.split(",").forEach((part, position) => {
    const [media, ...paramParts] = part.trim().split(";")
    const [rawType, rawSubtype] = media.trim().toLowerCase().split("/")
    if (!rawType) return
    let q = 1
    let params = 0
    for (const param of paramParts) {
      const [key, raw] = param.trim().split("=")
      if (key?.trim().toLowerCase() === "q") {
        const parsed = Number.parseFloat(raw ?? "")
        q = Number.isFinite(parsed) ? Math.min(1, Math.max(0, parsed)) : 1
      } else if (key?.trim()) {
        params += 1
      }
    }
    ranges.push({
      type: rawType,
      subtype: rawSubtype && rawSubtype.length > 0 ? rawSubtype : "*",
      q,
      params,
      position,
    })
  })
  return ranges.length > 0 ? ranges : [{ type: "*", subtype: "*", q: 1, params: 0, position: 0 }]
}

function specificity(range: MediaRange): number {
  if (range.type === "*") return 0
  if (range.subtype === "*") return 1
  return 2 + range.params
}

function matchesParts(range: MediaRange, type: string, subtype: string): boolean {
  if (range.type === "*") return true
  if (range.type !== type) return false
  return range.subtype === "*" || range.subtype === subtype
}

/**
 * Picks the offered media type the client prefers. For each offered type the
 * most specific matching range decides its q (so `text/html;q=0` beats the
 * full wildcard even when the wildcard comes first). Highest q wins; ties go to the range
 * the client listed first, then to the server's offer order. Returns null
 * when nothing acceptable remains (q=0 everywhere or no match), which is the
 * 406 case.
 */
export function selectMediaType(
  acceptHeader: string | null | undefined,
  offered: readonly string[],
): string | null {
  if (offered.length === 0) return null
  const trimmed = (acceptHeader ?? "").trim()
  if (!trimmed || trimmed === "*/*") return offered[0] ?? null
  const ranges = parseAccept(trimmed)
  let bestType: string | null = null
  let bestQ = -1
  let bestPos = Number.POSITIVE_INFINITY
  for (let offerIndex = 0; offerIndex < offered.length; offerIndex++) {
    const offeredType = offered[offerIndex] as string
    const slash = offeredType.indexOf("/")
    const oType = (slash >= 0 ? offeredType.slice(0, slash) : offeredType).toLowerCase()
    const oSub = slash >= 0 ? offeredType.slice(slash + 1).toLowerCase() : ""
    let chosen: MediaRange | null = null
    let chosenSpec = -1
    for (let i = 0; i < ranges.length; i++) {
      const range = ranges[i] as MediaRange
      if (!matchesParts(range, oType, oSub)) continue
      const spec = specificity(range)
      if (
        !chosen ||
        spec > chosenSpec ||
        (spec === chosenSpec && range.position < chosen.position)
      ) {
        chosen = range
        chosenSpec = spec
      }
    }
    if (!chosen || chosen.q <= 0) continue
    if (
      bestType === null ||
      chosen.q > bestQ ||
      (chosen.q === bestQ && chosen.position < bestPos)
    ) {
      bestType = offeredType
      bestQ = chosen.q
      bestPos = chosen.position
    }
  }
  return bestType
}
