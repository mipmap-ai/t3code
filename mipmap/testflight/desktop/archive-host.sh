#!/bin/bash
# Include the verified server channel in the Xcode archive, outside the signed application.
set -euo pipefail
src="${SRCROOT:?}/.work/UltraHost.tar.gz"
archive="${ARCHIVE_PATH:?Missing archive path}"
test -s "$src"
test -d "$archive/Products/Applications/Ultra Code.app"
install -m 600 "$src" "$archive/UltraHost.tar.gz"
