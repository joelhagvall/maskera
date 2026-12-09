# Maskera Bench SV

Head-to-head grading of maskera and the closest alternatives on the same
Swedish gold sets, with the same scorer the maskera CI gates run
(`packages/ner/eval/score.mjs`): exact character-span matching, plus
**leaks** = gold entities with zero overlapping prediction, the
safety-critical number for redaction.

> **Independent Swedish benchmark (2026-12-09, what maskera.dev shows):**
> local tools scored with one rule set (`bench/independent/score.mjs`) across
> SIC2 Swedish blogs (Språkbanken Text), MultiCoNER v2 Swedish (persons,
> lowercase) and ai4privacy openpii Swedish validation rows (11,057 leak-free
> texts, none in Maskera v28's training; SUC 3.0's 12,923 sentences are reported
> separately because both spaCy `sv_core_news_lg` and
> `KB/bert-base-swedish-cased-ner` are trained on SUC 3.0). Maskera v28 q4 hid 98.2% of
> names (10,077/10,263), 97.9% of lowercase names, 99.4% of places and 95.2% of
> street addresses and postcodes, with a hit in 2.2% of entity-free SIC2
> sentences (vs. Presidio C KB-BERT/Helsingborg 76.3% / 29.7% / 99.3% / 94.9%
> and 2.5% over-masking; Presidio D combined 89.6% / 74.1% / 99.6% / 95.1% and
> 4.9%; Presidio A/B spaCy lg 67.1% / 68.8% / 97.6% / 47.0% and 3.1%;
> swedish-pii 49.4% / 0.4% / 98.5% / 77.3% and 12.1%; OpenAI Privacy Filter
> 55.1% / 13.2% / 40.6% / 63.3% and 3.6%). Machine results live in
> [`docs/benchmark-independent-v28.json`](../docs/benchmark-independent-v28.json)
> and [`docs/benchmark-presidio-v28.json`](../docs/benchmark-presidio-v28.json);
> per-corpus and separate SUC 3.0 tables live in [docs/BENCHMARKS.md](../docs/BENCHMARKS.md).

> **Historical snapshot:** the tables below describe published v18. On
> 2026-08-06 the local raw external gold copy, OSM address snapshots, exported
> corpora and output files were removed. The ADR corpus was rewritten with
> explicit synthetic street markers, so its replacement is not directly
> comparable to the table below. `export-corpora.mjs` now exports only the
> synthetic curated and ADR sets.

> **Published v28 snapshot (2026-12-09):** the attested privacy-clean release
> passed every defined gate. On the revised synthetic ADR
> corpus its current q4 pipeline reaches 100.0% span precision,
> 100.0% recall, 100.0% span F1 and labeled F1 with 0/57 leaks; all 35 marked addresses are
> exact and labeled ADDRESS (35/35 ADDRESS-only precision).
> Curated span F1 is 99.8% with 0/205 leaks; LinkedIn-style span F1 is 99.1% with 0/53 leaks. This
> is not a competitor re-run; the full release snapshot and caveats are in
> [docs/BENCHMARKS.md](../docs/BENCHMARKS.md).

> **Current v28 KBLab comparison (2026-12-09):** on 121 hand-authored
> synthetic Swedish texts with 211 comparable PER/LOC/ORG entities, Maskera q4
> masked 211/211 with original casing and 211/211 lowercased. KBLab lowermix
> fp32 masked 205/211 and 187/211. Typed F1 was 92.7% vs 89.4% original and
> 92.9% vs 83.2% lowercased. This uses overlap matching and is author-coupled,
> not an independent ranking. Reproduce with `pnpm eval:kblab`; see
> [`docs/benchmark-kblab-v28.json`](../docs/benchmark-kblab-v28.json).

> **Current v28 LogosGuard comparison (2026-12-09):** on 258 synthetic
> Swedish domain texts with 952 annotated PII strings, the same strict scorer
> counted 939/952 (98.6%) fully removed for Maskera q4 and 606/952 (63.7%) for
> LogosGuard 2.4.4 in Chrome, Free/`Balanced`. Partial/clear-text leaks were
> 7/6 and 49/297. This is author-coupled evidence without a precision claim;
> see the per-document outcomes, capture hashes and encoding caveat in
> [`docs/benchmark-logosguard-2.4.4.json`](../docs/benchmark-logosguard-2.4.4.json).

