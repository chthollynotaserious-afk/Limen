#!/usr/bin/env bash
# Reproducible local speech round trip. No microphone, speaker, cloud
# account, QQ transport or other running inference service required.
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
server=$(realpath -e "${1:?supply path to llama-server}")
model=$(realpath -e "${2:?supply path to a GGUF}")
asr=$(realpath -e "${3:?supply path to a whisper.cpp model or SenseVoice directory}")
[[ -x "$server" && -f "$model" ]]
command -v ffmpeg >/dev/null
dir=$(mktemp -d /tmp/denia-speech.XXXXXXXX)
trap 'rm -rf -- "$dir"' EXIT
mkdir -m 700 -p "$dir/data/models"
cp --reflink=auto -- "$model" "$dir/data/models/test.gguf"
if [[ -d "$asr" ]]; then
  command -v python3 >/dev/null
  melo=$(realpath -e "${5:?supply a MeloTTS model directory}")
  mkdir -m 700 "$dir/data/models/"{asr,tts}
  for name in model.int8.onnx tokens.txt; do
    cp --reflink=auto -- "$asr/$name" "$dir/data/models/asr/"
  done
  for name in model.onnx tokens.txt lexicon.txt phone.fst number.fst date.fst new_heteronym.fst; do
    cp --reflink=auto -- "$melo/$name" "$dir/data/models/tts/"
  done
else
  for cmd in whisper-cli espeak-ng; do command -v "$cmd" >/dev/null; done
  cp --reflink=auto -- "$asr" "$dir/data/models/asr.bin"
fi
env -i PATH="$PATH" HOME="$dir" DENIA_HOME="$dir/data" TMPDIR="$dir" TZ=UTC nice -n 19 \
  node scripts/check-speech.mjs "$server" "${4:-modern}"
