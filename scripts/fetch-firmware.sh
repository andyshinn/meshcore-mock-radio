#!/usr/bin/env bash
# Fetch the pinned MeshCore firmware sources that `fw:` / `fw-1.19:` comment cites refer to.
#
# Reads docs/firmware/sources.tsv (local path, upstream commit, upstream path) and writes each file to
# docs/firmware/<local path>, then verifies the tree against docs/firmware/SHA256SUMS. The fetched files are
# git-ignored; nothing in the build or the test suite needs them (tests read tests/fixtures/firmware/*.json).
#
#   pnpm firmware:fetch                       # from https://raw.githubusercontent.com (pinned by commit SHA)
#   MESHCORE_DIR=~/src/MeshCore pnpm firmware:fetch   # from a local clone instead (git show <commit>:<path>)
#   pnpm firmware:fetch --check               # only verify an already-fetched tree
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
FW="$ROOT/docs/firmware"
REPO_URL="${MESHCORE_RAW_URL:-https://raw.githubusercontent.com/meshcore-dev/MeshCore}"

sha256() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$@"; else shasum -a 256 "$@"; fi
}

verify() {
  (cd "$FW" && sha256 -c --quiet SHA256SUMS) || {
    echo "fetch-firmware: checksum mismatch against docs/firmware/SHA256SUMS" >&2
    exit 1
  }
  echo "fetch-firmware: $(grep -c . "$FW/SHA256SUMS") files match docs/firmware/SHA256SUMS"
}

if [[ "${1:-}" == "--check" ]]; then
  verify
  exit 0
fi

if [[ -n "${MESHCORE_DIR:-}" ]]; then
  echo "fetch-firmware: reading from local clone $MESHCORE_DIR"
else
  echo "fetch-firmware: downloading from $REPO_URL"
fi

count=0
while IFS=$'\t' read -r local commit upstream; do
  [[ -z "$local" || "$local" == \#* ]] && continue
  dest="$FW/$local"
  mkdir -p "$(dirname "$dest")"
  tmp="$dest.tmp"
  if [[ -n "${MESHCORE_DIR:-}" ]]; then
    git -C "$MESHCORE_DIR" show "$commit:$upstream" >"$tmp"
  else
    curl -fsSL --retry 3 -o "$tmp" "$REPO_URL/$commit/$upstream"
  fi
  mv "$tmp" "$dest"
  count=$((count + 1))
done <"$FW/sources.tsv"

echo "fetch-firmware: wrote $count files under docs/firmware/"
verify
