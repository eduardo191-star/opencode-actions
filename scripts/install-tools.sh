#!/usr/bin/env bash
# Install the MCP servers and ripgrep once, before the first tool call.
set -euo pipefail

# Outside the checkout on purpose: this is runner state, and anything written
# inside the workspace is a file the agent could commit.
STATE="${RUNNER_TEMP}/opencode-mcp"
mkdir -p "$STATE"

# A cold `npx -y` download can outlast the MCP startup timeout and looks like a
# server that failed to connect. The memory server also writes its graph here,
# and does not create the directory itself.
cd "$STATE"
echo '{"name":"opencode-state","private":true}' > package.json
npm install --no-audit --no-fund --silent --loglevel=error \
  @modelcontextprotocol/server-filesystem@2.4.1 \
  @modelcontextprotocol/server-sequential-thinking@2.2.0 \
  @modelcontextprotocol/server-memory@2.2.2

# ripgrep is what `grep` and `search_files` reach for. It ships on the runner
# image; install it where it is missing rather than letting the agent discover a
# broken search in the middle of a task.
command -v rg >/dev/null || { sudo apt-get update -qq && sudo apt-get install -y -qq ripgrep; }

echo "rg: $(rg --version | head -1)"
echo "mcp: installed under $STATE/node_modules"
echo "OPENCODE_MCP_DIR=$STATE" >> "$GITHUB_ENV"
