// Live Telemetry Dashboard for verin-lang.org (/stats) — polls /api/stats from the running Verin WASM server.
// Renders card-based KPIs and time-series SVG charts with auto-scaled Y/X axes (B/s, KB/s, MB/s, GB/s & req/s).
(() => {
  const $ = (id) => document.getElementById(id);
  const MAX_POINTS = 30; // 30 samples * 2s = 60s rolling window
  let paused = false;
  let lastSnap = null;
  const rpsHistory = [];
  const bwInHistory = [];
  const bwOutHistory = [];

  const fmtBytes = (b) => {
    const n = Number(b || 0);
    if (n < 1024) return `${Math.round(n)} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} MB`;
    return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  };

  const fmtRateBytes = (bps) => {
    const n = Math.max(0, Number(bps || 0));
    if (n === 0) return "0 B/s";
    if (n < 1024) return `${Math.round(n)} B/s`;
    if (n < 1024 * 1024) {
      const v = n / 1024;
      return `${v >= 100 ? Math.round(v) : v.toFixed(1)} KB/s`;
    }
    if (n < 1024 * 1024 * 1024) {
      const v = n / (1024 * 1024);
      return `${v >= 100 ? Math.round(v) : v.toFixed(2)} MB/s`;
    }
    return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB/s`;
  };

  const fmtRpsAxis = (v) => {
    if (v === 0) return "0";
    if (v >= 1000) return `${(v / 1000).toFixed(1)}k`;
    return v >= 10 ? `${Math.round(v)}` : `${v.toFixed(1)}`;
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

  // Snap Y-axis ceiling to a clean human-readable number in the appropriate unit
  function niceCeilBytes(rawMax) {
    if (rawMax <= 1024) return 1024; // 1 KB/s floor so axis always displays crisp KB/B units
    const units = [1, 1024, 1024 ** 2, 1024 ** 3, 1024 ** 4];
    let unit = 1;
    for (const u of units) {
      if (rawMax >= u) unit = u;
    }
    const scaled = rawMax / unit;
    const steps = [1, 2, 4, 5, 10, 20, 25, 50, 100, 200, 250, 500, 1024];
    for (const st of steps) {
      if (scaled <= st) return st * unit;
    }
    return Math.ceil(scaled) * unit;
  }

  function niceCeilRps(rawMax) {
    if (rawMax <= 2) return 2;
    const exp = Math.pow(10, Math.floor(Math.log10(rawMax)));
    const frac = rawMax / exp;
    const mult = frac <= 1 ? 1 : frac <= 2 ? 2 : frac <= 5 ? 5 : 10;
    return mult * exp;
  }

  /**
   * Renders a full time-series SVG chart with Y-axis unit labels, horizontal gridlines,
   * X-axis time ticks (-60s / -30s / now), area fill, crisp polylines, and live end-dots.
   */
  function renderAxisChart(svgId, seriesList, opts) {
    const svg = $(svgId);
    if (!svg) return;
    const W = 460;
    const H = 155;
    const padL = 64;
    const padR = 12;
    const padT = 12;
    const padB = 24;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;

    let rawMax = 0;
    for (const s of seriesList) {
      for (const v of s.data) {
        if (v > rawMax) rawMax = v;
      }
    }
    const yMax = opts.isBytes ? niceCeilBytes(rawMax) : niceCeilRps(rawMax);
    const fmtY = opts.isBytes ? fmtRateBytes : (v) => `${fmtRpsAxis(v)}/s`;

    // Horizontal gridlines & Y-axis ticks (0%, 50%, 100%)
    const yTicks = [0, yMax * 0.5, yMax];
    let gridSvg = "";
    for (const tv of yTicks) {
      const y = padT + plotH - (tv / yMax) * plotH;
      const isZero = tv === 0;
      gridSvg +=
        `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" ` +
        `stroke="${isZero ? "#334155" : "#1e293b"}" stroke-width="1"${isZero ? "" : ' stroke-dasharray="3 3"'} />` +
        `<text x="${padL - 8}" y="${(y + 3.5).toFixed(1)}" text-anchor="end" fill="#94a3b8" ` +
        `font-family="ui-monospace, monospace" font-size="10">${fmtY(tv)}</text>`;
    }

    // Left Y-axis spine + X-axis labels (-60s, -30s, now)
    const axisY = padT + plotH;
    gridSvg += `<line x1="${padL}" y1="${padT}" x2="${padL}" y2="${axisY}" stroke="#334155" stroke-width="1" />`;
    const xTicks = [
      { frac: 0, label: "-60s", anchor: "start" },
      { frac: 0.5, label: "-30s", anchor: "middle" },
      { frac: 1, label: "now", anchor: "end" },
    ];
    for (const xt of xTicks) {
      const x = padL + xt.frac * plotW;
      gridSvg +=
        `<line x1="${x.toFixed(1)}" y1="${axisY}" x2="${x.toFixed(1)}" y2="${axisY + 4}" stroke="#475569" stroke-width="1" />` +
        `<text x="${x.toFixed(1)}" y="${H - 6}" text-anchor="${xt.anchor}" fill="#64748b" ` +
        `font-family="ui-monospace, monospace" font-size="10">${xt.label}</text>`;
    }

    // Series paths (right-aligned inside the 60s window so incoming points stream in from the right!)
    let seriesSvg = "";
    for (const s of seriesList) {
      const data = s.data;
      if (data.length === 0) continue;
      const count = data.length;
      const stepX = plotW / (MAX_POINTS - 1);
      const startSlot = MAX_POINTS - count;

      const coords = data.map((v, idx) => {
        const x = padL + (startSlot + idx) * stepX;
        const clamped = Math.min(yMax, Math.max(0, v));
        const y = padT + plotH - (clamped / yMax) * plotH;
        return { x, y };
      });

      if (coords.length >= 2) {
        const pts = coords.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ");
        const first = coords[0];
        const last = coords[coords.length - 1];
        const area = `${first.x.toFixed(1)},${axisY} ${pts} ${last.x.toFixed(1)},${axisY}`;
        seriesSvg += `<polygon points="${area}" fill="${s.color}" fill-opacity="${s.fillOpacity ?? 0.14}" />`;
        seriesSvg += `<polyline points="${pts}" fill="none" stroke="${s.color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" />`;
      }
      const latest = coords[coords.length - 1];
      seriesSvg += `<circle cx="${latest.x.toFixed(1)}" cy="${latest.y.toFixed(1)}" r="3.5" fill="${s.color}" stroke="#0e131b" stroke-width="1.5" />`;
    }

    svg.innerHTML = gridSvg + seriesSvg;
  }

  const setText = (id, val) => {
    const el = $(id);
    if (el) el.textContent = val;
  };

  // Render initial empty axes immediately so axes are visible on first paint
  renderAxisChart("st-spark-rps", [{ data: [], color: "#34d399" }], { isBytes: false });
  renderAxisChart(
    "st-spark-bw",
    [
      { data: [], color: "#60a5fa", fillOpacity: 0.16 },
      { data: [], color: "#34d399", fillOpacity: 0.12 },
    ],
    { isBytes: true },
  );

  async function refresh() {
    try {
      const res = await fetch("/api/stats", { cache: "no-store" });
      const data = await res.json();

      if (!data.live) {
        setText("st-status-label", "Static Hosting Mode (no live host.stats telemetry)");
        const dot = $("st-status-pill");
        if (dot) dot.className = "pill";
        return;
      }

      const t = data.traffic || {};
      const b = data.binary || {};
      const v = data.verification || {};
      const r = data.runtime || {};
      const sb = data.sandbox || {};
      const d = data.durable || null;

      setText("st-status-label", `Live · ${data.protocolSupport || "HTTP/2 + HTTP/1.1"}`);
      const pill = $("st-status-pill");
      if (pill) pill.className = "pill pill-ok";

      // Delta rates for time-series charts
      const now = Date.now();
      const curIn = t.bytesIn || 0;
      const curOut = t.bytesOut || 0;
      const curReqs = t.requestsServed || 0;

      if (lastSnap) {
        const dtSec = Math.max(0.25, (now - lastSnap.ts) / 1000);
        const rps = Math.max(0, (curReqs - lastSnap.reqs) / dtSec);
        const inBps = Math.max(0, (curIn - lastSnap.bytesIn) / dtSec);
        const outBps = Math.max(0, (curOut - lastSnap.bytesOut) / dtSec);

        rpsHistory.push(rps);
        bwInHistory.push(inBps);
        bwOutHistory.push(outBps);
        if (rpsHistory.length > MAX_POINTS) rpsHistory.shift();
        if (bwInHistory.length > MAX_POINTS) bwInHistory.shift();
        if (bwOutHistory.length > MAX_POINTS) bwOutHistory.shift();

        const rpsPeak = Math.max(0, ...rpsHistory);
        const bwPeak = Math.max(0, ...bwOutHistory, ...bwInHistory);

        setText("st-rps-now", `${rps.toFixed(1)} req/s`);
        setText("st-rps-peak", `${rpsPeak.toFixed(1)} req/s`);
        setText("st-bw-out-now", fmtRateBytes(outBps));
        setText("st-bw-in-now", fmtRateBytes(inBps));
        setText("st-bw-now", `${fmtRateBytes(inBps + outBps)} total`);
        setText("st-bw-peak", fmtRateBytes(bwPeak));

        renderAxisChart("st-spark-rps", [{ data: rpsHistory, color: "#34d399", fillOpacity: 0.16 }], { isBytes: false });
        renderAxisChart(
          "st-spark-bw",
          [
            { data: bwOutHistory, color: "#60a5fa", fillOpacity: 0.18 },
            { data: bwInHistory, color: "#34d399", fillOpacity: 0.12 },
          ],
          { isBytes: true },
        );
      }
      lastSnap = { ts: now, reqs: curReqs, bytesIn: curIn, bytesOut: curOut };

      // Hero KPI cards
      const h2Reqs = t.h2Requests || 0;
      const h1Reqs = t.h1Requests || 0;
      const totalReqs = Math.max(1, h2Reqs + h1Reqs);
      const h2Pct = Math.round((h2Reqs / totalReqs) * 100);
      const barH2 = $("st-bar-h2");
      const barH1 = $("st-bar-h1");
      if (barH2) barH2.style.width = `${h2Reqs + h1Reqs === 0 ? 50 : h2Pct}%`;
      if (barH1) barH1.style.width = `${h2Reqs + h1Reqs === 0 ? 50 : 100 - h2Pct}%`;

      setText("st-reqs-total", fmtNum(curReqs));
      setText("st-reqs-split", `HTTP/2: ${fmtNum(h2Reqs)} (${h2Reqs + h1Reqs ? h2Pct : 0}%) · HTTP/1.1: ${fmtNum(h1Reqs)}`);
      setText("st-bytes-in", fmtBytes(curIn));
      setText("st-bytes-in-raw", `${fmtNum(curIn)} bytes received`);
      setText("st-bytes-out", fmtBytes(curOut));
      setText("st-bytes-out-raw", `${fmtNum(curOut)} bytes transmitted`);
      setText("st-wasm-size", `${b.wasmKb ?? (b.wasmBytes / 1024).toFixed(1)} KB`);
      setText("st-wasm-raw", `${fmtNum(b.wasmBytes)} bytes · ${b.totalSloc || 0} SLOC`);
      setText("st-conns-active", fmtNum(t.connectionsActive));
      setText("st-conns-total", `${fmtNum(t.connectionsTotal)} total (H2: ${fmtNum(t.h2Connections)} · H1: ${fmtNum(t.h1Connections)})`);

      const errPill = $("st-err-pill");
      if (errPill) {
        const errs = t.errorsTotal || 0;
        errPill.textContent = `${fmtNum(errs)} ${errs === 1 ? "error" : "errors"}`;
        errPill.className = errs > 0 ? "pill pill-err" : "pill pill-ok";
      }

      setText("st-uptime", fmtUptime(r.uptimeMs));
      setText("st-started", `Started ${new Date(r.startedAt).toLocaleTimeString()}`);

      // Durable Statechart Persistence (SiteFlow / SiteStats) cards
      if (d) {
        setText("st-dur-flow", d.flow || "SiteFlow");
        setText("st-dur-reqs", fmtNum(d.lifetimeRequests));
        setText("st-dur-split", `HTTP/2: ${fmtNum(d.lifetimeH2)} · HTTP/1.1: ${fmtNum(d.lifetimeH1)}`);
        setText("st-dur-restarts", fmtNum(d.restarts));
        setText("st-dur-lastproto", `Last protocol: ${d.lastProto || "none"}`);
        setText("st-dur-state", d.state || "tracking");
        setText("st-dur-ver", d.version || "v2");
        setText("st-dur-mig", d.migratedFrom ? `Migrated ${d.migratedFrom} -> ${d.version || "v2"}` : "No migration needed");
        setText("st-dur-saved", d.lastSavedAt ? new Date(d.lastSavedAt).toLocaleTimeString() : "In-memory");
        setText("st-dur-path", d.snapshotPath || "Pass --snapshot <file> to persist");
      } else {
        setText("st-dur-flow", "Single-machine");
        setText("st-dur-reqs", fmtNum(curReqs));
        setText("st-dur-split", `Session only (restart with SiteFlow --snapshot)`);
        setText("st-dur-restarts", "0");
        setText("st-dur-lastproto", "Last protocol: -");
        setText("st-dur-state", "ephemeral");
        setText("st-dur-ver", "v1");
        setText("st-dur-mig", "No durable flow attached");
        setText("st-dur-saved", "Disabled");
        setText("st-dur-path", "none");
      }

      // WASM Execution & Runtime cards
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
      setText("st-states-count", fmtNum(b.states || 0));
      setText("st-mem-rss", fmtBytes(r.rssBytes));
      setText("st-mem-heap", fmtBytes(r.heapUsedBytes));
      setText("st-node-ver", r.nodeVersion || "—");

      // Verification, Sandbox & Provenance cards
      setText("st-verify-badge", v.ok ? "PASS · Proven" : "FAILED");
      setText("st-verify-states", `${fmtNum(v.statesExplored)} states · ${fmtNum(v.transitionsExplored)} transitions`);
      setText("st-verify-inv", `${fmtNum(v.invariants)} safety invariant(s) verified`);
      setText("st-policy", sb.policy || 'caps(fs: "ro")');
      setText("st-wasm-sha", (b.wasmSha256 || "").slice(0, 16) || "—");
      setText("st-frames", (b.frames || []).join(", ") || "—");

      const slocEl = $("st-sloc-split");
      if (slocEl) {
        slocEl.innerHTML =
          `<a href="https://github.com/visionik/verin/blob/main/website/server.verin" target="_blank" rel="noopener">server.verin</a>: ${b.serverSloc || 0} SLOC &middot; ` +
          `<a href="https://github.com/visionik/verin/blob/main/website/lib/http2.verin" target="_blank" rel="noopener">http2.verin</a>: ${b.http2Sloc || 0} SLOC`;
      }
      setText("st-updated-at", new Date().toLocaleTimeString());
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
  setTimeout(() => {
    if (!paused) refresh();
  }, 900);
  setInterval(() => {
    if (!paused) refresh();
  }, 2000);
})();
