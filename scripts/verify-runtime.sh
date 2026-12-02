#!/usr/bin/env bash
# Fail before the bot runs if the V2 runtime is not the one that was installed.
# The generated configuration uses the V2 permissions ruleset, which a V1
# runtime rejects, so a silent fallback would look like a broken bot.
set -euo pipefail

echo "opencode2: $("${OPENCODE_BIN}" --version)"
"${OPENCODE_BIN}" --version | grep -Eq 'v?2\.' \
  || { echo "::error::expected OpenCode V2, got $("${OPENCODE_BIN}" --version)"; exit 1; }
