#!/usr/bin/env bash
# Install & enable the verin-lang.org WASM server as a systemd service
# and optionally attach a Cloudflare Tunnel (Option A: zero open firewall ports).
#
# Usage:
#   sudo ./website/deploy/setup-cloudflare-tunnel.sh [CLOUDFLARE_TUNNEL_TOKEN]
set -euo pipefail

if [[ "${EUID}" -ne 0 ]]; then
  echo "Please run with sudo: sudo $0 [CLOUDFLARE_TUNNEL_TOKEN]" >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "${SCRIPT_DIR}/../.." && pwd)"
TOKEN="${1:-${CLOUDFLARE_TUNNEL_TOKEN:-}}"

echo "==> 1. Ensuring website/dist/ is freshly built..."
sudo -u visionik /usr/bin/node "${REPO_DIR}/website/build.ts"

echo "==> 2. Installing systemd unit verin-web.service..."
if systemctl is-active --quiet statescript-web 2>/dev/null; then
  systemctl disable --now statescript-web || true
fi
install -m 0644 "${SCRIPT_DIR}/verin-web.service" /etc/systemd/system/verin-web.service
systemctl daemon-reload

# Stop any ad-hoc server process holding port 8080 before systemd takes over
if pkill -f "node.*(website/serve\.ts|src/cli\.ts serve)" 2>/dev/null; then
  sleep 1
fi

systemctl enable --now verin-web.service
sleep 2

echo "==> 3. Verifying local Verin WASM origin on http://127.0.0.1:8080..."
curl -fsS http://127.0.0.1:8080/health && echo ""
systemctl --no-pager --lines=5 status verin-web.service

echo "==> 4. Installing cloudflared (if missing)..."
if ! command -v cloudflared >/dev/null 2>&1; then
  ARCH="$(dpkg --print-architecture)"
  TMP_DEB="$(mktemp /tmp/cloudflared-XXXXXX.deb)"
  trap 'rm -f "${TMP_DEB}"' EXIT
  curl -fsSL "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-${ARCH}.deb" -o "${TMP_DEB}"
  dpkg -i "${TMP_DEB}"
fi
cloudflared --version

if [[ -n "${TOKEN}" ]]; then
  echo "==> 5. Installing & starting cloudflared tunnel service..."
  cloudflared service uninstall >/dev/null 2>&1 || true
  cloudflared service install "${TOKEN}"
  systemctl enable --now cloudflared
  echo ""
  echo "Done! Both verin-web and cloudflared are running."
  echo "In Cloudflare Zero Trust -> Networks -> Tunnels -> Public Hostname, point:"
  echo "  verin-lang.org -> HTTP -> http://127.0.0.1:8080"
else
  echo ""
  echo "verin-web.service is live and cloudflared is installed."
  echo "Next: create a Tunnel in Cloudflare Zero Trust (Networks -> Tunnels),"
  echo "copy its token, and run:"
  echo "  sudo cloudflared service install <YOUR_TUNNEL_TOKEN>"
  echo "Then add a Public Hostname:"
  echo "  verin-lang.org -> HTTP -> http://127.0.0.1:8080"
fi
