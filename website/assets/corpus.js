// Interactive 208-Library Corpus & Benchmark Explorer backed by /corpus-data.json
// Clicking any library opens a lazy-loaded Side-by-Side Original vs. Verin source reviewer (/corpus-src/<slug>.json).
(async function () {
  const tbody = document.getElementById("corpus-tbody");
  const searchEl = document.getElementById("corpus-search");
  const langsEl = document.getElementById("corpus-langs");
  const catsEl = document.getElementById("corpus-cats");
  const countEl = document.getElementById("corpus-count");
  if (!tbody) return;

  const modalEl = document.getElementById("corpus-modal");
  const cmTitle = document.getElementById("cm-title");
  const cmCat = document.getElementById("cm-cat");
  const cmLic = document.getElementById("cm-lic");
  const cmUpstream = document.getElementById("cm-upstream");
  const cmMetrics = document.getElementById("cm-metrics");
  const cmNote = document.getElementById("cm-note");
  const cmPlayground = document.getElementById("cm-playground");
  const cmOgLabel = document.getElementById("cm-og-label");
  const cmOgTabs = document.getElementById("cm-og-tabs");
  const cmOgCode = document.getElementById("cm-og-code");
  const cmStLabel = document.getElementById("cm-st-label");
  const cmStGh = document.getElementById("cm-st-gh");
  const cmStCode = document.getElementById("cm-st-code");
  const cmCopyOg = document.getElementById("cm-copy-og");
  const cmCopySt = document.getElementById("cm-copy-st");
  const cmPrev = document.getElementById("cm-prev");
  const cmNext = document.getElementById("cm-next");
  const cmClose = document.getElementById("cm-close");

  const data = await fetch("/corpus-data.json").then((r) => r.json());
  const libs = data.libraries;
  const srcCache = new Map();

  let activeLang = "all";
  let activeCat = "all";
  let sortCol = "speedup";
  let sortDir = -1;
  let lastFiltered = libs;
  let openSlug = null;
  let curOgText = "";
  let curStText = "";

  // Build language pills
  const langCounts = new Map();
  for (const l of libs) langCounts.set(l.og_lang, (langCounts.get(l.og_lang) || 0) + 1);
  const sortedLangs = Array.from(langCounts.entries()).sort((a, b) => b[1] - a[1]);
  if (langsEl) {
    langsEl.innerHTML = `<button class="cat-pill active" data-lang="all">All Languages (${libs.length})</button>` +
      sortedLangs.map(([lg, n]) => `<button class="cat-pill" data-lang="${esc(lg)}">${esc(lg)} (${n})</button>`).join("");
    langsEl.querySelectorAll(".cat-pill").forEach((btn) => {
      btn.addEventListener("click", () => {
        activeLang = btn.getAttribute("data-lang") || "all";
        langsEl.querySelectorAll(".cat-pill").forEach((b) => b.classList.toggle("active", b === btn));
        render();
      });
    });
  }

  // Build category pills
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
      case "wasm_speedup": return l.wasm_fast_us > 0 ? l.og_us / l.wasm_fast_us : 0;
      case "llvm_us": return l.llvm_us || 9999;
      case "speedup": return l.llvm_us > 0 ? l.og_us / l.llvm_us : 0;
      default: return l.id;
    }
  }

  function renderNumberedCode(highlightedHtml) {
    const lines = String(highlightedHtml || "").split("\n");
    // Drop single trailing empty line for cleaner visual alignment
    if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
    const digits = String(lines.length).length;
    const gutterW = Math.max(2.2, digits * 0.62 + 0.9);
    return `<pre class="diff-pre" style="--ln-w:${gutterW}em">${lines.map((ln, idx) =>
      `<span class="code-line"><span class="code-ln">${idx + 1}</span><span class="code-txt">${ln || " "}</span></span>`,
    ).join("")}</pre>`;
  }

  function render() {
    const q = (searchEl ? searchEl.value : "").trim().toLowerCase();
    const filtered = libs.filter((l) => {
      if (activeLang !== "all" && l.og_lang !== activeLang) return false;
      if (activeCat !== "all" && l.category !== activeCat) return false;
      if (!q) return true;
      return (
        l.slug.toLowerCase().includes(q) ||
        (l.og_lang || "").toLowerCase().includes(q) ||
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
    lastFiltered = filtered;

    if (countEl) countEl.textContent = `Showing ${filtered.length} of ${libs.length} ported open-source libraries · Click any row to compare source`;
    tbody.innerHTML = filtered.map((l) => {
      const slocPct = l.og_sloc > 0 ? Math.round(((l.st_sloc - l.og_sloc) / l.og_sloc) * 100) : 0;
      const wasmSpeedup = l.wasm_fast_us > 0 ? l.og_us / l.wasm_fast_us : 0;
      const speedup = l.llvm_us > 0 ? l.og_us / l.llvm_us : 0;
      const parityHtml = l.parity_runner
        ? ` · <a href="${esc(l.parity_runner.githubUrl)}" target="_blank" rel="noopener" onclick="event.stopPropagation()" style="color:var(--ok);text-decoration:none" title="View parity & benchmark runner on GitHub">parity test ↗</a>`
        : "";
      return `<tr class="corpus-row" data-slug="${esc(l.slug)}" tabindex="0" title="Click to compare Original vs Verin source">
        <td>
          <strong>${esc(l.slug)}</strong>
          <div style="font-size:0.77rem;color:var(--ink-soft)">${esc(l.upstream_repo)} · ${esc(l.og_lang || "JS")} · ${esc(l.license)}${parityHtml}</div>
          ${l.bugs_fixed ? `<div style="font-size:0.75rem;color:var(--ink-muted);margin-top:0.2rem">${esc(l.bugs_fixed)}</div>` : ""}
        </td>
        <td><span class="pill">${esc(l.category)}</span></td>
        <td class="num">${l.og_sloc} &rarr; <strong>${l.st_sloc}</strong><br><span class="${slocPct <= 0 ? "delta-good" : ""}">${slocPct > 0 ? "+" : ""}${slocPct}%</span></td>
        <td class="num">${(l.wasm_bytes / 1024).toFixed(1)} KB</td>
        <td class="num">${l.og_us.toFixed(2)} &micro;s</td>
        <td class="num">${l.wasm_fast_us.toFixed(2)} &micro;s</td>
        <td class="num ${wasmSpeedup >= 1 ? "delta-fast" : ""}">${wasmSpeedup.toFixed(2)}&times;</td>
        <td class="num">${l.llvm_us.toFixed(3)} &micro;s</td>
        <td class="num ${speedup >= 1 ? "delta-fast" : ""}">${speedup.toFixed(2)}&times;</td>
        <td class="num"><button class="btn btn-sm corpus-compare-btn" type="button" data-slug="${esc(l.slug)}">Compare &#8644;</button></td>
      </tr>`;
    }).join("");
  }

  async function openCompare(slug, updateHash = true) {
    if (!modalEl) return;
    openSlug = slug;
    if (updateHash) history.replaceState(null, "", "#" + encodeURIComponent(slug));

    modalEl.hidden = false;
    document.body.style.overflow = "hidden";
    cmTitle.textContent = slug;
    cmOgCode.innerHTML = `<div class="diff-loading">Loading original source&hellip;</div>`;
    cmStCode.innerHTML = `<div class="diff-loading">Loading Verin port&hellip;</div>`;

    let bundle = srcCache.get(slug);
    if (!bundle) {
      try {
        const res = await fetch(`/corpus-src/${encodeURIComponent(slug)}.json`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        bundle = await res.json();
        srcCache.set(slug, bundle);
      } catch (err) {
        cmOgCode.innerHTML = `<div class="diff-loading">Could not load source bundle (${esc(err.message)}).</div>`;
        cmStCode.innerHTML = "";
        return;
      }
    }
    if (openSlug !== slug) return;

    const slocPct = bundle.og_sloc > 0 ? Math.round(((bundle.st_sloc - bundle.og_sloc) / bundle.og_sloc) * 100) : 0;
    const wasmSpeedup = bundle.wasm_fast_us > 0 ? bundle.og_us / bundle.wasm_fast_us : 0;
    const speedup = bundle.llvm_us > 0 ? bundle.og_us / bundle.llvm_us : 0;
    const verinSrc = bundle.verin || bundle.st;

    cmTitle.textContent = bundle.slug;
    cmCat.textContent = bundle.category;
    cmLic.textContent = bundle.license;
    if (bundle.upstream_url) {
      cmUpstream.href = bundle.upstream_url;
      cmUpstream.textContent = `${bundle.upstream_repo} ↗`;
      cmUpstream.style.display = "";
    } else {
      cmUpstream.style.display = "none";
    }

    cmMetrics.innerHTML =
      `<span class="diff-chip">SLOC: <strong>${bundle.og_sloc} &rarr; ${bundle.st_sloc}</strong> (${slocPct > 0 ? "+" : ""}${slocPct}%)</span>` +
      `<span class="diff-chip">Complexity: <strong>${bundle.og_cc} &rarr; ${bundle.st_cc}</strong></span>` +
      `<span class="diff-chip">.wasm: <strong>${(bundle.wasm_bytes / 1024).toFixed(1)} KB</strong></span>` +
      `<span class="diff-chip">WASM vs OG: <strong style="color:${wasmSpeedup >= 1 ? "#34d399" : "#e8edf5"}">${wasmSpeedup.toFixed(2)}&times;</strong> (${bundle.og_us.toFixed(2)} &micro;s &rarr; ${bundle.wasm_fast_us.toFixed(2)} &micro;s${bundle.wasm_safe_us ? `, safe ${bundle.wasm_safe_us.toFixed(2)} &micro;s` : ""})</span>` +
      `<span class="diff-chip">LLVM vs OG: <strong style="color:${speedup >= 1 ? "#34d399" : "#e8edf5"}">${speedup.toFixed(2)}&times;</strong> (${bundle.og_us.toFixed(2)} &micro;s &rarr; ${bundle.llvm_us.toFixed(3)} &micro;s)</span>`;

    const noteParts = [];
    if (bundle.bugs_fixed) noteParts.push(`<strong>Hardening / Fixes:</strong> ${esc(bundle.bugs_fixed)}`);
    if (bundle.workload) noteParts.push(`<strong>Workload:</strong> <code>${esc(bundle.workload)}</code>`);
    if (bundle.parity_runner) {
      noteParts.push(`<strong>Parity &amp; Bench Runner:</strong> <a href="${esc(bundle.parity_runner.githubUrl)}" target="_blank" rel="noopener" style="color:#6ee7b7">${esc(bundle.parity_runner.file)}#L${bundle.parity_runner.line} ↗</a>`);
    }
    if (noteParts.length > 0) {
      cmNote.innerHTML = noteParts.join(" &nbsp;&middot;&nbsp; ");
      cmNote.hidden = false;
    } else {
      cmNote.hidden = true;
    }

    // Right pane: Verin (.verin) port
    curStText = verinSrc?.code || "";
    cmStLabel.textContent = `Verin Port · ${verinSrc?.path || bundle.slug + ".verin"} (${bundle.st_sloc} SLOC)`;
    cmStGh.href = verinSrc?.githubUrl || "https://github.com/visionik/verin";
    cmStCode.innerHTML = renderNumberedCode(verinSrc?.html || esc(curStText));
    cmPlayground.href = "/playground#code=" + encodeURIComponent(btoa(unescape(encodeURIComponent(curStText))));

    // Left pane: Original / Reference source (with multi-file tabs if >1 file)
    const ogFiles = bundle.og?.files || [];
    const kindBadge = bundle.og_kind === "upstream"
      ? `Original ${bundle.og_lang}`
      : `Reference ${bundle.og_lang} (Benchmark Harness)`;
    cmOgLabel.textContent = `${kindBadge} (${bundle.og_sloc} SLOC)`;
    cmOgTabs.innerHTML = "";

    const showOgFile = (idx) => {
      const f = ogFiles[idx];
      if (!f) return;
      curOgText = f.code || "";
      cmOgCode.innerHTML = renderNumberedCode(f.html || esc(curOgText));
      cmOgTabs.querySelectorAll(".diff-file-tab").forEach((b, i) => b.classList.toggle("active", i === idx));
    };

    if (ogFiles.length > 0) {
      ogFiles.forEach((f, idx) => {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "diff-file-tab" + (idx === 0 ? " active" : "");
        btn.textContent = f.name;
        btn.addEventListener("click", () => showOgFile(idx));
        cmOgTabs.appendChild(btn);
      });
      showOgFile(0);
    } else {
      curOgText = "";
      cmOgCode.innerHTML = `<div class="diff-loading">Original upstream source lives at <a href="${esc(bundle.upstream_url)}" target="_blank" rel="noopener">${esc(bundle.upstream_repo)} ↗</a></div>`;
    }

    // Update Prev/Next button states
    const idx = lastFiltered.findIndex((l) => l.slug === slug);
    if (cmPrev) cmPrev.disabled = idx <= 0;
    if (cmNext) cmNext.disabled = idx === -1 || idx >= lastFiltered.length - 1;
  }

  function closeCompare() {
    if (!modalEl) return;
    modalEl.hidden = true;
    document.body.style.overflow = "";
    openSlug = null;
    if (location.hash) history.replaceState(null, "", location.pathname);
  }

  function stepCompare(delta) {
    if (!openSlug) return;
    const idx = lastFiltered.findIndex((l) => l.slug === openSlug);
    if (idx === -1) return;
    const next = lastFiltered[idx + delta];
    if (next) openCompare(next.slug);
  }

  // Row & button click delegation
  tbody.addEventListener("click", (e) => {
    const tr = e.target.closest("tr.corpus-row[data-slug]");
    if (tr) openCompare(tr.getAttribute("data-slug"));
  });
  tbody.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      const tr = e.target.closest("tr.corpus-row[data-slug]");
      if (tr) {
        e.preventDefault();
        openCompare(tr.getAttribute("data-slug"));
      }
    }
  });

  if (modalEl) {
    modalEl.addEventListener("click", (e) => {
      if (e.target.getAttribute("data-close") === "1") closeCompare();
    });
  }
  if (cmClose) cmClose.addEventListener("click", closeCompare);
  if (cmPrev) cmPrev.addEventListener("click", () => stepCompare(-1));
  if (cmNext) cmNext.addEventListener("click", () => stepCompare(1));

  async function copyWithFeedback(btn, text) {
    try {
      await navigator.clipboard.writeText(text);
      const orig = btn.textContent;
      btn.textContent = "Copied!";
      setTimeout(() => { btn.textContent = orig; }, 1200);
    } catch {}
  }
  if (cmCopyOg) cmCopyOg.addEventListener("click", () => copyWithFeedback(cmCopyOg, curOgText));
  if (cmCopySt) cmCopySt.addEventListener("click", () => copyWithFeedback(cmCopySt, curStText));

  window.addEventListener("keydown", (e) => {
    if (!openSlug) return;
    if (e.key === "Escape") closeCompare();
    else if (e.key === "ArrowLeft") stepCompare(-1);
    else if (e.key === "ArrowRight") stepCompare(1);
  });

  render();

  // Deep-link support: /corpus#<slug>
  const initialHash = decodeURIComponent((location.hash || "").replace(/^#/, ""));
  if (initialHash && libs.some((l) => l.slug === initialHash)) {
    openCompare(initialHash, false);
  }

  function esc(s) {
    return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }
})();
