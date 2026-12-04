---
license: mit
language:
  - sv
library_name: transformers.js
pipeline_tag: token-classification
base_model: KBLab/bert-base-swedish-cased
tags:
  - pii
  - ner
  - swedish
  - privacy
  - redaction
  - gdpr
  - onnx
  - transformers.js
widget:
  - text: "Jag heter Provnamn Maskera och jobbar på Fiktivbolaget i Provbyn."
---

<!-- maskera-release-status: published -->

# maskera-sv-ner

A 68 MB Swedish token-classification model (ONNX) that detects **free-text PII** (names, places, organisations and street addresses) directly on-device via [Transformers.js](https://huggingface.co/docs/transformers.js) in the browser (WebGPU/WASM) or Node.js. It powers the NER layer of [**maskera**](https://github.com/joelhagvall/maskera), paired with deterministic rules for structured Swedish identifiers (personnummer, IBAN, phone, email). Try it live at [maskera.dev](https://maskera.dev).

![Where this model fits: input text forks into layer 1, maskera's deterministic format-aware rules for structured PII like personnummer, and layer 2, this model, catching free text like names. Rules win on overlap, and the merged result is the masked output.](https://maskera.dev/layers.svg)

- **Release:** attested privacy-clean **v25** (published 2026-12-04)
- **Architecture:** 12-layer Swedish BERT initialized from [KBLab/bert-base-swedish-cased](https://huggingface.co/KBLab/bert-base-swedish-cased) (KB-BERT, CC0), with rank-384 factorised embeddings, a 32k Swedish WordPiece vocabulary, and warm-started 7-seed Model Soup distilled from a 3-seed KB-BERT ensemble + 5-seed 355M 24-layer [AI-Sweden-Models/roberta-large-1160k](https://huggingface.co/AI-Sweden-Models/roberta-large-1160k) (MIT)
- **Task:** BIO token classification (`PER`, `LOC`, `ORG`, `ADR`), lowercase- and ALL CAPS-robust
- **License:** MIT

## Labels & Quantizations

| Tag | Meaning | `maskera` placeholder |
| --- | --- | --- |
| `O` | not an entity | n/a |
| `PER` | person name | `[NAMN_1]` |
| `LOC` | place / location | `[PLATS_1]` |
| `ORG` | organisation / company | `[ORGANISATION_1]` |
| `ADR` | street address | `[ADRESS_1]` |

| `dtype` | File | Size | Notes |
| --- | --- | ---: | --- |
| `"q4"` | `onnx/model_q4.onnx` | ~68 MB | default, fastest, smallest |
| `"q8"` | `onnx/model_quantized.onnx` | ~100 MB | int8 |
| `"fp32"` | `onnx/model.onnx` | ~392 MB | full precision |

## Usage

### With `maskera` (recommended: rules + NER)

```ts
import { createNerRecognizer, redactWithNer } from "maskera"

const recognizer = createNerRecognizer({ dtype: "q4" })
const { text, restore } = await redactWithNer(
  "Provnamn Maskera på Fiktivbolaget i Provbyn ringde om fakturan.",
  { recognizer },
)
// "[NAMN_1] på [ORGANISATION_1] i [PLATS_1] ringde om fakturan."
```

For clinical text, pass `profile: "clinical"` to retain common measurements, medication doses and care terms while keeping all deterministic identifier rules active.

### With Transformers.js directly

```ts
import { pipeline } from "@huggingface/transformers"

const ner = await pipeline("token-classification", "joelhagvall/maskera-sv-ner", {
  dtype: "q4",
})
const out = await ner("Provnamn Maskera bor i Provbyn.")
```

## Evaluation: Published privacy-clean v25

Measured 2026-12-04 on the published `q4` artifact (`~68 MB`). Full tables, scripts and caveats live in [`docs/BENCHMARKS.md`](https://github.com/joelhagvall/maskera/blob/main/docs/BENCHMARKS.md), which is the canonical source if any figure differs.

### Independent Swedish benchmark (23,980 texts, 0 rows in Maskera's training)

Pooled across SUC 3.0 test, SIC2 Swedish blogs, MultiCoNER v2 Swedish test and ai4privacy openpii Swedish validation (`bench/independent/score.mjs`):

- **Names:** **97.1%** (12,208/12,570)
- **Lowercase names:** **93.6%** (4,520/4,829)
- **Places:** **97.6%** (5,611/5,749)
- **Street addresses + postcodes:** **95.6%** (5,240/5,482)
- **Entity-free sentences with a hit (SUC + SIC2):** **4.3%** (462/10,800; down 65.0% from 12.3% in v21)

### Release gates (synthetic Swedish sets)

| Dataset | Span F1 | Leaks | Notes |
| --- | ---: | ---: | --- |
| Curated (149 docs / 205 entities) | **100.0%** | **0/205** | Exact span, incl. lowercase & ALL CAPS; 100.0% labeled F1 |
| Revised synthetic ADR (41 docs / 57 entities) | **100.0%** | **0/57** | 100.0% recall, 100.0% precision; 100.0% labeled F1 |
| LinkedIn-style (32 docs / 53 entities) | **99.1%** | **0/53** | Exact span; 97.2% labeled F1 |
| Rare decomposing surnames (294 entities) | n/a | **3/294** | **98.98%** masked recall (291/294), 98.98% typed PER |

### Current v25 vs other models supporting Swedish

Overlap matching on 121 hand-authored synthetic Swedish texts (211 `PER`/`LOC`/`ORG` entities, no addresses or product post-processing). Maskera `q4` (68 MB) vs [`KBLab/bert-base-swedish-lowermix-reallysimple-ner`](https://huggingface.co/KBLab/bert-base-swedish-lowermix-reallysimple-ner) `fp32` (496 MB, rev `007c6b26e6418574c494791f036d5dfa34a558da`, measured 2026-12-04).

| Casing | Model | Masked at all | Typed F1 |
| --- | --- | ---: | ---: |
| original | **maskera-sv-ner v25 q4** | **100.0% (211/211)** | **92.5%** |
| original | KBLab lowermix fp32 | 97.2% (205/211) | 89.4% |
| lowercase | **maskera-sv-ner v25 q4** | **99.1% (209/211)** | **92.4%** |
| lowercase | KBLab lowermix fp32 | 88.6% (187/211) | 83.2% |

*Caveats:* The release-gate and KBLab datasets above are synthetic and author-coupled, so treat them as directional regression evidence rather than an independent universal ranking. Only models with explicit Swedish support are compared here. Historical v18 comparison metrics (from 2026-07-19 on independent Wikipedia prose) are kept separately in [`docs/BENCHMARKS.md`](https://github.com/joelhagvall/maskera/blob/main/docs/BENCHMARKS.md) and do not transfer to v25.

## Training data & provenance

v25 task fine-tuning and distillation uses 253,600 generated training rows and 18,820 disjoint validation rows from `training/generate_data.mjs` (combining multi-sentence paragraphs up to 256 tokens, structured form rows, Swedish precision/homograph/medical/encyclopedic contrasts, and an audited 4-family multi-LLM synthetic Swedish enterprise prose template pool), distilled from a 3-seed KB-BERT ensemble plus 5-seed 355M 24-layer `AI-Sweden-Models/roberta-large-1160k` (MIT) into a 12-layer rank-384 student with a 32k WordPiece vocabulary and warm-started 7-seed Model Soup. No customer data, logs, scraped text or public NER corpora are used. Every row is rejected if it contains an IBAN, personal/org number, phone, email, URL, IP, payment ID, long account number or postal code, and every street address carries an explicit synthetic marker.

Exact v25 provenance (recorded in `privacy-attestation.json` beside the weights):

- Generator SHA-256: `2ab36560148a47cc2a8c0212e558e0aec27cf3441b76226b9521f55079fde445`
- Synthetic prose pool SHA-256: `badbc30d54248c8768834a57ac282769611ce9ba79848f847fb396e9d05dab55`
- Train SHA-256: `85b447b3d809ce1ab8889627e7294f767eb9d51adac013d136fa7772422feef2`
- Validation SHA-256: `0fc116f69390d57bd1c2dacb7a0ffd161f1de88d63cde6fefddf701bb4172a78`
- KB-BERT revision: `ce7c3424687f042f1320e0528293d492c82918c4`

This attestation covers Maskera's task-specific processing; it does not claim that the pretrained base or teacher backbones were originally pretrained on synthetic-only data. Full scope and verification commands: [TRAINING_DATA_PROTECTION.md](https://github.com/joelhagvall/maskera/blob/main/docs/TRAINING_DATA_PROTECTION.md).

## Intended use & limitations

- **Intended use:** redacting free-text Swedish names, places, organisations and street addresses before an LLM call, paired with `maskera`'s deterministic rule layer.
- **Not a compliance guarantee:** the model can miss and over-flag entities. Treat it as a risk-reduction layer and keep human review where errors carry high impact.
- **Swedish-first:** behaviour on other languages is undefined; structured IDs belong to the rule layer.
- **Whitepaper for DPOs & security teams:** [maskera.dev/whitepaper.pdf](https://maskera.dev/whitepaper.pdf).

## License & citation

MIT (base model KB-BERT is CC0, National Library of Sweden; cross-architecture teacher `AI-Sweden-Models/roberta-large-1160k` is MIT, AI Sweden; see `NOTICE`).

```bibtex
@software{maskera_sv_ner,
  title  = {maskera-sv-ner: Swedish free-text PII NER},
  author = {Hägvall, Joel},
  url    = {https://huggingface.co/joelhagvall/maskera-sv-ner},
  note   = {MIT; distilled from KB-BERT (CC0) and AI-Sweden-Models/roberta-large-1160k (MIT)}
}
```
