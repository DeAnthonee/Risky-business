#!/usr/bin/env bash
set -euo pipefail
jobs=$1; out=$2; seed=$3; parallel=${4:-14}; chunk=${CHUNK:-500}
max_turns=${MAX_TURNS:-$(sed -nE 's/^#@max-turns[[:space:]]+([0-9]+).*/\1/p' "$jobs" | tail -n 1)}
mkdir -p "$out"
chunks=$(mktemp)
trap 'rm -f "$chunks"' EXIT
grep -v '^\s*\(#\|$\)' "$jobs" | while read -r name total agents options; do
  base=0
  if [[ $options =~ ^([0-9]+)[[:space:]]*(.*)$ ]]; then base=${BASH_REMATCH[1]}; options=${BASH_REMATCH[2]}; fi
  for ((s = 0; s < total; s += chunk)); do
    echo "$name $(( base + s )) $agents $(( total - s < chunk ? total - s : chunk )) ${options:-"{}"}"
  done
done > "$chunks"
echo "$(wc -l < "$chunks") chunks of up to $chunk games, $parallel at a time -> $out${max_turns:+ (max $max_turns turns)}"
export out seed max_turns
export DELOVE_TEMPERATURE=${DELOVE_TEMPERATURE:-0.7}
export DELOVE_BRANCH_STATS=${DELOVE_BRANCH_STATS:-$out}
run_chunk() {
  read -r name start agents games options <<< "$1"
  node --import ./packages/delove/dist/register.js packages/selfplay/dist/cli.js play --agents "$agents" \
    --games "$games" --start "$start" --seed "$seed" --options "$options" ${max_turns:+--max-turns "$max_turns"} --log "$out/$name/c$start" \
    > "$out/$name-c$start.json" 2> "$out/$name-c$start.err" \
    && echo "done $name c$start" || { echo "FAILED $name c$start (see $out/$name-c$start.err)"; exit 1; }
}
export -f run_chunk
tr '\n' '\0' < "$chunks" | xargs -0 -P "$parallel" -I{} bash -c 'run_chunk "$1"' _ {}
