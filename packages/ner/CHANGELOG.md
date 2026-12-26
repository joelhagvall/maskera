# maskera

## 0.17.5

### Patch Changes

- Short texts no longer wait behind a long one in the model queue. In one test, a short request behind a long document went from 8.8 s to 0.1 s, while long requests kept their speed. Pass the same `caller` object to calls that belong together to keep their order.

## 0.17.4

### Patch Changes

- Keep long agent sessions and hostile input fast. A new turn on top of 400 earlier turns now takes about 31 ms instead of 4.6 s, because resent history stays cached. Detectors run in linear time on hostile input, and long paragraphs keep their context when names are detected.
- Updated dependencies
  - @maskera/core@0.9.7

## 0.17.3

### Patch Changes

- Optimize core, NER, files, and MCP hot paths: 2x faster dense rule redaction (1.1 GB/s clean text), 16x faster incremental NER edit-tail caching with batched ONNX inference and microtask coalescing, zero-allocation file leak verification and batched Office XML redaction, Aho-Corasick anti-smuggling, reusable compiled restorer tries, and a 21.9 KB code-split MCP CLI.
- Updated dependencies
  - @maskera/core@0.9.6

## 0.17.2

### Patch Changes

- Sync package README and release metadata.

## 0.17.1

### Patch Changes

- Speed up rule scanning, zero-network warm NER loads, PDF/DOCX redaction, and MCP CLI startup.
- Updated dependencies
  - @maskera/core@0.9.4

## 0.17.0

### Minor Changes

- Upgrade the pinned Swedish NER model (`joelhagvall/maskera-sv-ner`) from v25 to v28 (`1cadac20252626c5b1f786b84c2f5cdb624de5ba`, 12-layer 32k-vocab vocab-aligned 18-student cross-recipe Model Soup distilled from KB-BERT, RoBERTa-large-1160k, ModernBERT-large, and scandmmBERT-base-scandinavian over up to 268,100 attested synthetic rows, 68 MB q4 / 100 MB q8). On the 23,980-sentence independent Swedish benchmark, v28 lifts name recall to 97.4% (+0.3 pp), lowercase names to 94.9% (+1.3 pp), places to 98.3% (+0.7 pp), and SIC2 blog recall across PER/LOC/ORG (+4.7 pp / +10.6 pp / +9.6 pp), with 4.5% pooled entity-free over-masking (2.2% on SIC2).
- Fix unbound `tokenizer.decode` in `enrichWithOffsets` and add Byte-BPE offset support.

## 0.16.0

### Minor Changes

- Upgrade the pinned Swedish NER model (`joelhagvall/maskera-sv-ner`) from v24 to v25 (`1ad153734ed977da054f06dfb063cfe99b08e2ff`, 12-layer 32k-vocab warm-started 7-student model soup distilled from a 3-seed KB-BERT + 5-seed RoBERTa-large-1160k teacher ensemble over 253,600 attested synthetic rows, 68 MB q4 / 100 MB q8). On the 23,980-sentence independent Swedish benchmark, v25 lifts name recall to 97.1% (+0.1 pp), lowercase names to 93.6% (+0.8 pp), places to 97.6% (+0.3 pp), street addresses + postcodes to 95.6% (+0.4 pp), and cuts entity-free over-masking to 4.3% (-0.1 pp).

## 0.15.0

### Minor Changes

- Upgrade the pinned Swedish NER model (`joelhagvall/maskera-sv-ner`) from v22 (8-layer, 43 MB q4) to v24 (`d246bbaf5b5610d89808474b16c2a9fccfead172`, 12-layer 32k-vocab 3-student model soup distilled from KB-BERT + RoBERTa-large-1160k, 68 MB q4 / 100 MB q8). On the 23,980-sentence independent Swedish benchmark, v24 lifts name recall to 97.0% (+1.7 pp), lowercase names to 92.8% (+3.7 pp), places to 97.3% (+1.1 pp), addresses to 95.2% (+1.1 pp), and cuts entity-free over-masking to 4.4% (-1.2 pp). Update `@maskera/mcp` download size metadata to match the v24 artifacts.

## 0.14.1

### Patch Changes

