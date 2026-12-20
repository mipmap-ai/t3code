#!/bin/bash
set -eo pipefail
project="$(cd "$(dirname "$0")/.." && pwd -P)"
platform=mobile
tools="$project/.work"
[[ "${ULTRA_IOS_NOTIFICATION_EXTENSION:-}" =~ ^[01]$ ]] || { echo "Specify the notification extension setting." >&2; exit 1; }
if [[ ! -s "$project/UltraMobile.xcworkspace/xcshareddata/swiftpm/Package.resolved" ]]; then
  echo "Missing UltraMobile Swift package lockfile. Resolve the workspace dependencies and commit Package.resolved." >&2
  exit 1
fi
source "$project/../cloud-tools.sh"
if ! command -v pod >/dev/null; then
  brew install cocoapods
fi
python3.13 -B -m mipmap.testflight.mobile.prepare
