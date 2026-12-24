#!/usr/bin/env bash
set -euo pipefail
models=${DELOVE_MODELS:?} data=${DATA:?} out=${OUT:?} python=${PYTHON:?} volume=${REMOTE_VOLUME:?}
mkdir -p "$out"
abs() { (cd "$(dirname "$1")" && echo "$(pwd -W 2>/dev/null || pwd)/$(basename "$1")"); }
maps=(a1/classic a2/classic a2/skirmish a3/europe a3/usa a3/asia a4/bohemia a4/nine_realms a4/world
  b/world b/world_large b/greater_europe b/fantasy b/europe_classic)
args=()
for m in "${maps[@]}"; do args+=(--data "c16-$m"); done
for m in "${maps[@]}"; do args+=(--data "c15-$m#0.4"); done
for m in a1/classic a2/classic a3/europe a4/bohemia b/world b/greater_europe; do args+=(--data "c14-$m#0.2"); done
"$python" packages/delove-gpu/cloud/remote.py train --name c16 --candidate c161-candidate --init delove@12 \
  --models "$(abs "$models")" --out "$(abs "$out")" --volume "$volume" --data-root "$(abs "$data")" --push-missing none \
  --max-gpu-hours "${REMOTE_TRAIN_MAX_GPU_HOURS:-1.5}" --home-minutes 30 --disk-gb "${REMOTE_TRAIN_DISK_GB:-250}" \
  ${REMOTE_TRAIN_GPU_TYPE:+--gpu-type "$REMOTE_TRAIN_GPU_TYPE"} --yes "${args[@]}" \
  -- --epochs 1.5 --batch 512 --lr 2e-4 --hidden 192 --rounds 6 --value-target points --amp --branch-weights 0.5,1,2 \
  --fog-dropout 0.5
