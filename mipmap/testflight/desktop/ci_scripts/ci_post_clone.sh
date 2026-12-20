#!/bin/bash
# Build the checkout selected by Xcode Cloud. Never fetch a second source revision.
set -eo pipefail
project="$(cd "$(dirname "$0")/.." && pwd -P)"
cd "${CI_PRIMARY_REPOSITORY_PATH:?Missing the Xcode Cloud checkout}"
[[ "$project" == "$(pwd -P)/mipmap/testflight/desktop" ]] || { echo "Wrong source checkout" >&2; exit 1; }
[[ $(uname -m) == arm64 ]] || { echo "This archive requires Apple Silicon." >&2; exit 1; }
if [[ ! ${ULTRA_SIGNING_TEAM_ID:-} =~ ^[A-Z0-9]{10}$ ]]; then
  echo "Set ULTRA_SIGNING_TEAM_ID to the 10-character Team ID on the Mac distribution profile." >&2
  exit 1
fi
if [[ ! ${CI_BUILD_NUMBER:-} =~ ^[1-9][0-9]*$ ]]; then
  echo "Expected a positive Xcode Cloud build number." >&2
  exit 1
fi
if [[ "$(git rev-parse HEAD)" != "$(printf '%s' "${CI_COMMIT:?Missing CI_COMMIT}" | tr A-F a-f)" ]]; then
  echo "The checkout does not match CI_COMMIT." >&2
  exit 1
fi
echo "Preparing Ultra desktop at $CI_COMMIT for build $CI_BUILD_NUMBER"
export CSC_IDENTITY_AUTO_DISCOVERY=false GIT_TERMINAL_PROMPT=0
export HOMEBREW_NO_AUTO_UPDATE=1 HOMEBREW_NO_INSTALL_CLEANUP=1
work="$(mktemp -d "${TMPDIR:-/tmp}/ultra-xcode.XXXXXXXX")"
trap 'rm -rf "$work"' EXIT

if ! command -v python3.13 >/dev/null; then
  brew install python@3.13
  export PATH="$(brew --prefix python@3.13)/bin:$PATH"
fi
if ! command -v cargo >/dev/null || ! command -v rustc >/dev/null; then
  brew install rust
  export PATH="$(brew --prefix rust)/bin:$PATH"
fi

(
  cd "$work"
  mkdir tools
  curl --fail --location --retry 3 -o node.tar.gz https://nodejs.org/dist/v26.14.0/node-v26.14.0-darwin-arm64.tar.gz
  echo '1c65aaa7d4f1a86e3448f09c536ea45f6e23e2ef472390eee080e9a8deb9a1fe  node.tar.gz' | shasum -a 256 -c -
  tar -xzf node.tar.gz -C tools --strip-components=1
)
export PATH="$work/tools/bin:$PATH"
test "$(node -p 'process.versions.node')" = "$(node -p 'require("./package.json").engines.node')"
npm install --global --prefix "$work/tools" pnpm@12.26.0
test "pnpm@$(pnpm --version)" = "$(node -p 'require("./package.json").packageManager')"
pnpm install --frozen-lockfile
# build-desktop-artifact.ts spawns vp directly, outside a package manager.
export PATH="$PWD/node_modules/.bin:$PATH"
test -x "$PWD/node_modules/.bin/vp"
python3.13 -B -m mipmap.testflight.desktop.prepare "$work"