- Speed up masking across browser and Node runtimes without changing detection output:

  - `maskera`: add safe browser WebGPU (`device: "auto"`) fallback to WASM, zero-PII SHA-256 LRU chunk span cache, linear paragraph-aware chunking for long texts, letterless chunk fast-skip, token-ID decode caching, and lazy `safeLower()`.
  - `@maskera/core`: replace per-window regex parsing in `isPersonnummerShape`/`isSamordningsnummerShape` with direct char-code parsing, skip short digit runs in `checksumWindowDetector`, and fast-exit `email` when `@` is absent.
  - `@maskera/mcp`: restrict Swedish hyphenated compound probing to local context windows around uncovered candidates instead of re-scanning the entire document, and auto-select local `q8` weights on Node CPU when present.

- Updated dependencies
  - @maskera/core@0.9.2

## 0.14.0

### Minor Changes

- Upgrade default Swedish NER weights to attested privacy-clean `maskera-sv-ner` v22 (Hub revision `908c11ee9837a21e254c73fcd33399e636367b4e`, 43.3 MB q4, 8-layer rank-256 student with 24k WordPiece vocabulary distilled from a 3-seed KB-BERT teacher ensemble over 176,600 attested synthetic training rows and 12,440 validation rows). On the independent 23,980-text Swedish benchmark (SUC 3.0, SIC2, MultiCoNER v2, ai4privacy), v22 raises name coverage to 95.3% (+0.7 pp) and street address + postcode coverage to 95.7% (+0.4 pp) while cutting over-masking on entity-free sentences by 54.5% (12.3% to 5.6%). On release gates, synthetic ADR reaches 100.0% span and labeled F1 (0/57 leaks), rare-surname masked recall rises to 99.32% (292/294, 87.76% PER-typed), and full hybrid domain regression rises to 941/952 (98.8%) with 92 candidate junk redactions (down from 112).

### Patch Changes

- Updated dependencies
  - @maskera/core@0.9.1

## 0.13.0

### Minor Changes

- 998d123: Group unambiguous surface variants of the same person under one placeholder ID (keeping Swedish genitive `-s` outside the placeholder as `[NAMN_1]s`), propagate `<FirstName> <LastInitial>` and case-insensitive full-name aliases within the same document, widen unlabeled ADR spans over Swedish cadastral `:unit` suffixes, and drop sentence-initial possessive `"Hans <noun>"` when no person named Hans appears in the document.

### Patch Changes

- Updated dependencies [998d123]
  - @maskera/core@0.9.0

## 0.12.0

### Minor Changes

- Upgrade default Swedish NER weights to attested privacy-clean `maskera-sv-ner` v21 (Hub revision `5bd47f3031fea64eb1ae98f77ebfc67882f792fa`, 42.7 MB q4). On the independent 23,980-text Swedish benchmark (SUC 3.0, SIC2, MultiCoNER v2, ai4privacy), v21 raises name coverage to 94.6% (+2.2 pp), place coverage to 97.3% (+3.7 pp), and address coverage to 95.3%, while cutting over-masking on entity-free sentences from 21.4% to 12.3% (-43%).

## 0.11.2

### Patch Changes

- 53c7aa7: The NER layer no longer masks the label word "clearingnummer" (also "clearing", "clearingnr") as an address. When the model tags a denylisted label word and the widening step appends a number ("clearingnummer 8327"), the detection is narrowed to the number, so the label stays readable and digits the rule layer misses stay masked.
- Updated dependencies [53c7aa7]
  - @maskera/core@0.8.5

## 0.11.0

### Minor Changes

- Pin `maskera-sv-ner` v20 (`bb35467e9310095a81bf4e3d5779586ea842507a`) with updated SHA-256 integrity digests and refreshed benchmark documentation.

  `maskera-sv-ner` v20 is distilled from a 3-seed KB-BERT teacher ensemble over 108,400 attested synthetic training rows and 6,900 validation rows, improving curated span F1 to 99.5% (0/205 leaks), LinkedIn-style span F1 to 98.1% (0/53 leaks), synthetic ADR labeled F1 to 98.2% (35/35 exact addresses, 0/57 leaks), and structured domain regression to 943/952 (99.1%) with 38% fewer unannotated false-flag candidates.

### Patch Changes

- Updated dependencies
  - @maskera/core@0.8.3

## 0.10.2

### Patch Changes

