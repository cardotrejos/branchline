#!/bin/sh
set -eu
# Native Workers Builds adapter. Never deploy using a workstation profile.
test "${WORKERS_CI:-}" = 1 || { echo 'Use the Deploy to Cloudflare button or the Branchline installer.' >&2; exit 1; }
name=$(node -p "process.env.WRANGLER_CI_OVERRIDE_NAME || JSON.parse(require('node:fs').readFileSync('wrangler.jsonc','utf8')).name")
case "$name" in
  branchline-studio|branchline-runner|branchline-recovery-*|branchline-oss*|'') echo 'Choose a new, separate Worker name.' >&2; exit 1;;
esac
sh unpack.sh
exec wrangler deploy --name "$name"
