# Transparency & privacy

## How your text is processed

- **Local execution:** redaction runs in the browser (WASM/WebGPU), the browser extension, or your Node.js process. Your text and restore map never leave your device for redaction.
- **No telemetry in the packages.** The demo loads no browser analytics or tracking scripts; Cloudflare delivers the site and may process technical request data (such as IP address) to serve and protect it. Neither receives your text or restore map.
- **Static model and runtime fetches:** the NER model weights (from Hugging Face Hub or your host) and Transformers.js WASM runtime are fetched once and cached. Both can be self-hosted for zero third-party requests.
- **Rules-only mode (`@maskera/core`):** zero dependencies and zero network calls.

## How the model was trained

- **Synthetic task data (v28):** task-specific training uses up to 268,100 generated rows and 19,020 disjoint validation rows (vocab-aligned cross-recipe Model Soup across 18 distilled 12-layer rank-384 KB-BERT students with a 32k WordPiece vocabulary, distilled from KB-BERT CC0, `AI-Sweden-Models/roberta-large-1160k` MIT, `AI-Sweden-Models/ModernBERT-large` Apache-2.0, and `jonasaise/scandmmBERT-base-scandinavian` Apache-2.0 teachers).
- **Fail-closed identifier filter:** every generated row is rejected if it contains an IBAN/account-shaped value, personal or organisation number, phone, email, URL, public IP, payment identifier, long card/account-like number, or postal code (including officially reserved test numbers). The scanner reports categories, not matched values.
- **Bound provenance:** row counts and SHA-256 hashes are bound to the generator's code hash in `privacy-attestation.json` (and component provenance in `soup-manifest.json`), required for training, distillation, ONNX export, and publication. See [TRAINING_DATA_PROTECTION.md](TRAINING_DATA_PROTECTION.md).
- **Base model boundary:** `KBLab/bert-base-swedish-cased` (National Library of Sweden, CC0) and distillation teachers `AI-Sweden-Models/roberta-large-1160k` (AI Sweden / RISE, MIT), `AI-Sweden-Models/ModernBERT-large` (Apache-2.0), and `jonasaise/scandmmBERT-base-scandinavian` (Apache-2.0). The privacy attestation covers Maskera's task-specific training data, not the base models' original pretraining corpora. Open licences grant copyright permissions, not a GDPR determination.
- **Reproducible pipeline:** data generation, training, distillation, ONNX export, and evaluation scripts live in [`training/`](../training).

## Measured accuracy & limits

- **Independent Swedish text (measured 2026-12-09, 11,057 leak-free texts across SIC2 Swedish blogs, MultiCoNER v2 Swedish persons, and ai4privacy openpii Swedish rows; 0 rows in v28 training; SUC 3.0 reported separately due to Presidio training overlap):** Maskera v28 q4 hid 98.2% of names (10,077/10,263), 97.9% of lowercase names, 99.4% of places, and 95.2% of street addresses and postcodes, with a hit in 2.2% of entity-free SIC2 sentences. Maskera was measured again on 2026-12-23 with the current packages. Comparable numbers: Presidio C (`KB/bert-base-swedish-cased-ner`, Helsingborg config) 76.3% / 29.7% / 99.3% / 94.9% (2.5% entity-free); Presidio D (combined) 89.6% / 74.1% / 99.6% / 95.1% (4.9%); Presidio A/B (`sv_core_news_lg`) 67.1% / 68.8% / 97.6% / 47.0% (3.1%); `swedish-pii` 1.2.0 49.4% / 0.4% / 98.5% / 77.3%; OpenAI Privacy Filter q4 ONNX 55.1% / 13.2% / 40.6% / 63.3%. Raw results: [`docs/benchmark-independent-v28.json`](benchmark-independent-v28.json) and [`docs/benchmark-presidio-v28.json`](benchmark-presidio-v28.json). Full report and internal release gates: [`docs/BENCHMARKS.md`](BENCHMARKS.md).
- **Known weak spots:** table-like dumps (such as surname-first columns) can leak names, and numbers spelled out in words ("noll sju noll …") are not caught by digit-based rules. Non-Swedish PII and entity types outside `PER`/`LOC`/`ORG`/`ADR` + built-in rules are out of scope.
- **Defense in depth, not a compliance guarantee:** structured identifiers use deterministic rules (with typo-tolerant Luhn on personnummer when date shape is valid), while free-text NER can miss edge cases. Maskera is a data-minimisation layer; you remain the data controller and should keep server-side controls where errors carry high impact.
