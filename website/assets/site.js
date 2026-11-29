// Shared theme toggle, copy helpers, landing tabs, and corpus preview table for verin-lang.org
(function () {
  const root = document.documentElement;
  const saved = localStorage.getItem("ss-theme");
  const prefersDark = window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
  const initial = saved || "light"; // Editorial light-first recommendation (user toggle persisted)
  root.setAttribute("data-theme", initial);

  function updateThemeBtn() {
    const btn = document.getElementById("theme-toggle");
    if (!btn) return;
    const isDark = root.getAttribute("data-theme") === "dark";
    btn.textContent = isDark ? "☀" : "☾";
    btn.title = isDark ? "Switch to Light Editorial theme" : "Switch to Dark Precision theme";
    btn.setAttribute("aria-label", btn.title);
  }

  document.addEventListener("DOMContentLoaded", () => {
    updateThemeBtn();
    const btn = document.getElementById("theme-toggle");
    if (btn) {
      btn.addEventListener("click", () => {
        const next = root.getAttribute("data-theme") === "dark" ? "light" : "dark";
        root.setAttribute("data-theme", next);
        localStorage.setItem("ss-theme", next);
        updateThemeBtn();
        window.dispatchEvent(new CustomEvent("ss-theme-change", { detail: next }));
      });
    }

    // Copy buttons
    document.querySelectorAll("[data-copy]").forEach((el) => {
      el.addEventListener("click", async () => {
        const text = el.getAttribute("data-copy") || "";
        try {
          await navigator.clipboard.writeText(text);
          const orig = el.textContent;
          el.textContent = "Copied!";
          setTimeout(() => { el.textContent = orig; }, 1400);
        } catch {}
      });
    });

    // Scoped tab groups (landing scenarios + Quick Start install tabs)
    document.querySelectorAll(".tabs").forEach((tabBar) => {
      const scope = tabBar.closest("section") || document;
      const tabBtns = tabBar.querySelectorAll(".tab-btn[data-tab]");
      tabBtns.forEach((tb) => {
        tb.addEventListener("click", () => {
          const target = tb.getAttribute("data-tab");
          tabBtns.forEach((b) => b.classList.toggle("active", b === tb));
          scope.querySelectorAll(".compare-pane[data-pane]").forEach((p) => {
            p.classList.toggle("active", p.getAttribute("data-pane") === target);
          });
        });
      });
    });

    // Landing live corpus preview strip (loads real metrics from /corpus-data.json)
    const previewBody = document.getElementById("landing-corpus-body");
    if (previewBody) {
      fetch("/corpus-data.json")
        .then((r) => r.json())
        .then((data) => {
          const featuredSlugs = [
            "p-limit", "redis-parser", "ws-frame", "dotenv", "quick-lru",
            "gobreaker", "nats-protocol", "jwt-lite", "glob-match", "base64url-codec",
          ];
          const bySlug = new Map(data.libraries.map((l) => [l.slug, l]));
          const rows = featuredSlugs.map((s) => bySlug.get(s)).filter(Boolean);
          previewBody.innerHTML = rows.map((l) => {
            const slocPct = Math.round(((l.st_sloc - l.og_sloc) / l.og_sloc) * 100);
            const wasmRatio = l.wasm_fast_us > 0 ? (l.og_us / l.wasm_fast_us) : 0;
            const speedup = l.llvm_us > 0 ? (l.og_us / l.llvm_us) : 0;
            return `<tr>
              <td><a href="/corpus#${encodeURIComponent(l.slug)}"><strong>${esc(l.slug)}</strong></a><br><span style="color:var(--ink-soft);font-size:0.78rem">${esc(l.upstream_repo)} (${esc(l.og_lang)} &middot; ${esc(l.license)})</span></td>
              <td><span class="pill">${esc(l.category)}</span></td>
              <td class="num">${l.og_sloc} &rarr; <strong>${l.st_sloc}</strong> <span class="delta-good">(${slocPct}%)</span></td>
              <td class="num">${(l.wasm_bytes / 1024).toFixed(1)} KB</td>
              <td class="num ${wasmRatio >= 1 ? "delta-fast" : ""}">${wasmRatio.toFixed(2)}&times;</td>
              <td class="num ${speedup >= 1 ? "delta-fast" : ""}">${speedup.toFixed(2)}&times;</td>
            </tr>`;
          }).join("");
        })
        .catch(() => {});
    }
  });

  function esc(s) {
    return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }
})();
