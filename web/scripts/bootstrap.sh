#!/usr/bin/env bash
# Create the dashboard's resources and print the values `wrangler.toml` needs.
#
# Run once, before the first deploy. It is idempotent: a second run reports what
# already exists instead of failing, because the common case is running it again
# after half of it worked.
#
# Everything here is on the free plan. D1 gives 5 GB and 100,000 writes a day; the
# Durable Object is SQLite-backed and hibernates when idle, so a room that nobody
# is watching costs nothing.

set -euo pipefail

ACCOUNT="${CLOUDFLARE_ACCOUNT_ID:?set CLOUDFLARE_ACCOUNT_ID}"
API="https://api.cloudflare.com/client/v4"
DB_NAME="opencode-web"

say() { printf '\033[1m%s\033[0m\n' "$*"; }
warn() { printf '\033[33m%s\033[0m\n' "$*"; }

cf() {
  local method="$1" path="$2"
  shift 2
  curl -sS -X "$method" "$API$path" \
    -H "Authorization: Bearer ${CLOUDFLARE_API_TOKEN:?set CLOUDFLARE_API_TOKEN}" \
    -H "Content-Type: application/json" "$@"
}

# ------------------------------------------------------------------- D1
say "→ D1"
existing="$(cf GET "/accounts/$ACCOUNT/d1/database")"
db_id="$(printf '%s' "$existing" | python3 -c "
import json,sys
data = json.load(sys.stdin)
for db in data.get('result') or []:
    if db.get('name') == '$DB_NAME':
        print(db['uuid']); break
")"

if [ -n "${db_id:-}" ]; then
  printf '  %s already exists: %s\n' "$DB_NAME" "$db_id"
else
  created="$(cf POST "/accounts/$ACCOUNT/d1/database" --data "{\"name\":\"$DB_NAME\"}")"
  db_id="$(printf '%s' "$created" | python3 -c "import json,sys; print((json.load(sys.stdin).get('result') or {}).get('uuid',''))")"
  if [ -z "$db_id" ]; then
    printf '%s\n' "$created" | head -20
    warn "could not create the database"
    exit 1
  fi
  printf '  created %s: %s\n' "$DB_NAME" "$db_id"
fi

# ------------------------------------------------------------------- R2
# Archive, not the live path. Free plan: 10 GB and a million writes a month.
say "→ R2"
if cf GET "/accounts/$ACCOUNT/r2/buckets" | python3 -c "
import json,sys
names = [b['name'] for b in (json.load(sys.stdin).get('result') or {}).get('buckets', [])]
sys.exit(0 if 'opencode-archive' in names else 1)
"; then
  echo "  opencode-archive already exists"
else
  cf POST "/accounts/$ACCOUNT/r2/buckets" --data '{"name":"opencode-archive"}' >/dev/null
  echo "  created opencode-archive"
fi

# ------------------------------------------------------------------- summary
cat <<EOF

Next, in this order:

  1. Put the database id into web/wrangler.toml:

       database_id = "$db_id"

  2. Set the client id (Settings → Developer settings → GitHub Apps →
     opencode-actions-bot-new → About → Client ID):

       GITHUB_CLIENT_ID = "Iv23li8leu9yNf9UIIh1"

  3. Add the callback URL in the app's settings — the OAuth login does not work
     without it, and GitHub's error names neither the URL nor the missing entry:

       https://<your-domain>/api/auth/callback

  4. Generate the two secrets and store them:

       openssl rand -hex 32     # SESSION_SECRET
       openssl rand -hex 32     # TRACE_SECRET

       npx wrangler secret put GITHUB_CLIENT_SECRET
       npx wrangler secret put SESSION_SECRET
       npx wrangler secret put TRACE_SECRET

  5. Apply the schema:

       npx wrangler d1 migrations apply $DB_NAME --remote

  6. Give the workflow the same TRACE_SECRET, plus the dashboard URL:

       secrets.OPENCODE_DASHBOARD_SECRET   = the TRACE_SECRET value
       secrets.OPENCODE_DASHBOARD_URL      = https://<your-domain>

  7. Deploy:

       npm run deploy

The client secret is generated in the app's settings ("Generate a new client
secret"). GitHub shows it once; there is no API to read it back.
EOF
