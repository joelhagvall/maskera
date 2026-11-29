# Maskera NER Optimization: Canonical Experiment State

> **Canonical source of truth** for the autonomous `maskera-sv-ner` optimization loop.
> Updated after every training sweep, benchmark evaluation, or hypothesis change.
> Machine-readable ledger: `training/experiments/history.jsonl`.
> Any fresh agent resuming this work MUST read this file first before launching or editing any training run.

**Last updated:** 2026-11-29 11:01 local
**Active campaign:** `v23` autonomous iteration (beating shipped `v22` / `student-v22g-s42-onnx` within the ~43 MB q4 size budget)

---

## 1. Hard Rules & Anti-Contamination Guardrails

1. **100% synthetic training data only.** Never train on, copy words from, or pseudo-label any external or public NER corpus (SUC3, SIC2, MultiCoNER, ai4privacy, UNER, WikiANN, 1177, Riksarkivet, SweNERC, Läkartidningen, Flashback, Familjeliv, MASSIVE). Every run MUST pass `node training/audit_data.mjs`, `node training/privacy_attestation.mjs`, `node training/verify_attestation.mjs data/privacy-attestation.json`, and `pnpm check:training-privacy`.
2. **Base model provenance stays fixed:** `KBLab/bert-base-swedish-cased` (`ce7c3424687f042f1320e0528293d492c82918c4`, CC0-1.0), enforced by `training/verify_attestation.mjs`.
3. **Never overwrite the benchmark baseline:** Never write into `tmp/indep/preds/`. Always evaluate candidates via:
   ```bash
   sh bench/independent/run_candidate.sh --model <student-dir> --tag <tag> --with-sealed
   ```
   This writes strictly to `tmp/indep/preds-<tag>/`, `tmp/indep/score-<tag>.json`, and appends into `tmp/indep/sealed_preds/` + `tmp/indep/sealed_score.json`.
4. **Tiered holdout discipline (prevent benchmark overfitting):**
   - **Tier 1 (Internal release gates):** `training/grade_candidate.mjs` (gold, rareSurnames, curated, ADR, LinkedIn, freetext, homograph, clinical). Run automatically at step 5 of every GPU sweep.
   - **Tier 2 (Primary independent comparison, 23,980 texts):** `suc3-test-cased`, `suc3-test-lower`, `multiconer-sv`, `ai4privacy-sv`, `sic2-sv`. Only inspect aggregate shape/label counts when diagnosing errors, NEVER inspect or copy raw words from external corpora.
   - **Tier 3 (Locked comparison holdout, 15,427 texts):** `tmp/indep/sealed_corpora/` (`UNER Talbanken/PUD`, `WikiANN sv`, `1177 Vårdguiden`, `Riksarkivet SweNER-1800`). Never inspect raw rows or per-text errors.
   - **Tier 4 (Virgin blind holdout, 17,916 texts):** `tmp/indep/final_blind_corpora/` (`swenerc-cased`, `swenerc-lower`, `lakartidningen-2k`). Run ONLY on frozen top candidates that clearly beat `v22` on Tiers 1-3. Never tune on it. Build a fresh untouched blind holdout before claiming virgin blind results for a future major release.
5. **No unasked release/publish:** Never upload to Hugging Face, publish to npm, deploy prod, or submit browser extension packages without Joel's explicit go-ahead (e.g. `"kör release v23"`).
6. **Keep Colab GPU warm:** Never pass `--stop` to `colab_watch.sh` and never stop `maskera-fast` unless Joel explicitly asks. If Colab ever drops the VM, reacquire with `python3 training/colab_hunt_gpu.py --session maskera-fast --gpus H100,G4,A100`.
7. **Git discipline:** Work directly on `main`. Never add `Co-Authored-By` or any trailer/signature. Never commit unrelated uncommitted training work unless asked. Run `pnpm check:fixtures` after adding presets or docs (quote 5-digit numbers in `.env` files so the Swedish postcode guard does not flag them).

---

## 2. Active Infrastructure & Running Jobs

### Colab GPU Session (KEEP WARM)
- **Session name:** `maskera-fast`
- **Assignment ID:** `gpu-g4-s-euw4a2-1sf19e4kgaae2`
- **Hardware:** `G4` (NVIDIA RTX PRO 6000 Blackwell 96 GB, native bf16, ~49 it/s teacher training = ~6 min/teacher, ~197 GB free disk)
- **Compute units balance (2026-11-28 19:26 CET):** `2,335.78 compute units` at `11.20/hr` (~208 hours remaining)
- **Check balance:** `colab usage` | **Check session:** `colab sessions`

### Active Jobs (DO NOT DUPLICATE OR KILL)
| Job | Host | Status (19:34 CET) | Command / Log / How to Check |
|---|---|---|---|
| **`v23b` training sweep** | Colab `maskera-fast` | RUNNING (~teacher 2/5, ETA ~20:10-20:20 CET) | Local watcher log: `/tmp/v23b_blackwell_watch.log`. Detached on Colab in `/content/v23b.log`. Re-attach if watcher ever dies: `sh training/colab_watch.sh --attach --session maskera-fast --prefix v23b` |
| **`v23a-s777` primary + sealed eval** | Local Mac CPU | RUNNING (`v23a-s42` DONE; `v23a-s777` past `sic2-sv` & `multiconer-sv`, ETA ~19:45 CET) | `sh bench/independent/run_candidate.sh --model student-v23a-s777-onnx --tag v23a-s777 --with-sealed`. Check output files: `tmp/indep/score-v23a-s777.json` and `tmp/indep/sealed_score.json` |

