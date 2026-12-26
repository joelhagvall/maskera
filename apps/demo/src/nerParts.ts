import type { NerRecognizer } from "maskera"

/**
 * Aim for a part to take this long. Shorter parts let an edit through sooner but fill the
 * model's batches worse: 2 s made a text about 10 % slower on one thread.
 */
const PART_MS = 4_000
/** Shorter texts are analyzed in one go. */
const SHORT_TEXT_CHARS = 3_000
/** The first part measures the device, so it is small enough for the slowest ones. */
const FIRST_PART_CHARS = 1_000
const LONGEST_FIRST_PART_CHARS = 2_000
/** Smaller parts would mostly repeat work. */
const MIN_PART_CHARS = 500
/**
 * Text without line breaks repeats some work at every cut, so its parts may take this long.
 * Well below the silence that makes the page give up on the worker.
 */
const LONGEST_PART_MS = 12_000

/**
 * Where the next part may end: before a blank line, else after a line that ends a
 * sentence, else anywhere. The choice only affects how much work is repeated, never the
 * answer.
 */
function nextPartEnd(text: string, from: number, partChars: number, longest: number): number {
  const earliest = from + partChars
  const latest = from + longest
  if (earliest >= text.length) return text.length

  const blankLine = /\r?\n[ \t]*\r?\n/g
  blankLine.lastIndex = earliest
  const blank = blankLine.exec(text)
  if (blank && blank.index < latest) return blank.index

  const sentenceLine = /[.!?][ \t]*\r?\n/g
  sentenceLine.lastIndex = earliest
  const line = sentenceLine.exec(text)
  if (line && line.index < latest) return line.index + line[0].length

  return Math.min(latest, text.length)
}

/**
 * Runs the model over the start of a long text, a part further each time, before the
 * caller analyzes the whole text. The recognizer remembers every paragraph and block it
 * has analyzed, so each step, and the final pass over the whole text, only runs what is
 * new. The answer still comes from that final pass alone.
 *
 * `onPart` runs after each part. If it rejects, the analysis stops there.
 */
export function createPartwiseAnalysis(detect: NerRecognizer["detect"]) {
  // The slowest pace seen: remembered parts take no time and say nothing about the model.
  let slowestMsPerChar = 0

  return async (text: string, onPart: (analyzedChars: number) => Promise<void>): Promise<void> => {
    if (text.length <= SHORT_TEXT_CHARS) return
    let from = 0
    for (;;) {
      const charsIn = (ms: number) => Math.max(MIN_PART_CHARS, Math.floor(ms / slowestMsPerChar))
      const partChars = slowestMsPerChar ? charsIn(PART_MS) : FIRST_PART_CHARS
      const longest = slowestMsPerChar ? charsIn(LONGEST_PART_MS) : LONGEST_FIRST_PART_CHARS
      const end = nextPartEnd(text, from, partChars, longest)
      if (end >= text.length) return
      const startedAt = performance.now()
      await detect(text.slice(0, end))
      slowestMsPerChar = Math.max(slowestMsPerChar, (performance.now() - startedAt) / (end - from))
      await onPart(end)
      from = end
    }
  }
}
