#!/usr/bin/env bash
# Runs on a fast remote Mac worker (e.g. W1 M5 Pro) to train all 4 power models
# in parallel from the coordinator's training_recent.jsonl, returning the
# updated model_<power>.json files and training logs in $CHAOS_OUT_DIR.
set -euo pipefail

: "${DATA_URL:?DATA_URL required}"
: "${ITER:?ITER required}"
: "${TRAIN_ARCH:=graph}"
: "${TRAIN_GRAPH_DIM:=96}"
: "${TRAIN_GRAPH_DK:=16}"
: "${TRAIN_EPOCHS:=10}"
: "${TRAIN_LR:=5e-4}"
: "${Q_BLEND:=0}"
: "${POLICY_ALPHA_XARM:=1.0}"
: "${POLICY_ALPHA_NON_XARM:=2.0}"
: "${SKIP_TRAIN_POWERS:=}"
: "${FRESH_POWERS:=}"
: "${PARALLEL_POWERS:=4}"

VENV_PY="$HOME/.chaos-worker/venv/bin/python"
if [ -x "$VENV_PY" ]; then
  PY="$VENV_PY"
else
  PY="$(command -v python3)"
fi

WORK_TMP="$(mktemp -d "${TMPDIR:-/tmp}/chaos_train_XXXXXX")"
trap 'rm -rf "$WORK_TMP"' EXIT

DATA_FILE="$WORK_TMP/training_recent.jsonl"
T0=$(date +%s)
echo "[remote-train] downloading $DATA_URL..."
curl -fsS "$DATA_URL" -o "$DATA_FILE"
DL_SEC=$(( $(date +%s) - T0 ))
ROWS=$(wc -l < "$DATA_FILE" | tr -d ' ')
echo "[remote-train] downloaded ${ROWS} rows ($(du -h "$DATA_FILE" | awk '{print $1}')) in ${DL_SEC}s"

# Keep BLAS threads bounded per process when training 4 powers in parallel.
NCPU=$(sysctl -n hw.ncpu 2>/dev/null || nproc 2>/dev/null || echo 8)
THREADS=$(( NCPU / PARALLEL_POWERS ))
[ "$THREADS" -lt 1 ] && THREADS=1
export OMP_NUM_THREADS="$THREADS"
export OPENBLAS_NUM_THREADS="$THREADS"
export VECLIB_MAXIMUM_THREADS="$THREADS"
export MKL_NUM_THREADS="$THREADS"

