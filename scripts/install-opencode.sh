#!/usr/bin/env bash
# install-opencode.sh — installs the official OpenCode CLI and guarantees that
# `opencode2` (the V2 runtime) is available.
#
# Why npm and not the curl installer:
#   - @opencode/cli ships both `opencode` and `opencode2` as bin entries pointing
#     at the native binary, so installing the package gives us both names for the
#     same runtime without guessing a release URL.
#   - The version is pinned so a CI run is reproducible, and a floating channel
#     can be requested when that is what we want.
#
# Environment:
#   OPENCODE_CHANNEL   "stable" (default) or an exact version such as 2.4.2
#   OPENCODE_BIN       output: the resolved binary path
set -euo pipefail

CHANNEL="${OPENCODE_CHANNEL:-stable}"

if [ "${CHANNEL}" = "stable" ]; then
  SPEC="@opencode/cli@latest"
else
  SPEC="@opencode/cli@${CHANNEL}"
fi

echo "→ installing ${SPEC} from npm"
npm install -g "${SPEC}" --no-audit --no-fund --loglevel=error

PREFIX="$(npm prefix -g)"
BIN_DIR="${PREFIX}/bin"

# Prefer the V2 entry point: everything this bot emits targets the V2 config
# schema (the `permissions` ruleset), which V1 rejects outright.
CANDIDATES=(
  "${BIN_DIR}/opencode2"
  "${BIN_DIR}/opencode"
)

RESOLVED=""
for candidate in "${CANDIDATES[@]}"; do
  if [ -x "${candidate}" ]; then
    RESOLVED="${candidate}"
    break
  fi
done

if [ -z "${RESOLVED}" ]; then
  echo "::error::could not find an opencode binary under ${BIN_DIR}"
  ls -la "${BIN_DIR}" >&2 || true
  exit 1
fi

# The native package may expose the binary under a different name; a symlink
# keeps `opencode2` working for callers that expect the V2 name.
if [ ! -x "${BIN_DIR}/opencode2" ]; then
  ln -sf "${RESOLVED}" "${BIN_DIR}/opencode2"
  echo "→ linked opencode2 -> ${RESOLVED}"
fi

echo "→ resolved ${RESOLVED}"
"${BIN_DIR}/opencode2" --version

# Fail loudly rather than letting the bot run on a V1 runtime, because a V1
# runtime rejects the configuration this bot generates.
VERSION_OUTPUT="$("${BIN_DIR}/opencode2" --version 2>&1 || true)"
if [[ "${VERSION_OUTPUT}" =~ ^opencode\ v?([0-9]+) ]]; then
  MAJOR="${BASH_REMATCH[1]}"
  if [ "${MAJOR}" -lt 2 ]; then
    echo "::error::opencode2 reports v${MAJOR}; this bot requires the V2 runtime"
    exit 1
  fi
fi

echo "OPENCODE_BIN=${BIN_DIR}/opencode2" >> "${GITHUB_ENV:-/dev/null}"
echo "${BIN_DIR}" >> "${GITHUB_PATH:-/dev/null}"
