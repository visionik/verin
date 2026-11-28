#!/usr/bin/env bash
# Rebuild statescript.org, update the systemd unit, restart statescript-web, and verify live.
# Safe to run from any directory:
#   sudo /home/visionik/projects/statescript/website/deploy/deploy.sh
set -euo pipefail

if [[ "${EUID}" -ne 0 ]]; then
  exec sudo "$0" "$@"
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "${SCRIPT_DIR}/../.." && pwd)"

echo "==> 1. Rebuilding website/dist/..."
sudo -u visionik /usr/bin/node "${REPO_DIR}/website/build.ts"

echo "==> 2. Installing systemd unit and restarting statescript-web..."
install -m 0644 "${SCRIPT_DIR}/statescript-web.service" /etc/systemd/system/statescript-web.service
systemctl daemon-reload
systemctl enable --now statescript-web
systemctl restart statescript-web

echo "==> 3. Verifying live origin..."
for _ in 1 2 3 4 5; do
  if curl -fsS http://127.0.0.1:8080/health >/dev/null 2>&1; then
    break
  fi
  sleep 1
done

curl -fsS http://127.0.0.1:8080/health && echo ""
curl -fsS http://127.0.0.1:8080/api/stats | head -c 260 && echo "..."
systemctl --no-pager --lines=5 status statescript-web
