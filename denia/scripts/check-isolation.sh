#!/bin/bash
# Linux, bubblewrap, dynamically linked Node 22+. No host services or network
# interfaces are visible to the probe. The full fixture uses local npm ci deps.
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
nodeBin=$(realpath "$(command -v node)")
mounts=(--ro-bind "$nodeBin" /node)
while read -r file; do
  mounts+=(--ro-bind "$file" "$file")
done < <(ldd "$nodeBin" | awk '$3 ~ /^\// { print $3 } $1 ~ /^\// {print $1}')
for profile in bare all; do
  modules=()
  if [[ $profile == all ]]; then
    for folder in src/plugins/* src/addons/*; do
      if [[ -e "$folder/manifest.json" ]]; then modules+=("$(basename "$folder")"); fi
    done
  fi
  dest="$work/$profile"
  "$nodeBin" --experimental-vm-modules scripts/assemble.mjs "$dest" "${modules[@]}" >/dev/null
  mkdir "$dest/denia/tests"
  cp tests/{isolated-runtime,full-profile}.mjs "$dest/denia/tests/"
  if [[ $profile == all ]]; then
    mkdir "$dest/denia/node_modules"
    cp -R node_modules/{argparse,js-yaml,ws,qrcode-generator} "$dest/denia/node_modules/"
  fi
  bwrap --unshare-all --die-with-parent --clearenv --cap-drop ALL "${mounts[@]}" \
    --dev /dev --proc /proc --tmpfs /tmp --tmpfs /data --ro-bind "$dest" /package --remount-ro / \
    --chdir /package/denia --setenv TZ UTC --setenv HOME /data --setenv DENIA_HOME /data/home \
    /node tests/isolated-runtime.mjs "$profile"
done
if (( $# )); then
  # Only mount the operator's prebuilt binary, its dependencies and a single
  # explicitly supplied model, never the enclosing model library.
  bin=$(realpath -e "${1:?path to llama-server}")
  model=$(realpath -e "${2:?path to GGUF}")
  [[ -x "$bin" && -f "$model" ]]
  while read -r file; do
    case "$file" in
      /lib/*|/lib64/*|/usr/lib/*) mounts+=(--ro-bind "$file" "$file") ;;
      *) mounts+=(--ro-bind "$file" "/libexec/$(basename "$file")") ;;
    esac
  done < <(ldd "$bin" | awk '$3 ~ /^\// { print $3 } $1 ~ /^\// {print $1}')
  cp scripts/check-agent.mjs "$dest/denia/scripts/"
  home=/tmp/denia-tools.ISOLATED
  nice -n 17 bwrap --unshare-all --die-with-parent --clearenv --cap-drop ALL "${mounts[@]}" \
    --dev /dev --proc /proc --tmpfs /tmp --ro-bind "$dest" /package \
    --ro-bind "$bin" /libexec/llama-server --ro-bind "$model" "$home/data/models/test.gguf" \
    --remount-ro / --chdir /package/denia --setenv HOME "$home" --setenv TZ UTC \
    --setenv DENIA_HOME "$home/data" --setenv TMPDIR /tmp --setenv PATH /libexec \
    /node scripts/check-agent.mjs /libexec/llama-server "${3:-classic}"
fi