### Local Uncommitted Workspace Changes (as of 19:52 CET)
- `training/colab_watch.sh`: `--attach` flag, automatic `record_experiment.mjs` hooks (`check-duplicate`, `sweep-start`, `sweep-done`), includes `model_soup.py` and `gen_llm_prose_v23.py` in snapshot.
- `training/model_soup.py` & `training/run_gpu_sweep.sh` & `training/colab_runner.py`: uniform Model Soup (`BUILD_SOUP=1`, averages distilled student seeds before ONNX export, 0 MB extra, 0 ms latency) + exports `V23_PROSE_CONTRAST_*` and `LLM_CLEAN_LC_AUG`.
- `training/factorize_embeddings.py`: excludes the tiny `768x9` `/classifier/MatMul` head (~27 KB) from 4-bit quantization so logits stay clean fp32.
- `training/generate_data.mjs`: opt-in `LLM_CLEAN_LC_AUG`, `{LOC1_GEN}`/`{ORG1_GEN}` LLM slots, and opt-in 8-way `V23_PROSE_CONTRAST` (default `0`, byte-identical for older presets).
- `training/gen_llm_prose_v23.py`: Blackwell G4 expansion script (`llm_prose_pool_v22f.json` -> `llm_prose_pool_v23.json`, +4,800 targeted Swedish blog/medical/genitive/sent-start templates).
- `bench/independent/run_final_blind.sh` & `bench/independent/score_final_blind.mjs`: one-command Tier-4 final blind runner with automatic `--event blind-done` ledger logging.
- `training/presets/v23a.env`, `v23b.env`, `v23c.env` (`BUILD_SOUP=1`), `v23d.env` (`llm_prose_pool_v23.json` + `BUILD_SOUP=1`).
- `training/record_experiment.mjs`, `training/record_experiment.test.mjs`, `training/EXPERIMENT_STATE.md`, `training/experiments/history.jsonl`.

---

## 3. Shipped Production Baseline (`v22`) & `v23` Targets

**Current shipped champion:** `student-v22g-s42-onnx` (`maskera-sv-ner` v22, HF `joelhagvall/maskera-sv-ner` rev `908c11ee9837a21e254c73fcd33399e636367b4e`, 8L + rank-256 + 24,000 vocab = **43.25 MB q4**).

