#!/bin/bash
# Tier-4 final blind evaluation runner (17,916 texts: swenerc-cased, swenerc-lower,
# lakartidningen-2k). Run ONLY on frozen strong candidates that beat the current
# champion on Tiers 1-3. Automatically updates training/experiments/history.jsonl
# and training/EXPERIMENT_STATE.md.
#
# Usage:
#   sh bench/independent/run_final_blind.sh --model student-v23c-soup-onnx --tag v23c-soup [--model-path training]
set -euo pipefail

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
REPO=$(CDPATH= cd -- "$SCRIPT_DIR/../.." && pwd)

MODEL=""
TAG=""
MODEL_PATH="training"
OUT_SCORE="tmp/indep/final_blind_v22_score.json"

while [ $# -gt 0 ]; do
  case "$1" in
    --model) MODEL="$2"; shift 2 ;;
    --tag) TAG="$2"; shift 2 ;;
    --model-path) MODEL_PATH="$2"; shift 2 ;;
    --out) OUT_SCORE="$2"; shift 2 ;;
    -h|--help)
      sed -n '2,9p' "$0"
      exit 0
      ;;
    *) echo "Unknown option: $1" >&2; exit 2 ;;
  esac
done

if [ -z "$MODEL" ] || [ -z "$TAG" ]; then
  echo "ERROR: --model and --tag are required" >&2
  exit 2
fi

cd "$REPO"

if [ ! -f "$MODEL_PATH/$MODEL/onnx/model_q4.onnx" ]; then
  echo "ERROR: Missing model at $MODEL_PATH/$MODEL/onnx/model_q4.onnx" >&2
  exit 1
fi
if [ ! -d "tmp/indep/final_blind_corpora" ]; then
  echo "ERROR: Missing tmp/indep/final_blind_corpora; run build_final_blind_v22.py first." >&2
  exit 1
fi

BLIND_TMP="tmp/indep/final_blind_tmp_${TAG}"
BLIND_DST="tmp/indep/final_blind_preds/maskera-${TAG}"
rm -rf "$BLIND_TMP"
mkdir -p "$BLIND_TMP"

echo "== Running Tier-4 final blind evaluation for $MODEL ($TAG) =="
for f in tmp/indep/final_blind_corpora/*.jsonl; do
  MASKERA_MODEL="$MODEL" MASKERA_MODEL_PATH="$MODEL_PATH" \
    node bench/independent/run-maskera.mjs --out-dir "$BLIND_TMP" "$f" &
done
wait

rm -rf "$BLIND_DST"
mv "$BLIND_TMP/maskera" "$BLIND_DST"
rmdir "$BLIND_TMP"

node bench/independent/score_final_blind.mjs \
  --corpora tmp/indep/final_blind_corpora \
  --preds tmp/indep/final_blind_preds \
  --out "$OUT_SCORE"

if [ -f "training/record_experiment.mjs" ]; then
  node training/record_experiment.mjs \
    --event blind-done \
    --tag "$TAG" \
    --blind "$OUT_SCORE" || true
fi