train_one() {
  local POWER="$1"
  local P_LOG="$WORK_TMP/${POWER}.log"
  local WARM_SRC="packages/ai/data/model_${POWER}.json"
  [ ! -f "$WARM_SRC" ] && WARM_SRC="packages/ai/data/model.json"
  local EFFECTIVE_WARM="$WARM_SRC"
  if [[ " ${FRESH_POWERS//,/ } " == *" $POWER "* ]]; then
    EFFECTIVE_WARM=""
  fi

  local POLICY_ALPHA="$POLICY_ALPHA_XARM"
  case "$POWER" in
    gormen|tenzen|lasha) POLICY_ALPHA="$POLICY_ALPHA_NON_XARM" ;;
  esac

  local HIDDEN_ARGS=()
  case "$POWER" in
    tenzen|lasha) HIDDEN_ARGS=(--hidden1 1024 --hidden2 256) ;;
  esac

  local ARCH_ARGS=()
  local EFF_LR="$TRAIN_LR"
  local EFF_EPOCHS="$TRAIN_EPOCHS"
  local VAL_SUBSAMPLE="1.0"
  if [ "$TRAIN_ARCH" = "graph" ]; then
    local GRAPH_L2="3e-3"
    local GRAPH_WARMUP="20"
    # Warm-starting on an 180-batch rolling window (~88% reused games per iter)
    # with fresh Adam moments blows up val policy loss on epoch 1 at lr=2.5e-4
    # and causes ~60% NOOP (best ep 0) rejections. Offline 2-step rolling A/B
    # on W1 verified: keeping 100% policy rows + 35% per-epoch non-policy
    # value subsampling at lr=8e-5, decoupled l2=5e-2, warmup=100, epochs=6
    # cuts train time ~2.2x, lifts held-out value r across all powers, and
    # eliminates ep-0 NOOPs (2.4x higher policy density per mini-batch).
    if [ -n "$EFFECTIVE_WARM" ] && [ -f "$EFFECTIVE_WARM" ] && grep -q '"graph_region"' "$EFFECTIVE_WARM" 2>/dev/null; then
      EFF_LR="${WARM_GRAPH_LR:-6e-5}"
      GRAPH_L2="${WARM_GRAPH_L2:-1e-2}"
      GRAPH_WARMUP="${WARM_GRAPH_WARMUP:-60}"
      EFF_EPOCHS="${WARM_GRAPH_EPOCHS:-4}"
      VAL_SUBSAMPLE="${WARM_GRAPH_VAL_SUBSAMPLE:-0.35}"
    fi
    ARCH_ARGS=(--arch graph --graph-dim "$TRAIN_GRAPH_DIM" --graph-dk "$TRAIN_GRAPH_DK" --adamw --l2 "$GRAPH_L2" --lr-schedule cosine --warmup-steps "$GRAPH_WARMUP" --value-subsample "$VAL_SUBSAMPLE")
  fi

  local PT0=$(date +%s)
  if ! "$PY" -u packages/ai/scripts/train_mlp.py \
      --in "$DATA_FILE" \
      --out "$CHAOS_OUT_DIR/model_${POWER}.json" \
      --iter "$ITER" --seed "$ITER" --power "$POWER" --warm-start "$EFFECTIVE_WARM" \
      --scalar-value --lr "$EFF_LR" --policy-alpha "$POLICY_ALPHA" --q-blend "$Q_BLEND" \
      --epochs "$EFF_EPOCHS" --batch 512 \
      ${HIDDEN_ARGS[@]+"${HIDDEN_ARGS[@]}"} ${ARCH_ARGS[@]+"${ARCH_ARGS[@]}"} \
      > "$P_LOG" 2>&1; then
    echo "=== FAILED: $POWER ===" >> "$P_LOG"
    cat "$P_LOG"
    return 1
  fi
  local PT1=$(date +%s)
  echo "[iter $ITER] $POWER trained on $(hostname -s) in $((PT1 - PT0))s → model_${POWER}.json" >> "$P_LOG"
}

PIDS=()
POWERS_RUN=()
for POWER in xarm gormen tenzen lasha; do
  if [[ " ${SKIP_TRAIN_POWERS//,/ } " == *" $POWER "* ]]; then
    echo "[iter $ITER] $POWER: frozen (SKIP_TRAIN_POWERS)" > "$WORK_TMP/${POWER}.log"
    continue
  fi
  POWERS_RUN+=("$POWER")
  train_one "$POWER" &
  PIDS+=($!)
done

FAIL=0
for pid in "${PIDS[@]}"; do
  if ! wait "$pid"; then
    FAIL=1
  fi
done

{
  for POWER in xarm gormen tenzen lasha; do
    if [ -f "$WORK_TMP/${POWER}.log" ]; then
      echo "── $POWER ($(hostname -s)) ──"
      grep -E "^(loaded|baseline|ep |saved|class |avg rank|reweight|policy rows|policy alpha|avg target|--power|warm-|\[arch\]|\[viewpoint\]|\[warm-start\]|\[value-subsample\]|\[iter |\[ERROR\]|Traceback|===)" "$WORK_TMP/${POWER}.log" || cat "$WORK_TMP/${POWER}.log"
    fi
  done
} > "$CHAOS_OUT_DIR/train_summary.log"

cat "$CHAOS_OUT_DIR/train_summary.log"
exit "$FAIL"
