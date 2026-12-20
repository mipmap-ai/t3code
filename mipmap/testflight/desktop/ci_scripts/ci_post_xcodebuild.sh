#!/bin/bash
# Check what Xcode actually archived. This step never exports or uploads a build.
set -euo pipefail
[[ "$CI_XCODEBUILD_ACTION" == archive ]] || exit 0
[[ "$CI_XCODEBUILD_EXIT_CODE" == 0 ]] || exit "$CI_XCODEBUILD_EXIT_CODE"
root="$(cd "$(dirname "$0")/.." && pwd -P)"
/usr/bin/python3 -B "$root/check-metadata.py" "$CI_ARCHIVE_PATH/Products/Applications/Ultra Code.app"
exec /usr/bin/python3 -B "$root/check-signatures.py" "$CI_ARCHIVE_PATH" "$ULTRA_SIGNING_TEAM_ID" "$CI_BUILD_NUMBER"
