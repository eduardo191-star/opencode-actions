#!/usr/bin/env bash
# Run the bot and publish its machine-readable result as step outputs.
set -euo pipefail

ARGS=()
if [ -n "${OPENCODE_ACTIONS_EVENT:-}" ]; then ARGS+=(--event "$OPENCODE_ACTIONS_EVENT"); fi
if [ -n "${INPUT_CONFIG:-}" ]; then ARGS+=(--config "$INPUT_CONFIG"); fi
if [ -n "${OPENCODE_ACTIONS_CONFIG_REPO:-}" ]; then ARGS+=(--config-repo "$OPENCODE_ACTIONS_CONFIG_REPO"); fi
if [ -n "${OPENCODE_ACTIONS_CONFIG_REF:-}" ]; then ARGS+=(--config-ref "$OPENCODE_ACTIONS_CONFIG_REF"); fi
if [ -n "${INPUT_MODE:-}" ]; then ARGS+=(--mode "$INPUT_MODE"); fi
if [ -n "${INPUT_PR:-}" ]; then ARGS+=(--pr "$INPUT_PR"); fi
if [ -n "${INPUT_ISSUE:-}" ]; then ARGS+=(--issue "$INPUT_ISSUE"); fi
if [ -n "${INPUT_RUN_ID:-}" ]; then ARGS+=(--run-id "$INPUT_RUN_ID"); fi
if [ -n "${INPUT_PAYLOAD:-}" ]; then ARGS+=(--payload "$INPUT_PAYLOAD"); fi
if [ "${INPUT_DRY_RUN:-false}" = "true" ]; then ARGS+=(--dry-run); fi

BIN="$RUNNER_TEMP/opencode-actions/node_modules/@eduardo191labs/opencode-actions/dist/cli.js"

# stdout is the machine-readable result and stderr is the live log, so they
# cannot share a pipe. Writing stderr straight to the job's own stderr is what
# makes the run visible while it happens: buffering it to a file and printing it
# at the end gives a blank log for minutes, which is indistinguishable from a
# hang.
set +e
OUTPUT=$(node "$BIN" "${ARGS[@]}")
STATUS=$?
set -e

echo "result<<__EOF__" >> "$GITHUB_OUTPUT"
echo "$OUTPUT" >> "$GITHUB_OUTPUT"
echo "__EOF__" >> "$GITHUB_OUTPUT"

echo "$OUTPUT" | node -e '
  let data = "";
  process.stdin.on("data", (chunk) => (data += chunk));
  process.stdin.on("end", () => {
    try {
      const parsed = JSON.parse(data);
      const out = [];
      if (parsed.posted) out.push("verdict=" + parsed.posted);
      if (parsed.review?.findings) out.push("findings=" + parsed.review.findings.length);
      if (parsed.pr) out.push("pr=" + parsed.pr);
      if (out.length) process.stdout.write(out.join("\n") + "\n");
    } catch {}
  });
' >> "$GITHUB_OUTPUT"

if [ "${INPUT_SUMMARY:-true}" = "true" ]; then
  node "$RUNNER_TEMP/opencode-actions/node_modules/@eduardo191labs/opencode-actions/dist/summary.js" "$OUTPUT" || true
fi

exit $STATUS