- Close the whitespace-before-separator evasion in the structured identifier detectors. Personnummer, samordningsnummer, organisationsnummer, bankgiro, plusgiro and phone numbers are now masked when typed with whitespace around the dash ("YYMMDD - NNNN", "070 - 174 06 58"): the digit run previously split at a space before the separator, so the identifier passed through unmasked or (for phone numbers) only partially masked.
- Updated dependencies
  - @maskera/core@0.8.2

## 0.10.1

### Patch Changes

- Refresh the published benchmark documentation with the LogosGuard end-to-end comparison and broader model links. Pin the runtime to the matching Hugging Face model-card revision; model weights are unchanged.
- Updated dependencies
  - @maskera/core@0.8.1

## 0.10.0

### Minor Changes

- a275454: Harden model loading and span reconstruction. The pinned default model's cached files are now sha256-verified against digests baked into the package before they reach onnxruntime (new `verifyModelIntegrity` option, on by default for the pinned model only); `revision` is validated against path traversal; `ready` no longer starts the load at construction, so an unused recognizer can no longer crash the process with an unhandled rejection; entity spans now use exact token offsets replayed from the tokenizer (with a fail-closed adjacency guard on the legacy surface search), so an identically spelled earlier word can no longer be masked in place of the tagged one; word-boundary checks are astral-character safe; and the `@huggingface/transformers` peer range is narrowed to `^4.0.0` (v3 is not supported).

### Patch Changes

- Updated dependencies [a275454]
  - @maskera/core@0.8.0

## 0.9.6

### Patch Changes

- Publish the current v19 KBLab comparison in the package README and refresh the model revision pin after the Hugging Face card update.

## 0.9.5

### Patch Changes

- Refresh the published v19 benchmark snapshot, document the re-measured LinkedIn-style result, and pin the unchanged model weights at the model card's latest Hugging Face revision.

## 0.9.4

### Patch Changes

- 09d92be: Repair street-address spans that end before the house number, add context-labeled domestic bank account and journal identifiers to the hybrid defaults, correct lowercase Swedish locality labels, and provide a simple `profile: "clinical"` preset plus a composable precision filter for measurements, medication doses, and common care terms.
- Updated dependencies [09d92be]
  - @maskera/core@0.7.5

## 0.9.3

### Patch Changes

- Harden structured-identifier redaction and replace the default Swedish NER
  weights with the attested v19 artifact trained on generator-produced task data.
  The release documents the separate KB-BERT pretraining boundary and keeps
  customer and partner text outside the training pipeline.
- Updated dependencies
  - @maskera/core@0.7.3

## 0.9.2

### Patch Changes

- Extend the default NER whole-word denylist with unambiguous Swedish generic
  modifiers and service nouns that q4 can otherwise over-mask. Named
  multi-word entities containing those words remain unaffected.

- Security fixes for detection bypasses and validator gaps:

  - canonicalize() now also strips C0/C1 control characters (except \t \n \f \r),
    enclosing combining marks (\p{Me}, e.g. keycap sequences), and blank-rendered
    characters that NFKC does not fold (U+2800 braille blank, U+115F/U+1160/U+3164/
    U+FFA0 hangul fillers). Each of these split a personnummer/card/IBAN into
    pieces the detectors could not see while rendering as the real thing. The
    ASCII fast path in the fold loop is restricted to printable ASCII so the new
    ranges cannot slip through it.
  - The email detector accepts any Unicode letter/number in both parts. A
    diacritic (andré, zoë, münchen) or a Cyrillic confusable next to the @ or in
    the domain previously left no match position and the address leaked.
  - isPersonnummer/isSamordningsnummer validate the date as a real calendar date
    (per-month days, leap years; exact Gregorian rule for the 12-digit form), and
    isOrganisationsnummer requires the "16" prefix on the 12-digit form.
  - maskera: fix a potential O(span^2) slice in the identifier-label-word trim in
    reconstruct() (exported API) by searching only the 25-character tail window
    the pattern can actually match, and count the single-character detection
    filter in code points rather than UTF-16 units.

- Updated dependencies
  - @maskera/core@0.7.2

## 0.9.1

### Patch Changes

