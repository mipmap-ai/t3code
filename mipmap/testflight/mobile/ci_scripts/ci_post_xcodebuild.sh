#!/bin/bash
set -euo pipefail
[[ "$CI_XCODEBUILD_ACTION" == archive ]] || exit 0
[[ "$CI_XCODEBUILD_EXIT_CODE" == 0 ]] || exit "$CI_XCODEBUILD_EXIT_CODE"
cd "$CI_PRIMARY_REPOSITORY_PATH"
if ! command -v python3.13 >/dev/null; then
  export PATH="$(brew --prefix python@3.13)/bin:$PATH"
fi
exec python3.13 -B -m mipmap.testflight.mobile.check_archive
