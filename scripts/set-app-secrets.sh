#!/usr/bin/env bash
# Pushes the app id and private key to every repository the app can reach.
#
# The value is read straight from the file into `gh secret set`, which takes it
# on stdin: it never appears on the command line, in `ps`, or in the output.
set -euo pipefail

KEY_FILE="${HOME}/.config/opencode/app-opencode-actions-bot-new.pem"
APP_ID="5976398"
OWNER="eduardo191-star"

[ -s "$KEY_FILE" ] || { echo "missing key: $KEY_FILE"; exit 1; }

SKIP="opencode-bot-config"

# `/installation/repositories` only answers to an installation token, so one is
# minted here from the app JWT rather than reusing the personal token.
repos=$(node "$(dirname "$0")/app-repos.cjs" "$KEY_FILE" "$APP_ID")

printf '%s\n' "$repos" | while read -r repo; do
  [ -n "$repo" ] || continue
  case " $SKIP " in *" $repo "*) echo "· $repo: skipped"; continue;; esac

  gh secret set OPENCODE_APP_ID -R "${OWNER}/${repo}" -b "$APP_ID" >/dev/null 2>&1 \
    && gh secret set OPENCODE_APP_PRIVATE_KEY -R "${OWNER}/${repo}" < "$KEY_FILE" >/dev/null 2>&1 \
    && echo "✓ $repo" \
    || echo "✗ $repo"
done