- core: Fix a redaction bypass where a U+1680 OGHAM SPACE MARK inside a digit run hid personnummer/samordningsnummer from the detectors. The character renders as whitespace but is untouched by Unicode canonicalization, so `850601\u{1680}2387` passed through unredacted while the same number with any other space was masked. The digit-run gap class now covers it.

  ner: Fix a quadratic clipping loop in `redactWithNer` that re-walked the segment list once per rule detection for every model span, blocking the event loop for seconds on documents with thousands of rule hits (measured 3.3 s on a 79 KB input). Clipping now uses single-cursor interval subtraction against the rule spans sorted once, which is linear in practice (4 ms on the same input).

- Updated dependencies
  - @maskera/core@0.7.1

## 0.9.0

### Minor Changes

- Security: see through invisible-character and compatibility-character obfuscation, and reject detections that cannot be trusted.

  Detectors match ASCII-ish shapes, which made any character that renders as
  nothing, or renders as a digit without being one, a one-character bypass of the
  whole rule layer. A personnummer split by a zero-width space, a soft hyphen, a
  word joiner, a narrow no-break space or written in fullwidth digits was reported
  as clean, while a human and an LLM tokenizer both still read the number. This
  was not only reachable by an adversary: U+00AD is what PDF de-hyphenation leaves
  behind and U+202F is what Word and typographic number formatting insert.

  Detectors now run against a canonical view of the input (invisible characters
  removed, NFKC folded) and their spans are mapped back, so `restore()` still
  round trips the original text byte for byte and `value` is always the real
  substring. Ordinary text takes an identity fast path and is unaffected. The
  NER eval is unchanged by this release (F1 99.8%, 0 leaks).

  - `canonicalize()` and `runDetectors()` are exported from `@maskera/core` for
    callers building their own detection pipeline.
  - `redactFromDetections()` now rejects a detection whose `value` disagrees with
    its own span. Such a detection did not fail, it silently rewrote the document
    on `restore()`.
  - `redactFromDetections()` now rejects a label containing `[` or `]` when using
    the default placeholder. Such a label nests one placeholder inside another
    ("[X] [PERSONNUMMER_1_1]"), which puts the literal text of a _different_
    token into the document an LLM sees; echoing that fragment back made
    `restore()` write the real value into it. `maskera`'s own `defaultLabelMap`
    already stripped this at the source.
  - Crafted placeholder collisions no longer take quadratic time. An input seeded
    with `[EPOST_1]`..`[EPOST_N]` forced the placeholder loop to probe N indices,
    and each probe walked the list of prefix positions, so 427 kB of seeded tokens
    spent 7.7 s of blocked event loop (24 kB took 37 ms, 101 kB took 521 ms). The
    positions are now indexed by token length, which answers each probe in O(1);
    the same input takes 22 ms. Re-redacting an already redacted document hits the
    same path.
  - `reconstruct()` now prefers the case-exact occurrence of a model entity and
    uses tokenizer offsets when the tokenizer reports them. The span search is
    case-insensitive, so an identically spelled word earlier in the sentence could
    shadow the tagged one and get masked in its place, leaving the real entity in
    the clear. Swedish makes this ordinary rather than exotic: Berg, Ek, Lund,
    Sten, Ros and Ström are names and common words at once.

### Patch Changes

- Updated dependencies
  - @maskera/core@0.7.0

## 0.8.0

### Minor Changes

- 977c524: Security hardening of the redaction core and the NER wrapper.

  - `personnummer` and `samordningsnummer` now also match the space-separated
    form ("900101 2385", "19900101 2385"). A space where the dash goes was a
    one-character bypass of the most sensitive identifier in the set. The space
    is only accepted where the identifier's own separator sits, four digits from
    the end, so two unrelated numbers in a table never fuse into a candidate;
    detections on the eval corpora are unchanged.
  - `regexDetector` reports the capture group's real position via match indices.
    It previously looked the group text up inside the whole match, which points
    at the wrong place whenever that text also occurs earlier in the match, so a
    custom detector could mask the wrong slice and leave the value in the clear.
  - `redact()` and `restore()` no longer cost O(values x text). The placeholder
    collision check is answered per label instead of per value, and `restore()`
    is a single pass over the tokens; 4k distinct values in a 150 KB document
    went from 237 ms to a few ms.
  - `restore()` no longer substitutes inside a value it just inserted, so a value
    that contains another placeholder token survives the round trip.
  - `redactFromDetections()` rejects malformed spans instead of silently
    duplicating text, and a crafted input seeded with placeholder-shaped strings
    no longer makes redaction throw.
  - `createNerRecognizer()` rejects a `minScore` that is not a finite number in
    [0, 1]. `NaN` silently dropped every model detection, which is fail-open.
  - `defaultLabelMap` constrains an unknown model group to a placeholder-safe
    character set, so a third-party model cannot smuggle bracket syntax into the
    redacted text.
  - The whitespace skipped between two pieces of one entity is bounded, which
    also removes a slow path on text extracted from PDFs.

