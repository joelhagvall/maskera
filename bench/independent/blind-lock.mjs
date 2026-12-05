/**
 * Fail-closed lock protecting locked virgin blind and sealed holdout corpora
 * (`tmp/indep/final_blind_*`, `sealed_holdout`) from accidental evaluation runs.
 *
 * Set `MASKERA_ALLOW_FINAL_BLIND=1` only after explicit approval.
 */

const LOCKED_BLIND_SEGMENT_RE =
  /(?:^|\/)(?:final_blind[^/]*|sealed_corpora[^/]*|sealed_holdout[^/]*)(?:\/|$)/i

/** Return true when a path targets a locked virgin blind or sealed holdout corpus. */
export function isLockedBlindPath(filePath) {
  const normalized = String(filePath ?? "").replaceAll("\\", "/")
  return LOCKED_BLIND_SEGMENT_RE.test(normalized)
}

/** Throw before loading any model if a locked blind/sealed path is passed without explicit opt-in. */
export function assertNotLockedBlindCorpus(filePaths, env = process.env) {
  if (env.MASKERA_ALLOW_FINAL_BLIND === "1") return
  for (const filePath of filePaths) {
    if (isLockedBlindPath(filePath)) {
      throw new Error(
        `refusing to run on locked virgin blind/sealed corpus "${filePath}" without explicit approval (set MASKERA_ALLOW_FINAL_BLIND=1 only after approval)`,
      )
    }
  }
}
