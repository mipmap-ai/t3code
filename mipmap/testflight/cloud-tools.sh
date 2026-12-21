#!/bin/bash
# Sourced by each Ultra post-clone script. Install into the job's disposable tool directory.
set -eo pipefail
cd "${CI_PRIMARY_REPOSITORY_PATH:?Missing the Xcode Cloud checkout}"
[[ "$project" == "$(pwd -P)/mipmap/testflight/$platform" ]] || { echo "Wrong source checkout" >&2; exit 1; }
[[ $(uname -m) == arm64 ]] || { echo "This archive requires Apple Silicon." >&2; exit 1; }
if [[ "$platform" != verification && ! ${ULTRA_SIGNING_TEAM_ID:-} =~ ^[A-Z0-9]{10}$ ]]; then
  echo "Set ULTRA_SIGNING_TEAM_ID to the Apple Developer Team ID." >&2
  exit 1
fi
if [[ ! ${CI_BUILD_NUMBER:-} =~ ^[1-9][0-9]*$ ]]; then
  echo "Expected a positive Xcode Cloud build number." >&2
  exit 1
fi
# A PR checkout can be a synthetic merge. Verification checks both parents.
if [[ "$platform" == verification && -n ${CI_PULL_REQUEST_NUMBER:-} ]]; then
  [[ "${CI_PULL_REQUEST_TARGET_BRANCH:?}" == ultra && "${CI_PULL_REQUEST_TARGET_REPO:?}" == mipmap-ai/t3code ]]
elif [[ "$(git rev-parse HEAD)" != "$(printf '%s' "${CI_COMMIT:?Missing CI_COMMIT}" | tr A-F a-f)" ]]; then
  echo "The checkout does not match CI_COMMIT." >&2
  exit 1
fi
echo "Preparing Ultra $platform at $CI_COMMIT for build $CI_BUILD_NUMBER"
export CSC_IDENTITY_AUTO_DISCOVERY=false GIT_TERMINAL_PROMPT=0
export HOMEBREW_NO_AUTO_UPDATE=1 HOMEBREW_NO_INSTALL_CLEANUP=1
if ! command -v python3.13 >/dev/null; then
  brew install python@3.13
  export PATH="$(brew --prefix python@3.13)/bin:$PATH"
fi
(
  mkdir "$tools"
  cd "$tools"
  curl --fail --location --retry 3 -o node.tar.gz https://nodejs.org/dist/v26.14.0/node-v26.14.0-darwin-arm64.tar.gz
  echo '1c65aaa7d4f1a86e3448f09c536ea45f6e23e2ef472390eee080e9a8deb9a1fe  node.tar.gz' | shasum -a 256 -c -
  tar -xzf node.tar.gz --strip-components=1
  rm node.tar.gz
)
export PATH="$tools/bin:$PATH"
test "$(node -p 'process.versions.node')" = "$(node -p 'require("./package.json").engines.node')"
npm install --global --prefix "$tools" pnpm@12.26.0
test "pnpm@$(pnpm --version)" = "$(node -p 'require("./package.json").packageManager')"
pnpm install --frozen-lockfile
export PATH="$PWD/node_modules/.bin:$PATH"
test -x "$PWD/node_modules/.bin/vp"
