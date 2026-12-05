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
CORPORA_DIR="tmp/indep/final_blind_corpora"
PREDS_DIR="tmp/indep/final_blind_preds"
OUT_SCORE="tmp/indep/final_blind_v22_score.json"
NO_LEDGER=0

while [ $# -gt 0 ]; do
  case "$1" in
    --model) MODEL="$2"; shift 2 ;;
    --tag) TAG="$2"; shift 2 ;;
    --model-path) MODEL_PATH="$2"; shift 2 ;;
    --corpora) CORPORA_DIR="$2"; shift 2 ;;
    --preds) PREDS_DIR="$2"; shift 2 ;;
    --out) OUT_SCORE="$2"; shift 2 ;;
    --no-ledger) NO_LEDGER=1; shift 1 ;;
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

if [ "${MASKERA_ALLOW_FINAL_BLIND:-0}" != "1" ]; then
  echo "ERROR: refusing to run locked virgin blind evaluation ($CORPORA_DIR) without explicit approval (set MASKERA_ALLOW_FINAL_BLIND=1 only after approval)" >&2
  exit 1
fi

cd "$REPO"

if [ ! -f "$MODEL_PATH/$MODEL/onnx/model_q4.onnx" ]; then
  echo "ERROR: Missing model at $MODEL_PATH/$MODEL/onnx/model_q4.onnx" >&2
  exit 1
fi
if [ ! -d "$CORPORA_DIR" ]; then
  echo "ERROR: Missing $CORPORA_DIR" >&2
  exit 1
fi

BLIND_TMP="tmp/indep/final_blind_tmp_${TAG}"
BLIND_DST="${PREDS_DIR}/maskera-${TAG}"
rm -rf "$BLIND_TMP"
mkdir -p "$BLIND_TMP" "$PREDS_DIR"

echo "== Running Tier-4 final blind evaluation for $MODEL ($TAG) on $CORPORA_DIR =="
for f in "$CORPORA_DIR"/*.jsonl; do
  MASKERA_MODEL="$MODEL" MASKERA_MODEL_PATH="$MODEL_PATH" \
    node bench/independent/run-maskera.mjs --out-dir "$BLIND_TMP" "$f" &
done
wait

rm -rf "$BLIND_DST"
mv "$BLIND_TMP/maskera" "$BLIND_DST"
rmdir "$BLIND_TMP"

node bench/independent/score_final_blind.mjs \
  --corpora "$CORPORA_DIR" \
  --preds "$PREDS_DIR" \
  --out "$OUT_SCORE"

if [ "$NO_LEDGER" -eq 0 ] && [ -f "training/record_experiment.mjs" ]; then
  node training/record_experiment.mjs \
    --event blind-done \
    --tag "$TAG" \
    --blind "$OUT_SCORE" || true
fi
