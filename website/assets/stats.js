// Live Telemetry Dashboard for statescript.org (/stats) — polls /api/stats from the running StateScript WASM server.
(() => {
  const $ = (id) => document.getElementById(id);
  let paused = false;
  let timer = null;
  let lastSnap = null;
  const rpsHistory = [];
  const bwHistory = [];

  const fmtBytes = (b) => {
    const n = Number(b || 0);
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} MB`;
    return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  };

  const fmtNum = (n) => Number(n || 0).toLocaleString();

  const fmtUptime = (ms) => {
    const s = Math.max(0, Math.floor((ms || 0) / 1000));
    const d = Math.floor(s / 86400);
    const h = Math.floor((s % 86400) / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = s % 60;
    if (d > 0) return `${d}d ${h}h ${m}m ${sec}s`;
    if (h > 0) return `${h}h ${m}m ${sec}s`;
    if (m > 0) return `${m}m ${sec}s`;
    return `${sec}s`;
  };

  const fmtLat = (us) => {
    const v = Number(us || 0);
    if (v >= 1000) return `${(v / 1000).toFixed(2)} ms`;
    return `${v.toFixed(1)} µs`;
  };

  const renderSparkline = (svgId, data, color) => {
    const svg = $(svgId);
    if (!svg) return;
    const w = 320;
    const h = 56;
    if (data.length < 2) {
      svg.innerHTML = `<line x1="0" y1="${h - 4}" x2="${w}" y2="${h - 4}" stroke="${color}" stroke-opacity="0.35" stroke-width="2" />`;
      return;
    }
    const max = Math.max(1, ...data);
    const pts = data.map((v, i) => {
      const x = (i / (data.length - 1)) * w;
      const y = h - 4 - (v / max) * (h - 10);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    });
    const area = `0,${h} ${pts.join(" ")} ${w},${h}`;
    svg.innerHTML =
      `<polygon points="${area}" fill="${color}" fill-opacity="0.14" />` +
      `<polyline points="${pts.join(" ")}" fill="none" stroke="${color}" stroke-width="2" stroke-linejoin="round" />`;
  };

  const setText = (id, val) => {
    const el = $(id);
    if (el) el.textContent = val;
  };

  async function refresh() {
    try {
      const res = await fetch("/api/stats", { cache: "no-store" });
      const data = await res.json();

      if (!data.live) {
        setText("st-status-label", "Static Hosting Mode (no live serve.ts telemetry)");
        const dot = $("st-status-pill");
        if (dot) dot.className = "pill";
        return;
      }

      const t = data.traffic || {};
      const b = data.binary || {};
      const v = data.verification || {};
      const r = data.runtime || {};
      const sb = data.sandbox || {};

      setText("st-status-label", `Live · ${data.protocolSupport || "HTTP/2 + HTTP/1.1"}`);
      const pill = $("st-status-pill");
      if (pill) pill.className = "pill pill-ok";

      // Delta rates
      const now = Date.now();
      if (lastSnap) {
        const dtSec = Math.max(0.25, (now - lastSnap.ts) / 1000);
        const rps = Math.max(0, (t.requestsServed - lastSnap.reqs) / dtSec);
        const bps = Math.max(0, ((t.bytesIn + t.bytesOut) - lastSnap.bytes) / dtSec);
        rpsHistory.push(rps);
        bwHistory.push(bps);
        if (rpsHistory.length > 30) rpsHistory.shift();
        if (bwHistory.length > 30) bwHistory.shift();
        setText("st-rps-now", `${rps.toFixed(1)} req/s`);
        setText("st-bw-now", `${fmtBytes(bps)}/s`);
        renderSparkline("st-spark-rps", rpsHistory, "#34d399");
        renderSparkline("st-spark-bw", bwHistory, "#60a5fa");
      }
      lastSnap = { ts: now, reqs: t.requestsServed || 0, bytes: (t.bytesIn || 0) + (t.bytesOut || 0) };

      // Hero KPIs
      setText("st-reqs-total", fmtNum(t.requestsServed));
      setText("st-reqs-split", `HTTP/2: ${fmtNum(t.h2Requests)} · HTTP/1.1: ${fmtNum(t.h1Requests)}`);
      setText("st-bytes-in", fmtBytes(t.bytesIn));
      setText("st-bytes-in-raw", `${fmtNum(t.bytesIn)} bytes received`);
      setText("st-bytes-out", fmtBytes(t.bytesOut));
      setText("st-bytes-out-raw", `${fmtNum(t.bytesOut)} bytes transmitted`);
      setText("st-wasm-size", `${b.wasmKb ?? (b.wasmBytes / 1024).toFixed(1)} KB`);
      setText("st-wasm-raw", `${fmtNum(b.wasmBytes)} bytes · ${b.totalSloc || 0} SLOC`);
      setText("st-conns-active", fmtNum(t.connectionsActive));
      setText("st-conns-total", `${fmtNum(t.connectionsTotal)} total (H2: ${fmtNum(t.h2Connections)} · H1: ${fmtNum(t.h1Connections)})`);
      setText("st-uptime", fmtUptime(r.uptimeMs));
      setText("st-started", `Started ${new Date(r.startedAt).toLocaleTimeString()}`);

      // Fuel & Step Latency HUD
      const lat = r.stepLatencyUs || {};
      setText("st-lat-p50", fmtLat(lat.p50));
      setText("st-lat-p95", fmtLat(lat.p95));
      setText("st-lat-avg", fmtLat(lat.avg));
      setText("st-lat-max", fmtLat(lat.max));
      setText("st-fuel-total", fmtNum(r.fuelTotal));
      setText("st-fuel-avg", fmtNum(r.fuelAvgStep));
      setText("st-fuel-max", fmtNum(r.fuelMaxStep));
      setText("st-steps-total", fmtNum(r.stepsTotal));
      setText("st-emits-total", fmtNum(r.emitsTotal));
      setText("st-errors-total", fmtNum(t.errorsTotal));

      // Verification & Sandbox Panel
      setText("st-verify-badge", v.ok ? "PASS (BFS Proven)" : "FAILED");
      setText("st-verify-states", `${fmtNum(v.statesExplored)} states · ${fmtNum(v.transitionsExplored)} transitions`);
      setText("st-verify-inv", `${fmtNum(v.invariants)} invariant(s) verified`);
      setText("st-policy", sb.policy || 'caps(fs: "ro")');
      setText("st-wasm-sha", (b.wasmSha256 || "").slice(0, 16) || "—");
      const slocEl = $("st-sloc-split");
      if (slocEl) {
        slocEl.innerHTML =
          `<a href="https://github.com/visionik/statescript/blob/main/website/server.st" target="_blank" rel="noopener">server.st</a>: ${b.serverSloc || 0} &middot; ` +
          `<a href="https://github.com/visionik/statescript/blob/main/website/lib/http2.st" target="_blank" rel="noopener">http2.st</a>: ${b.http2Sloc || 0}`;
      }
      setText("st-frames", (b.frames || []).join(", ") || "—");
      setText("st-mem-rss", fmtBytes(r.rssBytes));
      setText("st-mem-heap", fmtBytes(r.heapUsedBytes));
      setText("st-node-ver", r.nodeVersion || "—");
      setText("st-updated-at", `Updated ${new Date().toLocaleTimeString()}`);
    } catch (err) {
      setText("st-status-label", `Offline (${err?.message || "fetch error"})`);
      const pill = $("st-status-pill");
      if (pill) pill.className = "pill";
    }
  }

  const toggleBtn = $("st-toggle");
  const refreshBtn = $("st-refresh");
  if (toggleBtn) {
    toggleBtn.addEventListener("click", () => {
      paused = !paused;
      toggleBtn.textContent = paused ? "Resume Live" : "Pause";
      if (!paused) refresh();
    });
  }
  if (refreshBtn) {
    refreshBtn.addEventListener("click", () => refresh());
  }

  refresh();
  timer = setInterval(() => {
    if (!paused) refresh();
  }, 2000);
})();