### Patch Changes

- Updated dependencies [977c524]
  - @maskera/core@0.6.0

## 0.7.3

### Patch Changes

- Updated dependencies
  - @maskera/core@0.5.0

## 0.7.2

### Patch Changes

- Fix a PII leak at the chunk seam: the dedupe could drop the head of a detected entity.

  Long input is split into overlapping chunks, so the same entity is scored twice with the model seeing different context each time, and the two spans can differ at both edges. That is what the overlap is for. The dedupe kept whichever span was longer and discarded the other wholesale, but the list is sorted by ascending start, so a longer span can still begin later. Replacing the earlier span then dropped its head.

  A name cut by a seam is exactly that shape: the left chunk tags `Provnamn Maskera`, the right one tags the longer `Maskera Testson`, and the first name was left in the output unmasked.

  Overlapping spans are now merged to cover their union instead of one replacing the other, which is safe because they touch by definition. Gold-corpus eval is unchanged at 99.8 span-F1 with zero leaks.

## 0.7.1

### Patch Changes

- Fix an infinite recursion that made `detect()` hang forever on a 500-character input.

  `detect()` splits input that exceeds the model's token limit, preferring a whitespace position found by scanning up to 200 characters down from the middle. That preference was taken unconditionally. On a chunk that is short but token-dense, the search could land near the start, `mid - overlap` clamped to 0, and the right-hand slice came back as the whole input: the recursion had a fixed point and never returned.

  Reaching it needs no unusual size, only about 1 token per character, which is what the tokenizer produces for CJK and for long symbol runs (measured: 500 CJK characters is 502 tokens, against a 480 limit). Ordinary Latin prose runs about 4 characters per token and never gets near it.

  The failure mode is worse than a slow call. The runaway recursion floods the microtask queue, so timers never fire: nothing times out, `Promise.race` guards do not help, and a server process that hits this stops serving everything else and does not recover without a restart.

  Splitting now falls back to the exact middle whenever the whitespace position would not leave both halves strictly shorter. The split point is exported as `splitPoint` and its termination and coverage invariants are verified exhaustively across every length and whitespace layout the search can reach.

- Fix a quadratic-backtracking blowup in the NER identifier-label trim. The separator run in the pattern that strips a trailing `org.nr` / `pnr` / `nr` from a model span is now bounded to 16 characters instead of being an unbounded `+`.

  `locateGroup` skips whitespace between two pieces of one entity without a bound, so a wide gap produces a detection span that is almost entirely separators. The unanchored `[\s,;:(]+…$` then rescanned that span from every start position: `"Anna"` followed by 200,000 spaces and `"Andersson"` cost 18 seconds, essentially all of it in this one match. Text extracted from PDFs produces whitespace runs like that without anyone crafting them. The same span is now handled in well under a millisecond.

  Trimming behaviour is unchanged, including labels separated by several spaces and a comma.

## 0.7.0

### Minor Changes

- Pin the Hugging Face model download to an immutable commit and expose it as a new `revision` option.

  Transformers.js resolves `main` by default, so an already-released version of maskera ran whatever weights sat on the Hub at download time. That let a compromised Hub account swap the weights of a redaction model under every installed consumer with no npm release to notice, and meant two runs of the same maskera version could grade differently. `createNerRecognizer()` now requests the exact commit exported as `MASKERA_SV_NER_REVISION`.

  New weights therefore arrive with a maskera release rather than on their own. Pass `revision: "main"` to opt back into tracking the Hub, or any commit, tag or branch to pin elsewhere. A third-party `model` keeps the Transformers.js default, since maskera's commit sha says nothing about another repo, and the option is ignored when loading from `localModelPath`.

  Transformers.js includes the revision in its cache key, so the first run after upgrading re-downloads the model once even though the weights are identical.

### Patch Changes

