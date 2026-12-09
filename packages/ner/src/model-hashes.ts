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
 * Sources, verified 2026-12-09 against revision
 * 1cadac20252626c5b1f786b84c2f5cdb624de5ba:
 *
 * - config.json, tokenizer.json, tokenizer_config.json,
 *   special_tokens_map.json, vocab.txt and onnx/model_q4.onnx: hashed from
 *   the published v28 export and verified against the Hub at the pinned
 *   revision. Identical to the map the demo build pins in
 *   apps/demo/scripts/fetch-model.mjs, which repo policy keeps in sync at
 *   every model publish.
 * - onnx/model.onnx and onnx/model_quantized.onnx (the other dtypes this
 *   package's `dtype` option can select): hashed from the published v28 export
 *   and verified against the Hub LFS oids at the pinned revision.
 *
 * When MASKERA_SV_NER_REVISION changes, refresh this map in the same commit
 * (and fetch-model.mjs, per the repo's model-publish checklist).
 */
export const MASKERA_SV_NER_SHA256: Readonly<Record<string, string>> = {
  "config.json": "17b38f26d286f8d1d0c7800137070a9a4d7df79780905f76654eb3dc288f9df1",
  "tokenizer.json": "51a95752f0a4d43d720d200fad382adfc005012abaf73a3e508a3293312e0c6d",
  "tokenizer_config.json": "3cf57fee187ab68479948ee43ecdb9054869fa9c232783f4f32d00a01669db4a",
  "special_tokens_map.json": "5d5b662e421ea9fac075174bb0688ee0d9431699900b90662acd44b2a350503a",
  "vocab.txt": "b5d7f2928a545d18a691815d5cb44b2aa7b3812fb1f67648a835067889e937bc",
  "onnx/model.onnx": "91cf3d1fdc1fc7fa7f17b5efc4b5338396bf3fac06555e0ee9be96d734b20f1e",
  "onnx/model_q4.onnx": "d26cd5eb2bce5e0386c78f4c1dff222380778dab9fd1c4a084683ac9b1443634",
  "onnx/model_quantized.onnx": "c3caaba1c003bbce06a024e5faac9a045becd872fd02d6540496d49f25e7ffb7",
}
