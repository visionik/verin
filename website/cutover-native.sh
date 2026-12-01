#!/usr/bin/env bash
set -euo pipefail

if [[ "${EUID}" -ne 0 ]]; then
  echo "Please run under sudo: sudo $0" >&2
  exit 1
fi

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "${REPO_DIR}"

STATE_DIR="/var/lib/verin-web"
SNAP_FILE="${STATE_DIR}/snapshot.json"
mkdir -p "${STATE_DIR}"

# 1. Seed a v1 snapshot from the currently running Node server (if no snapshot exists yet)
if [[ ! -s "${SNAP_FILE}" ]]; then
  echo "[1/4] Capturing live counters from http://127.0.0.1:8080/api/stats -> ${SNAP_FILE}"
  if LIVE_JSON="$(curl -fsS --max-time 3 http://127.0.0.1:8080/api/stats 2>/dev/null)"; then
    printf '%s' "${LIVE_JSON}" | node -e '
      const d = JSON.parse(require("fs").readFileSync(0, "utf8"));
      const t = d.traffic || {};
      const snap = {
        version: "v1",
        state: "serving",
        rootVars: {
          totalReqs: t.requestsServed || 0,
          totalH2: t.h2Requests || 0,
          totalH1: t.h1Requests || 0,
          totalBytesIn: t.bytesIn || 0,
          totalBytesOut: t.bytesOut || 0,
          connsTotal: t.connectionsTotal || 0,
          connsClosed: t.connectionsClosed || 0,
          h2Conns: t.h2Connections || 0,
          h1Conns: t.h1Connections || 0,
          errorsTotal: t.errorsTotal || 0
        }
      };
      process.stdout.write(JSON.stringify(snap, null, 2) + "\n");
    ' > "${SNAP_FILE}"
    chown visionik:visionik "${SNAP_FILE}"
    chmod 0600 "${SNAP_FILE}"
    echo "      Seeded snapshot:"
    cat "${SNAP_FILE}"
  else
    echo "      Warning: http://127.0.0.1:8080/api/stats not reachable; starting with fresh counters."
  fi
else
  echo "[1/4] Existing snapshot found at ${SNAP_FILE}; preserving it."
fi

# 2. Stop old Node verin-web.service so systemd can bind verin-web.socket on 0.0.0.0:8080
echo "[2/4] Stopping legacy verin-web.service..."
systemctl stop verin-web.service 2>/dev/null || true

# 3. Install (or upgrade if already installed) native durable service via `verin service`
echo "[3/4] Installing native LLVM durable verin-web service (0.0.0.0:8080, --idle-timeout 1m, --lto full)..."
if [[ -f "${STATE_DIR}/deploy.json" ]]; then
  node "${REPO_DIR}/dist/cli.js" service upgrade verin-web "${REPO_DIR}/website/native-server.verin" \
    --listen 0.0.0.0:8080 \
    --root "${REPO_DIR}/website/dist" \
    --idle-timeout 1m \
    --lto full \
    --system
else
  node "${REPO_DIR}/dist/cli.js" service install "${REPO_DIR}/website/native-server.verin" \
    --name verin-web \
    --listen 0.0.0.0:8080 \
    --root "${REPO_DIR}/website/dist" \
    --idle-timeout 1m \
    --user visionik \
    --lto full \
    --system
fi

# 4. Verify live health, socket activation, and migrated /api/stats
echo "[4/4] Verifying live native service..."
node "${REPO_DIR}/dist/cli.js" service status verin-web --system
echo ""
echo "Live /api/stats summary:"
curl -fsS --max-time 3 http://127.0.0.1:8080/api/stats | node -e '
  const s = JSON.parse(require("fs").readFileSync(0, "utf8"));
  console.log(JSON.stringify({
    engine: s.engine,
    version: s.version,
    pid: s.pid,
    rssMb: Number(((s.rssBytes || 0) / (1024 * 1024)).toFixed(2)),
    requests: s.requests,
    restarts: s.restarts,
    migratedFrom: s.durable?.migratedFrom
  }, null, 2));
'
echo ""
echo "Cutover complete! Future zero-downtime upgrades:"
echo "  sudo node ${REPO_DIR}/dist/cli.js service upgrade verin-web --when-idle --system"
