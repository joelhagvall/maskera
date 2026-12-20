import type { Copy } from "./i18n"
import { TOKEN_RE } from "./segments"

// Both locales show the same Swedish test values, including the SDK's custom case ID.
export const COVERAGE_EXAMPLES = [
  { label: "NAMN", original: "Bo" },
  { label: "PLATS", original: "Boden" },
  { label: "PERSONNUMMER", original: "19900101-2385" },
  { label: "ADRESS", original: "Påhittsgatan 12B" },
  { label: "EPOST", original: "sara@example.com" },
  { label: "BANKGIRO", original: "991-2346" },
  { label: "JOURNALNUMMER", original: "TEST-JOURNAL-01" },
  { label: "IP_ADRESS", original: "192.0.2.14" },
  { label: "ARENDE", original: "ÄRENDE-2026-0412" },
] satisfies { label: keyof Copy["homeCoverage"]["groups"]; original: string }[]

/**
 * The hero stage shows three different real-world Swedish use cases, one per
 * surface: employment law (LAS) in the browser extension, a statutory pay
 * audit in an AI agent reading and writing local files, and an urgent SaaS
 * support pipeline in your own code. Every example's `masked` text is verified
 * against the real model by `pnpm check:claims`.
 *
 * The browser scene is a real capture of the extension (fictional test data),
 * rendered and checked against the real model by maskera-extension
 * `bun run capture:hero`. `prompt` and `masked` are copied from that script's
 * HERO_SCENES entry for this id; test/heroScenes.test.ts compares them when
 * the sibling checkout exists and reads `height` back from the image file.
 */
export const HERO_SCENE = {
  id: "juridik",
  height: 834,
  prompt:
    "Bo Ek (781101-2397) i Boden sades upp efter 9 år utan omplaceringsutredning. Muntlig varning i mars, ingen skriftlig. Vilka brott mot LAS riskerar skadestånd? Ombud: Liv Ek (070-174 06 12).",
  masked:
    "[NAMN_1] ([PERSONNUMMER_1]) i [PLATS_1] sades upp efter 9 år utan omplaceringsutredning. Muntlig varning i mars, ingen skriftlig. Vilka brott mot LAS riskerar skadestånd? Ombud: [NAMN_2] ([TELEFON_1]).",
} as const

/**
 * The AI-agent hero scene: HR reads a local payroll file through
 * `maskera_read_file` and writes a negotiation brief locally through
 * `maskera_write_file`. Swedish in both locales: it is the AI's input and
 * output on Swedish data, like restoreDemo.replies.
 */
export const AGENT_SCENE = {
  files: { read: "loner-2026.csv", write: "rapport.md" },
  prompt:
    "Bo Ek (781101-2397), projektledare i Boden: 51 800 kr/mån (median för lika arbete: 47 000 kr). Kontakt HR: Liv Ek (liv.ek@example.com).",
  masked:
    "[NAMN_1] ([PERSONNUMMER_1]), projektledare i [PLATS_1]: 51 800 kr/mån (median för lika arbete: 47 000 kr). Kontakt HR: [NAMN_2] ([EPOST_1]).",
  reply:
    "Avvikelse > 3 % i [PLATS_1]: [NAMN_1] ([PERSONNUMMER_1]) ligger 4 800 kr/mån över medianen för lika arbete. Underlag skickas till HR: [NAMN_2] ([EPOST_1]).",
} as const

/**
 * The developer-code hero scene: a SaaS support pipeline masks an urgent
 * customer email locally before LLM triage and restores the draft reply.
 */
export const CODE_SCENE = {
  prompt:
    "Bo Ek (bo.ek@example.com, 070-174 06 12): Dubbeldragning 4 900 kr på faktura till bankgiro 991-2346. Säger upp avtalet i dag om det inte löses före kl 15.",
  masked:
    "[NAMN_1] ([EPOST_1], [TELEFON_1]): Dubbeldragning 4 900 kr på faktura till bankgiro [BANKGIRO_1]. Säger upp avtalet i dag om det inte löses före kl 15.",
  reply:
    "Prioritet: akut (risk för uppsägning). Återbetala 4 900 kr från bankgiro [BANKGIRO_1], ring [NAMN_1] på [TELEFON_1] före kl 15 och skicka kreditnota till [EPOST_1].",
} as const

/**
 * The home page's link-preview sample: a standalone high-impact Swedish prompt
 * sized for a 1200 px social card. `masked` is verified against the real NER
 * model by `pnpm check:claims`.
 */
export const OG_SAMPLE = {
  prompt: "Granska 4 års journaler för Bo Ek (781101-2397, Boden): vad missar vi?",
  masked: "Granska 4 års journaler för [NAMN_1] ([PERSONNUMMER_1], [PLATS_1]): vad missar vi?",
} as const

