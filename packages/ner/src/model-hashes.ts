/**
 * Pinned sha256 digests for every model file of maskera-sv-ner at
 * MASKERA_SV_NER_REVISION (see src/index.ts). load() verifies the
 * Transformers.js file cache against this map before the bytes reach
 * onnxruntime, because the revision pin only controls WHAT is downloaded:
 * transformers.js's FileCache.match() trusts any file that merely EXISTS in
 * the cache directory, and its Node download path performs no hash check
 * either. A tampered cache (e.g. a world-writable one) would otherwise mean
 * silently suppressed detections, or hostile bytes straight into
 * onnxruntime's native parser.
 *
 * Sources, verified 2026-12-04 against revision
 * 1ad153734ed977da054f06dfb063cfe99b08e2ff:
 *
 * - config.json, tokenizer.json, tokenizer_config.json,
 *   special_tokens_map.json, vocab.txt and onnx/model_q4.onnx: hashed from
 *   the published v25 export and verified against the Hub at the pinned
 *   revision. Identical to the map the demo build pins in
 *   apps/demo/scripts/fetch-model.mjs, which repo policy keeps in sync at
 *   every model publish.
 * - onnx/model.onnx and onnx/model_quantized.onnx (the other dtypes this
 *   package's `dtype` option can select): hashed from the published v25 export
 *   and verified against the Hub LFS oids at the pinned revision.
 *
 * When MASKERA_SV_NER_REVISION changes, refresh this map in the same commit
 * (and fetch-model.mjs, per the repo's model-publish checklist).
 */
export const MASKERA_SV_NER_SHA256: Readonly<Record<string, string>> = {
  "config.json": "17b38f26d286f8d1d0c7800137070a9a4d7df79780905f76654eb3dc288f9df1",
  "tokenizer.json": "0ac7dbe615468ded228a49c58a1a422dde91fc0e7eb247ecff58686e64b20041",
  "tokenizer_config.json": "3cf57fee187ab68479948ee43ecdb9054869fa9c232783f4f32d00a01669db4a",
  "special_tokens_map.json": "5d5b662e421ea9fac075174bb0688ee0d9431699900b90662acd44b2a350503a",
  "vocab.txt": "e585cff4464c18402245be5173cd48d6a15b80337be3fa4d10840527d45436f4",
  "onnx/model.onnx": "39f9fc2091dce793034de5ea9a6133fb9adb5c13ea504f96fe9c124bc1aa773d",
  "onnx/model_q4.onnx": "f9ffa54a0927f12e85de1c210ba906a18d7b7e46b3f118485fd225353c5b2837",
  "onnx/model_quantized.onnx": "19ad6266120d334a4cf67b668233a169e8157bb19a57b1ab2f3220e1faa5b2ff",
}
