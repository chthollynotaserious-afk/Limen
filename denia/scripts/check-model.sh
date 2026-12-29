#!/usr/bin/env bash
# Isolated, CPU-only inference against explicitly supplied local files.
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
server=$(realpath -e "${1:?supply path to llama-server}")
model=$(realpath -e "${2:?supply path to local GGUF}")
[[ -x "$server" && -f "$model" ]]
timeout_ms="${3:-}"
if [[ -n "$timeout_ms" ]]; then
  [[ "$timeout_ms" =~ ^[1-9][0-9]{3,5}$ ]] && ((timeout_ms<=300000)) || { echo 'Invalid timeout' >&2; exit 2; }
fi
sandbox=$(mktemp -d /tmp/denia-eval.XXXXXXXX)
cleanup() {
  if [[ -n ${pid:-} ]]; then
    kill "$pid" 2>/dev/null || true
    wait "$pid" || true
  fi
  rm -rf -- "$sandbox"
}
trap cleanup EXIT
trap 'exit 130' INT TERM HUP
clean=(env -i "PATH=$PATH" "HOME=$sandbox" "DENIA_HOME=$sandbox/data" "TMPDIR=$sandbox" "TZ=UTC" nice -n 15)
help=$("${clean[@]}" "$server" --help)
options=()
if grep -q -- '--no-webui' <<<"$help"; then options+=(--no-webui); elif grep -q -- '--no-ui' <<<"$help"; then options+=(--no-ui); fi
if grep -q -- '--reasoning ' <<<"$help"; then
  options+=(--reasoning off)
elif grep -q -- '--reasoning-budget' <<<"$help"; then
  options+=(--reasoning-budget 0)
fi
"${clean[@]}" "$server" --offline -m "$model" -a denia-eval -t 1 -tb 1 -np 1 -ngl 0 -c 8192 \
  --host "$sandbox/model.sock" "${options[@]}" >"$sandbox/server.log" 2>&1 &
pid=$!
for _ in {1..120}; do
  kill -0 "$pid" || { tail -6 "$sandbox/server.log" >&2; exit 1; }
  if curl --noproxy '*' --max-time 2 -sf --unix-socket "$sandbox/model.sock" http://localhost/health >/dev/null; then break; fi
  sleep 1
done
curl --noproxy '*' --max-time 2 -sf --unix-socket "$sandbox/model.sock" http://localhost/health >/dev/null
"${clean[@]}" node scripts/check-model.mjs "$timeout_ms"
