#!/bin/bash
# Xcode processes the original Info.plist and owns signing of the outer bundle.
set -euo pipefail
src="$SRCROOT/.work/Payload.app/Contents"
dst="$TARGET_BUILD_DIR/$CONTENTS_FOLDER_PATH"
test -x "$src/MacOS/$EXECUTABLE_NAME"
test "$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$src/Info.plist")" = "$PRODUCT_BUNDLE_IDENTIFIER"
if [[ -z "${DEVELOPMENT_TEAM:-}" || "$(/usr/libexec/PlistBuddy -c 'Print :ElectronTeamID' "$src/Info.plist")" != "$DEVELOPMENT_TEAM" ]]; then
  echo "The staged Electron app and the Xcode target need the same signing Team ID." >&2
  exit 1
fi
mkdir -p "$dst"
for item in "$src"/*; do
  name=$(basename "$item")
  case "$name" in Info.plist|_CodeSignature|embedded.provisionprofile|PkgInfo) continue ;; esac
  ditto "$item" "$dst/$name"
done
test -x "$dst/MacOS/$EXECUTABLE_NAME"
test -f "$dst/Resources/app.asar"
if [[ "${CODE_SIGNING_ALLOWED:-NO}" == YES ]]; then
  /usr/bin/python3 -B "$SRCROOT/sign-nested.py" "$dst" "$SRCROOT/.work/entitlements"
fi
