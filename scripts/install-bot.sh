#!/usr/bin/env bash
# Install the bot package itself, pinned when the action ref is a release.
set -euo pipefail

# `github.action_ref` is a git ref (v0), not an npm version, so it must not be
# passed to npm. Only an exact semver ref is meaningful here.
VERSION="${INPUT_VERSION:-latest}"
if [ "${VERSION}" = "latest" ] && [[ "${ACTION_REF:-}" =~ ^v?[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  VERSION="${ACTION_REF#v}"
fi

echo "→ installing @eduardo191labs/opencode-actions@$VERSION (ref ${ACTION_REF:-none})"

# `@latest` is a floating tag behind a CDN, and the CDN answered with the
# previous release minutes after a publish. That is how a fix already on npm was
# not the one that ran. An exact version is cached by content, so pinning it
# removes the lag; `latest` still retries while propagation catches up.
install() {
  npm install --prefix "$RUNNER_TEMP/opencode-actions" \
    "@eduardo191labs/opencode-actions@$VERSION" --no-audit --no-fund \
    --prefer-online --loglevel=error
}

if ! install 2>/dev/null; then
  ATTEMPT=1
  until install; do
    if [ "$ATTEMPT" -ge 5 ]; then
      echo "::error::could not install @eduardo191labs/opencode-actions@$VERSION after $ATTEMPT attempts"
      exit 1
    fi
    echo "  attempt $ATTEMPT failed; retrying in 15s"
    ATTEMPT=$((ATTEMPT + 1))
    sleep 15
  done
fi

node -e '
  const pkg = require(process.env.RUNNER_TEMP + "/opencode-actions/node_modules/@eduardo191labs/opencode-actions/package.json");
  console.log("installed", pkg.name, pkg.version);
'
