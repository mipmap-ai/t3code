#!/bin/bash
# The verification workflow has no signing team, archive or distribution step.
set -eo pipefail
project="$(cd "$(dirname "$0")/.." && pwd -P)"
platform=verification
work="$(mktemp -d "${TMPDIR:-/tmp}/ultra-verification.XXXXXXXX")"
trap 'rm -rf "$work"' EXIT
tools="$work/tools"
rm -f "$project/.work/verified"
source "$project/../cloud-tools.sh"
python3.13 -B -m mipmap.testflight.verification.check "$work"
