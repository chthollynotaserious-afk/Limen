#!/usr/bin/env bash
# The verifier uses only a caller-supplied local GGUF, an isolated home
# and a private socket. The sandbox never inherits application credentials.
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
server=$(realpath -e "${1:?supply path to llama-server}")
model=$(realpath -e "${2:?supply path to local GGUF}")
[[ -x "$server" && -f "$model" ]]
dir=$(mktemp -d /tmp/denia-tools.XXXXXXXX)
trap 'rm -rf -- "$dir"' EXIT
mkdir -m 700 -p "$dir/data/models"
cp --reflink=auto -- "$model" "$dir/data/models/test.gguf"
env -i PATH="$PATH" HOME="$dir" DENIA_HOME="$dir/data" TMPDIR="$dir" TZ=UTC nice -n 18 \
  node scripts/check-agent.mjs "$server" "${3:-modern}"
