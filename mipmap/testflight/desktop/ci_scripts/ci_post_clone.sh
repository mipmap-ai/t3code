#!/bin/bash
# Xcode Cloud builds its own checkout. Keep the toolchain and build evidence outside the source.
set -eo pipefail
project="$(cd "$(dirname "$0")/.." && pwd -P)"
platform=desktop
work="$(mktemp -d "${TMPDIR:-/tmp}/ultra-xcode.XXXXXXXX")"
trap 'rm -rf "$work"' EXIT
tools="$work/tools"
source "$project/../cloud-tools.sh"
if ! command -v cargo >/dev/null || ! command -v rustc >/dev/null; then
  brew install rust
  export PATH="$(brew --prefix rust)/bin:$PATH"
fi
python3.13 -B -m mipmap.testflight.desktop.prepare "$work"