- **Measured:** 2026-07-19 (maskera rows; competitor rows 2026-07-18, their systems unchanged), Apple M4 Pro, all systems fully local.
- maskera's rows in the historical comparison tables are
  (`maskera@0.6.3` code, `joelhagvall/maskera-sv-ner` v18 weights, q4,
  ~43 MB; 0.6.4 and 0.6.5 are docs-only README patches, no code change),
  the same artifact [docs/BENCHMARKS.md](../docs/BENCHMARKS.md) describes.
  On the shared corpora the rows here reproduce BENCHMARKS.md exactly
  (gold-real 96.4 / 93.1 / 94.7, 2 leaks), the calibration check that the
  grading is identical.
- **Corpora note:** the curated and adr sets below are the repo eval
  corpora as of the 2026-07-16 v16-round extensions (curated 149 docs /
  205 entities, adr 41 docs / 60 entities incl. 35 street addresses),
  the same sets BENCHMARKS.md's 2026-07-19 tables are measured on. Every
  system in this file is graded on the same corpora, so the comparison is
  internally consistent.

## Systems

| system | version | what runs | model size |
| --- | --- | --- | --- |
| maskera | 0.6.3 code, maskera-sv-ner v18 q4 | rules + Swedish NER, Transformers.js/ONNX | 43 MB |
| Microsoft Presidio | presidio-analyzer 2.2.363 | spaCy `sv_core_news_lg` NLP engine | ~550 MB |
| OpenAI Privacy Filter | openai/privacy-filter, transformers 5.13 / torch 2.13 | 1.5B-param (50M active) token classifier | 2.6 GB |
| EU PII Safeguard | tabularisai/eu-pii-safeguard, revision `0edf0c8` | XLM-R-large token classifier | 2.24 GB |
| Blindfold | @blindfold/sdk 1.0.2 | LOCAL mode (regex/checksum scanner) | regex only |

Configuration notes (each system gets its best reasonable shot, see the
runner headers for full detail):

- **Presidio** has no Swedish support out of the box; it is configured the
  documented way with the largest Swedish spaCy pipeline and an explicit
  PER/LOC/GPE/ORG mapping, with ORG detection enabled (Presidio ignores ORG
  by default). `run_presidio.py`.
- **Privacy Filter** is decoded charitably: `aggregation_strategy="max"`
  (the default "simple" fragments Swedish words at subword boundaries) plus
  merging of adjacent same-label spans across whitespace. Its 8-class label
  space has no LOCATION or ORGANIZATION, so only `private_person` and
  `private_address` map into the gold space; every other class is dropped so
  it cannot count as a false positive. `run_privacy_filter.py`.
