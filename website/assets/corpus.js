// Interactive 208-Library Corpus & Benchmark Explorer backed by /corpus-data.json
(async function () {
  const tbody = document.getElementById("corpus-tbody");
  const searchEl = document.getElementById("corpus-search");
  const catsEl = document.getElementById("corpus-cats");
  const countEl = document.getElementById("corpus-count");
  if (!tbody) return;

  const data = await fetch("/corpus-data.json").then((r) => r.json());
  const libs = data.libraries;
  let activeCat = "all";
  let sortCol = "speedup";
  let sortDir = -1;

  // Build category pills (top categories + all)
  const catCounts = new Map();
  for (const l of libs) catCounts.set(l.category, (catCounts.get(l.category) || 0) + 1);
  const sortedCats = Array.from(catCounts.entries()).sort((a, b) => b[1] - a[1]);
  if (catsEl) {
    catsEl.innerHTML = `<button class="cat-pill active" data-cat="all">all (${libs.length})</button>` +
      sortedCats.map(([c, n]) => `<button class="cat-pill" data-cat="${esc(c)}">${esc(c)} (${n})</button>`).join("");
    catsEl.querySelectorAll(".cat-pill").forEach((btn) => {
      btn.addEventListener("click", () => {
        activeCat = btn.getAttribute("data-cat") || "all";
        catsEl.querySelectorAll(".cat-pill").forEach((b) => b.classList.toggle("active", b === btn));
        render();
      });
    });
  }

  document.querySelectorAll("th.sortable[data-sort]").forEach((th) => {
    th.addEventListener("click", () => {
      const col = th.getAttribute("data-sort");
      if (sortCol === col) sortDir = -sortDir;
      else { sortCol = col; sortDir = col === "slug" ? 1 : -1; }
      render();
    });
  });

  if (searchEl) searchEl.addEventListener("input", render);

  function metricOf(l, col) {
    switch (col) {
      case "slug": return l.slug;
      case "sloc_delta": return l.og_sloc > 0 ? (l.st_sloc - l.og_sloc) / l.og_sloc : 0;
      case "wasm_bytes": return l.wasm_bytes;
      case "wasm_fast_us": return l.wasm_fast_us || 9999;
      case "llvm_us": return l.llvm_us || 9999;
      case "speedup": return l.llvm_us > 0 ? l.og_us / l.llvm_us : 0;
      default: return l.id;
    }
  }

  function render() {
    const q = (searchEl ? searchEl.value : "").trim().toLowerCase();
    const filtered = libs.filter((l) => {
      if (activeCat !== "all" && l.category !== activeCat) return false;
      if (!q) return true;
      return (
        l.slug.toLowerCase().includes(q) ||
        l.category.toLowerCase().includes(q) ||
        l.upstream_repo.toLowerCase().includes(q) ||
        (l.bugs_fixed || "").toLowerCase().includes(q) ||
        (l.workload || "").toLowerCase().includes(q)
      );
    });
    filtered.sort((a, b) => {
      const va = metricOf(a, sortCol);
      const vb = metricOf(b, sortCol);
      if (typeof va === "string") return va.localeCompare(vb) * sortDir;
      return (va - vb) * sortDir;
    });

    if (countEl) countEl.textContent = `Showing ${filtered.length} of ${libs.length} ported open-source libraries`;
    tbody.innerHTML = filtered.map((l) => {
      const slocPct = l.og_sloc > 0 ? Math.round(((l.st_sloc - l.og_sloc) / l.og_sloc) * 100) : 0;
      const speedup = l.llvm_us > 0 ? l.og_us / l.llvm_us : 0;
      return `<tr>
        <td>
          <strong>${esc(l.slug)}</strong>
          <div style="font-size:0.77rem;color:var(--ink-soft)">${esc(l.upstream_repo)} · ${esc(l.license)}</div>
          ${l.bugs_fixed ? `<div style="font-size:0.75rem;color:var(--ink-muted);margin-top:0.2rem">${esc(l.bugs_fixed)}</div>` : ""}
        </td>
        <td><span class="pill">${esc(l.category)}</span></td>
        <td class="num">${l.og_sloc} &rarr; <strong>${l.st_sloc}</strong><br><span class="${slocPct <= 0 ? "delta-good" : ""}">${slocPct > 0 ? "+" : ""}${slocPct}%</span></td>
        <td class="num">${(l.wasm_bytes / 1024).toFixed(1)} KB</td>
        <td class="num">${l.og_us.toFixed(2)} &micro;s</td>
        <td class="num">${l.wasm_fast_us.toFixed(2)} &micro;s</td>
        <td class="num">${l.llvm_us.toFixed(3)} &micro;s</td>
        <td class="num ${speedup >= 1 ? "delta-fast" : ""}">${speedup.toFixed(2)}&times;</td>
      </tr>`;
    }).join("");
  }

  render();

  function esc(s) {
    return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }
})();
