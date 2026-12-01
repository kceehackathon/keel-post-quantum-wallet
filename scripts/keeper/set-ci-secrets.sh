#!/usr/bin/env bash
# Copies the four Diana TESTNET account values the scheduled keeper needs (.github/workflows/keeper.yml) from the
# git-ignored .env.local and .env.live into this repository's GitHub Actions secrets. Values are piped to `gh`,
# which encrypts them before upload; nothing is printed.
#   bash scripts/keeper/set-ci-secrets.sh <owner/repo>
set -euo pipefail
repo="${1:?usage: set-ci-secrets.sh <owner/repo>}"
root="$(cd "$(dirname "$0")/../.." && pwd)"
put() { # name, file
  local v
  v="$(grep -E "^$1=" "$2" | tail -n 1 | cut -d= -f2- | tr -d '\r')"
  [ -n "$v" ] || { echo "missing $1 in $2" >&2; exit 1; }
  printf '%s' "$v" | gh secret set "$1" --repo "$repo" >/dev/null
  echo "set $1"
}
put DIANA_PRIVATE_KEY "$root/.env.local"
put DIANA_MLDSA_SEED "$root/.env.local"
put LIVE_KEEPER_PK "$root/.env.live"
put LIVE_KEEPER_SEED "$root/.env.live"
echo "done"
