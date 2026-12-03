#!/usr/bin/env bash
# Build CLI + website/dist, perform a zero-downtime Full-LTO LLVM upgrade of
# the live verin-web native durable service, and verify local + public routes.
#
# Usage (from any directory):
#   /home/visionik/projects/statescript/website/deploy/deploy.sh
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "${SCRIPT_DIR}/../.." && pwd)"
NODE_BIN="$(command -v node)"
STATE_DIR="/var/lib/verin-web"
APP_USER="${SUDO_USER:-$(id -un)}"

run_as_app_user() {
  if [[ "${EUID}" -eq 0 ]]; then
    sudo -u "${APP_USER}" "$@"
  else
    "$@"
  fi
}

run_as_root() {
  if [[ "${EUID}" -eq 0 ]]; then
    "$@"
  else
    sudo "$@"
  fi
}

cd "${REPO_DIR}"

echo "==> [1/4] Building Verin CLI (dist/)..."
run_as_app_user npm run build

echo "==> [2/4] Rebuilding static site (website/dist/)..."
run_as_app_user "${NODE_BIN}" "${REPO_DIR}/website/build.ts"

echo "==> [3/4] Upgrading native Full-LTO LLVM verin-web service (zero-downtime)..."
if [[ -f "${STATE_DIR}/deploy.json" ]]; then
  run_as_root "${NODE_BIN}" "${REPO_DIR}/dist/cli.js" service upgrade verin-web \
    "${REPO_DIR}/website/native-server.verin" \
    --listen 0.0.0.0:8080 \
    --root "${REPO_DIR}/website/dist" \
    --idle-timeout 1m \
    --lto full \
    --when-idle \
    --system
else
  run_as_root "${NODE_BIN}" "${REPO_DIR}/dist/cli.js" service install \
    "${REPO_DIR}/website/native-server.verin" \
    --name verin-web \
    --listen 0.0.0.0:8080 \
    --root "${REPO_DIR}/website/dist" \
    --idle-timeout 1m \
    --user "${APP_USER}" \
    --lto full \
    --system
fi

echo "==> [4/4] Verifying live origin and public verin-lang.org..."
"${NODE_BIN}" "${REPO_DIR}/dist/cli.js" service status verin-web --system

check_http_200() {
  local url="$1"
  shift
  local code
  code="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 10 "$@" "${url}")"
  if [[ "${code}" != "200" ]]; then
    echo "FAIL: ${url} returned HTTP ${code}" >&2
    exit 1
  fi
  echo "  OK  200  ${url} $*"
}

check_http_200 "http://127.0.0.1:8080/health"
check_http_200 "http://127.0.0.1:8080/"
check_http_200 "http://127.0.0.1:8080/tutorial"
check_http_200 "http://127.0.0.1:8080/tutorial/"
check_http_200 "http://127.0.0.1:8080/tutorial" -H "Accept: text/markdown"
check_http_200 "http://127.0.0.1:8080/playground"
check_http_200 "https://verin-lang.org/"
check_http_200 "https://verin-lang.org/tutorial"

echo ""
echo "Live /api/stats summary:"
curl -fsS --max-time 5 http://127.0.0.1:8080/api/stats | "${NODE_BIN}" -e '
  const s = JSON.parse(require("fs").readFileSync(0, "utf8"));
  console.log(JSON.stringify({
    engine: s.engine,
    version: s.version,
    pid: s.pid,
    rssMb: Number(((s.rssBytes || 0) / (1024 * 1024)).toFixed(2)),
    requests: s.requests,
    restarts: s.restarts
  }, null, 2));
'
echo ""
echo "Deploy complete."
