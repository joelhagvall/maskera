# Roadmap

Forward-looking only. Published metrics live in [`docs/BENCHMARKS.md`](BENCHMARKS.md), model training history in [`training/README.md`](../training/README.md), and release history in each package's `CHANGELOG.md`.

## Clinical profile (`profile: "clinical"`)

- [ ] Settle the genitive trade-off for diagnosis eponyms (e.g. "Wilms tumör" vs patient genitive).
- [ ] Confirm licence compatibility for ICD-10-SE / KVÅ and Läkemedelsverket drug-name lists before shipping lazily inside `profile: "clinical"`.
- [ ] Add a clean clinical hard-negative family in `maskera-training` for telegraphic care prose.

## Independent evaluation

- [ ] Complete human-authored fictional target-register collection (support/chat, legal, healthcare) via [`GOLD_SET_PLAN.md`](GOLD_SET_PLAN.md) and [`GOLD_SET_STAGE2_PROMPTS.md`](GOLD_SET_STAGE2_PROMPTS.md), frozen with `node scripts/check-independent-gold.mjs --freeze`.
- [ ] Expand OCR-noise and misspelling regression coverage without retaining real customer records.
- [ ] Support aggregate-only partner evaluation inside partner environments (no raw text or error values returned).

## Coverage and developer experience

- [ ] Additional structured detectors in `@maskera/core`: bank clearing + account validation, IBAN mod-97 check, Swedish VAT numbers, IPv6.
- [ ] Per-detection confidence scores.
- [ ] `redactStream()` for streaming chat-as-you-type redaction.
- [ ] Sub-20 MB model option if a deployment target requires a smaller footprint than the default 68 MB q4 model.

## Framework wrappers (on demand)

- `@maskera/node`: Express/Fetch middleware and AI SDK wrappers.
- `@maskera/react`: `usePrivacyGuard()` and `<RedactedInput />`.