- 621a502: Default Node.js NER inference to the native CPU provider while retaining automatic device selection in browsers, avoiding macOS CoreML warnings and potential resource leaks.
- Updated dependencies
  - @maskera/core@0.4.5

## 0.6.6

### Patch Changes

- 123c638: Make self-hosted model loading safe with the published Transformers.js runtime, route Yarn Plug'n'Play caches to a writable path, document the strict-PnP runtime install, report model failures accurately, and declare the supported Node.js version.
- Updated dependencies [123c638]
  - @maskera/core@0.4.4

## 0.6.5

### Patch Changes

- Docs-only patch for the maskera-sv-ner v18 model release: README benchmark
  snapshot updated to the 2026-07-19 numbers (curated 99.8% span F1 with zero
  leaks, independent real text 94.7% / 3.4% leak rate) and the self-hosting
  example now points at the `maskera-sv-ner-v18` model folder. No code change;
  the published Hub model (`joelhagvall/maskera-sv-ner`) serves the new weights
  to existing installs automatically.

## 0.6.4

### Patch Changes

- Docs-only patch: the README now embeds the two-layer architecture diagram (rules + model, maskera.dev/layers.svg). npm freezes the README at publish time, so the diagram added after 0.6.3 needs this release to show on npmjs.com. No code changes.

## 0.6.3

### Patch Changes

- Two model-independent `reconstruct()` fixes from the v16 address round:

  - Trim trailing identifier-label words (`org`, `orgnr`, `pnr`, `personnr`, `nr`)
    and their separators from entity spans: the model's ORG span could swallow
    the `org` of a following `org.nr`, leaving a dangling `.nr` outside the
    placeholder ("Kommun A, org.nr 202100-4748"). Entities that ARE such a word
    ("Org") stay intact, and spans ending in a digit never match.
  - Widen an ADDRESS span that stops at the street words to cover a bare house
    number right after it ("Testby plats 1" previously left the "1"
    exposed), including the `nr` form and a detached A-D staircase letter.

  Verified against the shipped v15 model: extended ADR eval 35/35 masked with
  0 leaks; retention and curated numbers unchanged. Also refreshes the README's
  self-hosting example to the `maskera-sv-ner-v15` model folder.

## 0.6.2

### Patch Changes

