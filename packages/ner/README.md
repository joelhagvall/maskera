# maskera

> Swedish-first, client-side PII redaction: mask personal data before text reaches an LLM, restore it in the answer. Text and restore maps never leave your process. [Live demo: maskera.dev](https://maskera.dev) · [GitHub](https://github.com/joelhagvall/maskera)

Two layers, one import. Deterministic rules (`@maskera/core`, re-exported here) handle structured Swedish PII (personnummer, org-nr, IBAN, cards, phone, email), and a 68 MB Swedish ONNX model handles free-text names, places, organisations and street addresses. Everything runs locally via Transformers.js (WebGPU/WASM in the browser, native ONNX in Node).

![The two-layer design: input text forks into layer 1, deterministic format-aware rules for structured PII like personnummer, and layer 2, a 68 MB Swedish AI model that catches free text like names. Rules win on overlap, and the merged result is the masked output. The restore key stays on your device.](https://maskera.dev/layers.svg)

```bash
npm install maskera @huggingface/transformers
```

`@huggingface/transformers` (`^4.0.0`) is an optional peer dependency; install [`@maskera/core`](https://www.npmjs.com/package/@maskera/core) alone if you only want zero-dep deterministic rules. *(Yarn 4 PnP also needs `onnxruntime-common@1.24.3`.)*

## Usage

```ts
import { createNerRecognizer, redactWithNer } from "maskera"

// Downloads maskera-sv-ner (~68 MB, q4) once from Hugging Face, then uses cache.
// Create once and reuse across calls.
const recognizer = createNerRecognizer()
await recognizer.ready

const { text, restore } = await redactWithNer(
  "Min granne Provnamn bor i Provbyn, personnummer 19900101-2385.",
  { recognizer },
)
// text -> "Min granne [NAMN_1] bor i [PLATS_1], personnummer [PERSONNUMMER_1]."
restore("Jag har meddelat [NAMN_1].")
// -> "Jag har meddelat Provnamn."
```

`redactWithNer` runs `hybridDefaultDetectors` (core's structured rules plus `adress`, `lagenhetsnummer` and context-labeled account/journal numbers). Add `regnummer` explicitly if licence plates matter:

```ts
import { hybridDefaultDetectors, redactWithNer, regnummer } from "maskera"

await redactWithNer(text, {
  recognizer,
  detectors: [...hybridDefaultDetectors, regnummer],
})
```

### Clinical profile

For clinical text, pass `profile: "clinical"` to retain common measurements, doses and care terms:

```ts
await redactWithNer(journalText, { recognizer, profile: "clinical" })
```

### Self-hosting the model

Host the static model files from [`joelhagvall/maskera-sv-ner`](https://huggingface.co/joelhagvall/maskera-sv-ner) under a versioned same-origin path (e.g. `/models/maskera-sv-ner-v28/`) to remove the Hugging Face runtime dependency:

```ts
createNerRecognizer({
  model: "maskera-sv-ner-v28",
  localModelPath: "/models/",
  allowLocalModels: true,
  allowRemoteModels: false,
})
```

### Node & raw detections

In Node, native ONNX runs in single-digit ms per sentence when warm. Call `recognizer.detect(text)` if you only want `Detection[]` spans without redaction.

## Options

### `redactWithNer(input, options)`

| Option | Default | Purpose |
| --- | --- | --- |
| `recognizer` | required | Reusable recognizer from `createNerRecognizer()` |
| `profile` | `"general"` | Set `"clinical"` to keep measurements, doses and care terms |
| `detectors` | `hybridDefaultDetectors` | Override the deterministic rule set |
| `placeholder` | `[LABEL_N]` | Customize placeholder format |
| `detectionFilter` | none | Custom filter composed with `profile` |
| `caller` | none | Object that identifies the request on a server. Requests take turns in the model, and one request keeps its own batches |

### `createNerRecognizer(options)`

| Option | Default | Purpose |
| --- | --- | --- |
| `model` | `MASKERA_SV_NER_MODEL` | HF token-classification model id |
| `revision` | `MASKERA_SV_NER_REVISION` | Pinned HF commit SHA for reproducibility; `"main"` tracks latest |
| `dtype` | `"q4"` | `"q4"` (~68 MB, default), `"q8"` (~100 MB) or `"fp32"` (~392 MB) |
| `device` | `"auto"` / `"cpu"` | `"auto"` in browser (WebGPU/WASM), `"cpu"` in Node |
| `minScore` | `0.5` | Confidence threshold (raise e.g. to `0.7` for higher precision) |
| `labelMap` | `defaultLabelMap` | Map raw BIO groups (`PER`, `LOC`, `ORG`, `ADR`) to placeholders or `null` |
| `onProgress` | none | Download progress callback (`status === "progress_total"` for 0-100) |
| `cacheDir` | runtime default | User-private cache path (mainly Node) |
| `verifyModelIntegrity` | `true` | SHA-256 checks pinned Hub files on load (Node only) |

For hardening, CSP headers, self-hosting caveats and custom `labelMap` composition, see [`docs/PRODUCTION.md`](https://github.com/joelhagvall/maskera/blob/main/docs/PRODUCTION.md).

## The model & benchmarks

Default model: [`maskera-sv-ner`](https://huggingface.co/joelhagvall/maskera-sv-ner) (MIT, 68 MB q4, `PER`/`LOC`/`ORG`/`ADR`).

**Independent Swedish benchmark (v28 q4, measured 2026-12-09, 11,057 non-SUC texts, 0 rows in training):**

- 98.2% names (10,077/10,263), 97.9% lowercase names, 99.4% places, 95.2% street addresses + postcodes, 2.2% over-masking on entity-free SIC2 sentences (SUC 3.0 reported separately in `docs/BENCHMARKS.md`).

Full report and internal release gates: [`docs/BENCHMARKS.md`](https://github.com/joelhagvall/maskera/blob/main/docs/BENCHMARKS.md). Training-data attestation: [`docs/TRAINING_DATA_PROTECTION.md`](https://github.com/joelhagvall/maskera/blob/main/docs/TRAINING_DATA_PROTECTION.md).

## Limitations

- **Defense in depth, not a compliance guarantee.** The model catches most free-text PII, but can miss edge cases.
- **Swedish-first:** behaviour on other languages is undefined.

For DPOs, security teams and legal reviewers: [maskera.dev/whitepaper.pdf](https://maskera.dev/whitepaper.pdf).

## License

Code: MIT. Default model weights: MIT (base model KB-BERT is CC0). See [`NOTICE`](./NOTICE).
