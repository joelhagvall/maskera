# Benchmarks

**This file is the canonical human report for the published model's numbers.**
Other documents link here and some carry dated summary snapshots or copied
tables. The machine-readable source of truth is the release contract below;
CI requires this report and that contract to agree before any build can pass.

That release contract lives in
[`benchmark-release.json`](benchmark-release.json). Every build verifies that
the human report, package/model pins, public carrier files and whitepaper match
that contract. Live canaries additionally compare npm, Hugging Face, GitHub,
maskera.dev and app.maskera.dev; any mismatch is a release/deploy failure.
Release CI also reruns every current v28 evaluation with `pnpm eval:release`
and requires the recomputed result object to match the contract exactly. Two
checksums make the reproduction boundary explicit: the suite checksum locks
the corpora, scorers, runners and runtime source; the environment checksum
locks the selected resolved dependency closure that executes the evaluation.
Type-only peers and unrelated build, lint, browser-audit and test-tool updates
are outside that closure and cannot masquerade as changed accuracy evidence.
The frozen suite checksum is
`7788b11f908e659b9c2425f98efc1d1c9a32a42057ef7cda6a41431e7d91ffa4` and the
frozen evaluation-environment checksum is
`e4be5f95e4df40c7352a23f9b9bbedf89b81a4dfeb8e2f5a46152536b1066f51`.

