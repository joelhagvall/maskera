import { TOKEN_RE } from "./segments"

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
 * The home page's link-preview sample: the start of HERO_SCENE, short enough
 * for one line on a 1200 px card. `masked` is what `maskera-mcp guard
 * --redact` returns for `prompt`; test/heroScenes.test.ts keeps both in step
 * with HERO_SCENE.
 */
export const OG_SAMPLE = {
  prompt: "Bo Ek (781101-2397) i Boden sades upp efter 9 år.",
  masked: "[NAMN_1] ([PERSONNUMMER_1]) i [PLATS_1] sades upp efter 9 år.",
} as const

/**
 * Identifiers the agent scene shows verbatim, as an agent prints them: the
 * MCP connector's name and the argument name of maskera_read_file. Code, not
 * copy, so they stay the same in every language.
 */
export const AGENT_CONNECTOR = { name: "maskera", readArg: "path" } as const

export const HERO_SCENE_WIDTH = 1368

/** The three places the stage shows, in tab order. */
export const HERO_STAGES = ["browser", "agent", "code"] as const
export type HeroStage = (typeof HERO_STAGES)[number]

export function heroScenePath(id: string): string {
  return `/hero/extension-preview-${id}.webp`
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
