#!/bin/bash
# Tier-4 final blind evaluation runner (17,916+ texts). Run ONLY on frozen strong
# candidates after explicit approval. Checks one-shot blind consumption registry
# before inference and updates the canonical maskera-training ledger automatically.
#
# Usage:
#   bash bench/independent/run_final_blind.sh --model student-v23c-soup-onnx --tag v23c-soup [--model-path training]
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
      sed -n '2,7p' "$0"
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

TRAINING_REPO="${MASKERA_TRAINING_REPO:-$REPO/../maskera-training}"
RECORD_SCRIPT=""
if [ -f "$TRAINING_REPO/training/record_experiment.mjs" ]; then
  RECORD_SCRIPT="$TRAINING_REPO/training/record_experiment.mjs"
elif [ -f "$REPO/training/record_experiment.mjs" ]; then
  RECORD_SCRIPT="$REPO/training/record_experiment.mjs"
fi

if [ -z "$RECORD_SCRIPT" ] && [ "${MASKERA_ALLOW_UNTRACKED_BLIND:-0}" != "1" ]; then
  echo "ERROR: cannot verify one-shot blind consumption registry (missing record_experiment.mjs; set MASKERA_ALLOW_UNTRACKED_BLIND=1 only if intentionally running untracked)" >&2
  exit 1
fi

# Atomically check AND reserve one-shot consumption BEFORE model lookup or inference.
if [ -n "$RECORD_SCRIPT" ]; then
  MANIFEST_SHA=""
  if [ -f "$CORPORA_DIR/manifest.json" ]; then
    MANIFEST_SHA=$(shasum -a 256 "$CORPORA_DIR/manifest.json" | awk '{print $1}')
  fi
  ALLOW_CONSUMED_ARG=""
  if [ "${MASKERA_ALLOW_CONSUMED_BLIND:-0}" = "1" ]; then
    ALLOW_CONSUMED_ARG="--allow-consumed"
  fi
  # shellcheck disable=SC2086
  node "$RECORD_SCRIPT" \
    --event reserve-blind \
    --blind "$OUT_SCORE" \
    --score-file "$OUT_SCORE" \
    --tag "$TAG" \
    ${MANIFEST_SHA:+--manifest-sha "$MANIFEST_SHA"} \
    --artifact-repo "$REPO" \
    $ALLOW_CONSUMED_ARG
fi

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
mkdir -p "$BLIND_TMP/maskera" "$PREDS_DIR"

echo "== Running Tier-4 final blind evaluation for $MODEL ($TAG) on $CORPORA_DIR =="
PIDS=""
STEMS=""
FAILED=0
for f in "$CORPORA_DIR"/*.jsonl; do
  [ -e "$f" ] || continue
  STEM=$(basename "$f" .jsonl)
  STEMS="${STEMS:+${STEMS},}${STEM}"
  MASKERA_MODEL="$MODEL" MASKERA_MODEL_PATH="$MODEL_PATH" \
    node bench/independent/candidate-eval.mjs \
      --run \
      --out-dir "$BLIND_TMP" \
      --meta-out "$BLIND_TMP/maskera/meta-${STEM}.json" \
      "$f" &
  PIDS="$PIDS $!"
done
if [ -z "$PIDS" ]; then
  echo "ERROR: No corpus .jsonl files found in $CORPORA_DIR" >&2
  exit 1
fi
for pid in $PIDS; do
  if ! wait "$pid"; then
    FAILED=1
  fi
done
if [ "$FAILED" -ne 0 ]; then
  echo "ERROR: One or more parallel blind inference workers failed" >&2
  exit 1
fi
node bench/independent/candidate-eval.mjs \
  --merge-meta "$BLIND_TMP/maskera" \
  --expected-corpora "$STEMS"

rm -rf "$BLIND_DST"
mv "$BLIND_TMP/maskera" "$BLIND_DST"
rmdir "$BLIND_TMP"

node bench/independent/score_final_blind.mjs \
  --corpora "$CORPORA_DIR" \
  --preds "$PREDS_DIR" \
  --out "$OUT_SCORE"

if [ -n "$RECORD_SCRIPT" ]; then
  MANIFEST_SHA=""
  if [ -f "$CORPORA_DIR/manifest.json" ]; then
    MANIFEST_SHA=$(shasum -a 256 "$CORPORA_DIR/manifest.json" | awk '{print $1}')
  fi
  if [ "$NO_LEDGER" -eq 0 ]; then
    node "$RECORD_SCRIPT" \
      --event blind-done \
      --tag "$TAG" \
      --blind "$OUT_SCORE" \
      ${MANIFEST_SHA:+--manifest-sha "$MANIFEST_SHA"} \
      --artifact-repo "$REPO"
  else
    # Even when skipping scoreboard row updates, always record one-shot blind consumption.
    node "$RECORD_SCRIPT" \
      --event mark-blind-consumed \
      --blind "$OUT_SCORE" \
      --score-file "$OUT_SCORE" \
      --candidates "$TAG" \
      ${MANIFEST_SHA:+--manifest-sha "$MANIFEST_SHA"} \
      --artifact-repo "$REPO"
  fi
fi