- **Published:** 2026-12-09
- **Artifact:** [`joelhagvall/maskera-sv-ner`](https://huggingface.co/joelhagvall/maskera-sv-ner),
  `onnx/model_q4.onnx` (`dtype: "q4"`, the default and what the demo ships),
  sha256 `d26cd5eb2bce5e0386c78f4c1dff222380778dab9fd1c4a084683ac9b1443634`,
  Hub revision `1cadac20252626c5b1f786b84c2f5cdb624de5ba`, 67,764,132 bytes.
  This is the attested privacy-clean v28 release; see
  [training/README.md](../training/README.md).
- **Pipeline:** the shipped `maskera` path (model + `reconstruct()`
  post-processing), graded by
  [`packages/ner/eval/run-eval.mjs`](../packages/ner/eval/run-eval.mjs)
- **Matching:** exact character span. This is the strict harness CI gates on;
  see [method notes](#method-notes) for why older overlap-based numbers read higher.

> **Comparison boundary:** the dated public-model comparison tables below still
> describe historical v18 and must not be attributed to v28. Published v28 has
> its own release snapshot immediately below. Raw external eval copies and the
> earlier real-looking address surfaces remain excluded from the checkout.
> Those historical comparison rows used `maskera@0.6.4`; the current v28 npm
> release is versioned separately and does not relabel them.

<!-- independent-benchmark:start -->

## Independent Swedish benchmark (what maskera.dev shows)

Measured 2026-12-09 on CPU (Apple M4 Pro, 24 GB RAM, macOS), on Swedish text
that neither Maskera nor its developer wrote, and that is not in Maskera's
training (v28 trains only on `training/generate_data.mjs` output). Every
system ran on the exact same splits, seed (`seed=42`) and label normalization
(`bench/independent/score.mjs`). Maskera was measured again on 2026-12-23 with
the current packages.

**Data-leakage policy:** both spaCy `sv_core_news_lg` (3.8.0) and
`KB/bert-base-swedish-cased-ner` (fine-tuned by KBLab on SUC 3.0) were
trained on SUC 3.0. Therefore **SUC 3.0 is excluded from the headline table
below and reported separately**. The headline pools only the three leak-free
non-SUC corpora: `ai4privacy-sv` (8,248 texts), `multiconer-sv` (2,000 texts),
and `sic2-sv` (809 texts) = **11,057 Swedish texts**. **Hidden** means the
value is overlapped by any detection, whatever its label; typed Precision,
Recall and F1 are reported per entity below.

### Leak-free headline (11,057 non-SUC Swedish texts)

| System | Model size | CPU latency (mean / p50) | Names | Lowercase names | Places | Street addresses + postcodes | Entity-free SIC2 sentences with a hit |
|---|---|---|---|---|---|---|---|
| **Maskera v28 (q4)** | 67.8 MB | 12.4 ms (8.8 ms p50) | 98.2% (10,077/10,263) | 97.9% (2,470/2,522) | 99.4% (4,394/4,422) | 95.2% (5,217/5,482) | 2.2% (14/639) |
| Presidio C: KB-BERT NER (helsingborg-stad config) | 514.7 MB | 18.3 ms (15.3 ms p50) | 76.3% (7,826/10,263) | 29.7% (750/2,522) | 99.3% (4,390/4,422) | 94.9% (5,200/5,482) | 2.5% (16/639) |
| Presidio D: KB-BERT + spaCy lg + SE rules | 770.6 MB | 19.3 ms (16.2 ms p50) | 89.6% (9,193/10,263) | 74.1% (1,870/2,522) | 99.6% (4,405/4,422) | 95.1% (5,213/5,482) | 4.9% (31/639) |
| Presidio B: spaCy lg + built-in SE IDs | 255.9 MB | 3.3 ms (2.5 ms p50) | 67.1% (6,887/10,263) | 68.8% (1,734/2,522) | 97.6% (4,317/4,422) | 47.0% (2,579/5,482) | 3.1% (20/639) |
| Presidio A: spaCy sv_core_news_lg (baseline) | 255.9 MB | 3.5 ms (2.6 ms p50) | 67.1% (6,887/10,263) | 68.8% (1,734/2,522) | 97.6% (4,317/4,422) | 47.0% (2,579/5,482) | 3.1% (20/639) |
| swedish-pii 1.2.0 | n/a | n/a | 49.4% (5,069/10,263) | 0.4% (11/2,522) | 98.5% (4,356/4,422) | 77.3% (4,239/5,482) | 12.1% (77/639) |
| OpenAI Privacy Filter (q4 ONNX) | n/a | n/a | 55.1% (5,655/10,263) | 13.2% (333/2,522) | 40.6% (1,795/4,422) | 63.3% (3,469/5,482) | 3.6% (23/639) |

### Per-entity Precision / Recall / F1 and hidden share (Maskera v28 vs Presidio A-D, non-SUC)

All four Presidio configurations run pinned `presidio-analyzer==2.2.366` and
`presidio-anonymizer==2.2.366` (reproduce with `pnpm bench:presidio`; machine
JSON in [`docs/benchmark-presidio-v28.json`](benchmark-presidio-v28.json)).

| Entity type (n) | System | Precision | Recall | F1 | Hidden (any label) |
|---|---|---:|---:|---:|---:|
| Person name (PER, non-SUC) (10,263) | **Maskera v28 (q4)** | 87.8% | 95.8% | 91.6% | 98.2% |
| Person name (PER, non-SUC) (10,263) | Presidio A: spaCy sv_core_news_lg (baseline) | 82.7% | 63.8% | 72.0% | 67.1% |
| Person name (PER, non-SUC) (10,263) | Presidio B: spaCy lg + built-in SE IDs | 82.7% | 63.8% | 72.0% | 67.1% |
| Person name (PER, non-SUC) (10,263) | Presidio C: KB-BERT NER (helsingborg-stad config) | 86.3% | 75.3% | 80.4% | 76.3% |
| Person name (PER, non-SUC) (10,263) | Presidio D: KB-BERT + spaCy lg + SE rules | 81.7% | 87.2% | 84.3% | 89.6% |
| Lowercase person name (MultiCoNER) (2,522) | **Maskera v28 (q4)** | 90.0% | 91.0% | 90.5% | 97.9% |
| Lowercase person name (MultiCoNER) (2,522) | Presidio A: spaCy sv_core_news_lg (baseline) | 92.1% | 65.0% | 76.2% | 68.8% |
| Lowercase person name (MultiCoNER) (2,522) | Presidio B: spaCy lg + built-in SE IDs | 92.1% | 65.0% | 76.2% | 68.8% |
| Lowercase person name (MultiCoNER) (2,522) | Presidio C: KB-BERT NER (helsingborg-stad config) | 90.4% | 29.3% | 44.2% | 29.7% |
| Lowercase person name (MultiCoNER) (2,522) | Presidio D: KB-BERT + spaCy lg + SE rules | 90.1% | 70.4% | 79.0% | 74.1% |
| Location (LOC, non-SUC) (4,422) | **Maskera v28 (q4)** | 90.2% | 96.2% | 93.1% | 99.4% |
| Location (LOC, non-SUC) (4,422) | Presidio A: spaCy sv_core_news_lg (baseline) | 58.2% | 95.8% | 72.4% | 97.6% |
| Location (LOC, non-SUC) (4,422) | Presidio B: spaCy lg + built-in SE IDs | 58.2% | 95.8% | 72.4% | 97.6% |
| Location (LOC, non-SUC) (4,422) | Presidio C: KB-BERT NER (helsingborg-stad config) | 57.6% | 98.5% | 72.7% | 99.3% |
| Location (LOC, non-SUC) (4,422) | Presidio D: KB-BERT + spaCy lg + SE rules | 54.9% | 98.5% | 70.5% | 99.6% |
| Street address + postcode (ai4privacy) (5,482) | **Maskera v28 (q4)** | 97.6% | 94.0% | 95.8% | 95.2% |
| Street address + postcode (ai4privacy) (5,482) | Presidio A: spaCy sv_core_news_lg (baseline) | 100.0% | 41.8% | 59.0% | 47.0% |
| Street address + postcode (ai4privacy) (5,482) | Presidio B: spaCy lg + built-in SE IDs | 100.0% | 41.8% | 59.0% | 47.0% |
| Street address + postcode (ai4privacy) (5,482) | Presidio C: KB-BERT NER (helsingborg-stad config) | 90.8% | 86.9% | 88.8% | 94.9% |
| Street address + postcode (ai4privacy) (5,482) | Presidio D: KB-BERT + spaCy lg + SE rules | 93.5% | 88.0% | 90.7% | 95.1% |
| Street address only (ADDRESS) (3,057) | **Maskera v28 (q4)** | 96.2% | 89.6% | 92.8% | 91.6% |
| Street address only (ADDRESS) (3,057) | Presidio A: spaCy sv_core_news_lg (baseline) | 100.0% | 75.0% | 85.7% | 81.0% |
| Street address only (ADDRESS) (3,057) | Presidio B: spaCy lg + built-in SE IDs | 100.0% | 75.0% | 85.7% | 81.0% |
| Street address only (ADDRESS) (3,057) | Presidio C: KB-BERT NER (helsingborg-stad config) | 100.0% | 89.9% | 94.7% | 91.1% |
| Street address only (ADDRESS) (3,057) | Presidio D: KB-BERT + spaCy lg + SE rules | 100.0% | 89.9% | 94.7% | 91.5% |
| Postcode only (ZIPCODE) (2,425) | **Maskera v28 (q4)** | 99.3% | 99.6% | 99.4% | 99.6% |
| Postcode only (ZIPCODE) (2,425) | Presidio A: spaCy sv_core_news_lg (baseline) | 0.0% | 0.0% | 0.0% | 4.3% |
| Postcode only (ZIPCODE) (2,425) | Presidio B: spaCy lg + built-in SE IDs | 0.0% | 0.0% | 0.0% | 4.3% |
| Postcode only (ZIPCODE) (2,425) | Presidio C: KB-BERT NER (helsingborg-stad config) | 80.6% | 83.2% | 81.9% | 99.6% |
| Postcode only (ZIPCODE) (2,425) | Presidio D: KB-BERT + spaCy lg + SE rules | 86.1% | 85.6% | 85.9% | 99.6% |
| Organization (ORG, SIC2, n=21) (21) | **Maskera v28 (q4)** | 31.4% | 52.4% | 39.3% | 66.7% |
| Organization (ORG, SIC2, n=21) (21) | Presidio A: spaCy sv_core_news_lg (baseline) | 27.3% | 14.3% | 18.7% | 33.3% |
| Organization (ORG, SIC2, n=21) (21) | Presidio B: spaCy lg + built-in SE IDs | 27.3% | 14.3% | 18.7% | 33.3% |
| Organization (ORG, SIC2, n=21) (21) | Presidio C: KB-BERT NER (helsingborg-stad config) | 31.3% | 23.8% | 27.0% | 57.1% |
| Organization (ORG, SIC2, n=21) (21) | Presidio D: KB-BERT + spaCy lg + SE rules | 27.3% | 28.6% | 27.9% | 61.9% |
| Email (ai4privacy) (4,603) | **Maskera v28 (q4)** | 99.8% | 100.0% | 99.9% | 100.0% |
| Email (ai4privacy) (4,603) | Presidio A: spaCy sv_core_news_lg (baseline) | 99.8% | 100.0% | 99.9% | 100.0% |
| Email (ai4privacy) (4,603) | Presidio B: spaCy lg + built-in SE IDs | 99.8% | 100.0% | 99.9% | 100.0% |
| Email (ai4privacy) (4,603) | Presidio C: KB-BERT NER (helsingborg-stad config) | 99.8% | 100.0% | 99.9% | 100.0% |
| Email (ai4privacy) (4,603) | Presidio D: KB-BERT + spaCy lg + SE rules | 99.8% | 100.0% | 99.9% | 100.0% |
| Phone (ai4privacy, synthetic formats*) (3,390) | **Maskera v28 (q4)** | 68.6% | 42.8% | 52.7% | 46.0% |
| Phone (ai4privacy, synthetic formats*) (3,390) | Presidio A: spaCy sv_core_news_lg (baseline) | 41.7% | 51.8% | 46.2% | 54.8% |
| Phone (ai4privacy, synthetic formats*) (3,390) | Presidio B: spaCy lg + built-in SE IDs | 43.6% | 51.8% | 47.4% | 54.9% |
| Phone (ai4privacy, synthetic formats*) (3,390) | Presidio C: KB-BERT NER (helsingborg-stad config) | 55.7% | 9.8% | 16.7% | 43.3% |
| Phone (ai4privacy, synthetic formats*) (3,390) | Presidio D: KB-BERT + spaCy lg + SE rules | 51.4% | 46.6% | 48.9% | 70.2% |
| Personnummer (ai4privacy, synthetic formats*) (1,442) | **Maskera v28 (q4)** | 23.7% | 45.6% | 31.2% | 74.5% |
| Personnummer (ai4privacy, synthetic formats*) (1,442) | Presidio A: spaCy sv_core_news_lg (baseline) | 0.0% | 0.0% | 0.0% | 66.3% |
| Personnummer (ai4privacy, synthetic formats*) (1,442) | Presidio B: spaCy lg + built-in SE IDs | 40.9% | 6.9% | 11.8% | 68.9% |
| Personnummer (ai4privacy, synthetic formats*) (1,442) | Presidio C: KB-BERT NER (helsingborg-stad config) | 38.1% | 58.9% | 46.3% | 75.0% |
| Personnummer (ai4privacy, synthetic formats*) (1,442) | Presidio D: KB-BERT + spaCy lg + SE rules | 40.9% | 6.9% | 11.8% | 47.2% |

### SUC 3.0 reported separately (in-domain / trained-on for spaCy `sv_core_news_lg` and `KB/bert-base-swedish-cased-ner`)

12,923 sentences (`KBLab/sucx3_ner` test split, normal casing and forced
lowercase; 2,307 PER, 1,327 LOC, 461 ORG, 10,161 entity-free sentences).
Both spaCy `sv_core_news_lg` and `KB/bert-base-swedish-cased-ner` were
fine-tuned on SUC 3.0. Maskera's base model `KBLab/bert-base-swedish-cased`
was pretrained unsupervised on broad Swedish text and never trained on SUC
labels.

| Casing | System | PER P / R / F1 (hidden) | LOC P / R / F1 (hidden) | ORG P / R / F1 (hidden) | Entity-free FP (10,161) |
|---|---|---|---|---|---|
| Normal casing | **Maskera v28 (q4)** | 87.1% / 92.4% / 89.7% (94.0%) | 91.6% / 90.4% / 91.0% (94.6%) | 48.7% / 78.3% / 60.0% (85.7%) | 4.7% (474/10,161) |
| Normal casing | Presidio A: spaCy sv_core_news_lg (baseline) | 92.5% / 95.1% / 93.8% (95.4%) | 92.4% / 92.9% / 92.6% (95.3%) | 72.6% / 67.2% / 69.8% (75.5%) | 2.5% (249/10,161) |
| Normal casing | Presidio B: spaCy lg + built-in SE IDs | 92.5% / 95.1% / 93.8% (95.4%) | 92.4% / 92.9% / 92.6% (95.3%) | 72.6% / 67.2% / 69.8% (75.5%) | 2.5% (249/10,161) |
| Normal casing | Presidio C: KB-BERT NER (helsingborg-stad config) | 87.2% / 98.2% / 92.4% (98.8%) | 90.1% / 97.0% / 93.4% (98.9%) | 57.4% / 79.8% / 66.8% (89.4%) | 6.1% (620/10,161) |
| Normal casing | Presidio D: KB-BERT + spaCy lg + SE rules | 85.5% / 98.5% / 91.5% (99.1%) | 88.0% / 97.4% / 92.5% (99.2%) | 55.4% / 86.1% / 67.5% (95.0%) | 6.9% (702/10,161) |
| Lowercased | **Maskera v28 (q4)** | 86.9% / 90.0% / 88.4% (91.6%) | 89.9% / 86.1% / 88.0% (90.9%) | 47.6% / 66.8% / 55.6% (77.7%) | 4.2% (430/10,161) |
| Lowercased | Presidio A: spaCy sv_core_news_lg (baseline) | 94.9% / 73.7% / 83.0% (74.4%) | 94.7% / 70.5% / 80.8% (72.4%) | 69.2% / 23.9% / 35.5% (30.8%) | 0.9% (90/10,161) |
| Lowercased | Presidio B: spaCy lg + built-in SE IDs | 94.9% / 73.7% / 83.0% (74.4%) | 94.7% / 70.5% / 80.8% (72.4%) | 69.2% / 23.9% / 35.5% (30.8%) | 0.9% (90/10,161) |
| Lowercased | Presidio C: KB-BERT NER (helsingborg-stad config) | 85.5% / 30.6% / 45.1% (30.8%) | 90.7% / 34.6% / 50.1% (36.0%) | 43.3% / 24.5% / 31.3% (28.2%) | 2.7% (273/10,161) |
| Lowercased | Presidio D: KB-BERT + spaCy lg + SE rules | 90.4% / 77.8% / 83.6% (78.5%) | 92.1% / 75.7% / 83.1% (78.1%) | 49.2% / 39.3% / 43.7% (47.9%) | 3.4% (341/10,161) |

### Per corpus (hidden share and typed F1)

**ai4privacy openpii, Swedish validation rows**: 8,248 texts, 28,736 gold spans, sha256 `1924d3fc2b8d6e00405ea659d8cb63587fcd0d0cf85da9ebaed222bf789cbf7e`

| System | ADDRESS hidden / F1 | CARD* hidden / F1 | EMAIL hidden / F1 | LOC hidden / F1 | PER hidden / F1 | PERSONNUMMER* hidden / F1 | PHONE* hidden / F1 | ZIPCODE hidden / F1 |
|---|---|---|---|---|---|---|---|---|
| Maskera v28 (q4) | 91.6% / 92.8% | 47.9% / 18.3% | 100.0% / 99.9% | 99.7% / 93.5% | 98.9% / 92.3% | 74.5% / 31.2% | 46.0% / 52.7% | 99.6% / 99.4% |
| Presidio C: KB-BERT NER (helsingborg-stad config) | 91.1% / 94.7% | 6.9% / 12.9% | 100.0% / 99.9% | 99.7% / 72.9% | 91.8% / 88.3% | 75.0% / 46.3% | 43.3% / 16.7% | 99.6% / 81.9% |
| Presidio D: KB-BERT + spaCy lg + SE rules | 91.5% / 94.7% | 15.1% / 12.9% | 100.0% / 99.9% | 99.9% / 70.7% | 95.0% / 86.0% | 47.2% / 11.8% | 70.2% / 48.9% | 99.6% / 85.9% |
| Presidio B: spaCy lg + built-in SE IDs | 81.0% / 85.7% | 8.8% / 0.0% | 100.0% / 99.9% | 98.0% / 72.6% | 66.6% / 70.7% | 68.9% / 11.8% | 54.9% / 47.4% | 4.3% / 0.0% |
| Presidio A: spaCy sv_core_news_lg (baseline) | 81.0% / 85.7% | 1.5% / 0.0% | 100.0% / 99.9% | 98.0% / 72.6% | 66.6% / 70.7% | 66.3% / 0.0% | 54.8% / 46.2% | 4.3% / 0.0% |
| swedish-pii 1.2.0 | 85.2% / 78.3% | 26.9% / 42.3% | 100.0% / 99.7% | 99.2% / 93.6% | 65.3% / 56.2% | 75.0% / 49.5% | 26.2% / 38.3% | 67.4% / 80.5% |
| OpenAI Privacy Filter (q4 ONNX) | 55.0% / 53.1% | 96.3% / 32.6% | 99.5% / 99.7% | 40.8% / 50.9% | 69.7% / 75.1% | 95.6% / 0.0% | 99.4% / 73.5% | 73.8% / 66.9% |

**MultiCoNER v2 Swedish test split (persons only, lowercase)**: 2,000 texts, 2,522 gold spans, sha256 `d3368438baa90b815a5288b364fe37c919860fe51996f1739172f0f5229ec415`

| System | PER hidden / F1 |
|---|---|
| Maskera v28 (q4) | 97.9% / 90.5% |
| Presidio C: KB-BERT NER (helsingborg-stad config) | 29.7% / 44.2% |
| Presidio D: KB-BERT + spaCy lg + SE rules | 74.1% / 79.0% |
| Presidio B: spaCy lg + built-in SE IDs | 68.8% / 76.2% |
| Presidio A: spaCy sv_core_news_lg (baseline) | 68.8% / 76.2% |
| swedish-pii 1.2.0 | 0.4% / 0.0% |
| OpenAI Privacy Filter (q4 ONNX) | 13.2% / 21.3% |

**SIC2 Swedish blogs (Språkbanken Text)**: 809 texts, 238 gold spans, sha256 `f05d40bc58be64ac7e912994ba8b4308477d7d22439d8a9fc97122a5c4fa9656`

| System | LOC hidden / F1 | ORG hidden / F1 | PER hidden / F1 |
|---|---|---|---|
| Maskera v28 (q4) | 63.8% / 47.8% | 66.7% / 39.3% | 71.2% / 74.3% |
| Presidio C: KB-BERT NER (helsingborg-stad config) | 61.7% / 41.7% | 57.1% / 27.0% | 75.3% / 76.9% |
| Presidio D: KB-BERT + spaCy lg + SE rules | 72.3% / 39.0% | 61.9% / 27.9% | 75.9% / 74.3% |
| Presidio B: spaCy lg + built-in SE IDs | 59.6% / 42.3% | 33.3% / 18.7% | 65.9% / 72.1% |
| Presidio A: spaCy sv_core_news_lg (baseline) | 59.6% / 42.3% | 33.3% / 18.7% | 65.9% / 72.1% |
| swedish-pii 1.2.0 | 34.0% / 22.6% | 19.0% / 0.0% | 66.5% / 59.6% |
| OpenAI Privacy Filter (q4 ONNX) | 17.0% / 12.0% | 0.0% / 0.0% | 25.3% / 33.2% |

**SUC 3.0 test split, normal casing (separate: in-domain for Presidio models)**: 12,923 texts, 4,095 gold spans, sha256 `264dc1f701fa444d8f2b6b88fba3648d1cec4a8a142410827532d1cddaa3862b`

| System | LOC hidden / F1 | ORG hidden / F1 | PER hidden / F1 |
|---|---|---|---|
| Maskera v28 (q4) | 94.6% / 91.0% | 85.7% / 60.0% | 94.0% / 89.7% |
| Presidio C: KB-BERT NER (helsingborg-stad config) | 98.9% / 93.4% | 89.4% / 66.8% | 98.8% / 92.4% |
| Presidio D: KB-BERT + spaCy lg + SE rules | 99.2% / 92.5% | 95.0% / 67.5% | 99.1% / 91.5% |
| Presidio B: spaCy lg + built-in SE IDs | 95.3% / 92.6% | 75.5% / 69.8% | 95.4% / 93.8% |
| Presidio A: spaCy sv_core_news_lg (baseline) | 95.3% / 92.6% | 75.5% / 69.8% | 95.4% / 93.8% |
| swedish-pii 1.2.0 | 30.1% / 25.7% | 22.1% / 0.0% | 81.8% / 76.1% |
| OpenAI Privacy Filter (q4 ONNX) | 9.7% / 3.6% | 3.5% / 0.0% | 39.5% / 47.6% |

**SUC 3.0 test split, lowercased (separate: in-domain for Presidio models)**: 12,923 texts, 4,095 gold spans, sha256 `ef07bc9c50d7718606cc1b528da1cc04a033e7f57e162c3b8c222da31ac9e458`

| System | LOC hidden / F1 | ORG hidden / F1 | PER hidden / F1 |
|---|---|---|---|
| Maskera v28 (q4) | 90.9% / 88.0% | 77.7% / 55.6% | 91.6% / 88.4% |
| Presidio C: KB-BERT NER (helsingborg-stad config) | 36.0% / 50.1% | 28.2% / 31.3% | 30.8% / 45.1% |
| Presidio D: KB-BERT + spaCy lg + SE rules | 78.1% / 83.1% | 47.9% / 43.7% | 78.5% / 83.6% |
| Presidio B: spaCy lg + built-in SE IDs | 72.4% / 80.8% | 30.8% / 35.5% | 74.4% / 83.0% |
| Presidio A: spaCy sv_core_news_lg (baseline) | 72.4% / 80.8% | 30.8% / 35.5% | 74.4% / 83.0% |
| swedish-pii 1.2.0 | 0.8% / 0.0% | 2.4% / 0.0% | 0.2% / 0.0% |
| OpenAI Privacy Filter (q4 ONNX) | 2.3% / 0.5% | 0.4% / 0.0% | 7.2% / 12.3% |

### Entity label normalization (Maskera vs Presidio)

| Shared gold type | Maskera labels | Presidio labels (A-D) | Symmetric cross-accept (`ALSO_ACCEPTS`) |
|---|---|---|---|
| `PER` | `NAMN` | `PERSON` | none |
| `LOC` | `PLATS` | `LOCATION` | `ADDRESS` |
| `ADDRESS` | `ADRESS`, `LAGENHETSNUMMER` | *(none; street addresses tagged `LOCATION`)* | `LOC`, `ZIPCODE` |
| `ZIPCODE` | `POSTNUMMER` | `SE_POSTAL_CODE` (configs C & D) | `ADDRESS` |
| `ORG` | `ORGANISATION` | `ORGANIZATION` | none |
| `EMAIL` | `EPOST` | `EMAIL_ADDRESS` | none |
| `PHONE` | `TELEFON` | `PHONE_NUMBER`, `SE_PHONE_NUMBER` (configs C & D) | none |
| `PERSONNUMMER` | `PERSONNUMMER`, `SAMORDNINGSNUMMER` | `SE_PERSONNUMMER` (B, C, D), `SE_SAMORDNINGSNUMMER` (C) | none |
| `CARD` | `KORTNUMMER` | `CREDIT_CARD` | none |

### Dataset licenses and publication rights

| Dataset | License | Publishing aggregate results allowed? | Notes |
|---|---|---|---|
| **SUC 3.0** (`KBLab/sucx3_ner`) | CC BY 4.0 (KBLab HF conversion; original Språkbanken distribution uses an individual research license) | Yes (with attribution) | Raw corpus text is not committed; excluded from main headline due to Presidio training overlap. |
| **SIC2** (Stockholm Internet Corpus v2, Språkbanken Text, DOI `10.23695/se5f-d274`) | CC BY 4.0 (Språkbanken XML metadata; original SIC2 README cites CC BY-SA 3.0 Unported) | Yes (with attribution) | Informal Swedish blogs; aggregate evaluation metrics are not corpus redistributions. |
| **MultiCoNER v2** (`MultiCoNER/multiconer_v2`) | CC BY 4.0 | Yes (with attribution) | Swedish test split (all lowercase, persons only, `seed=42` 2,000-text sample). |
| **ai4privacy OpenPII 1.5M** (`ai4privacy/pii-masking-openpii-1.5m`) | CC BY 4.0 (Ai4Privacy / Ai Suisse SA) | Yes (with attribution) | Explicitly allows research and commercial use; synthetic PII only. |

Notes:

- **Presidio configurations:** A = `sv_core_news_lg` 3.8.0 with default predefined `sv` recognizers; B = A + built-in Luhn-validated `SePersonnummerRecognizer` and `SeOrganisationsnummerRecognizer` (added in 2.2.363, disabled by default); C = `TransformersNlpEngine` with `KB/bert-base-swedish-cased-ner` (`5226665bfceabcfe48ed424744c4b89e7731a2ad`) + `sv_core_news_sm` + exact `github.com/helsingborg-stad/presidio-config` (`nlp_config.yaml`, `recognizers.yaml`, `analyzer_config.yaml`); D = KB-BERT with full compound SUC tag mapping (`ORG/PRS`, `LOC/PRS`, `PRS/WRK`, `LOC/ORG`, `OBJ/ORG`) + `sv_core_news_lg` fallback NER + built-in Luhn Swedish IDs + `PhoneRecognizer(regions=SE,US,GB,DE)` + Helsingborg Swedish phone/postal/bankgiro patterns, without `DateRecognizer`.
- **Address vs Location precision note:** Presidio has no `ADDRESS` entity label and tags street addresses as `LOCATION`. Because `ALSO_ACCEPTS` credits `LOCATION` hits on gold `ADDRESS` spans, Presidio receives full recall on `ADDRESS` (and reads 100.0% `ADDRESS`-only precision since it emits no `ADDRESS` label), while those same street-address `LOCATION` spans count as unmatched `LOC` spans on `ai4privacy-sv`, lowering Presidio's `LOC` precision.
- **Latency measurement:** single-process sequential CPU inference on Apple M4 Pro (24 GB RAM, macOS) over the same deterministic 400-text stratified sample (`seed42`, 100 texts each from `ai4privacy-sv`, `multiconer-sv`, `sic2-sv`, `suc3-test-cased`, after 10 warmup texts, `torch.set_num_threads(1)`).
- **KB-BERT base vs NER:** Maskera's base model `KBLab/bert-base-swedish-cased` was pretrained unsupervised on broad Swedish text and never saw SUC NER labels, whereas `KB/bert-base-swedish-cased-ner` (Presidio C & D) was fine-tuned on SUC 3.0.
- **MultiCoNER v2** scores persons only: its place and organisation labels mark common words and the split injects typos.
- **ai4privacy types marked `*`** (`PHONE*`, `PERSONNUMMER*`, `CARD*`) hold many synthetic values that are not valid Swedish formats or Luhn checksums; unvalidated regexes (like Presidio C's `SwedishPersonnummerRecognizer`) therefore score higher on `PERSONNUMMER*` than strict Luhn validators (Presidio B/D), while rejecting non-Swedish phone formats lowers Presidio C's `PHONE*` recall.
- **SIC2** excludes sentences with any other `<name>` type (work, animal, product, time) from the entity-free over-masking count (639 clean sentences).
- Adjacent detections of the same mapped type are merged for every system (`swedish-pii` splits first and last names).
- Reproduce the full Presidio A-D comparison from scratch with `pnpm bench:presidio`.
- The author-written suites below remain internal release gates and are not shown on maskera.dev.

<!-- independent-benchmark:end -->

## Extended independent comparison: GLiNER-PII and Microsoft Azure AI Language (2026-12-10)

Measured 2026-12-10 (Maskera again 2026-12-23) with the unmodified scorer from [`bench/independent/score.mjs`](../bench/independent/score.mjs) (`node bench/independent/score-extended.mjs`), machine JSON in [`docs/benchmark-extended-v28.json`](benchmark-extended-v28.json).

### Full leak-free headline (11,057 non-SUC Swedish texts): GLiNER-PII vs Maskera v28

Both GLiNER-PII checkpoints ran locally with `threshold=0.5` across all 11,057 texts (`ai4privacy-sv`, `multiconer-sv`, `sic2-sv`) and single-thread CPU latency on the same 400-text `seed42` sample (Apple M4 Pro, `torch.set_num_threads(1)`). Reproduce with `bench/.venv-gliner/bin/python bench/independent/run_gliner_pii.py`.

| System | Model size | CPU latency (mean / p50) | Names (hidden / F1) | Lowercase names (hidden / F1) | Places (hidden / F1) | Street addresses + postcodes (hidden / F1) | Entity-free SIC2 sentences with a hit |
|---|---:|---:|---:|---:|---:|---:|---:|
| **Maskera v28 (q4)** | 67.8 MB | 12.4 ms (8.8 ms p50) | 98.2% (91.6 F1) | 97.9% (90.5 F1) | 99.4% (93.1 F1) | 95.2% (95.8 F1) | 2.2% (14/639) |
| **NVIDIA GLiNER-PII** (`nvidia/gliner-PII`) | 1,793.1 MB | 109.4 ms (93.6 ms p50) | 85.2% (83.2 F1) | 87.0% (80.4 F1) | 96.8% (89.0 F1) | 93.2% (89.2 F1) | 35.5% (227/639) |
| **GLiNER-Multi-PII** (`urchade/gliner_multi_pii-v1`) | 1,155.9 MB | 34.8 ms (29.3 ms p50) | 96.3% (87.4 F1) | 94.8% (87.2 F1) | 75.3% (74.2 F1) | 46.7% (59.1 F1) | 65.9% (421/639) |

### Cloud API comparison: Microsoft Azure AI Language (2,809 matched texts)

Measured on 2,809 matched texts from the same leak-free corpora (all 809 `sic2-sv`, 1,000 `seed42` `multiconer-sv`, 1,000 `seed42` `ai4privacy-sv`; 4,666 free F0 text records) against Azure AI Language GA API `2024-11-01` (`modelVersion=2026-05-01`, `language="sv"`, `loggingOptOut=true`, excluding `DateTime`/`PersonType`/`Quantity`/`Age`). Reproduce with `node bench/independent/run-azure-independent.mjs`.

| System | Runs | Latency (mean) | Names (hidden / F1) | Lowercase names (hidden / F1) | Places (hidden / F1) | Street addresses + postcodes (hidden / F1) | Entity-free SIC2 sentences with a hit |
|---|---|---:|---:|---:|---:|---:|---:|
| **Maskera v28 (q4)** | Local (67.8 MB) | 12.4 ms (CPU) | 96.0% (89.7 F1) | 97.6% (90.1 F1) | 96.7% (92.3 F1) | 94.5% (94.7 F1) | 2.2% (14/639) |
| **Azure AI Language (PII + NER)** | Cloud API (2 calls) | 49.6 ms (API) | 95.7% (92.2 F1) | 96.7% (92.3 F1) | 97.4% (80.3 F1) | 80.3% (83.4 F1) | 9.4% (60/639) |
| **Azure AI Language (PII)** | Cloud API (1 call) | 29.7 ms (API) | 95.3% (92.3 F1) | 96.7% (92.3 F1) | 29.5% (39.8 F1) | 79.2% (82.7 F1) | 2.0% (13/639) |

Azure leads typed person-name F1 (+2.5 to +2.6 pp on this slice), while Maskera v28 hides more names, lowercase names and +14.2 pp more street addresses and postcodes (98.4% vs 64.6% postcode recall) locally with 4.3x fewer SIC2 false positives than Azure PII+NER and no cloud data transfer.

## Published privacy-clean v28 release

- **Measured:** 2026-12-09 from a clean build of the current packaged pipeline.
- **Artifact:** `student-v28hf-v26bc-35-35-30-onnx`, published as Hub revision
  `1cadac20252626c5b1f786b84c2f5cdb624de5ba`; q4,
  67,764,132 bytes, evaluated through the current packaged reconstruction and
  default whole-word precision guard.
- **Release state:** every defined gate passes; the Hub, npm source pin and demo
  checksum map all target this exact artifact.

| synthetic release set | precision | recall | span F1 | labeled F1 | leaks |
| --- | ---: | ---: | ---: | ---: | ---: |
| curated, 149 documents / 205 entities | 99.5% | 100.0% | 99.8% | 99.8% | 0/205 (0.0%) |
| synthetic ADR, 41 documents / 57 entities | 100.0% | 100.0% | **100.0%** | 100.0% | **0/57 (0.0%)** |
| LinkedIn-style, 32 documents / 53 entities | 98.1% | 100.0% | 99.1% | 99.1% | **0/53 (0.0%)** |

All three release gates record **zero leaks** (0/205 curated, 0/57 synthetic ADR,
0/53 LinkedIn-style). The synthetic ADR set contains 35 marked street-address
spans; all 35 are found, labeled ADDRESS, and matched exactly, including the
house number (35/35 ADDRESS-only precision, 100.0% overall span and labeled F1).
Curated holds 99.8% span and labeled F1 with 100.0% recall and 0 leaks,
and LinkedIn-style improves labeled F1 from 97.2% to 99.1% with 0 leaks.

### Current v28 comparison with KBLab lowermix

Measured 2026-12-09 on the privacy-safe, hand-authored synthetic gold set:
121 Swedish texts with 211 cross-model-comparable PER / LOC / ORG entities.
The same texts were also forced to lowercase. Both models ran through the same
Transformers token-classification pipeline with overlap matching. Maskera used
the published q4 ONNX artifact pinned above; KBLab used the published fp32
`KBLab/bert-base-swedish-lowermix-reallysimple-ner` at revision
`007c6b26e6418574c494791f036d5dfa34a558da`. Maskera's product
post-processing and its ADDRESS class are excluded.

| casing | model | masked at all | typed F1 |
| --- | --- | ---: | ---: |
| original | **Maskera v28 q4** | **100.0% (211/211)** | **92.7%** |
| original | KBLab lowermix fp32 | 97.2% (205/211) | 89.4% |
| lowercase | **Maskera v28 q4** | **100.0% (211/211)** | **92.9%** |
| lowercase | KBLab lowermix fp32 | 88.6% (187/211) | 83.2% |

For masking, the safety result is whether an entity was covered at all:
Maskera covered 211/211 entities with original casing and 211/211 in
lowercase; KBLab missed 6 with original casing and 24 in lowercase. Maskera
also led typed F1 in both runs (92.7% vs 89.4% original; 92.9% vs 83.2%
lowercase).

This is a **directional, author-coupled comparison**, not an independent
universal ranking: Maskera's developer wrote the corpus, even though it is
held out of training and outside the generator's templates. The q4-vs-fp32
choice compares the artifacts users can actually obtain, not equal numeric
precision. Reproduce with `pnpm eval:kblab`; the machine result is
[`benchmark-kblab-v28.json`](benchmark-kblab-v28.json). Comparison suite
checksum: `e446cdd6ae2f161d631a685643574aac6e1cd4d4384842a3925a25201c736e58`.
Python environment checksum:
`3e87b961ccb80856a45610d6b8d637b2fa3cc57b479794116ad912e63603c1ff`.

### Current v20 comparison with Bards AI EU PII v3

Measured 2026-11-26 on the exact same 121-text Swedish corpus (`training/eval/gold.txt`,
211 PER / LOC / ORG entities, overlap matching) using the published INT8 ONNX weights of
`bardsai/eu-pii-anonimization-multilang-v3` (309 MB, revision
`091984b5fbce4c161abc4776ed0f4e3206e1b374`, 24 EU languages including Swedish) and its
official word-level decoder (`pii_detector.py`).

| casing | model | size | masked at all | typed F1 |
| --- | --- | ---: | ---: | ---: |
| original | **Maskera v20 q4** | **43 MB** | **100.0% (211/211)** | **88.2%** |
| original | Bards AI EU PII v3 INT8 | 309 MB | 85.8% (181/211) | 74.6% |
| lowercase | **Maskera v20 q4** | **43 MB** | **100.0% (211/211)** | **87.4%** |
| lowercase | Bards AI EU PII v3 INT8 | 309 MB | 56.4% (119/211) | 62.1% |

Bards AI EU PII v3 missed 30 of 211 entities in normal text and 92 of 211 in lowercase
while requiring 7x larger weights (309 MB ONNX plus 34 MB tokenizer). Reproduce with
`cd training && .venv/bin/python benchmark_bardsai_v20.py`; machine result:
[`benchmark-bardsai-v20.json`](benchmark-bardsai-v20.json).

### Current v28 end-product comparison with LogosGuard

Measured 2026-12-09 on the privacy-safe Swedish domain-regression corpus: 258
synthetic texts across 19 categories with 952 annotated PII strings, including
names, street addresses, personnummer, samordningsnummer, phone numbers, email,
banking identifiers, and government, healthcare and legal language. Maskera
0.17.0 ran the published v28 q4 artifact through the complete local JavaScript
pipeline on CPU. LogosGuard 2.4.4 ran through its Chrome file-redaction flow on
the Free plan with `Balanced (recommended)` accuracy (same captured files from
2026-08-14).

Both products use the same strict material-character scorer here. A full hit
requires every Unicode letter or digit from the annotated value to be removed;
retaining some characters is a partial leak, while retaining them all is a
clear-text miss. This deliberately stricter definition re-scores Maskera at
939/7/6 rather than reusing the structured regression runner's 943/3/6 row
below.

| product | fully masked | partial leaks | clear-text misses |
| --- | ---: | ---: | ---: |
| **Maskera v28 q4** | **98.6% (939/952)** | 7 | 6 |
| LogosGuard 2.4.4 | 63.7% (606/952) | 49 | 297 |

Maskera fully removed 333 more annotated values. Some material remained in 13
Maskera cases and 346 LogosGuard cases, a 34.9 percentage-point difference in
full-hit rate. Precision is not reported: the corpus is intentionally complete
for its 952 expected values, but not exhaustively annotated for every
defensible name, place or organisation.

This is **directional, author-coupled evidence**, not an independent universal
ranking: Maskera's developer wrote the synthetic corpus. The LogosGuard run is
also tied to the observed product surface and settings above. Its two returned
files converted Swedish UTF-8 characters into Windows-1252 mojibake; the scorer
restored the reversible encoding damage before measuring character survival.
JSONL record metadata was excluded because LogosGuard also redacted digits
inside synthetic record IDs.

Reproduce the tracked parts with `pnpm eval:logosguard:export`, redact both
exported chunks manually in the pinned LogosGuard surface, then run
`pnpm eval:logosguard:maskera` and `pnpm eval:logosguard:score`. Privacy-clean
per-document outcomes, masked-text hashes and capture hashes are in
[`benchmark-logosguard-2.4.4.json`](benchmark-logosguard-2.4.4.json).
Product-comparison result checksum: `d84764caad7afad0a0135919d7afff2983188a6235470c5a36a7559da28fbcff`.
Product-comparison suite checksum: `c3c25753e2f13248499a7533f069ab92ace544f85e2d24a35512c147474af4be`.
Selected runtime-environment checksum:
`e4be5f95e4df40c7352a23f9b9bbedf89b81a4dfeb8e2f5a46152536b1066f51`;
corpus checksum:
`ab4aa30950bf0731a4b689ddef4f27cfb8873501d004f4347f3bf8dcc4ccf200`.

### Current v20 comparison with OpenAI Privacy Filter, Microsoft Presidio and swedish-pii

Measured 2026-11-26 on CPU (Apple Silicon) across two complementary Swedish
evaluations:

1. **External benchmark (zero training overlap for Maskera v20):** 1,000 real
   published Swedish sentences from Kungliga biblioteket's **SUC 3.0** test split
   (`KBLab/sucx3_ner`, revision `96acc4fd6dad`, `cased/test.jsonl`, deterministic
   `seed=42` stratified sample: 500 sentences containing 627 `PRS` person names
   plus 500 clean zero-entity sentences), evaluated both with original casing
   and forced all-lowercase.
2. **Complete Swedish PII suite (author-coupled, 258 texts / 952 PII):** names,
   street addresses, personnummer, samordningsnummer, phone numbers, email,
   bankgiro, plusgiro and IBAN across 19 Swedish domains (strict
   material-character scorer).

- **OpenAI Privacy Filter** (`openai/privacy-filter`, revision
  `7ffa9a043d54d1be65afb281eddf0ffbe629385b`, `onnx/model_q4.onnx` +
  `onnx/model_q4.onnx_data` + `tokenizer.json` = 945.1 MB): 1.5B MoE (50M active
  parameters, 128k context) with constrained BIOES Viterbi decoding.
- **Microsoft Presidio** (`presidio-analyzer==2.2.366` + `sv_core_news_lg==3.8.0`,
  245 MB on disk): steelmanned Swedish configuration mapping spaCy `PRS->PERSON`,
  `LOC->LOCATION`, `ORG->ORGANIZATION` and explicitly registering
  `SePersonnummerRecognizer`, `SeOrganisationsnummerRecognizer`, `Email`, `Phone`,
  `CreditCard`, `Iban`, `Ip` and `Url` for `language="sv"`. Note that
  `sv_core_news_lg` was trained on SUC 3.0, giving Presidio an in-domain
  advantage on cased SUC 3.0 prose.
- **`swedish-pii` 1.2.0** (`okasi/swedish-pii`, 5.1 MB): regex and Swedish name
  lists, zero ML model.

#### External SUC 3.0 benchmark (1,000 published Swedish sentences, 627 person names + 500 clean)

| system | size | Person F1 (cased) | masked at all (cased) | Person F1 (lowercase) | masked at all (lower) | Person FP on 500 clean |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| **Maskera v20 (q4 ONNX + rules)** | **42.7 MB** | **88.5%** (P 88.9 / R 88.0) | **93.6%** | **88.2%** (P 93.3 / R 83.7) | **90.7%** | 6.6% (33/500) |
| Microsoft Presidio (`sv_core_news_lg`, *trained on SUC 3.0*) | 245.0 MB | **96.5%** (P 97.7 / R 95.4) | 95.4% | 83.6% (P 98.9 / R 72.4) | 72.9% | 1.4% (7/500) |
| `swedish-pii` 1.2.0 | 5.1 MB | 73.6% (P 66.9 / R 81.8) | 81.8% | 0.0% (0/627) | 0.2% | 4.6% (23/500) |
| OpenAI Privacy Filter (q4 ONNX) | 945.1 MB | 51.9% (P 85.4 / R 37.3) | 38.3% | 11.3% (P 86.4 / R 6.1) | 6.2% | 3.4% (17/500) |

#### Complete Swedish PII suite (258 texts / 952 PII) & lowercase homographs

| system | size on disk | 258 texts / 952 PII (full hits) | leaks (partial + miss) | lower homograph names (180) | lower word traps FP (31) | CPU ms/text | peak RSS |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **Maskera v20 (q4 ONNX + rules)** | **42.7 MB** | **98.8% (941/952)** | **11** (5 + 6) | **88.3%** | 6.5% (2/31) | 12.7 ms | 334 MB |
| `swedish-pii` 1.2.0 | 5.1 MB | 88.3% (841/952) | 111 (13 + 98) | 0.0% | 0.0% (0/31)* | 2.8 ms | 157 MB |
| OpenAI Privacy Filter (q4 ONNX) | 945.1 MB | 72.2% (687/952) | 265 (16 + 249) | 5.0% | 6.5% (2/31) | 40.3 ms | 1,232 MB |
| Microsoft Presidio (`sv_core_news_lg`) | 245.0 MB | 69.0% (657/952) | 295 (138 + 157) | 28.3% | 3.2% (1/31) | 5.9 ms | 456 MB |
| LogosGuard 2.4.4 (Chrome Free) | n/a | 63.7% (606/952) | 346 (49 + 297) | n/a | n/a | n/a | n/a |

*\* `swedish-pii` scores 0% FP on lowercase word traps only because it matches 0% of lowercase names.*

Fair scope notes and known v20 limitations:
- **OpenAI Privacy Filter** includes a `secret` (API keys/passwords) class and
  128k context that Maskera does not target, and does not label standalone `LOC`
  or `ORG`. On external SUC 3.0 person names alone, it still misses 393/627
  cased names (51.9% F1) and 589/627 lowercase names (11.3% F1).
- **Microsoft Presidio** (`sv_core_news_lg`) leads on cased SUC 3.0 person F1
  (96.5% vs 88.5%) because spaCy trained on SUC 3.0, but drops behind Maskera on
  lowercase SUC 3.0 (83.6% vs 88.2% F1; 72.9% vs 90.7% recall) and leaks 295/952
  structured and free-text Swedish PII values on the 258-text suite.
- **Maskera v20 false positives to fix in v21:** on 500 clean zero-entity SUC
  3.0 sentences, Maskera triggers at least one redaction (mostly `ORGANISATION`
  or `PLATS`) on 20.8% of sentences (6.6% for `NAMN`), and on 30 sentence-initial
  capitalized homograph words (*"Bo kvar..."*, *"Maj var varm..."*), v20 still
  over-masks 22/30 (73.3%, vs 63.3% Presidio and 100% `swedish-pii`). Lowercase
  homographs work strongly (88.3% name recall, 6.5% word-trap FP).

Machine results:
[`benchmark-swedish-products-v20.json`](benchmark-swedish-products-v20.json);
reproduction scripts:
[`training/benchmark_suc3_external_v20.py`](../training/benchmark_suc3_external_v20.py)
and [`training/benchmark_privacy_filter_v20.py`](../training/benchmark_privacy_filter_v20.py).

Two additional aggregate gates also pass:

| gate | v28 result | release floor |
| --- | ---: | ---: |
| synthetic gold, type F1 | 98.53% | 90.0% |
| synthetic gold, type recall | 99.15% | 92.0% |
| synthetic gold, masked recall | 99.58% | 97.0% |
| decomposing rare surnames, masked recall | 99.66% (293/294; 1 leaks) | >94.9% |
| decomposing rare surnames, PER-typed recall | 98.30% | reported, not gated |

v28 combines three privacy-audited synthetic 12-layer rank-384 KB-BERT student
soups (`35% v28h`, `35% v28f`, `30% v26bc`; 18 distilled students total) via
vocab-aligned fp64 Model Soup (`soup-manifest.json`), distilled from
multi-family teachers (KB-BERT CC0, `AI-Sweden-Models/roberta-large-1160k` MIT,
`AI-Sweden-Models/ModernBERT-large` Apache-2.0, and
`jonasaise/scandmmBERT-base-scandinavian` Apache-2.0) on up to 268,100 attested
synthetic training rows and 19,020 disjoint validation rows (including 24,000
slot-free natural Swedish consensus rows across 15 genres and Swedish
precision/homograph/medical/encyclopedic contrasts).
Compared with v25, independent name coverage rises from 97.1% to 97.4%,
lowercase names rise from 93.6% to 94.9% (+1.3pp), places rise from 97.6% to
98.3%, SIC2 informal blog recall rises across PER/LOC/ORG (+4.7pp / +10.6pp /
+9.6pp) while SIC2 over-masking drops to 2.2%, rare-surname masked recall hits
99.66% (293/294, 1 leak), and KBLab lowercase coverage hits 100.0% (211/211).
A separate one-shot virgin blind holdout built from 23,500 unique previously
unused Swedish texts (33,500 evaluations including lowercased SUC 3.0, 0.00%
overlap with all training and prior holdouts) confirmed the improvements
generalize across entity classes (`PER`, `LOC`, `ORG`, `ADR`, `ZIPCODE`), with
slightly higher over-masking than v25 on SUC 3.0 and medical text. Treat the
release-gate figures above as synthetic or author-coupled checks, not as an
independent universal quality claim.

## Structured-detector regression corpus (core rules + v28 hybrid)

- **Measured:** 2026-12-09 on the published `maskera-sv-ner-v28` q4 artifact.
- **Corpus:** 258 synthetic Swedish texts across 19 categories, with 952
  annotated PII strings. The privacy-safe corpus and its runner are tracked in
  [`packages/ner/eval/domain-regression/`](../packages/ner/eval/domain-regression/);
  structured values use the authority-published fixtures documented in
  [`docs/TEST_DATA.md`](TEST_DATA.md), and the prose was never sourced from
  customer, patient or case records.
- **Pipeline:** `maskera-sv-ner-v28` q4 on CPU through `redactWithNer`, with the
  deterministic core rules and NER layer enabled.
- **Scope:** author-coupled regression coverage, not an independent benchmark
  or a universal quality claim. The 98.0% full-hit floor is a repository
  regression gate for this corpus only.

| run | full hits | partial leaks | clear-text misses | hit rate | classified junk redactions |
| --- | ---: | ---: | ---: | ---: | ---: |
| tracked privacy-safe baseline, general default | **943** | **3** | **6** | **99.1%** | 59 / 1,263 (4.7%) |

Compared with v25 (943/3/6, 99.1%, 60 classified junk candidates), v28 holds
943/952 (99.1%) full hits while trimming unannotated candidate junk redactions
to 59 (4.7%). Clinical precision is measured separately because the
`profile: "clinical"` policy is opt-in rather than part of this
default-pipeline run.

Reproduce locally with the bundled demo model (the commands build the packages
first):

```bash
pnpm eval:domain
pnpm eval:domain:clinical
```

Set `MASKERA_REPORT=tmp/pii-domain.md` to write an ignored detailed report.
`MASKERA_MODEL_PATH`, `MASKERA_MODEL`, `MASKERA_DTYPE` and
`MASKERA_HIT_FLOOR` override the documented defaults.

The official v28 NER release eval was rerun against the bundled q4 artifact on
the same date: curated span F1 **99.8%** (0/205 leaks), matching the published
snapshot.

### Clinical profile comparison

The same run was repeated with `profile: "clinical"` and compared on the three
care categories (`sjukhus`, `vard-psyk`, `vard-remiss`): 165 annotated PII
strings in total. v28 holds 9 classified junk redactions in both profiles while
maintaining 165/165 masking recall.

| profile | full hits | partial leaks | clear-text misses | classified junk redactions |
| --- | ---: | ---: | ---: | ---: |
| general default | **165** | **0** | **0** | 9 |
| `clinical` | **165** | **0** | **0** | **9** |

This is a synthetic, author-coupled regression comparison, not a clinical
safety claim. “Classified junk” is the report's coarse heuristic for
unannotated redactions; the result shows a useful direction but does not replace
a domain-authored gold set.

## Curated corpus (upper bound, regression tracker)

> **Historical v18 snapshot: not a v28 result.** This and the following
> dated comparison sections are retained for transparency. The live Hub
> default now serves v28, whose current release battery is reported above.

149 hand-authored Swedish sentences, 205 free-text entities
(PERSON / LOCATION / ORGANIZATION), including hard negatives and
all-lowercase / ALL CAPS / genitive hard cases (the 2026-07-04 additions come
from an npm-user-input stress test; the org.nr gate sentence was added with
the v16 round). It shares an author with the training-data generator,
so read it as an **upper bound and regression tracker**, not a universal score.

| metric     | score | meaning                                        |
| ---------- | ----- | ---------------------------------------------- |
| precision  | 99.5% | of predictions, how many were correct          |
| recall     | 100.0% | of real entities, how many were found         |
| span F1    | 99.8% | harmonic mean, label-agnostic                  |
| labeled F1 | 99.8% | same, but the label must also be right         |
| leaks      | 0.0%  | entities missed entirely, 0 of 205 (the safety number) |

Second consecutive zero-leak release on this corpus (v15 fixed the
sentence-initial "Fiktivbolaget" classic; v18 keeps the sweep on the extended
149-sentence set including the org.nr gate).

This historical aggregate does not reproduce from the Hub's moving `main`
revision, which now serves v20. Exact reproduction requires the archived v18
artifact and the historical `maskera@0.6.4` pipeline; do not use the default
remote command and relabel its v20 output as this row.

## Independent gold set (honest floor)

> **Historical v18 snapshot: not a v20 result.** The raw corpus was removed
> before the privacy-clean v19/v20 line, so this row has not been re-measured or
> claimed as independent evidence for v20.

22 verbatim sentences of real Swedish Wikipedia prose, 58 entities, written by
others and excluded from Maskera's task training and vocabulary selection.
Small, and encyclopedic rather than the support/healthcare/legal text maskera
targets, so read it as a **directional independent floor**. As with any
pretrained base model, this does not prove that related text was absent from
KB-BERT's earlier third-party pretraining corpus.

| metric     | score | meaning                                        |
| ---------- | ----- | ---------------------------------------------- |
| precision  | 96.4% | of predictions, how many were correct          |
| recall     | 93.1% | of real entities, how many were found          |
| span F1    | 94.7% | harmonic mean, label-agnostic                  |
| labeled F1 | 94.7% | same, but the label must also be right         |
| leaks      | 3.4%  | entities missed entirely, 2 of 58              |

Up 0.8 exact-span F1 from the previous artifact (93.9) with precision up
1.7pp at the same recall, and forced-lowercase coverage is UP again
(51/58 -> **53/58**, the best measured). The honest cost, weighed
explicitly in the publish decision: leaks went 1 -> 2 of 58. The standing
metonymic-location miss is joined by a sentence-initial bare surname in one
declarative-prose sentence (the adjacent full-name form is caught): the
documented bare-surname declarative residue, now surfacing
once in cased form. The designed 294-sentence rare-surname gate built to
measure exactly this class reads its best value ever (99.3% masked, 2
leaks); see [Known misses](#known-misses-aggregate-categories).

The raw 22-sentence copy was intentionally removed from this checkout on
2026-08-06. These v18 aggregates remain for historical transparency; they are
not a dependency of the privacy-clean build or release runner.

## Address (ADR) eval (the one class the other sets miss)

> **Historical v18 snapshot: not the revised v20 ADR result.** The current
> synthetic v20 ADR row is reported in the release table above.

- **Measured:** 2026-07-19, same q4 artifact as everywhere else.

The shipped model has four classes (PER / LOC / ORG / **ADR**), but every set
above covers only the first three: the Swedish NER Corpus has no address class,
and the curated / stage-2 sets leave structured-looking data to the rule layer.
So `ADR` was the one shipped class with no independent number. This set closes
that gap. 41 sentences, 35 street-address spans, authored for this eval and
held out of training (the original 21-address set plus the v16 round's 14
harder categories: saint/S:t prefixes, free-word endings, farm/rural shapes,
abbreviations, -kajen). These are the historical v18 results. On 2026-08-06
the corpus's ordinary street/number surfaces were replaced by explicit
synthetic markers so no example can accidentally resolve to a real property.
That revision is not directly comparable and the table below must not be
relabelled as a result on the replacement corpus.

| metric | score | meaning |
| ------ | ----- | ------- |
| redaction recall (any label) | **100%** (35/35) | address masked under some label |
| labeled ADDRESS recall | **100%** (35/35) | masked *and* correctly typed ADDRESS |
| leaks | **0%** (0/35) | addresses missed entirely (the safety number) |
| ADDRESS precision | **100%** (35/35) | no false ADDRESS flags on the distractor set |
| exact-span recall | **100%** (35/35) | street *and* house number both inside the span |

A clean sweep on every address metric, now on the extended 35-address set:
every address detected, correctly typed, with the full span including the
house number, and no false ADDRESS flags. v18 also cleaned the
whole distractor harness: the v15 "Festen" over-redaction (an ordinary
word tagged PERSON in one distractor sentence, that release's documented
exception) is gone, so the aggregate `run-eval.mjs` span-F1 on this mixed
corpus reads 100.0.

The historical corpus surfaces were replaced on 2026-08-06, and the Hub's
moving `main` revision now serves v19. The current command therefore measures
the revised v19 ADR set; it must not be presented as an exact reproduction of
this archived v18 row.

## Public-term retention (over-redaction on PII-free text)

- **Measured:** 2026-07-19, same q4 artifact, `packages/ner/eval/benchmark-retention.mjs`.

Recall numbers need a paired utility number: a filter that masks everything
has perfect recall. This benchmark runs the model over the 1,524 sentences of
the Swedish NER Corpus test split whose gold tags are all `O` (real news
prose with no entities) and counts everything it flags as an over-redaction.
Rampart publishes the equivalent metric at 91.69% (term retention); maskera
measures:

| mode | token retention | clean sentences | false-flag spans |
| ---- | --------------- | --------------- | ---------------- |
| cased | **99.90%** | 98.7% | 21 |
| forced lowercase | **99.86%** | 98.1% | 31 |

(The previous artifact measured 99.91% / 99.86% with 20 / 33 flags, and the
releases before that 99.93% / 99.90% with 16 / 23 and 99.95% / 99.93% with
11 / 17. The v18 release held the line: cased +1 flag, lowercase −2, ending
the three-release slide. The absolute cost remains about one flagged token
per 1,000.) Both
numbers are lower bounds: several of the "false flags" are gold annotation
gaps rather than model errors (the cased list includes *Fjällräddningen*,
*polisen* and the surname *Hirvonen*, all unannotated in the corpus).
Method caveat: only the NER model is graded, not the rules layer, because the
corpus does not annotate structured PII, so a rules hit on e.g. a phone-like
number could be a genuine detection.

Reproduce (the model downloads from the Hub):

```bash
curl -fsSL https://raw.githubusercontent.com/klintan/swedish-ner-corpus/master/test_corpus.txt \
  --create-dirs -o training/.benchmark/test_corpus.txt
MASKERA_REMOTE=1 node packages/ner/eval/benchmark-retention.mjs
```

## Swedish NER Corpus test split (large held-out, in-distribution)

- **Measured:** 2026-07-19, same q4 artifact as above.

2453 sentences, 1280 PER/LOC/ORG entities, from the public Swedish NER Corpus
(klintan / Webbnyheter 2012) **test** split. Authored and labeled by others, so
it is not anchored to our own annotation style, and the sentences are held out
(disjoint from training). The published v18 model did train on this corpus's
train split, so test and train share source, domain, register and annotation
guidelines. Read this as a large in-distribution held-out number, not a clean
independent or out-of-domain measure.

| metric     | score | meaning                                        |
| ---------- | ----- | ---------------------------------------------- |
| precision  | 94.0% | of predictions, how many were correct          |
| recall     | 89.8% | of real entities, how many were found          |
| span F1    | 91.9% | harmonic mean, label-agnostic                  |
| labeled F1 | 89.7% | same, but the label must also be right         |
| leaks      | 7.0%  | 90 of 1280 missed entirely (third release under the 8% CI ceiling on this, the harder set, and the equal-best rate) |

Recall by type (exact span): **PERSON 96.1%** (588/612), **LOCATION 92.1%**
(327/355), **ORGANIZATION 75.1%** (235/313). ORG is the weakest type here, as it
is across every round of the [training journal](../training/README.md); the
address (ADR) class has no counterpart in this corpus and is scored separately
in [Address (ADR) eval](#address-adr-eval-the-one-class-the-other-sets-miss).
Versus the previous artifact: leaks 7.2% -> 7.0% (back to the equal-best
rate) with PERSON and LOCATION exact-span recall both up, span F1 −0.2 /
labeled F1 +0.1 (flat), ORG recall 77.0% -> 75.1% (a real 1.9pp dip; short
brand names remain the gap and the boundary churn is documented in the
training journal's v18 leak diff).

Reproduce (downloads the test split, gitignored, and the model from the Hub):

```bash
pnpm install && pnpm build
curl -fsSL https://raw.githubusercontent.com/klintan/swedish-ner-corpus/master/test_corpus.txt \
  --create-dirs -o training/.benchmark/test_corpus.txt
MASKERA_REMOTE=1 node packages/ner/eval/benchmark-swedish-ner.mjs
```

## Error analysis (where the model actually fails)

The 2026-07-05 error analysis of the previous artifact identified two
weaknesses on this test split: ORG recall (misses were real company names and
multiword institutions, not just acronyms) and, above all, **lowercase text**
(leak rate tripled to 24.8% without casing cues). The v11 training round
(real target-register data: SUCX 3.0, MASSIVE sv-SE, SIC2; see
[training/README.md](../training/README.md)) was aimed at the lowercase gap.

### Lowercase after the v18 round (measured 2026-07-19)

Same corpus, forced lowercase (a proxy for the chat/support register maskera
targets), cased vs lowercased:

| metric | cased | lowercased | delta | prev. artifact lowercased |
| ------ | ----- | ---------- | ----- | ------------------------- |
| span precision | 94.0% | 91.7% | −2.3pp | 91.7% |
| span recall | 89.8% | 82.5% | −7.3pp | 82.6% |
| span F1 | 91.9% | 86.9% | −5.0pp | 86.9% |
| labeled F1 | 89.7% | 83.3% | −6.4pp | 83.4% |
| **leak rate** | 7.0% | **14.2%** | +7.2pp | **13.8%** |
| PERSON recall | 96.1% | 91.2% | −4.9pp | 91.0% |
| LOCATION recall | 92.1% | 87.3% | −4.8pp | 86.2% |
| ORGANIZATION recall | 75.1% | 60.1% | −15.0pp | 62.0% |

The four-release streak of lowercase leak-rate improvements pauses:
**13.8% -> 14.2%** (+0.4pp, still the second-best measured and well under
the 15.5% publish ceiling). The leak diff against the previous artifact is
30 new / 25 fixed, balanced across PER/LOC/ORG in both directions:
ordinary boundary churn, not the systematic famous-entity dilution that
held the v17 candidate at 16.5% (54 new / 20 fixed; the v18 round exists
to fix exactly that, full diff in the training journal). Lowercase PERSON
and LOCATION recall are both up; lowercase ORG carries the churn.

**The encyclopedic-lowercase counter-signal keeps improving:** on the
22-sentence independent gold set forced lowercase (encyclopedic prose, 58
entities), the shipped artifact now covers **53 of 58** (redaction recall
0.91), the best measured: 48 (v13) -> 50 (v14) -> 51 (v15) -> 53. The
remaining five misses are three bare lowercase "provnamn" declaratives plus
the standing "provhuset" / "usa" metonym sentence.

### Homograph first names (the sharpest lowercase hole, measured 2026-07-21)

A user report ("lowercase `göran` right after `iphone.` is not masked")
turned into a contrast measurement, and the reported cause was not the real
one. On 252 generated lowercase chat sentences, each with one bare given
name ([`training/eval/homograph-names.txt`](../training/eval/homograph-names.txt),
graded by
[`benchmark-homograph-names.mjs`](../packages/ner/eval/benchmark-homograph-names.mjs)):

| cell | n | leaks | leak rate |
| ---- | - | ----- | --------- |
| name is also an ordinary Swedish word | 180 | 46 | **25.6%** |
| name with no word sense (control) | 72 | 1 | **1.4%** |
| homograph, brand word right before | 90 | 27 | 30.0% |
| homograph, ordinary noun right before | 90 | 19 | 21.1% |
| control, brand word right before | 36 | 1 | 2.8% |
| control, ordinary noun right before | 36 | 0 | 0.0% |

**The collision is the failure, not the context.** A name that is also a word
(`dag`, `bror`, `lova`, `juni`, `liv`, `bo` leak 5-6 of 6 frames each) leaks
~18x more than a control name in the identical sentence. The brand word that
prompted the report is real but worth ~9pp on homographs and ~3pp on ordinary
names: tail noise on top of the actual hole. The tail-length dimension did not
replicate between two runs of the experiment and should be treated as frame
noise, not signal.

**Precision on those same words is currently perfect: 0 of 31** ordinary uses
(`jag ska bo kvar i lägenheten`, `det ligger en sten i vägen`) is flagged.
That is the number that rules out the obvious fix: a lowercase first-name
gazetteer would buy recall here by spending exactly this, in exactly the
register where those words are common. The fix belongs in training data that
carries both roles of each word, and is on the roadmap for the next round.

The set is a **diagnostic, never a publish gate** (six generated frames;
gating would train the next round against the frame, the failure the v14
rare-surname frame rotation had to undo). The name list it draws from is
derived mechanically, not hand-picked, by crossing SCB given names against
SALDO word classes: `training/gen_homograph_names.mjs`.

Reproduce:

```bash
pnpm -C packages/ner build
node training/gen_homograph_names.mjs        # downloads SCB + SALDO, ~75 MB
node training/gen_homograph_name_eval.mjs
MASKERA_REMOTE=1 node packages/ner/eval/benchmark-homograph-names.mjs
```

### ORG is still the weakest type (both registers)

ORG recall is 75.1% cased / 60.1% lowercased, the weakest type in both and
down ~2pp from the v15 release bests (77.0% / 62.0%): v18's
boundary churn lands on ORG. The v12-v14 category-level gazetteer work
fixed the multiword-institution class at the weight level, and the
municipal suffix families generalise. What remains is **short
startup/brand names** (Voi, Northmill, Knowit): a length problem more
gazetteer entries do not fix; still on the roadmap.

Reproduce: the analysis script is not committed; regenerate both tables by
running the model over the test split cased and `text.toLowerCase()`, scoring
each with [`score.mjs`](../packages/ner/eval/score.mjs).

## Rare-surname chat register (the standing publish gate)

- **Measured:** 2026-07-19, q4 artifact via the shipped pipeline.

Born from the v12 publish hold ("hej jag heter tjulander ..." went unmasked).
294 generated chat/support sentences, 98 rare Swedish surnames verified to
DECOMPOSE under the trimmed inference vocabulary and verified absent from
every training source (`training/gen_rare_surname_eval.mjs`); a release must
BEAT the previous artifact here, not tie it. **Masked-at-all** (was the name
covered by any label) is the safety metric.

**Frame rotation (2026-07-14, the v14 ruler fix):** v13 take 4 trained on
frames near the original eval's templates, partially burning them as a gate.
The 18 fresh frames from the v13 round's off-frame check (never trained on)
are now the PRIMARY gate file (`eval/rare-surnames.txt`, same 98 surnames),
and the original v13 frames are kept as a secondary set
(`eval/rare-surnames-legacy.txt`). The v13 row below is its re-baseline on
the rotated ruler.

| artifact (rotated primary) | masked at all | masked as PER | leaks |
| -------------------------- | ------------- | ------------- | ----- |
| **this release (v18)** | **99.3%** | **78.2%** | **2/294** |
| previous (v15) | 99.3% | 71.4% | 2/294 |
| v13 (re-baseline) | 94.9% | 68.7% | 15/294 |

Ties the previous release's best-ever masked recall (99.3%, the same 2
leaks) while PER-typing takes its biggest single step, 71.4% -> **78.2%**:
rare names are not just covered but correctly labeled PERSON more often,
with no masked-recall trade (the v14 journal had measured that trade-off
and declined it). On the legacy (secondary) set this release masks 98.6%
(4 leaks) with PER-typing 94.2% (previous: 99.0% / 3 / 92.5%): one
sentence weaker on masking there, typing up 1.7pp.

Reproduce:

```bash
pnpm install && pnpm build
MASKERA_REMOTE=1 node packages/ner/eval/benchmark-rare-surnames.mjs
BENCHMARK_FILE=training/eval/rare-surnames-legacy.txt \
  MASKERA_REMOTE=1 node packages/ner/eval/benchmark-rare-surnames.mjs
```

## How maskera compares to other Swedish NER models

Competitor rows measured 2026-07-04 (Rampart 2026-07-14; swedish-pii and
Desert Ant redact 2026-07-16; KBLab neriob 2026-07-19), the maskera row re-measured 2026-07-19 (v18
student; competitor weights are unchanged) with
[`training/benchmark_competitors.py`](../training/benchmark_competitors.py):
every model on the same gold sets, overlap matching, labels mapped to
PER / LOC / ORG (the cross-model comparable types; ADR is excluded here because
no other model has an address class, it is scored on its own in
[Address (ADR) eval](#address-adr-eval-the-one-class-the-other-sets-miss)).
**Redaction recall** is the safety number:
was the entity flagged at all, under any label. Cross-model *precision* is
indicative rather than definitive, since label schemes differ. Method fix
from the v18 measurement: the maskera row is the **vocabulary-trimmed** fp32
student (what actually ships, pre-quantization); earlier releases graded the
untrimmed student here, which flattered the row. Reproducibility note: the
competitor rows all download from the Hub automatically, but the maskera row
grades the local training checkpoint `training/student-v18-trimmed`, which is
not committed. The same weights are published: `onnx/model.onnx` in the
[Hub repo](https://huggingface.co/joelhagvall/maskera-sv-ner) is the fp32 ONNX
export of exactly that checkpoint, so the row can be verified externally
against the published fp32 ONNX (or, closer to production, compare the shipped
q4 numbers from the sections above).

**gold-real (22 independent Wikipedia sentences, 58 entities):**

| Model | Size | Redaction recall | Typed P | Typed R | Typed F1 |
| ----- | ---- | ---------------- | ------- | ------- | -------- |
| **maskera student** | **43 MB (q4, in-browser)** | 0.97 | **0.96** | 0.95 | **0.96** |
| KBLab lowermix reallysimple-ner | ~475 MB | 1.00 | 0.92 | 0.97 | 0.94 |
| nbailab scandi-ner | ~500 MB | 1.00 | 0.95 | 0.93 | 0.94 |
| KBLab neriob (IOB head) | ~475 MB | 1.00 | 0.90 | 0.98 | 0.94 |
| KB-NER (the SUC classic) | ~475 MB | 1.00 | 0.87 | 0.97 | 0.92 |
| KBLab reallysimple-ner | ~475 MB | 0.98 | 0.89 | 0.93 | 0.91 |
| RecordedFuture Swedish-NER | ~500 MB | 1.00 | 0.79 | 0.98 | 0.88 |
| sbx PII general / detailed | ~475 MB | 0.05 / 0.10 | 1.00 | 0.05 / 0.10 | 0.10 / 0.19 |
| Rampart (nationaldesignstudio) | 14.7 MB (q4, in-browser) | 0.34 | 0.88 | 0.28 | 0.42 |
| Desert Ant redact (multilingual) | 13 MB model (on-device) | 0.36 | 1.00 | 0.36 | 0.53 |
| swedish-pii (regex + name lists) | 2.5 MB JS bundle | 0.50 | 0.77 | 0.40 | 0.52 |

**gold-real LOWERCASED (encyclopedic prose forced lowercase, no casing cues):**

| Model | Redaction recall | Typed F1 |
| ----- | ---------------- | -------- |
| KBLab lowermix reallysimple-ner | **0.97** | 0.90 |
| **maskera student** | 0.95 | **0.91** |
| RecordedFuture Swedish-NER | 0.83 | 0.82 |
| nbailab scandi-ner | 0.69 | 0.77 |
| KB-NER | 0.28 | 0.35 |
| KBLab reallysimple-ner | 0.29 | 0.39 |
| KBLab neriob | 0.24 | 0.33 |
| Desert Ant redact (multilingual) | 0.24 | 0.39 |
| sbx PII general / detailed | 0.09 | 0.16 |
| swedish-pii (regex + name lists) | 0.00 | 0.00 |

On the curated set all general NER models land within noise of each other
(typed F1 0.82 to 0.90, maskera redaction recall 1.00).

Takeaways:

- On independent cased Swedish text, the 43 MB maskera student leads all
  full-size models outright on typed F1 (0.96 vs 0.94) at under a tenth of
  their size. The alternatives run locally too, but at ~500 MB none of them
  can ship inside a web app; maskera is small enough to run where the text
  already is, including in a browser tab.
- On lowercase text the honest picture is register-dependent. In the
  chat/support register maskera targets, v18 ties the strongest
  measured masking (rare-surname eval 99.3% on the rotated frames, 2
  leaks) with its best rare-name typing (78.2%); klintan-lowercase leaks
  read 14.2% (second-best measured, the churn documented above). On
  lowercased *encyclopedic prose* (the small table above) the gap to
  KBLab's lowermix has nearly closed: raw-student redaction recall 0.95
  vs 0.97, and maskera now edges typed F1 (0.91 vs 0.90); the shipped q4
  pipeline covers 53 of 58 on that set, the best measured (v13 shipped
  48; v15 51).
- **KBLab neriob** (measured 2026-07-19, `KBLab/bert-base-swedish-cased-neriob`,
  the IOB-head sibling of the classic KB-NER with its own weights): same
  profile as KB-NER, strong cased (1.00 redaction recall, 0.94 typed F1),
  collapses on lowercase (0.24 / 0.33). Added while confirming no newer
  KB/KBLab NER model exists: `KBLab/bert-base-swedish-cased-ner` is
  byte-identical to `KB/bert-base-swedish-cased-ner` (same blob hashes), and
  the KB repo's 2026-01-08 commit is a safetensors conversion of the
  unchanged 2022 weights. The newest KBLab NER model remains lowermix
  (April 2023), already graded above.
- The sbx models are branded for PI detection but target a different label
  scheme (they barely flag plain names / places / orgs), so their low numbers
  here reflect scheme mismatch, not general quality. They are not a drop-in
  alternative for this task.
- **Rampart** (measured 2026-07-14, q4 via Transformers.js, the published
  quantization) is the only size-class-comparable competitor: a 14.7 MB
  MiniLM PII model for the browser. On Swedish it is not competitive: 0.34
  redaction recall on gold-real and 45.2% masked on the rare-surname chat
  eval (maskera: 99.3%). Two structural reasons, not tuning: it has **no
  organization label at all** (27 of gold-real's 58 entities are ORG, per-type
  ORG recall 0%), and it is uncased with NFKD accent stripping, so å/ä/ö
  collapse (every å/ä/ö-bearing surname tested leaked). Its card lists
  en/es/fr/de/it/pt/nl; Swedish is not a supported language. This is the
  strongest measured argument for a Swedish-specific model in this size
  class.
- **Desert Ant redact** (measured 2026-07-16, `@desert-ant-labs/redact`
  0.3.0 from npm, on-device ONNX, model auto-downloaded to the managed
  cache, ~13 MB): the same multilingual-on-device category as Rampart and
  the same Swedish outcome: 0.36 redaction recall cased, 0.24 lowercased.
  Its typed precision is perfect (1.00) because it predicts very little;
  what it flags is right, but 6 of 10 real Swedish entities pass through
  unmasked. Label mapping was generous (NAME->PER, CITY/STATE/STREET->LOC).
- **swedish-pii** (measured 2026-07-16, built from source at commit
  `239951f` because the npm package its README documents is not published;
  `detectPII()` defaults, generous label mapping PER_FIRST/PER_LAST->PER,
  SE_CITY/MUNICIPALITY/COUNTY/STREET_ADDRESS->LOC, work/education
  org->ORG): regex + SCB name-list lookup, no model. On cased independent
  text it misses half of all entities (0.50 redaction recall); on
  lowercase text it detects **nothing at all** (0.00: the gazetteer and
  patterns require capitalisation, so chat-register Swedish passes through
  untouched). List lookup also mislabels: "London" is tagged as a Swedish
  first name. Structured identifiers with checksums are not graded here;
  the gap measured is exactly the free-text NER layer the library does not
  have.
- None of the alternatives detects street addresses (ADR), handles the
  four-type scheme maskera's placeholder layer expects, or fits a browser
  bundle, so each would still need maskera's distillation pipeline to be
  usable here. Measured against that pipeline's own teacher-and-distill
  output, they do not motivate a backbone switch (see the base-model check in
  [training/README.md](../training/README.md)).

## Latency

Measured 2026-07-13 on an Apple M4 Pro (24 GB), Node v25.8.2, Google Chrome
148, against the curated corpus (148 sentences, average 46 chars), after the
Transformers.js 4.2 / onnxruntime-web 1.26 upgrade. (Measured on the v13
artifact; v14, v15 and v18 have the identical size, architecture and
quantization, so the rows carry over. Re-measure on the next runtime change.) That runtime costs ~20%
on the single-threaded browser WASM path versus Transformers.js 3.8 (warm
median 50 -> 60 ms; same model artifact, and the WebGPU, Node and rules rows
are unchanged or slightly faster). Warm
figures are per sentence. Browser rows run the production demo bundle with
the self-hosted model, i.e. exactly what maskera.dev ships; "first visit"
cold start was measured against localhost, so a real first visit adds the
network transfer of the ~43 MB model on top (returning visitors read it from
Cache Storage).

| Environment | Cold start | Warm inference (median / p95) | Notes |
| ----------- | ---------- | ----------------------------- | ----- |
| Browser, WASM (demo default) | 0.30 s returning / 1.9 s first visit + download | 60 ms / 66 ms | single-threaded, no GPU needed |
| Browser, WebGPU | 0.34 s returning; first inference adds ~45 ms shader compile | 4.0 ms / 4.8 ms | opt-in via `device: "webgpu"` |
| Node (onnxruntime native, cpu) | 0.20 s | 3.4 ms / 5.3 ms | server-side |
| Rules only (`@maskera/core`) | none | ~0.002 ms | no model, no network capability |

### Longer inputs

The per-sentence figures above cover the chat-message case (average 46
chars). Longer inputs (support tickets, transcripts) are split into
overlapping chunks past BERT's 512-token window (`runChunk` in
`packages/ner/src/index.ts`), so latency grows roughly linearly with
length. Measured 2026-07-13, same machine, Node (onnxruntime native, cpu),
warm, on texts built by concatenating curated-corpus sentences (n=20 per
length):

| Input length | Warm (median / p95) |
| ------------ | ------------------- |
| ~500 chars | 17 ms / 22 ms |
| ~2,000 chars | 66 ms / 69 ms |
| ~10,000 chars | 394 ms / 426 ms |

The same benchmark script prints these rows (`=== longer inputs ===`). The
other environments have not been measured at these lengths; since chunking
just multiplies the number of model passes, expect them to scale roughly
proportionally to their per-sentence figures (browser WASM at ~14x the
native CPU time, WebGPU at parity).

Reproduce:

```bash
# Node + rules
pnpm build
MASKERA_REMOTE=1 node packages/ner/eval/bench-latency.mjs

# Browser (needs Chrome; puppeteer-core is deliberately not a repo dep).
# The demo's model dir is gitignored; fetch the published model into it first:
hf download joelhagvall/maskera-sv-ner config.json tokenizer.json tokenizer_config.json \
  special_tokens_map.json vocab.txt onnx/model_q4.onnx \
  --local-dir apps/demo/public/models/maskera-sv-ner-v20
BENCH=1 pnpm --filter demo build
npm --prefix /tmp/bench install puppeteer-core
cd apps/demo && NODE_PATH=/tmp/bench/node_modules node scripts/bench-browser.mjs
DEVICE=webgpu NODE_PATH=/tmp/bench/node_modules node scripts/bench-browser.mjs
```

## Known misses (aggregate categories)

The raw external sentences and entity values were removed from this checkout
on 2026-08-06. The dated v18 aggregate retains two genuine miss categories:

| Category | Type | Status |
| -------- | ---- | ------ |
| metonymic building used as an institution name | LOCATION | one complete miss |
| sentence-initial bare surname in declarative prose | PERSON | one complete miss; adjacent full-name form covered |

The first category regressed in v13 and remained in v18. The second was new in
v18 and was weighed against the 294-sentence rare-surname aggregate, which
measured 99.3% masked. The earlier ordinary-word ADR-corpus over-redaction was
fixed in v18. Historical raw spot-probe strings are intentionally not repeated
here; the training journal retains category-level lessons and aggregate scores.

## Metric definitions

- **precision / recall / F1** use exact span matching (start and end must both
  match). `span F1` ignores the label (was the PII covered at all?);
  `labeled F1` also requires the right label.
- **leaks** counts gold entities with **zero overlapping prediction**. This is
  the privacy-critical number: a partial overlap still masks part of the value,
  a leak masks nothing. Redaction recall = 1 - leak rate.

## Method notes

Two things make numbers in older documents read higher than this file:

1. **Overlap vs exact matching.** The training-side Python harness
   (`training/evaluate.py`) scores overlap-based "type-aware F1", which is more
   forgiving than exact spans. The same model on the same independent set reads
   ~0.94 overlap but 0.906 exact. This file uses the stricter measure.
2. **The precision guard.** Teacher-vs-student tables in
   [`training/README.md`](../training/README.md) compare the shipped pipeline
   (with `reconstruct()`, which drops mid-word fragments and bare digits)
   against raw teacher output. That guard is why the 43 MB student can read
   higher than the 440 MB teacher in those tables.

## Published task-data history

- Synthetic template-generated Swedish plus six openly licensed public source
  families: Swedish NER Corpus, SUCX 3.0 NER, MASSIVE sv-SE, SIC2,
  MultiCoNER v2 sv, and pseudo-labelled Flashback/Familjeliv forum samples.
  The exact historical recipe is preserved in `training/README.md` and the v18
  model card. No customer data was used.

Published privacy-clean v19 instead uses 64,000 generated rows
and 4,760 disjoint validation rows, including 2,800/560 all-`O` hard-negative
rows. It rejects structured identifiers and ordinary street/number pairs and
carries exact data/code hashes in `privacy-attestation.json`. The train SHA-256
is `5c6ad83e7b4e3b200d18dca49cd6603482c1d53e330de28ac095ef4e043786e3`,
the validation SHA-256 is
`b7b4a3886ab31218ed368ba8e20fbe2446cffe100b54c0115ef2286ee50faf1a`,
and the generator SHA-256 is
`6b800e1748245a4296626d582585f9814c7a6bd383f87b3e3f290f231585eff5`.
It is the artifact measured in the v19 release section above; the dated public
comparison tables remain historical v18 evidence. See
[`TRAINING_DATA_PROTECTION.md`](TRAINING_DATA_PROTECTION.md).

## Continuous gates

- **Every push:** CI fetches the checksum-pinned published artifact, reruns the
  complete current release suite with `pnpm eval:release`, and requires every
  recomputed aggregate to match `benchmark-release.json` exactly. The
  individual runners retain their span-F1, leak and full-hit floors as a
  second line of defense; the machine-readable result files are retained as a
  90-day workflow artifact (`.github/workflows/ci.yml`).
- **Weekly canary:** re-grades the live Hub artifact and opens an issue if
  anything drifts (`.github/workflows/model-canary.yml`).

## Known gaps

- The 2453-sentence Swedish NER Corpus test split is the largest held-out v18
  measure, but it is in-distribution because v18 trained on that corpus's train
  split.
- The 22-sentence Wikipedia set adds a different distribution and was held out
  of v18 task training, but it is enough for a direction, not a grade. It also
  cannot prove example-level independence from KB-BERT pretraining. Its local
  raw copy has been removed.
- No eval set fully covers the actual target domain (support / healthcare /
  legal text); the true target-domain number remains uncertain until the
  independently authored fictional stage-2 set is larger and partner-side
  aggregate validation exists. No real or donated message enters the corpus.
- **ORG recall is the biggest quality gap** (75.1% cased / 60.1% lowercased on
  the 2453-sentence set, down ~2pp from the v15 release bests). Multiword
  authorities and the municipal suffix families are fixed at the weight level
  by the v12-v14 gazetteer work; what leaks now is short brand names (Voi,
  Northmill, Knowit), a length problem that needs its own idea (see
  [ROADMAP.md](ROADMAP.md)).
- **Lowercase still trails cased text** (leak rate 14.2% vs 7.0%; the
  four-release improvement streak paused, the churn is documented above).
  The privacy-clean levers are broader generated register coverage and
  independently authored fictional evaluation, not retained customer text.
- **Lowercase given names that are also ordinary words leak 25.6%** vs 1.4%
  for names with no word sense (`dag`, `bror`, `bo`, `liv`, `juni`, `lova`;
  measured 2026-07-21, table above). Precision on the word sense is perfect
  today (0/31), so the fix is training data carrying both roles of each word,
  not a gazetteer. Nothing ships against this yet.
- **v18's accepted cost was a second gold-real leak**:
  sentence-initial bare "Provnamn" in one declarative-prose sentence (2 of
  58 leak there, see [Known misses](#known-misses-aggregate-categories)).
  It is the documented bare-surname declarative residue in cased form, on
  the eval axis the 294-sentence rare-surname gate was built to measure at
  scale, and that gate reads its best value ever. In exchange the release
  carries no gate exception at all: the v15 "Festen" over-redaction is
  fixed and no gate passed below its bar.

## Updating this file

Re-run the commands above against the new artifact, update the tables, the
date and the artifact hash, in one commit with the model change. The
whitepaper ([`whitepaper/whitepaper.tex`](whitepaper/whitepaper.tex))
carries a dated snapshot of these numbers; update its section 5 and rebuild
the PDF (`node scripts/build-whitepaper.mjs`) in the same commit. The
round-by-round training history stays in [`training/README.md`](../training/README.md).
This file contains the current v19 release snapshot plus explicitly labeled
historical v18 evidence; never blur that boundary when updating either part.