/**
 * Identifiers the agent scene shows verbatim, as an agent prints them: the
 * MCP connector's name and the argument name of maskera_read_file. Code, not
 * copy, so they stay the same in every language.
 */
export const AGENT_CONNECTOR = { name: "maskera", readArg: "path" } as const

export const HERO_SCENE_WIDTH = 1368
export const HERO_SCENE_1X_WIDTH = 660
export const HERO_SCENE_1X_HEIGHT = 402
export const HERO_SCENE_MOBILE_WIDTH = 380
export const HERO_SCENE_MOBILE_HEIGHT = 232
export const HERO_POPUP_WIDTH = 680
export const HERO_POPUP_HEIGHT = 1128
export const HERO_POPUP_1X_WIDTH = 272
export const HERO_POPUP_1X_HEIGHT = 451

export const HERO_PREVIEW_SIZES = "(max-width: 720px) calc(100vw - 38px), min(62vw, 615px)"
export const HERO_POPUP_SIZES = "(max-width: 720px) 1px, min(27vw, 267px)"

/** The three places the stage shows, in tab order. */
export const HERO_STAGES = ["browser", "agent", "code"] as const
export type HeroStage = (typeof HERO_STAGES)[number]

/** Appends a content hash query string from vite.config.ts so immutable hero caching busts automatically on recapture. */
export function heroAssetUrl(path: string): string {
  const hashes = typeof __HERO_ASSET_HASHES__ !== "undefined" ? __HERO_ASSET_HASHES__ : undefined
  const hash = hashes?.[path]
  return hash ? `${path}?v=${hash}` : path
}

export function heroScenePath(id: string): string {
  return heroAssetUrl(`/hero/extension-preview-${id}.webp`)
}

export function heroScene1xPath(id: string): string {
  return heroAssetUrl(`/hero/extension-preview-${id}-${HERO_SCENE_1X_WIDTH}.webp`)
}

export function heroSceneMobilePath(id: string): string {
  return heroAssetUrl(`/hero/extension-preview-${id}-${HERO_SCENE_MOBILE_WIDTH}.webp`)
}

export function heroSceneSrcSet(id: string): string {
  return [
    `${heroSceneMobilePath(id)} ${HERO_SCENE_MOBILE_WIDTH}w`,
    `${heroScene1xPath(id)} ${HERO_SCENE_1X_WIDTH}w`,
    `${heroScenePath(id)} ${HERO_SCENE_WIDTH}w`,
  ].join(", ")
}

export function heroPopupPath(): string {
  return heroAssetUrl("/hero/extension-popup.webp")
}

export function heroPopup1xPath(): string {
  return heroAssetUrl(`/hero/extension-popup-${HERO_POPUP_1X_WIDTH}.webp`)
}

export function heroPopupSrcSet(): string {
  return `${heroPopup1xPath()} ${HERO_POPUP_1X_WIDTH}w, ${heroPopupPath()} ${HERO_POPUP_WIDTH}w`
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

function tokensOf(masked: string): RegExpExecArray[] {
  return [...masked.matchAll(TOKEN_RE)]
}

/**
 * The restore key for a prompt and its masked form: each placeholder mapped
 * to the original text it replaced. Derived, so the scenes never carry a
 * second hand-typed copy of the personal data.
 */
export function restoreMap(prompt: string, masked: string): Record<string, string> {
  const tokens = tokensOf(masked)
  const linePattern = (capture: string) => {
    let pattern = ""
    let last = 0
    for (const token of tokens) {
      pattern += `${escapeRegExp(masked.slice(last, token.index))}${capture}`
      last = token.index + token[0].length
    }
    return new RegExp(`^${pattern}${escapeRegExp(masked.slice(last))}$`)
  }
  const match = linePattern("(.+?)").exec(prompt)
  if (!match) throw new Error("masked text does not line up with its prompt")
  // Two placeholders with only a space between them ("[NAMN_1] [PERSONNUMMER_1]"
  // for "Bo Ek 781101-2397") can be split more than one way. The text alone
  // cannot say where one ends, so refuse rather than restore "Bo" and
  // "Ek 781101-2397".
  const greedy = linePattern("(.+)").exec(prompt)
  if (greedy?.some((value, i) => value !== match[i])) {
    throw new Error("masked text lines up with its prompt in more than one way")
  }
  const map: Record<string, string> = {}
  tokens.forEach((token, index) => {
    const value = match[index + 1]
    const existing = map[token[0]]
    if (existing !== undefined && existing !== value) {
      throw new Error(`${token[0]} stands for two different values`)
    }
    map[token[0]] = value
  })
  return map
}

/** How many distinct details a masked text hides. */
export function placeholderCount(masked: string): number {
  return new Set(tokensOf(masked).map((token) => token[0])).size
}
