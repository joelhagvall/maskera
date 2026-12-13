#!/bin/bash
# Parallelized independent 23,980-text benchmark runner for a candidate ONNX model.
# Safely writes ONLY to tmp/indep/preds-<tag>/ and tmp/indep/score-<tag>.json
# (never overwrites tmp/indep/preds/ baseline) and optionally runs the locked
# comparison holdout (tmp/indep/sealed_corpora/).
#
# Usage:
#   bash bench/independent/run_candidate.sh --model student-v22f-s777-onnx --tag v22f-s777 [--model-path training] [--with-sealed]
set -euo pipefail

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
REPO=$(CDPATH= cd -- "$SCRIPT_DIR/../.." && pwd)

MODEL=""
TAG=""
MODEL_PATH="training"
WITH_SEALED=0

while [ $# -gt 0 ]; do
  case "$1" in
    --model) MODEL="$2"; shift 2 ;;
    --tag) TAG="$2"; shift 2 ;;
    --model-path) MODEL_PATH="$2"; shift 2 ;;
    --with-sealed) WITH_SEALED=1; shift 1 ;;
    -h|--help)
      sed -n '2,8p' "$0"
      exit 0
      ;;
    *) echo "Unknown option: $1" >&2; exit 2 ;;
  esac
done

if [ -z "$MODEL" ] || [ -z "$TAG" ]; then
  echo "ERROR: --model and --tag are required" >&2
  exit 2
fi

if [ "$TAG" = "baseline" ] || [ "$TAG" = "preds" ]; then
  echo "ERROR: Refusing reserved tag '$TAG' to protect baseline predictions." >&2
  exit 2
fi

cd "$REPO"

# Scoring is too late to protect a one-shot holdout. Check before inference,
# output setup, or even testing for the existence of the model.
if [ "$WITH_SEALED" -eq 1 ]; then
  node --input-type=module -e '
    import { assertNotLockedBlindCorpus } from "./bench/independent/blind-lock.mjs"
    assertNotLockedBlindCorpus(["tmp/indep/sealed_corpora"])
  '
fi

if [ ! -f "$MODEL_PATH/$MODEL/onnx/model_q4.onnx" ]; then
  echo "ERROR: Missing model at $MODEL_PATH/$MODEL/onnx/model_q4.onnx" >&2
  exit 1
fi

run_parallel_corpora() {
  local corpora_dir="$1"
  local out_dir="$2"
  local pids=""
  local stems=""
  local failed=0
  rm -rf "$out_dir/maskera"
  mkdir -p "$out_dir/maskera"
  for f in "$corpora_dir"/*.jsonl; do
    [ -e "$f" ] || continue
    local stem
    stem=$(basename "$f" .jsonl)
    stems="${stems:+${stems},}${stem}"
    MASKERA_MODEL="$MODEL" MASKERA_MODEL_PATH="$MODEL_PATH" \
      node bench/independent/candidate-eval.mjs \
        --run \
        --out-dir "$out_dir" \
        --meta-out "$out_dir/maskera/meta-${stem}.json" \
        "$f" &
    pids="$pids $!"
  done
  if [ -z "$pids" ]; then
    echo "ERROR: No corpus .jsonl files found in $corpora_dir" >&2
    return 1
  fi
  for pid in $pids; do
    if ! wait "$pid"; then
      failed=1
    fi
  done
  if [ "$failed" -ne 0 ]; then
    echo "ERROR: One or more parallel inference workers failed for $corpora_dir" >&2
    return 1
  fi
  node bench/independent/candidate-eval.mjs \
    --merge-meta "$out_dir/maskera" \
    --expected-corpora "$stems"
}

PREDS_DIR="tmp/indep/preds-${TAG}"
SCORE_OUT="tmp/indep/score-${TAG}.json"
mkdir -p "$PREDS_DIR"

echo "== Running 23,980-text independent benchmark for $MODEL ($TAG) in parallel =="
run_parallel_corpora "tmp/indep/corpora" "$PREDS_DIR"

node bench/independent/candidate-eval.mjs --score --preds "$PREDS_DIR" --out "$SCORE_OUT"

python3 - "$SCORE_OUT" "$TAG" << 'EOF'
import json, sys
from pathlib import Path

score_path, tag = Path(sys.argv[1]), sys.argv[2]
d = json.loads(score_path.read_text())
s = d["summary"]["maskera"]
full_n = s["names"].get("fullMaskedPct")
full_suffix = f" (full={full_n:.1f}%)" if full_n is not None else ""
print(f"\n=== SUMMARY [{tag}] ({d.get('metricVersion', 'unversioned')}) ===")
print(
    f"Namn={s['names']['maskedPct']:.1f}%{full_suffix}  "
    f"Gemener={s['namesLowercase']['maskedPct']:.1f}%  "
    f"Platser={s['places']['maskedPct']:.1f}%  "
    f"Adresser={s['addresses']['maskedPct']:.1f}%  "
    f"Overmask={s['overMasking']['pct']:.1f}% ({s['overMasking']['withDetection']}/{s['overMasking']['sentences']})"
)
EOF

if [ "$WITH_SEALED" -eq 1 ]; then
  if [ ! -d "tmp/indep/sealed_corpora" ]; then
    echo "ERROR: Missing tmp/indep/sealed_corpora; run build_sealed_holdout.py first." >&2
    exit 1
  fi
  SEALED_TMP="tmp/indep/sealed_tmp_${TAG}"
  SEALED_DST="tmp/indep/sealed_preds/maskera-${TAG}"
  rm -rf "$SEALED_TMP"
  mkdir -p "$SEALED_TMP"
  echo "== Running locked comparison holdout for $MODEL ($TAG) =="
  run_parallel_corpora "tmp/indep/sealed_corpora" "$SEALED_TMP"
  rm -rf "$SEALED_DST"
  mv "$SEALED_TMP/maskera" "$SEALED_DST"
  rmdir "$SEALED_TMP"
  node bench/independent/score_sealed.mjs \
    --corpora tmp/indep/sealed_corpora \
    --preds tmp/indep/sealed_preds \
    --out tmp/indep/sealed_score.json
fi

TRAINING_REPO="${MASKERA_TRAINING_REPO:-$REPO/../maskera-training}"
RECORD_SCRIPT=""
if [ -f "$TRAINING_REPO/training/record_experiment.mjs" ]; then
  RECORD_SCRIPT="$TRAINING_REPO/training/record_experiment.mjs"
elif [ -f "$REPO/training/record_experiment.mjs" ]; then
  RECORD_SCRIPT="$REPO/training/record_experiment.mjs"
fi

if [ -n "$RECORD_SCRIPT" ]; then
  SEALED_ARG=""
  if [ "$WITH_SEALED" -eq 1 ] && [ -f "tmp/indep/sealed_score.json" ]; then
    SEALED_ARG="--sealed tmp/indep/sealed_score.json"
  fi
  # shellcheck disable=SC2086
  node "$RECORD_SCRIPT" \
    --event eval-done \
    --tag "$TAG" \
    --model "$MODEL_PATH/$MODEL" \
    --score "$SCORE_OUT" \
    --artifact-repo "$REPO" \
    $SEALED_ARG
fi
