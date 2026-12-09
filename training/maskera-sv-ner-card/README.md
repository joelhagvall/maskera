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

- **Release:** attested privacy-clean **v28** (published 2026-12-09)
- **Architecture:** 12-layer Swedish BERT initialized from [KBLab/bert-base-swedish-cased](https://huggingface.co/KBLab/bert-base-swedish-cased) (KB-BERT, CC0), with rank-384 factorised embeddings, a 32k Swedish WordPiece vocabulary, and vocab-aligned cross-recipe Model Soup across 18 distilled students (free-form natural Swedish consensus + ModernBERT-heavy structured recipes) distilled from KB-BERT (CC0), [AI-Sweden-Models/roberta-large-1160k](https://huggingface.co/AI-Sweden-Models/roberta-large-1160k) (MIT), [AI-Sweden-Models/ModernBERT-large](https://huggingface.co/AI-Sweden-Models/ModernBERT-large) (Apache-2.0), and [jonasaise/scandmmBERT-base-scandinavian](https://huggingface.co/jonasaise/scandmmBERT-base-scandinavian) (Apache-2.0)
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

## Evaluation: Published privacy-clean v28

Measured 2026-12-09 on the published `q4` artifact (`~68 MB`). Full tables, scripts and caveats live in [`docs/BENCHMARKS.md`](https://github.com/joelhagvall/maskera/blob/main/docs/BENCHMARKS.md), which is the canonical source if any figure differs.

### Independent Swedish benchmark (23,980 texts, 0 rows in Maskera's training)

Pooled across SUC 3.0 test, SIC2 Swedish blogs, MultiCoNER v2 Swedish test and ai4privacy openpii Swedish validation (`bench/independent/score.mjs`):

- **Names:** **97.4%** (12,245/12,570)
- **Lowercase names:** **94.9%** (4,584/4,829)
- **Places:** **98.3%** (5,652/5,749)
- **Street addresses + postcodes:** **95.2%** (5,217/5,482)
- **Entity-free sentences with a hit (SUC + SIC2):** **4.5%** (488/10,800; down 63.4% from 12.3% in v21)

### Release gates (synthetic Swedish sets)

| Dataset | Span F1 | Leaks | Notes |
| --- | ---: | ---: | --- |
| Curated (149 docs / 205 entities) | **99.8%** | **0/205** | Exact span, incl. lowercase & ALL CAPS; 99.8% labeled F1 |
| Revised synthetic ADR (41 docs / 57 entities) | **100.0%** | **0/57** | 100.0% recall, 100.0% precision; 100.0% labeled F1 |
| LinkedIn-style (32 docs / 53 entities) | **99.1%** | **0/53** | Exact span; 99.1% labeled F1 |
| Rare decomposing surnames (294 entities) | n/a | **1/294** | **99.66%** masked recall (293/294), 98.30% typed PER |

### Current v28 vs other models supporting Swedish

Overlap matching on 121 hand-authored synthetic Swedish texts (211 `PER`/`LOC`/`ORG` entities, no addresses or product post-processing). Maskera `q4` (68 MB) vs [`KBLab/bert-base-swedish-lowermix-reallysimple-ner`](https://huggingface.co/KBLab/bert-base-swedish-lowermix-reallysimple-ner) `fp32` (496 MB, rev `007c6b26e6418574c494791f036d5dfa34a558da`, measured 2026-12-09).

| Casing | Model | Masked at all | Typed F1 |
| --- | --- | ---: | ---: |
| original | **maskera-sv-ner v28 q4** | **100.0% (211/211)** | **92.7%** |
| original | KBLab lowermix fp32 | 97.2% (205/211) | 89.4% |
| lowercase | **maskera-sv-ner v28 q4** | **100.0% (211/211)** | **92.9%** |
| lowercase | KBLab lowermix fp32 | 88.6% (187/211) | 83.2% |

*Caveats:* The release-gate and KBLab datasets above are synthetic and author-coupled, so treat them as directional regression evidence rather than an independent universal ranking. Only models with explicit Swedish support are compared here. Historical v18 comparison metrics (from 2026-07-19 on independent Wikipedia prose) are kept separately in [`docs/BENCHMARKS.md`](https://github.com/joelhagvall/maskera/blob/main/docs/BENCHMARKS.md) and do not transfer to v28.

## Training data & provenance

v28 combines three privacy-audited synthetic KB-BERT 12-layer student soups (`35% v28h`, `35% v28f`, `30% v26bc`; 18 distilled students total) via vocab-aligned fp64 Model Soup (`soup-manifest.json`). Task fine-tuning and distillation uses 100% synthetic Swedish rows generated by `training/generate_data.mjs` (combining up to 268,100 training rows and 19,020 disjoint validation rows: multi-sentence paragraphs up to 256 tokens, structured forms, Swedish precision/homograph/medical/encyclopedic contrasts, an audited 4-family multi-LLM Swedish prose template pool, and 24,000 slot-free consensual natural Swedish rows across 15 genres). No customer data, logs, scraped text or public NER corpora are used. Every row is rejected if it contains an IBAN, personal/org number, phone, email, URL, IP, payment ID, long account number or postal code, and every street address carries an explicit synthetic marker.

Exact v28 primary provenance (recorded in `privacy-attestation.json` and `soup-manifest.json` beside the weights):

- Generator SHA-256: `56c3e083ad0136fe78c5f5765b2b355a376e4b5afc22c915fadda549f841d40c`
- Synthetic prose pool SHA-256: `c2b786a69bc0f67f93e646de2b0ec6ebc8695d2a5c0912768d1a0b4aa56fb74d`
- Free-form consensus pool SHA-256: `95fb952358aaa4f44bb18d0a2ca299786e81d163d62531860049a9770c83fab6`
- Train SHA-256: `b8e49f123072a26567ed2f9e2bc8ce782b1f0cc44d8a24748838e6d085c529b5`
- Validation SHA-256: `76fcea0bea47e15a71f97133081e03bf94936cc78616e82c0cd8b04359bf3a32`
- KB-BERT revision: `ce7c3424687f042f1320e0528293d492c82918c4`

This attestation covers Maskera's task-specific processing; it does not claim that the pretrained base or teacher backbones were originally pretrained on synthetic-only data. Full scope and verification commands: [TRAINING_DATA_PROTECTION.md](https://github.com/joelhagvall/maskera/blob/main/docs/TRAINING_DATA_PROTECTION.md).

## Intended use & limitations

- **Intended use:** redacting free-text Swedish names, places, organisations and street addresses before an LLM call, paired with `maskera`'s deterministic rule layer.
- **Not a compliance guarantee:** the model can miss and over-flag entities. Treat it as a risk-reduction layer and keep human review where errors carry high impact.
- **Swedish-first:** behaviour on other languages is undefined; structured IDs belong to the rule layer.
- **Whitepaper for DPOs & security teams:** [maskera.dev/whitepaper.pdf](https://maskera.dev/whitepaper.pdf).

## License & citation

MIT (base model KB-BERT is CC0, National Library of Sweden; cross-architecture teachers: `AI-Sweden-Models/roberta-large-1160k` is MIT, `AI-Sweden-Models/ModernBERT-large` is Apache-2.0, `jonasaise/scandmmBERT-base-scandinavian` is Apache-2.0).

```bibtex
@software{maskera_sv_ner,
  title  = {maskera-sv-ner: Swedish free-text PII NER},
  author = {Hägvall, Joel},
  url    = {https://huggingface.co/joelhagvall/maskera-sv-ner},
  note   = {MIT; distilled from KB-BERT (CC0), AI-Sweden-Models/roberta-large-1160k (MIT), AI-Sweden-Models/ModernBERT-large (Apache-2.0), and jonasaise/scandmmBERT-base-scandinavian (Apache-2.0)}
}
```