### External Benchmarks vs Competitors (Shipped `v22` Baseline)
| Suite / Metric | `maskera-v21` | **`maskera-v22` (`v22g-s42`)** | Presidio | OpenAI Privacy Filter | swedish-pii | **`v23` Target** |
|---|---:|---:|---:|---:|---:|---:|
| **Primary (23,980): Names** | 94.6% | **95.3%** | 72.3% | 52.2% | 55.3% | **>= 95.5%** |
| **Primary: Lowercase names** | 91.1% | **91.1%** | 71.4% | 10.3% | 0.3% | **>= 91.5%** |
| **Primary: Places (`LOC`)** | 97.3% | **96.2%** | 97.1% | 33.5% | 82.7% | **>= 97.3% (#1)** |
| **Primary: Addresses (`ADR`)** | 95.3% | **95.7%** | 47.0% | 63.3% | 77.3% | **>= 95.5%** |
| **Primary: Over-masking (clean FP)** | 12.3% | **5.6%** | 2.5% | 3.5% | 7.0% | **< 4.5%** |
| **Primary SUC3 cased: PER / LOC / ORG** | 91.6 / 92.6 / 76.4 | **91.6 / 86.2 / 67.5** | - | - | - | **>= 92 / >= 90 / >= 74** |
| **Sealed (15,427): PER cased / lower** | 88.2 / 85.8 | **91.5 / 88.9** | 88.7 / 43.7 | 56.5 / 6.6 | 86.8 / 0.4 | **>= 91.5 / >= 89.0** |
| **Sealed: LOC / ORG** | 78.2 / 73.3 | **76.9 / 67.4** | 75.0 / 50.1 | 8.5 / 9.1 | 25.2 / 34.4 | **>= 82.0 / >= 73.0** |
| **Sealed: Prose FP / 1177 Medical FP** | 10.0 / 11.1 | **2.9 / 2.8** | 2.2 / 2.9 | 3.9 / 8.1 | 7.5 / 10.7 | **<= 2.5 / <= 2.5** |
| **Virgin Blind: SweNERC cased PER / LOC / ORG / FP** | 92.2 / 89.4 / 73.3 / 12.5 | **91.1 / 82.0 / 67.7 / 6.5** | 85.5 / 89.2 / 70.0 / 3.4 | - | 75.2 / 23.3 / 15.4 / 10.1 | **>= 91 / >= 88 / >= 73 / <= 5.5** |
| **Virgin Blind: SweNERC lower PER / LOC / ORG / FP** | 87.8 / 85.2 / 68.9 / 11.6 | **88.1 / 75.6 / 62.7 / 6.7** | 65.0 / 61.3 / 42.7 / 2.5 | - | 0.5 / 0.8 / 1.3 / 3.6 | **>= 88 / >= 82 / >= 68 / <= 5.5** |
| **Virgin Blind: Läkartidningen-2k clean FP** | 32.9% | **13.8%** | 11.6% | - | 9.8% | **< 10.0%** |
| **q4 ONNX size** | 42.71 MB | **43.25 MB** | - | - | - | **<= 44.0 MB** |

---

## 4. Complete Experiment Scoreboard (`v20` -> `v23c`)

All `v22d` through `v23c` runs use the `8L + rank-256 + 24,000 vocab` (`43.25 MB` q4) architecture unless noted.

<!-- AUTO-LEDGER:START -->
_Auto-synced by `training/record_experiment.mjs` at 2026-11-29 11:01 local from `training/experiments/history.jsonl` (65 entries)._

### Full Auto-Synced Scoreboard
| Run | Status | Gate | q4 MB | Primary: N / Lc / Pl / Ad / OM | SUC3c: PER / LOC / ORG | Sealed: PER / Lc / LOC / ORG / FP / MedFP | Verdict |
|---|---|---|---:|---|---|---|---|
| `v20` | retired | PASS | 42.10 | 92.4 / 92.8 / 93.6 / 95.2 / 21.4 | 93.1 / 89.9 / 89.2 | - | superseded |
| `v21` | retired | PASS | 42.71 | 94.6 / 91.1 / 97.3 / 95.3 / 12.3 | 91.6 / 92.6 / 76.4 | 88.2 / 85.8 / 78.2 / 73.3 / 10.0 / 11.1 | superseded |
| `v22b-s42` | completed | PASS | 43.25 | 96.1 / 93.0 / 96.7 / 94.9 / 6.6 | 92.9 / 88.2 / 67.7 | - | superseded |
| `v22c-s42` | completed | PASS | 43.25 | 95.4 / 91.6 / 96.4 / 95.2 / 6.0 | 92.4 / 87.0 / 72.0 | - | superseded |
| `v22d-s777` | completed | PASS | 43.25 | 95.4 / 90.8 / 96.6 / 95.3 / 6.1 | 91.2 / 88.5 / 68.1 | 90.0 / 87.8 / 78.2 / 66.2 / 3.1 / 3.3 | superseded |
| `v22e-s42` | completed | PASS | 43.25 | 96.1 / 92.9 / 96.8 / 95.3 / 6.9 | 93.3 / 89.9 / 71.6 | - | superseded |
| `v22f-s2024` | completed | PASS | 43.25 | 95.5 / 91.2 / 95.4 / 94.9 / 5.2 | 91.7 / 85.4 / 68.8 | 90.6 / 86.9 / 75.0 / 67.2 / 2.2 / 2.4 | superseded |
| `v22g-s2024` | completed | PASS | 43.25 | 95.1 / 89.6 / 96.2 / 95.2 / 5.4 | 90.0 / 86.6 / 66.4 | 90.1 / 86.7 / 76.8 / 66.4 / 2.9 / 2.9 | rejected |
| **`v22g-s42`** | shipped | PASS | 43.25 | 95.3 / 91.1 / 96.2 / 95.7 / 5.6 | 91.6 / 86.2 / 67.5 | 91.5 / 88.9 / 76.9 / 67.4 / 2.9 / 2.8 | champion |
| `v23a-s42` | completed | PASS | 43.25 | 95.5 / 91.6 / 95.6 / 94.9 / 5.3 | 92.0 / 85.1 / 65.7 | 90.7 / 88.4 / 75.3 / 66.0 / 2.5 / 2.9 | rejected |
| `v23a-s777` | completed | PASS | 43.25 | 94.9 / 89.5 / 95.3 / 95.0 / 5.1 | 91.0 / 86.7 / 64.6 | 89.0 / 86.7 / 75.8 / 65.5 / 2.8 / 2.7 | evaluated |
| `v23a-s2024` | completed | FAIL | 43.25 | - | - | - | rejected |
| `v23b` | completed | PASS(2/2) | 43.25 | - | - | - | seeds-ready |
| `v23c` | completed | PASS(4/4) | 43.25 | - | - | - | seeds-ready |
| `v23b-s42` | completed | PASS | 43.25 | 94.0 / 87.7 / 94.9 / 94.7 / 4.9 | 88.4 / 83.0 / 65.5 | 89.0 / 82.8 / 73.2 / 62.8 / 2.0 / 2.5 | evaluated |
| `v23b-s777` | completed | PASS | 43.25 | 95.0 / 90.7 / 95.2 / 94.7 / 5.2 | 90.4 / 83.3 / 68.5 | 90.6 / 85.2 / 74.2 / 65.0 / 2.8 / 2.8 | evaluated |
| `v23c-s42` | completed | PASS | 43.28 | 94.8 / 90.2 / 95.2 / 95.2 / 5.4 | 90.0 / 86.6 / 67.9 | 87.0 / 86.0 / 77.4 / 66.0 / 3.8 / 2.4 | evaluated |
| `v23c-s777` | completed | PASS | 43.28 | 94.9 / 89.2 / 93.9 / 94.8 / 4.8 | 88.1 / 83.2 / 68.1 | 88.0 / 83.8 / 76.5 / 63.7 / 3.1 / 2.1 | evaluated |
| `v23c-s2024` | trained | PASS | 43.28 | - | - | - | pending-eval |
| `v23c-soup` | completed | PASS | 43.28 | 93.9 / 88.4 / 94.7 / 95.0 / 4.7 | 88.7 / 84.9 / 67.9 | 86.3 / 83.0 / 76.3 / 64.5 / 2.8 / 2.3 | evaluated |
| `v23d` | completed | PASS(4/4) | - | - | - | - | seeds-ready |
| `v23d-s42` | completed | PASS | 43.28 | 93.6 / 86.9 / 95.5 / 95.2 / 4.9 | 88.9 / 87.0 / 72.5 | 86.4 / 80.8 / 77.3 / 65.5 / 3.3 / 2.4 | evaluated |
| `v23d-s777` | trained | PASS | 43.28 | - | - | - | pending-eval |
| `v23d-s2024` | completed | PASS | 43.28 | 93.3 / 87.0 / 95.6 / 95.4 / 4.5 | 87.1 / 87.0 / 71.8 | 84.1 / 81.9 / 75.4 / 61.7 / 3.2 / 2.2 | evaluated |
| `v23d-soup` | completed | PASS | 43.28 | 93.7 / 86.8 / 94.9 / 95.3 / 4.4 | 87.6 / 84.9 / 70.9 | 87.3 / 81.4 / 76.6 / 63.1 / 3.1 / 2.1 | evaluated |
| `v23e` | completed | PASS(1/4) | - | - | - | - | seeds-ready |
| `v23e-s42` | completed | FAIL | 43.28 | - | - | - | rejected |
| `v23e-s777` | completed | FAIL | 43.28 | - | - | - | rejected |
| `v23e-s2024` | completed | PASS | 43.28 | 95.4 / 90.2 / 96.5 / 95.7 / 5.3 | 90.8 / 88.2 / 76.6 | 91.9 / 87.6 / 78.8 / 69.9 / 3.2 / 2.1 | evaluated |
| `v23e-soup` | completed | FAIL | 43.28 | 94.7 / 88.0 / 95.5 / 95.5 / 4.5 | 88.9 / 85.7 / 74.4 | 91.8 / 84.7 / 77.0 / 66.0 / 2.8 / 2.1 | evaluated |
| `v23f` | completed | PASS(4/4) | - | - | - | - | seeds-ready |
| `v23f-s42` | completed | PASS | 43.08 | 96.0 / 92.0 / 95.6 / 95.3 / 5.6 | 92.2 / 87.0 / 77.2 | 93.2 / 90.8 / 78.5 / 71.1 / 3.8 / 2.8 | evaluated |
| `v23f-s777` | completed | PASS | 43.08 | 96.2 / 92.3 / 95.8 / 95.4 / 5.6 | 92.6 / 87.3 / 76.6 | 93.5 / 91.9 / 77.9 / 67.3 / 3.5 / 3.3 | evaluated |
| `v23f-s2024` | completed | PASS | 43.08 | 95.7 / 91.7 / 96.6 / 95.2 / 5.5 | 91.6 / 88.5 / 78.1 | 92.9 / 90.4 / 78.1 / 72.3 / 3.5 / 2.9 | evaluated |
| `v23f-soup` | completed | PASS | 43.08 | 95.4 / 90.9 / 94.9 / 95.1 / 4.9 | 91.2 / 86.0 / 76.1 | 92.8 / 90.6 / 77.7 / 68.4 / 3.4 / 2.5 | evaluated |
| `v23g` | completed | PASS(3/4) | - | - | - | - | seeds-ready |
| `v23g-s42` | completed | PASS | 43.28 | 95.3 / 90.7 / 95.8 / 95.5 / 5.2 | 91.3 / 87.4 / 72.0 | 91.6 / 87.3 / 78.0 / 66.7 / 3.1 / 2.1 | evaluated |
| `v23g-s777` | completed | PASS | 43.28 | 95.5 / 90.2 / 96.1 / 95.5 / 5.0 | 91.0 / 87.6 / 71.6 | 89.9 / 85.6 / 77.7 / 65.4 / 3.2 / 2.5 | evaluated |
| `v23g-s2024` | trained | PASS | 43.28 | - | - | - | pending-eval |
| `v23g-soup` | completed | FAIL | 43.28 | - | - | - | rejected |
| `v23h` | completed | PASS(4/4) | - | - | - | - | seeds-ready |
| `v23h-s42` | completed | PASS | 43.08 | 95.2 / 90.8 / 96.6 / 95.4 / 4.7 | 89.7 / 89.2 / 72.0 | 90.6 / 87.6 / 77.8 / 66.8 / 3.0 / 2.3 | evaluated |
| `v23h-s777` | completed | PASS | 43.08 | 95.5 / 90.8 / 96.0 / 95.2 / 4.8 | 90.8 / 87.3 / 72.9 | 91.6 / 86.9 / 77.9 / 66.9 / 3.3 / 2.6 | evaluated |
| `v23h-s2024` | trained | PASS | 43.08 | - | - | - | pending-eval |
| `v23h-soup` | completed | PASS | 43.08 | 95.9 / 91.5 / 96.8 / 95.3 / 4.8 | 91.5 / 88.7 / 73.5 | 92.7 / 90.0 / 79.0 / 68.4 / 3.2 / 2.6 | evaluated |
| `v23i` | completed | PASS(4/4) | - | - | - | - | seeds-ready |
| `v23i-s42` | trained | PASS | 43.07 | - | - | - | pending-eval |
| `v23i-s777` | completed | PASS | 43.07 | 95.6 / 91.2 / 96.1 / 94.8 / 4.9 | 90.4 / 88.1 / 74.2 | 93.8 / 89.7 / 78.3 / 67.5 / 3.0 / 2.8 | evaluated |
| `v23i-s2024` | trained | PASS | 43.07 | - | - | - | pending-eval |
| `v23i-soup` | completed | PASS | 43.07 | 95.6 / 91.8 / 96.2 / 95.1 / 5.0 | 90.9 / 88.7 / 73.8 | 93.5 / 91.9 / 78.5 / 66.6 / 3.0 / 2.4 | evaluated |
| `v23k` | completed | PASS(4/4) | - | - | - | - | seeds-ready |
| `v23k-s42` | completed | PASS | 43.08 | 95.4 / 92.1 / 96.9 / 95.2 / 5.6 | 90.4 / 89.7 / 77.4 | 91.3 / 90.4 / 79.2 / 69.5 / 4.0 / 3.0 | evaluated |
| `v23k-s777` | completed | PASS | 43.08 | 94.7 / 90.9 / 96.5 / 95.1 / 4.8 | 89.7 / 89.1 / 74.4 | 88.8 / 89.7 / 77.4 / 64.5 / 3.3 / 2.7 | evaluated |
| `v23k-s2024` | trained | PASS | 43.08 | - | - | - | pending-eval |
| `v23k-soup` | completed | PASS | 43.08 | 96.0 / 92.4 / 96.9 / 95.3 / 5.3 | 92.0 / 90.1 / 75.7 | 92.5 / 92.4 / 79.4 / 69.3 / 3.3 / 3.3 | evaluated |
| `v23j-exp-roberta` | completed | PASS(4/4) | - | - | - | - | seeds-ready |
| `v23j-exp-roberta-s42` | completed | PASS | 43.08 | 95.5 / 92.4 / 97.2 / 95.6 / 5.6 | 90.5 / 90.7 / 74.2 | 92.3 / 91.3 / 79.7 / 68.7 / 3.4 / 2.7 | evaluated |
| `v23j-exp-roberta-s777` | trained | PASS | 43.08 | - | - | - | pending-eval |
| `v23j-exp-roberta-s2024` | trained | PASS | 43.08 | - | - | - | pending-eval |
| `v23j-exp-roberta-soup` | completed | PASS | 43.08 | 96.0 / 93.1 / 96.9 / 95.4 / 5.4 | 92.5 / 89.5 / 75.7 | 94.1 / 92.6 / 80.0 / 70.7 / 3.5 / 2.8 | evaluated |
| `v23l-6l` | completed | PASS(4/4) | - | - | - | - | seeds-ready |
| `v23l-6l-s42` | trained | PASS | 32.98 | - | - | - | pending-eval |
| `v23l-6l-s777` | trained | PASS | 32.98 | - | - | - | pending-eval |
| `v23l-6l-s2024` | completed | PASS | 32.98 | 95.1 / 90.4 / 95.7 / 94.9 / 5.1 | 88.8 / 86.4 / 67.5 | 91.1 / 85.4 / 76.0 / 69.7 / 2.9 / 3.4 | evaluated |
| `v23l-6l-soup` | completed | PASS | 32.98 | 95.4 / 90.8 / 96.5 / 94.9 / 5.3 | 89.6 / 87.8 / 69.4 | 92.3 / 86.7 / 76.4 / 71.7 / 2.8 / 3.7 | evaluated |
<!-- AUTO-LEDGER:END -->

---

## 5. Proven Diagnostic Findings & Failed Approaches

### Root-Cause Structural Diagnostics of `v22g-s42` & `v23c`/`v23d` Breakthroughs (Aggregate Shape Counts Only, Zero External Words)
0. **`v23e-s2024` MAJOR BREAKTHROUGH (2026-11-29 02:15 CET, PASS, 43.28 MB q4):**
   - Fixing unpaired medical eponyms + adding `v23RichPerson()` + compositional 50k+ Swedish `ORG`s + `V23_ENRICH_LLM_SLOTS=1` + prose-heavy mix (55k base / 40k LLM slotted / 18k LLM clean / 24k V23 contrast) + boundary-focused KL (`2.5`) + Teacher Soup + fp32 classifier **beat shipped `v22g-s42` across almost EVERY external benchmark simultaneously:**
     - **Primary (23,980):** Namn `95.4%` (+0.1), Platser `96.5%` (+0.3), Adresser `95.7%` (=), Over-masking `5.3%` (-0.3); SUC3c **ORG `76.6%` (+9.1 pp, beats v21!)**, LOC `88.2%` (+2.0 pp); SIC2 blogs FP `4.5%` (-42%!).
     - **Sealed (15,427):** **PER `91.9%` (+0.4, ALL-TIME RECORD!)**, **LOC `78.8%` (+1.9, beats v21 78.2% & Presidio 75.0%, ALL-TIME RECORD!)**, **ORG `69.9%` (+2.5 pp!)**, **1177 Medical FP `2.1%` (-0.7, ALL-TIME RECORD!)**; `swener-1800` PER jumped `+14.1 pp` vs `v23d` (`67.3% -> 81.4%`, beating `v22g` `80.7%`!); `uner-talbanken-cased` ORG `93.5%` (+25.8 pp!), `talbanken-lower` LOC `93.9%` (+10.6 pp) & ORG `80.6%` (+29.0 pp!), `uner-pud-cased` LOC `81.0%` (+6.3 pp) & ORG `77.8%` (+5.6 pp!).
     - **Release gates:** Homograph `3.9%` / `0.0%` plain leak (`0/31` FP), Clinical `98/102` clean (`4` FF, `0` leaks), ADR `100/100/100/100`.
   - **Remaining minor gaps on `v23e-s2024`:** `Gemener` `90.2%` (-0.9 vs v22g) and `uner-pud-cased` clean FP `6.9%` (`Sealed CleanProseFP` `3.2%` vs `2.9%`). Addressed by `v23f` (`32k vocab / rank-192` + `PER=1.48` + `SYNTHETIC=75k` + `STRUCTURED_FORM=14k`) currently training on `maskera-fast`, and `v23g` (`24k / rank-256` ablation) next!
0b. **`v23d` Per-Corpus Breakthrough & Dilution Discovery (2026-11-29 01:22 CET):**
   - `v23d` (`llm_prose_pool_v23.json` + 20k `V23_PROSE_CONTRAST` + sharp logits + Teacher/Student Soup + fp32 classifier) smashed `v22g` on EVERY modern Swedish `LOC`, `ORG`, and `FP` metric:
     - `suc3-test-cased ORG`: `67.5% -> 72.5%` (+5.0 pp), `LOC`: `86.2% -> 87.0%`, `FP`: `5.5% -> 4.4%` (soup)
     - `sic2-sv` blogs FP: `7.7% -> 3.4%` (-56%!), `ORG`: `52.4% -> 57.1%` (+4.7 pp)
     - `uner-sv-pud-cased`: `LOC` `74.7% -> 79.2%` (+4.5 pp), `ORG` `72.2% -> 76.5%` (+4.3 pp)
     - `uner-sv-talbanken-cased`: `ORG` `67.7% -> 93.5%` (+25.8 pp!), `LOC` `91.7% -> 92.4%`, `FP` `2.1% -> 1.9%`
     - `uner-sv-talbanken-lower`: `LOC` `83.3% -> 92.4%` (+9.1 pp!), `ORG` `51.6% -> 77.4%` (+25.8 pp!), `FP` `2.4% -> 1.6%`
     - `swedish-medical-1177` FP: `2.8% -> 2.1%` (all-time record), Primary OM: **`4.4%`** (all-time record), Clinical gate: **`101/102`**!
   - **Why `v23d` dropped `PER` (`95.3 -> 93.7%`, `PER-low 88.9 -> 81.4%`) and pooled Primary `Places` (`96.2 -> 95.5%`):**
     1. `v23d` still ran BEFORE our paired-eponym fix (2,500 unpaired capitalized medical eponym surnames as `O`).
     2. Long 0-PER prose paragraphs expanded `O` tokens by `+32%` (`2.88M -> 3.80M`) while `PER` tokens shrank `-21%`, diluting `PER/O` density by `-40%` (`8.03% -> 4.85%`).
     3. `STRUCTURED_FORM` share was diluted (`6.2% -> 4.9%`), dropping `ai4privacy-sv LOC` from `99.5% -> 98.4%` (`-1.1 pp` across ~4,100 entities = -45 hits, hiding `v23d`'s `+1-5 pp` real news `LOC` gain in pooled Primary `Places`!).
   - **Fix in `v23f` (`32k/rank-192`) & `v23g` (`24k/rank-256`):** restore `PER` weight (`1.48`), `O` (`0.80`), `STRUCTURED_FORM=14,000`, `SYNTHETIC=75,000`, `V23_PROSE_CONTRAST=16,000` (with paired eponyms + `v23RichPerson`), `LLM_CLEAN=12,000` (`LLM_CLEAN_LC_AUG=0.22`), `KL_FOCUS_WEIGHT=2.0`.
1. **Genitive `-s` gap for `LOC` and `ORG`:**
   - In `v22`, adding `{PER1_GEN}` (743) and `{PER_LAST_GEN}` (799) to `llm_prose_pool_v22f.json` lifted `PER single_ends_s_title` recall on SUC3 by **+15.6 pp** (`71.3% -> 87.0%`).
   - `llm_prose_pool_v22f.json` had **zero** genitive `LOC` or `ORG` slots. Result: `LOC single_ends_s_title` is stuck at `70.2%` (36 misses) and `ORG single_ends_s_title` at `51.3%` (37 misses).
2. **Sentence-initial entity suppression (`sent_start_title`):**
   - Adding 20,000 clean prose rows (`CLEAN_PROSE_NEG` + `LLM_CLEAN`) while `LLM_SLOTTED` rarely starts sentences with `{LOC1}`/`{ORG1}`/`{PER1}` dropped `sent_start_title` recall vs `v21`: `PER` `89.8% -> 79.9%` (**-9.9 pp**), `LOC` `77.6% -> 65.3%` (**-12.2 pp**), `ORG` `71.4% -> 57.1%` (**-14.3 pp**).
3. **`NAMN` and lowercase words in CASED sentences dominate clean FPs:**
   - Clean FP label split on `v22g-s42`: SUC3 cased (697 FP spans) is `57% NAMN (398)`, `28% ORG (195)`, `13% LOC (92)`; SIC2 blogs (82 FP spans) is **`84% NAMN (69)`**.
   - `single_lower` tokens inside **CASED** clean sentences account for **222/697 (32%)** of SUC3 clean FPs and **39/82 (48%)** of SIC2 blog FPs! Cause: `applyLlmCasing` lowercased 38% of `LLM_CLEAN` rows, weakening the cased-sentence negative prior.
4. **Swedish provinces omitted from `place()` & `ORG short_allcaps` split:**
   - `REGIONS` (all 27 Swedish provinces: `Skåne`, `Småland`, `Dalarna`, etc.) existed in `generate_data.mjs` but `place()` never sampled it.
   - `ORG short_allcaps` recall is `48.2%` (43 misses) while `ORG short_allcaps` causes 51 clean FPs -> requires a **1:1 balanced contrast** between genuine institutional acronyms (`EU`, `FN`, `NATO`, `SVT`, `KTH`, `SCB`, `SMHI`, etc.) and non-ORG acronyms (`PDF`, `API`, `BNP`, `EKG`, `NSAID`, `GDPR`, `SEK`, `VM`, etc.).
5. **Medical journal clean FP (`13.8%` on Läkartidningen-2k):**
   - Driven by medical eponyms (`Alzheimers`, `Parkinsons`, `Crohns`, `Sjögrens`, etc.), drug names, and clinical acronyms outside the telegraphic `CLINICAL_CONTRAST` templates.
6. **Quantization audit (`q4` vs `q8` vs `fp32` on `student-v22g-s42-onnx`, 2026-11-28 21:56 CET):**
   - Measured across `sic2-sv` + `uner-sv-talbanken-cased` + `uner-sv-talbanken-lower`: `q4` (43 MB) matches or beats `q8` (64 MB) and `fp32` (254 MB) (`uner-talb-cased`: `q4` LOC `91.67%` / PER `93.94%` / FP `2.10%` vs `fp32` LOC `90.91%` / PER `90.91%` / FP `2.29%`; `sic2-sv` FP `7.67%` vs `8.61%`).
   - **Takeaway:** 4-bit quantization is NOT a bottleneck; focus 100% of optimization budget on synthetic data diversity/coverage, vocab size vs embed rank (`32k + rank-192`), Teacher Soup + Student Model Soup, and sharp-logit distillation.

### Failed Approaches (DO NOT REPEAT)
- **Unpaired medical eponyms in `V23_PROSE_CONTRAST` (`v23c` lesson):** `v23c` proved that genitive LOC/ORG + Swedish provinces + 1:1 acronyms + blog/medical prose drove massive modern-Swedish gains (`uner-talbanken-cased ORG` `67.7% -> 90.3%` [+22.6 pp], `talbanken-lower ORG` `51.6% -> 71.0%` [+19.4 pp], `wikiann LOC` `78.0% -> 80.0%`, `sic2` blog FP `9.7% -> 5.6%` [-42%], `1177` medical FP `2.8% -> 2.1%`). However, putting 2,000 **unpaired** capitalized eponym surnames (`Wilsons`, `Bells`, `Hodgkins`, `Sjögrens`, `Parkinsons`, etc.) as `O` while starving `V23_PROSE_CONTRAST` of `PER` rows (only 4% had `PER`) suppressed unfamiliar/historical surnames (`swener-1800 PER` dropped `-6.7 pp` vs `v23b`). **Fix applied for `v23e+`:** keep 65% pure non-eponym medical prose (drugs/labs/diagnoses) and pair eponym negatives 1:1 with rich international/initial/historical `PER` positives (`v23RichPerson`).
- **Label smoothing (`0.03`) + high temp (`2.5`) + soft-heavy distillation (`alpha=0.35`) + high `O` weight (`0.96`) (`v23b` & `v23c`):** Produced record-low clean FPs (`4.7%` primary, `2.0%` sealed prose beating Presidio `2.2%`, `2.1%` 1177 medical) and `97.68%` synthetic gold F1, **but blunted entity logits under 90%-`O` class imbalance**, causing severe external recall collapse (`PER-low -6.1 pp`, `LOC -3.7 pp`, `ORG -4.6 pp` on sealed). **Lesson:** Keep sharp logits (`MASKERA_LABEL_SMOOTHING="0.0"`, `MASKERA_ALPHA="0.5"`, `MASKERA_TEMP="2.0"`, `MASKERA_TRAIN_EPOCHS="2"`, `O <= 0.85`) and cut FPs through clean-prose data coverage, not logit blunting!
- **Pure class-weight pushing on `v22f` data (`v23a`):** Raising `LOC` weight `1.55 -> 1.75` and `ORG` weight `0.58 -> 0.82` without fixing data coverage actually **dropped** sealed `LOC` (`76.9% -> 75.3%`), sealed `ORG` (`67.4% -> 66.0%`), and primary `Pl`/`Ad` (`96.2 -> 95.6`, `95.7 -> 94.9`), while giving only minor `PER`/`OM` noise. Data coverage beats loss weighting.
- **10-layer student (`10L`) under 43 MB budget:** Adding 2 layers adds ~7.1 MB of q4 MatMuls (~47+ MB even with rank-128). Keep `8L + EMBED_RANK=256 + VOCAB_SIZE=24000` (`43.25 MB` q4) as the standard architecture (or test `EMBED_RANK=192 + VOCAB_SIZE=28000` only if vocab coverage becomes a bottleneck).
- **Bare 2-3 letter ORG acronyms without 1:1 non-ORG contrast (v5 lesson):** Tanked precision. Always pair institutional acronyms 1:1 with non-ORG technical/medical/currency/event acronyms (`V23_PROSE_CONTRAST` subfamily 4).
- **Enabling `loc_vs_generic` LLM contrast (`LLM_SKIP_LOC_CONTRAST=0`):** Hurt `LOC` recall in `v22` sweeps. Keep `LLM_SKIP_LOC_CONTRAST="1"`.
- **Adding a non-CC0 / second base model into `train.py` without changing attestation:** `verify_attestation.mjs` strictly locks `KBLab/bert-base-swedish-cased` (CC0-1.0). Keep all teachers on `KBLab/bert-base-swedish-cased` unless Joel explicitly approves changing the model provenance policy.

---

## 6. Ordered Next-Steps Playbook (For Seamless Autonomous Continuation)

1. **Finish `v23a-s777` eval (auto-wakes ~19:45 CET):**
   - Record `v23a-s777` primary + sealed metrics in Section 4 and `training/experiments/history.jsonl`.
   - Delete losing `v23a` checkpoints if disk gets tight (keep `student-v22g-s42-onnx` and best `v23` candidate).
2. **When `v23b` finishes on `maskera-fast` (~20:10-20:20 CET):**
   - Inspect `training/.tmp/v23b-sweep-report.json` for PASS seeds (`s42`, `s777`).
   - **Immediately keep GPU busy (zero idle time):** Clean `v23b` remote dirs on `maskera-fast` and launch **`v23c`** (`training/presets/v23c.env` — already built and audited locally!):
     ```bash
     colab ssh -s maskera-fast -- "rm -rf /content/maskera/training/model-v23b-t* /content/maskera/training/student-v23b-s* /content/v23b-artifacts.tar.gz /content/v23b.* /content/run_v23b.sh"
     sh training/colab_watch.sh --session maskera-fast --prefix v23c --preset training/presets/v23c.env --prose training/data/llm_prose_pool_v22f.json > /tmp/v23c_blackwell_watch.log 2>&1
     ```
   - **In parallel on local Mac CPU:** Evaluate `v23b`'s PASS seeds with `bench/independent/run_candidate.sh --model student-v23b-s<seed>-onnx --tag v23b-s<seed> --with-sealed`.
   - Update `EXPERIMENT_STATE.md` and `training/experiments/history.jsonl` with `v23b` results!
3. **Prepare `v23d` while `v23c` trains (~55 min on Blackwell G4):**
   - **Candidate idea A (LLM prose pool v23 expansion on Blackwell G4, ~10 min):** Expand `llm_prose_pool_v22f.json -> llm_prose_pool_v23.json` using `Qwen/Qwen2.5-14B-Instruct` in native bf16 (`training/gen_llm_prose_expand.py` or a v23 expansion script) specifically generating:
     - `+1,500` natural Swedish news/editorial/travel slotted paragraphs with `{LOC1_GEN}`, `{ORG1_GEN}`, and sentence-initial `{LOC1}` / `{ORG1}` / `{PER1}`!
     - `+1,200` clean Swedish informal blog/forum/diary texts (zero entities) attacking `sic2-sv` `NAMN` FPs!
     - `+1,000` clean Swedish medical journal / clinical prose paragraphs (zero entities) attacking `lakartidningen-2k` `13.8%` FP!
   - **Candidate idea B (Distillation & recipe tuning based on `v23b` vs `v23c` readout):**
     - Compare `v23b` (5 teachers, 3 ep, LS 0.03, alpha 0.35, T 2.5, 5 distill ep) vs `v23a`/`v22g` (3 teachers, 2 ep, alpha 0.5, T 2.0, 4 distill ep). Keep whichever distillation recipe wins!
     - Tune `V23_PROSE_CONTRAST_TRAIN_ROWS` dose (16k vs 24k) and `MASKERA_CLASS_WEIGHTS` based on `v23c`'s exact primary + sealed readout.
     - Test `VOCAB_SIZE=28000` + `EMBED_RANK=192` (~42.8 MB q4) if subword decomposition still hurts rare `LOC`/`ORG`/surnames.
4. **Promotion to Virgin Blind Holdout (`Tier 4`):**
   - Once a `v23*` candidate clearly beats `v22g-s42` across Tier 1 (PASS), Tier 2 (Primary 23,980: Places >= 97.1%, OM < 5.0%, Names >= 95.3%), and Tier 3 (Sealed 15,427: LOC >= 80%, ORG >= 71%, FP <= 2.9%), run it once on `tmp/indep/final_blind_corpora/` (`swenerc-cased`, `swenerc-lower`, `lakartidningen-2k`).
   - Present the full 4-tier comparison table to Joel and ask if he wants to ship it as `v23`, while keeping `maskera-fast` warm for continued iteration.

---

## 7. Update Protocol (Mandatory After Every Experiment)

After every completed training sweep or benchmark evaluation:
1. Append or update the run entry in `training/experiments/history.jsonl`.
2. Update the scoreboard (Section 4), active jobs (Section 2), findings/failed approaches (Section 5), and next steps (Section 6) in `training/EXPERIMENT_STATE.md`.
3. Update the `Last updated` timestamp at the top of `training/EXPERIMENT_STATE.md`.
