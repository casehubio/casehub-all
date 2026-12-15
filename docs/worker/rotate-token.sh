#!/usr/bin/env bash
# rotate-token.sh — safely rotate the casehub dashboard WRITE_TOKEN.
#
# Refuses to rotate if a CI build is in progress, because in-flight
# GitHub Actions jobs carry the old token and would be broken mid-build.
#
# Usage: bash rotate-token.sh
# Requires: gh, wrangler, python3

set -euo pipefail

REPO="casehubio/casehub-all"
WORKER_URL="https://casehub-ci-dashboard.casehub.workers.dev"

echo "Checking for in-progress CI builds..."

# Check the dashboard worker for a current build with no conclusion
BUILD_STATUS=$(curl -sf "$WORKER_URL/t/casehub-all/progress" | python3 -c "
import sys,json
d=json.load(sys.stdin)
cur=d.get('current',{}) or {}
run_id=cur.get('run_id')
conclusion=cur.get('conclusion')
if run_id and not conclusion:
    print(f'IN_PROGRESS:{run_id}')
else:
    print('IDLE')
" 2>/dev/null || echo "IDLE")

if [[ "$BUILD_STATUS" == IN_PROGRESS:* ]]; then
    RUN_ID="${BUILD_STATUS#IN_PROGRESS:}"
    echo "ERROR: Build #$RUN_ID is in progress. Refusing to rotate token."
    echo "       Wait for the build to finish, then retry."
    exit 1
fi

echo "No build in progress. Safe to rotate."

# Generate and apply new token
NEW_TOKEN=$(python3 -c 'import secrets; print(secrets.token_hex(32))')

echo "Rotating WRITE_TOKEN on casehub-ci-dashboard worker..."
echo "$NEW_TOKEN" | npx wrangler secret put WRITE_TOKEN --name casehub-ci-dashboard

echo "Syncing CI_DASHBOARD_TOKEN and DASHBOARD_TOKEN in $REPO..."
gh secret set CI_DASHBOARD_TOKEN --repo "$REPO" --body "$NEW_TOKEN"
gh secret set DASHBOARD_TOKEN --repo "$REPO" --body "$NEW_TOKEN"

# Persist token locally so visual tests can run without re-rotating.
# File is mode 600 — readable only by the owner.
TOKEN_FILE="$HOME/.casehub-write-token"
echo "$NEW_TOKEN" > "$TOKEN_FILE"
chmod 600 "$TOKEN_FILE"

echo ""
echo "Done. All three are now in sync."
echo "Token saved to $TOKEN_FILE for local test use."
echo "IMPORTANT: Wait ~10s for Cloudflare secret propagation before starting a build."
