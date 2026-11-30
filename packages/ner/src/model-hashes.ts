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
 * Sources, verified 2026-11-30 against revision
 * d246bbaf5b5610d89808474b16c2a9fccfead172:
 *
 * - config.json, tokenizer.json, tokenizer_config.json,
 *   special_tokens_map.json, vocab.txt and onnx/model_q4.onnx: hashed from
 *   the published v24 export and verified against the Hub at the pinned
 *   revision. Identical to the map the demo build pins in
 *   apps/demo/scripts/fetch-model.mjs, which repo policy keeps in sync at
 *   every model publish.
 * - onnx/model.onnx and onnx/model_quantized.onnx (the other dtypes this
 *   package's `dtype` option can select): hashed from the published v24 export
 *   and verified against the Hub LFS oids at the pinned revision.
 *
 * When MASKERA_SV_NER_REVISION changes, refresh this map in the same commit
 * (and fetch-model.mjs, per the repo's model-publish checklist).
 */
export const MASKERA_SV_NER_SHA256: Readonly<Record<string, string>> = {
  "config.json": "17b38f26d286f8d1d0c7800137070a9a4d7df79780905f76654eb3dc288f9df1",
  "tokenizer.json": "7be1786e03fff6910aa0b27f4eede8e534c6e1a7c29fcb3145d9ac3b2f750382",
  "tokenizer_config.json": "3cf57fee187ab68479948ee43ecdb9054869fa9c232783f4f32d00a01669db4a",
  "special_tokens_map.json": "5d5b662e421ea9fac075174bb0688ee0d9431699900b90662acd44b2a350503a",
  "vocab.txt": "ed08f5550f2015bcc3e95e152755cd28f99349126144530a9d578328a45720fc",
  "onnx/model.onnx": "3a3d837cdec1be51d9a0c7c4a0413b0a29ee87d64f5ed06ac28ca613e32bae2e",
  "onnx/model_q4.onnx": "f9e56913d3fbe588665003c041f2879f6975a6fbd059ac0f3810d95030e8499f",
  "onnx/model_quantized.onnx": "b14c4d9170826cd535ac712d74eef9a786e8d909adce5fd6f34bd0ee0911bf7f",
}
