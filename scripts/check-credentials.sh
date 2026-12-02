#!/usr/bin/env bash
# Report which known provider variables are present without printing values.
set -euo pipefail

for name in FREEPI_JWT ANTHROPIC_API_KEY OPENAI_API_KEY OPENROUTER_API_KEY; do
  if [ -n "${!name:-}" ]; then echo "✓ $name is set"; else echo "· $name is not set"; fi
done