- Documentation snapshot for the v15 model release (balanced-replay round). The published `maskera-sv-ner` weights move to the v15 artifact: gold-real forced-lowercase coverage back at the v11 level (51/58, retiring v14's documented exception), best-measured rare-surname masking (99.3%, 2/294 leaks) and PER-typing (71.4%), first zero-leak curated run (the sentence-initial "Klarna" classic fixed), and klintan-lowercase leak rate down to 13.8%. One documented exception: a single harmless over-redaction ("Festen" tagged as a person name in one distractor sentence; nothing leaks). README numbers re-synced with docs/BENCHMARKS.md (measured 2026-07-16).
- Updated dependencies [4e27289]
  - @maskera/core@0.4.3

## 0.6.1

### Patch Changes

- Refresh the README benchmark snapshot for the v14 model release (curated
  99.5% span F1, independent 95.7%, measured 2026-07-14). Weights ship via the
  Hugging Face Hub, so this is a docs-only bump to update npmjs.com.

## 0.6.0

### Minor Changes

- `redactWithNer` now defaults to `hybridDefaultDetectors` (new export): all checksum-validated rule detectors plus the free-text heuristics `adress` and `lagenhetsnummer`. Anyone calling the hybrid has free text about people by definition, and the address rule guarantees the house number ends up inside the mask even when the model's span splits it. `regnummer` stays opt-in even in the hybrid (three letters + three digits is also the shape of booking and case codes). The synchronous `redact()` in `@maskera/core` keeps the strictly checksum-validated defaults. Pass `detectors: defaultDetectors` to restore the old hybrid behavior.
- `defaultLabelMap` is now exported, and the `labelMap` contract is documented: a custom map receives the RAW model group with the BIO prefix stripped ("PER", "LOC", "ORG", "ADR") and replaces the default Swedish rename entirely. Delegate to `defaultLabelMap` to keep the `[NAMN_1]` style placeholders while remapping or dropping a group. `onProgress` is also properly typed via the new `NerProgressEvent` interface (previously `unknown`), with the event stream documented in the README, including the v4 `progress_total` events that carry the aggregate download percentage a loading bar wants.

### Patch Changes

- Updated dependencies
- Updated dependencies
- Updated dependencies
  - @maskera/core@0.4.1

## 0.5.2

### Patch Changes

- Docs-only: the self-hosting example in the README pointed at the old
  `maskera-sv-ner-v11` model folder; it now matches the shipped v13 artifact.
  npm freezes the README at publish time, so this patch release is what gets
  the fix onto npmjs.com.

## 0.5.1

### Patch Changes

- New model weights on the Hub: the v13 decomposed-surname training round
  (sha256 7505b72d). Rare out-of-training surnames in the chat register are now
  masked by design instead of by luck (96.6% vs 94.9% on the new gating eval),
  gold-real hits 93.1 labeled F1 with 1 leak of 58, the cased news leak slide is
  broken (8.7%), and ADR stays a clean sweep. The q4 download grows ~3 MB
  (20k vocabulary trim). One documented trade: lowercased encyclopedic prose
  regressed slightly (see docs/BENCHMARKS.md). README benchmark snapshots
  refreshed to the 2026-07-11 tables.

## 0.5.0

### Minor Changes

- Swedish placeholder vocabulary throughout. The NER layer now maps model tags
  to the same Swedish labels the rule detectors use (`PER` -> `NAMN`,
  `LOC` -> `PLATS`, `ORG` -> `ORGANISATION`, `ADR` -> `ADRESS`), and the last
  English rule labels are renamed: `EMAIL` -> `EPOST`, `PHONE` -> `TELEFON`,
  `CREDIT_CARD` -> `KORTNUMMER`, `IP_ADDRESS` -> `IP_ADRESS`.

  Breaking if you match on placeholder tokens or `label` values: redacted text
  now reads `[NAMN_1]`, `[TELEFON_1]`, `[EPOST_1]` instead of `[PERSON_1]`,
  `[PHONE_1]`, `[EMAIL_1]`. Pass your own `labelMap` / `placeholder` to keep the
  old vocabulary.

### Patch Changes

- Updated dependencies
  - @maskera/core@0.4.0

## 0.4.5

### Patch Changes

- 5246c2d: New v11 model weights on the Hub (real informal-register training round:
  SUCX 3.0, MASSIVE sv-SE, SIC2) and smarter span reconstruction: ADR spans now
  widen over a trailing house number ("Maskeragatan 44", not just "Maskeragatan") and
  PER spans over a trailing possessive s. Address eval is now a clean sweep
  (21/21 exact spans, 100% precision, 0 leaks), lowercase chat text leaks 4.3pp
  less, and the previously known "fatima" lowercase miss is fixed. Measured
  tables in docs/BENCHMARKS.md.

## 0.4.4

### Patch Changes

- npm homepage now points at maskera.dev; drop the stale @maskera/ner rename note from the README
- Updated dependencies
  - @maskera/core@0.3.4

## 0.4.3

### Patch Changes

- README: link the whitepaper for DPOs/security teams, sync benchmark numbers with docs/BENCHMARKS.md (2026-07-04)
- Updated dependencies
  - @maskera/core@0.3.3

## 0.4.2

### Patch Changes

- Leak/crash fix: inputs past BERT's 512-token positional limit crashed the
  ONNX runtime and failed the whole redaction. `detect()` now splits long
  input at whitespace with an overlap, re-offsets the detections and dedupes
  the seam; verified against the real model up to 20k characters.
- Leak fix: `toLowerCase()` can change string length (Turkish İ), which made
  every position drift and silently dropped entities ("İlker Aydın" leaked).
  Matching now uses position-stable lowercasing.
- Leak fix: a model span that merely touched a rule span was dropped
  wholesale, so a name glued to an e-mail local-part leaked. `redactWithNer`
  now clips the rule intervals out of the span and keeps the remnants
  (keyword remnants like "IBAN" are denylist-filtered).
- Single-character model detections are dropped (the model tags "Q" in "Q3"
  as ORG, mangling the word).
- `DEFAULT_DENYLIST` gains time words and transport/tech nouns (imorgon,
  idag, buss, ip, ...) observed as false positives in stress tests.
- Updated dependencies: @maskera/core@0.3.2.

## 0.4.1

### Patch Changes

- Leak fix: `reconstruct()` widens a span over a trailing possessive s, so a
  capitalized full-name genitive ("Provnamn Maskeras journal") is masked instead
  of dropped. The vocab-trimmed model stops one character short of the s and
  the whole-word guard used to reject the whole span. Prefixes of genuinely
  different words ("Provnamn" inside "Provnamnssons") are still rejected.
- `DEFAULT_DENYLIST` gains greetings and sign-offs (hej, hejhej, hejsan,
  tjena, tjenare, halloj, goddag, mvh, hälsningar): chat text puts them in
  name position and the model can tag them as PERSON.
- Updated dependencies: @maskera/core@0.3.1 (the +46(0) phone format).

## 0.4.0

### Minor Changes

- 42577d2: New opt-in Swedish heuristic detectors: `adress` (street addresses like "Påhittsgatan 12B"), `lagenhetsnummer` ("lgh 1203") and `regnummer` (registration plates, with currency amounts like "SEK 100" excluded). Exported individually and as the `heuristicDetectors` bundle. They are format-based with no checksum, so `defaultDetectors` is unchanged; enable them with `detectors: [...defaultDetectors, ...heuristicDetectors]`. Previously these lived only in the demo app.

### Patch Changes

- 42577d2: Three detector fixes found by stress-testing with real user input: the `EMAIL` regex now matches addresses with å/ä/ö ("åsa.öberg@example.com" was previously split and partially leaked), the `PHONE` regex no longer starts matching inside a longer digit run ("kundnummer TEST-100200-3000" fired a false phone match), and the `ADRESS` heuristic covers all-caps and all-lowercase addresses ("PÅHITTSGATAN 12", "påhittsvägen 21") so the house number is no longer left exposed when the NER model only catches the street name.
- Updated dependencies [42577d2]
- Updated dependencies [42577d2]
  - @maskera/core@0.3.0

## 0.3.0

### Minor Changes

- Package renamed from `@maskera/ner` to `maskera`. Same code, same API, same
  model: only the install and import name change. `@maskera/ner` is deprecated
  on npm with a pointer here; `@maskera/core` (the zero-dependency rule layer)
  keeps its name and remains fully re-exported from this package.
- New `denylist` option on `createNerRecognizer` (default: `DEFAULT_DENYLIST`):
  drops detections whose whole surface form is a common Swedish
  role/contact/payment word ("kund", "mail", "maila", "bankgiro", ...), which
  the model can otherwise tag as PER/ORG with high confidence in name-like
  positions. Pass your own list to extend it or `null` to disable.

## 0.2.1

### Patch Changes

- dd4da3c: Docs refresh: the README now states that `@maskera/core` comes along automatically and is fully re-exported (one install, one import), and quotes the canonical exact-span benchmark numbers with a link to docs/BENCHMARKS.md.
- Updated dependencies [c5dfd98]
  - @maskera/core@0.2.1

## 0.2.0

### Minor Changes

- 5169dca: Re-export the entire `@maskera/core` API from `@maskera/ner`. One install and one import is now enough for the full setup: `redact`, `restore`, all detectors and validators are importable directly from `@maskera/ner`, and `@maskera/core` is pulled in automatically as a dependency. Installing `@maskera/core` on its own remains the zero-dependency, rules-only path.

## 0.1.0

### Minor Changes

- 385f4e9: Add opt-in `@maskera/ner` package: a Transformers.js NER layer for free-text
  names/places, with `createNerRecognizer()` and
  a `redactWithNer()` hybrid. Core gains `redactFromDetections()` so external
  detection sources reuse the stable-placeholder / overlap engine.
- d127450: `@maskera/ner`: maskera's own Swedish model (`joelhagvall/maskera-sv-ner`,
  MIT, 40 MB q4) is now the default. Span reconstruction is rebuilt piece by
  piece, fixing silent drops of hyphenated names ("Karl-Gustav"), ampersand orgs
  ("H&M") and title-attached subwords ("dr Svensson").

  `@maskera/core`: the plusgiro detector now tolerates space-grouped numbers
  ("92 01 00-5") and validates the mod-10 check digit, so partial matches no
  longer leak and look-alikes no longer fire.

### Patch Changes

- Updated dependencies [7662737]
- Updated dependencies [385f4e9]
- Updated dependencies [d127450]
  - @maskera/core@0.2.0