- **[EU PII Safeguard](https://huggingface.co/tabularisai/eu-pii-safeguard)**
  is also decoded with `aggregation_strategy="max"`.
  Its fine-grained name, location and address labels are mapped and adjacent
  components merged into the four gold labels; unmappable classes are dropped.
  The model card reports 97.09% Swedish F1, but that self-reported result uses
  a different dataset, label space and scoring setup. The model's custom
  [`commercial-evaluation` license](https://huggingface.co/tabularisai/eu-pii-safeguard/blob/main/LICENSE.md)
  allows a 30-day evaluation and free academic research; commercial deployment
  requires a paid license.
  `run_eu_pii_safeguard.py`.
- **Blindfold local** runs with `locales: ["se", "eu"]` (the default is
  `["us"]`, which misses even valid personnummer) and all entity types
  enabled. Its person/organization/address detection is cloud-API-only
  (paid, not tested here); local mode is regex/checksum. Note:
  @blindfold/sdk 1.0.2 ships without `dist/policies.json` and its ESM build
  references a bare `__dirname`, so the setup below patches the file in and
  the runner imports the CJS build. `run-blindfold.mjs`.
- **Azure AI Language** must be evaluated as both PII detection and general
  NER: PII has the privacy-specific categories while NER supplies Location and
  the general entity taxonomy. `run-azure.mjs` writes separate `azure-pii`,
  `azure-ner`, and deduplicated `azure-pii-ner` rows from two API calls per
  batch (up to five documents). It pins the GA `2024-11-01` API, Swedish
  input, UTF-16 offsets and
  `loggingOptOut: true`; unrelated entity categories are dropped to match the
  four-label gold space. The credentialed Azure run (measured 2026-07-22, GA
  API `2024-11-01`) is recorded in `out/*.azure-*.json` and published in the
  comparison tables on app.maskera.dev/accuracy; it is deliberately not
  duplicated in the tables above, so this file keeps one table set to
  maintain.

## Gold sets

Same provenance caveats as [docs/BENCHMARKS.md](../docs/BENCHMARKS.md):
**curated** (149 sentences, 205 entities) and **adr** (41 sentences, 60
entities incl. 35 street addresses) share an author with maskera's
training-data generator, so read them as upper bounds for maskera but as
neutral ground for the others. **gold-real** is retained below only as a dated
aggregate; its 22-sentence raw copy is no longer in the checkout. This does not
establish example-level absence from KB-BERT's earlier pretraining corpus. A
larger independent set is in progress
([docs/GOLD_SET_PLAN.md](../docs/GOLD_SET_PLAN.md)).

The former optional OSM real-address stress-test artifacts are not retained and
are not part of the privacy-clean release workflow.

## Results

### curated (149 docs, 205 gold entities)

| system | precision | recall | span F1 | labeled F1 | leaks |
| --- | ---: | ---: | ---: | ---: | ---: |
| maskera | 99.5% | 100.0% | **99.8%** | 99.8% | **0 (0.0%)** |
| presidio-sv | 98.4% | 91.2% | 94.7% | 94.2% | 16 (7.8%) |
| eu-pii-safeguard | 81.5% | 21.5% | 34.0% | 34.0% | 151 (73.7%) |
| privacy-filter | 73.3% | 21.5% | 33.2% | 31.7% | 147 (71.7%) |
| blindfold-local | 100.0% | 0.0% | 0.0% | 0.0% | 205 (100.0%) |

### gold-real, independent (22 docs, 58 gold entities)

| system | precision | recall | span F1 | labeled F1 | leaks |
| --- | ---: | ---: | ---: | ---: | ---: |
| maskera | 96.4% | 93.1% | **94.7%** | 94.7% | **2 (3.4%)** |
| presidio-sv | 82.5% | 56.9% | 67.3% | 65.3% | 19 (32.8%) |
| eu-pii-safeguard | 77.8% | 12.1% | 20.9% | 20.9% | 49 (84.5%) |
| privacy-filter | 83.3% | 8.6% | 15.6% | 15.6% | 53 (91.4%) |
| blindfold-local | 100.0% | 0.0% | 0.0% | 0.0% | 58 (100.0%) |

### adr, street addresses (41 docs, 60 gold entities)

| system | precision | recall | span F1 | labeled F1 | leaks |
| --- | ---: | ---: | ---: | ---: | ---: |
| maskera | 100.0% | 100.0% | **100.0%** | 100.0% | **0 (0.0%)** |
| presidio-sv | 42.9% | 40.0% | 41.4% | 41.4% | 4 (6.7%) |
| eu-pii-safeguard | 63.9% | 38.3% | 47.9% | 47.9% | 24 (40.0%) |
| privacy-filter | 23.1% | 10.0% | 14.0% | 14.0% | 39 (65.0%) |
| blindfold-local | 100.0% | 0.0% | 0.0% | 0.0% | 60 (100.0%) |

Precision at 0% recall (blindfold-local) is vacuous: no predictions in the
gold label space at all, so nothing to be wrong about. The adr corpus
includes the v16 round's 14 harder sentences (nr-forms, detached house-number
letters, lowercase and ALL CAPS addresses); the v18 weights sweep the whole
extended corpus exact-span (the v15 row read 94.3% here, from the since-fixed
"Festen" over-flag and boundary slips); leaks stay **0 of 35 addresses**.

### Per-label highlights

Run `node bench/grade.mjs <corpus>` for the full breakdown. The load-bearing
rows:

- **Presidio ORG recall:** 64.6% curated, 37.0% gold-real. `sv_core_news_lg`
  misses Ericsson, Spotify, Klarna, Migrationsverket, Skanska,
  Polismyndigheten. It also has no address concept (0% exact ADDRESS recall
  on the historical ADR set; several lowercase and saint-prefix address shapes
  leaked entirely) and misses lowercase names.
- **Privacy Filter on the class it does have:** PERSON recall 47.2% curated,
  27.8% gold-real; on adr its `private_address` leaves 26 of 35 Swedish
  street addresses with no overlapping prediction at all. Its model card
  says English-first and warns about regional naming conventions; on Swedish
  text that warning is the headline. Repeated Swedish first names ("Björn",
  "Sofia", "Anders") leak.
- **EU PII Safeguard:** PERSON recall is 25.8% curated and 5.6% gold-real;
  ORGANIZATION recall is 6.3% and 11.1%. It is more useful on the address set,
  where ADDRESS recall reaches 54.3%, but 7/35 addresses still have no
  overlapping prediction and overall precision is 63.9%.
- **Blindfold local vs cloud:** local mode found personnummer (checksum
  validated), IBAN and phone numbers once `locales` was set, and that tier
  is genuinely fast. But every free-text entity in every set leaked, because
  name/org/address detection is their cloud tier. The npm-install experience
  is exactly the part that cannot see a name.

## What this does and does not show

- It shows that on Swedish free text, the 43 MB maskera model beats the
  2.6 GB Privacy Filter by 79.1 span-F1 points, the 2.24 GB multilingual
  EU PII Safeguard by 73.8 points, and the standard open-source choice
  (Presidio) by 27.4 points on the independent set. Its leak rate is also far
  lower. For redaction, the leak column is the product.
- It does NOT show general superiority: Privacy Filter targets English and
  eight categories by design; EU PII Safeguard targets 42 finer-grained PII
  types and its self-reported score is not directly comparable; Blindfold's
  cloud NLP was not tested; Presidio with a custom-trained Swedish model would
  be a different (and fairer to Presidio, but nonstandard) setup. Two of the
  three sets share an author with maskera's training generator; gold-real is
  small. Say all of this whenever these numbers are published.
- Structured identifiers (personnummer, IBAN...) are deliberately absent:
  the gold sets cover free text because that is where systems differ.
  Blindfold local and @maskera/core overlap heavily on regex+checksum work.

## Reproduce

```bash
# corpora + maskera (Node; dist must be built)
pnpm -C packages/ner build
node bench/export-corpora.mjs
node bench/run-maskera.mjs

# Blindfold local (patch the packaging bug first)
cd bench && npm install --ignore-scripts
curl -fsSL https://raw.githubusercontent.com/blindfold-dev/Blindfold/main/packages/js-sdk/src/policies.json \
  -o node_modules/@blindfold/sdk/dist/policies.json
node run-blindfold.mjs

# Presidio (Python 3.13 via uv)
uv venv --python 3.13 .venv-presidio
uv pip install --python .venv-presidio/bin/python presidio-analyzer \
  "sv_core_news_lg @ https://github.com/explosion/spacy-models/releases/download/sv_core_news_lg-3.8.0/sv_core_news_lg-3.8.0-py3-none-any.whl"
.venv-presidio/bin/python run_presidio.py

# OpenAI Privacy Filter (~2.6 GB download)
uv venv --python 3.13 .venv-pf
uv pip install --python .venv-pf/bin/python torch transformers
.venv-pf/bin/python run_privacy_filter.py

# EU PII Safeguard (~2.24 GB; read its commercial-evaluation license first)
.venv-pf/bin/python run_eu_pii_safeguard.py

# Microsoft Azure AI Language (Free F0 is sufficient; credentials stay local)
read "AZURE_LANGUAGE_ENDPOINT?Azure Language endpoint: "
read -s "AZURE_LANGUAGE_KEY?Azure Language key: " && echo
export AZURE_LANGUAGE_ENDPOINT AZURE_LANGUAGE_KEY
node run-azure.mjs
unset AZURE_LANGUAGE_ENDPOINT AZURE_LANGUAGE_KEY

# grade the currently exportable synthetic sets
node grade.mjs curated && node grade.mjs adr
```

## Next

- Rerun on the larger independent gold set when it lands
  (docs/GOLD_SET_PLAN.md); these numbers get a real floor then.
- A lowercase/chat-register pass (LOWERCASE=1 style) per system: Presidio's
  spaCy model should collapse there, and that register is the target domain.
- A latency/memory column per system on identical hardware.
