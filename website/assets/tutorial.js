// Interactive Jupyter-Notebook-Style Verin Tutorial
// Runs 100% client-side in WebAssembly via /engine/browser-entry.js.
import {
  compileInBrowser,
  createBrowserSession,
  verifyInBrowser,
  runTestsInBrowser,
  formalExportsInBrowser,
  runFlowInBrowser,
  getBrowserQuickFixes,
} from "/engine/browser-entry.js";
import { highlightVerin, escHtml } from "/assets/highlight.js";
import { TUTORIAL_CHAPTERS } from "/assets/tutorial-lessons.js";

const STORAGE_KEY = "verin-tutorial-completed-v1";
const completedCells = new Set(
  (() => {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      return raw ? JSON.parse(raw) : [];
    } catch {
      return [];
    }
  })(),
);

function saveCompleted() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify([...completedCells]));
  } catch {
    // ignore storage errors
  }
}

const totalCells = TUTORIAL_CHAPTERS.reduce((s, ch) => s + ch.cells.length, 0);
let execCounter = 0;
let activeChapterIdx = 0;
let corpusDataCache = null;

async function loadCorpusData() {
  if (corpusDataCache) return corpusDataCache;
  try {
    const res = await fetch("/corpus-data.json");
    if (res.ok) {
      corpusDataCache = await res.json();
      return corpusDataCache;
    }
  } catch {}
  return null;
}

const tocEl = document.getElementById("nb-toc");
const progressTextEl = document.getElementById("nb-progress-text");
const progressFillEl = document.getElementById("nb-progress-fill");
const chapterHostEl = document.getElementById("nb-chapter-host");

function renderProse(md) {
  return escHtml(md)
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
}

function encodePlaygroundHash(src) {
  try {
    return "/playground#code=" + encodeURIComponent(btoa(unescape(encodeURIComponent(src))));
  } catch {
    return "/playground";
  }
}

function updateProgressUI() {
  const doneCount = completedCells.size;
  if (progressTextEl) progressTextEl.textContent = `${doneCount} / ${totalCells} cells run`;
  if (progressFillEl) progressFillEl.style.width = `${Math.round((doneCount / Math.max(1, totalCells)) * 100)}%`;
  renderToc();
}

function renderToc() {
  if (!tocEl) return;
  tocEl.innerHTML = "";
  TUTORIAL_CHAPTERS.forEach((ch, idx) => {
    const isIntro = Boolean(ch.isIntro);
    const doneInCh = ch.cells.filter((c) => completedCells.has(c.id)).length;
    const allDone = !isIntro && ch.cells.length > 0 && doneInCh === ch.cells.length;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "nb-toc-item" + (idx === activeChapterIdx ? " active" : "") + (allDone ? " done" : "");
    btn.innerHTML = `
      <span class="nb-toc-num">${allDone ? "&#10003;" : (isIntro ? "0" : ch.num)}</span>
      <span class="nb-toc-meta">
        <span class="nb-toc-title">${escHtml(ch.title)}</span>
        <span class="nb-toc-sub">${escHtml(ch.badge)}${isIntro ? " &middot; Overview &amp; Charts" : ` &middot; ${doneInCh}/${ch.cells.length} cells`}</span>
      </span>
    `;
    btn.addEventListener("click", () => {
      activeChapterIdx = idx;
      try {
        history.replaceState(null, "", "#" + ch.id);
      } catch {}
      renderChapter();
      renderToc();
      window.scrollTo({ top: 0, behavior: "smooth" });
    });
    tocEl.appendChild(btn);
  });
}

function defaultEventArgs(params) {
  return (params || []).map((p) => {
    const lower = String(p).toLowerCase();
    if (lower.includes("level")) return 12;
    if (lower.includes("cents") || lower.includes("price") || lower.includes("amount")) return 500;
    if (lower.includes("token")) return "secret-token";
    if (lower.includes("client") || lower.includes("who")) return "ada";
    if (lower.includes("label") || lower.includes("name")) return "Coffee";
    if (lower.includes("reason")) return "needs tests";
    return 1;
  });
}

function compiledIsFlowCell(compiled, cell) {
  return Boolean(compiled && compiled.hasFlows && (Array.isArray(cell.flowEvents) || (compiled.ast?.states?.length ?? 0) === 0));
}

function createNotebookCell(cell, idxInChapter, onFocusNext) {
  const card = document.createElement("article");
  card.className = "nb-cell";
  card.id = "cell-" + cell.id;

  const lineCount = cell.source.split("\n").length;
  const editorHeight = Math.max(110, Math.min(460, lineCount * 20 + 26));

  card.innerHTML = `
    <div class="nb-cell-prose">
      <div class="nb-cell-hdr">
        <h3>${escHtml(cell.title)}</h3>
        <div class="nb-cell-telemetry">
          <span class="nb-chip nb-chip-status" data-role="status">Not run</span>
          <span class="nb-chip" data-role="meta" style="display:none"></span>
        </div>
      </div>
      <p>${renderProse(cell.prose)}</p>
      ${cell.tryNext ? `<div class="nb-try-box"><strong>Try it:</strong> ${renderProse(cell.tryNext)}</div>` : ""}
    </div>

    <div class="nb-code-shell">
      <div class="nb-code-toolbar">
        <div class="nb-toolbar-left">
          <span class="nb-in-badge" data-role="in-badge">In [&nbsp;]:</span>
          <button type="button" class="pg-btn pg-btn-run nb-run-btn" data-role="run" title="Run Cell (Ctrl+Enter or Shift+Enter)">&#9654; Run Cell</button>
          ${cell.verify || cell.showFormal ? `<button type="button" class="pg-btn pg-btn-verify" data-role="verify">Verify Proof</button>` : ""}
          ${cell.runTests ? `<button type="button" class="pg-btn" data-role="tests">Run Tests</button>` : ""}
          <button type="button" class="pg-btn" data-role="reset">Reset</button>
        </div>
        <div class="nb-toolbar-right">
          <a class="pg-btn nb-open-pg" data-role="open-pg" href="${encodePlaygroundHash(cell.source)}" target="_blank" rel="noopener">Open in Playground &#8599;</a>
        </div>
      </div>

      <div class="nb-editor-wrap" style="height:${editorHeight}px">
        <pre class="pg-editor-hl nb-editor-hl" data-role="hl" aria-hidden="true"></pre>
        <textarea class="pg-editor nb-editor" data-role="editor" spellcheck="false" autocomplete="off" autocorrect="off" autocapitalize="off" aria-label="${escHtml(cell.title)} code editor"></textarea>
      </div>
    </div>

    <div class="nb-output-shell" data-role="out-shell" style="display:none">
      <div class="nb-out-bar">
        <span class="nb-out-badge" data-role="out-badge">Out [ ]:</span>
        <div class="nb-out-tabs" data-role="out-tabs"></div>
      </div>
      <div class="nb-error" data-role="err" style="display:none"></div>
      <div class="nb-out-body" data-role="out-body">
        <pre class="nb-console" data-role="console"></pre>
        <div class="nb-events-row" data-role="events" style="display:none"></div>
        <div class="nb-views-row" data-role="views" style="display:none"></div>
      </div>
      <div class="nb-extra-panel" data-role="extra-panel" style="display:none">
        <div class="nb-subtabs" data-role="subtabs"></div>
        <pre class="nb-console nb-extra-pre" data-role="extra-pre"></pre>
      </div>
    </div>
  `;

  const editor = card.querySelector('[data-role="editor"]');
  const hl = card.querySelector('[data-role="hl"]');
  const inBadge = card.querySelector('[data-role="in-badge"]');
  const outBadge = card.querySelector('[data-role="out-badge"]');
  const statusChip = card.querySelector('[data-role="status"]');
  const metaChip = card.querySelector('[data-role="meta"]');
  const outShell = card.querySelector('[data-role="out-shell"]');
  const outTabs = card.querySelector('[data-role="out-tabs"]');
  const errEl = card.querySelector('[data-role="err"]');
  const outBody = card.querySelector('[data-role="out-body"]');
  const consoleEl = card.querySelector('[data-role="console"]');
  const eventsEl = card.querySelector('[data-role="events"]');
  const viewsEl = card.querySelector('[data-role="views"]');
  const extraPanel = card.querySelector('[data-role="extra-panel"]');
  const subtabsEl = card.querySelector('[data-role="subtabs"]');
  const extraPre = card.querySelector('[data-role="extra-pre"]');
  const openPgLink = card.querySelector('[data-role="open-pg"]');

  editor.value = cell.source;

  function syncHighlight() {
    hl.innerHTML = highlightVerin(editor.value) + "\n";
    hl.scrollTop = editor.scrollTop;
    hl.scrollLeft = editor.scrollLeft;
    openPgLink.href = encodePlaygroundHash(editor.value);
  }
  syncHighlight();

  editor.addEventListener("input", syncHighlight);
  editor.addEventListener("scroll", () => {
    hl.scrollTop = editor.scrollTop;
    hl.scrollLeft = editor.scrollLeft;
  });
  editor.addEventListener("keydown", (ev) => {
    if (ev.key === "Tab") {
      ev.preventDefault();
      const s = editor.selectionStart;
      const e = editor.selectionEnd;
      editor.value = editor.value.slice(0, s) + "  " + editor.value.slice(e);
      editor.selectionStart = editor.selectionEnd = s + 2;
      syncHighlight();
      return;
    }
    if ((ev.ctrlKey || ev.metaKey) && ev.key === "Enter") {
      ev.preventDefault();
      runCell();
    } else if (ev.shiftKey && ev.key === "Enter") {
      ev.preventDefault();
      runCell();
      if (onFocusNext) onFocusNext(idxInChapter + 1);
    }
  });

  let curCompiled = null;
  let curSession = null;
  let extraViews = {};
  let activeOutTab = "console";

  function showTab(tabKey) {
    activeOutTab = tabKey;
    for (const b of outTabs.querySelectorAll("button")) {
      b.classList.toggle("active", b.dataset.tab === tabKey);
    }
    if (tabKey === "console") {
      outBody.style.display = "block";
      extraPanel.style.display = "none";
    } else {
      outBody.style.display = "none";
      extraPanel.style.display = "block";
      const view = extraViews[tabKey];
      subtabsEl.innerHTML = "";
      if (view && Array.isArray(view.subtabs)) {
        view.subtabs.forEach((st, i) => {
          const sb = document.createElement("button");
          sb.type = "button";
          sb.className = "nb-subtab" + (i === 0 ? " active" : "");
          sb.textContent = st.label;
          sb.addEventListener("click", () => {
            for (const x of subtabsEl.querySelectorAll("button")) x.classList.remove("active");
            sb.classList.add("active");
            extraPre.textContent = st.content;
          });
          subtabsEl.appendChild(sb);
        });
        extraPre.textContent = view.subtabs[0]?.content ?? "";
      } else {
        extraPre.textContent = view?.content ?? "";
      }
    }
  }

  function renderOutTabs() {
    outTabs.innerHTML = "";
    const keys = [{ key: "console", label: "PTY & Output" }];
    for (const [k, v] of Object.entries(extraViews)) {
      keys.push({ key: k, label: v.label });
    }
    for (const t of keys) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "nb-out-tab" + (t.key === activeOutTab ? " active" : "");
      b.dataset.tab = t.key;
      b.textContent = t.label;
      b.addEventListener("click", () => showTab(t.key));
      outTabs.appendChild(b);
    }
  }

  function renderSessionState() {
    if (!curCompiled || !curSession) return;
    const { live, logs } = curSession;
    const snap = live.snapshot;
    const lines = [];
    if (logs.length > 0) lines.push(logs.join("").trimEnd());
    if (snap.done && snap.output !== undefined) {
      lines.push("-> return " + JSON.stringify(snap.output, null, 2));
    }
    if (lines.length === 0) {
      lines.push(`[state: ${snap.state}] Machine ready. Click an event button below to step it live.`);
    }
    consoleEl.textContent = lines.join("\n\n");

    // Interactive events & virtual timers for multi-state machines
    eventsEl.innerHTML = "";
    const stObj = curCompiled.graph.states.find((s) => s.name === snap.state);
    if (!snap.done && stObj && (stObj.events.length > 0 || stObj.timers.length > 0)) {
      eventsEl.style.display = "flex";
      const lbl = document.createElement("span");
      lbl.className = "nb-ev-label";
      lbl.textContent = `State "${snap.state}" events:`;
      eventsEl.appendChild(lbl);

      const seenEvents = new Set();
      for (const ev of stObj.events) {
        if (ev.name === "*" || seenEvents.has(ev.name)) continue;
        seenEvents.add(ev.name);
        const defaults = defaultEventArgs(ev.params);
        if (ev.params.length === 0) {
          const isPrefixWildcard = ev.name.endsWith(".*");
          const sendName = isPrefixWildcard ? ev.name.slice(0, -1) + "timeout" : ev.name;
          const eb = document.createElement("button");
          eb.type = "button";
          eb.className = "pg-ev-btn";
          eb.textContent = isPrefixWildcard ? `${sendName} (${ev.name})` : ev.name;
          eb.addEventListener("click", () => {
            try {
              live.step({ name: sendName, args: [] });
              renderSessionState();
            } catch (e) {
              curSession.logs.push(`[error] ${e.message || e}\n`);
              renderSessionState();
            }
          });
          eventsEl.appendChild(eb);
        } else {
          const form = document.createElement("form");
          form.className = "nb-ev-form";
          const inputs = [];
          ev.params.forEach((pName, pi) => {
            const inp = document.createElement("input");
            inp.type = "text";
            inp.className = "nb-ev-input";
            inp.placeholder = String(pName);
            inp.title = String(pName);
            inp.value = String(defaults[pi] ?? "");
            inp.size = Math.max(4, Math.min(14, String(defaults[pi] ?? pName).length + 2));
            form.appendChild(inp);
            inputs.push(inp);
          });
          const eb = document.createElement("button");
          eb.type = "submit";
          eb.className = "pg-ev-btn";
          eb.textContent = ev.name;
          form.appendChild(eb);
          form.addEventListener("submit", (se) => {
            se.preventDefault();
            const parsedArgs = inputs.map((el) => {
              const v = el.value.trim();
              if (v === "true") return true;
              if (v === "false") return false;
              if (v !== "" && !Number.isNaN(Number(v))) return Number(v);
              return v;
            });
            try {
              live.step({ name: ev.name, args: parsedArgs });
              renderSessionState();
            } catch (e) {
              curSession.logs.push(`[error] ${e.message || e}\n`);
              renderSessionState();
            }
          });
          eventsEl.appendChild(form);
        }
      }
      for (const tm of stObj.timers) {
        const tb = document.createElement("button");
        tb.type = "button";
        tb.className = "pg-ev-btn pg-ev-timer";
        tb.textContent = `+${tm.duration}`;
        tb.addEventListener("click", () => {
          try {
            live.step({ name: "__tick__", args: [86_400_000] });
            renderSessionState();
          } catch (e) {
            curSession.logs.push(`[timer error] ${e.message || e}\n`);
            renderSessionState();
          }
        });
        eventsEl.appendChild(tb);
      }
    } else {
      eventsEl.style.display = "none";
    }

    // Live views
    viewsEl.innerHTML = "";
    if (curCompiled.graph.views.length > 0 && typeof live.view === "function") {
      viewsEl.style.display = "flex";
      for (const vw of curCompiled.graph.views) {
        if (vw.params.length > 0) continue;
        try {
          const val = live.view(vw.name);
          const chip = document.createElement("span");
          chip.className = "nb-view-chip";
          chip.innerHTML = `<span class="nb-view-k">${escHtml(vw.name)}</span> = <span class="nb-view-v">${escHtml(JSON.stringify(val))}</span>`;
          viewsEl.appendChild(chip);
        } catch {}
      }
    } else {
      viewsEl.style.display = "none";
    }
  }

  function showError(msg) {
    errEl.style.display = "block";
    errEl.innerHTML = "";
    const d = document.createElement("div");
    d.textContent = msg;
    errEl.appendChild(d);
    const fixes = getBrowserQuickFixes(editor.value, msg);
    if (fixes.length > 0) {
      const row = document.createElement("div");
      row.style.cssText = "display:flex;gap:6px;flex-wrap:wrap;margin-top:8px;";
      for (const fx of fixes.slice(0, 3)) {
        const fb = document.createElement("button");
        fb.type = "button";
        fb.className = "pg-btn";
        fb.textContent = "Fix: " + fx.title;
        fb.addEventListener("click", () => {
          editor.value = fx.apply(editor.value);
          syncHighlight();
          runCell();
        });
        row.appendChild(fb);
      }
      errEl.appendChild(row);
    }
  }

  function runCell(opts = {}) {
    execCounter++;
    const runNum = execCounter;
    inBadge.textContent = `In [${runNum}]:`;
    outBadge.textContent = `Out [${runNum}]:`;
    outShell.style.display = "block";
    errEl.style.display = "none";
    extraViews = {};

    try {
      const src = editor.value;
      curCompiled = compileInBrowser(src);

      if (compiledIsFlowCell(curCompiled, cell)) {
        const flowRes = runFlowInBrowser(src, cell.flowEvents ?? []);
        const lines = [];
        if (flowRes.logs.length > 0) lines.push(flowRes.logs.join("").trimEnd());
        lines.push("-> Flow Summary:\n" + JSON.stringify({
          flowName: flowRes.summary.flowName,
          placements: flowRes.summary.placements,
          zeroCopyTransfers: flowRes.summary.zeroCopyTransfers,
          outputs: Object.fromEntries(
            Object.entries(flowRes.summary.nodes).map(([k, v]) => [k, { state: v.state, output: v.output }]),
          ),
        }, null, 2));
        consoleEl.textContent = lines.join("\n\n");
        eventsEl.style.display = "none";
        viewsEl.style.display = "none";
        extraViews.flow = {
          label: "Flow Diagram (Mermaid)",
          content: flowRes.summary.mermaid,
        };
      } else {
        curSession = createBrowserSession(curCompiled, {}, undefined, [], Boolean(cell.allowUnsafeWasm));
        renderSessionState();
      }

      if (curCompiled.wgsl) {
        const km = curCompiled.gpuMeta?.kernels ?? [];
        const proofHdr = km.map((k) =>
          `Kernel '${k.name}' [tile ${k.tileSize.join("x")}] | bounds proven: ${k.provenBoundsChecks}/${k.totalBoundsChecks} | disjoint: [${k.disjointWriteBuffers.join(", ")}] | barrierUniform: ${k.usesBarrier ? "PROVEN" : "trivial"}${k.fused ? ` | FUSED (${k.fusedLoopCount} loops, eliminated: [${(k.eliminatedIntermediates || []).join(", ")}])` : ""}`
        ).join("\n");
        extraViews.gpu = {
          label: `GPU / WGSL (${km.length})`,
          subtabs: [
            { label: "WebGPU WGSL", content: `// ${proofHdr}\n\n${curCompiled.wgsl}` },
            { label: "LLVM NVPTX (CUDA)", content: curCompiled.nvptx },
            { label: "LLVM AMDGPU (ROCm)", content: curCompiled.amdgpu },
            { label: "Z3 / Lean 4 Proofs", content: `${curCompiled.gpuProofs?.smt2 ?? ""}\n\n${curCompiled.gpuProofs?.lean4 ?? ""}` },
          ],
        };
      }

      if (curCompiled.interfaceSummary) {
        extraViews.iface = {
          label: "Interface (--interface)",
          content: curCompiled.interfaceSummary,
        };
      }

      if (cell.showFormal || cell.verify || opts.verify) {
        const formal = formalExportsInBrowser(curCompiled);
        const subtabs = [];
        if (opts.verify || cell.verify) {
          const vr = verifyInBrowser(curCompiled);
          subtabs.push({
            label: vr.ok ? "BFS Proof: PASS" : "BFS Proof: VIOLATION",
            content: vr.explanation,
          });
        }
        subtabs.push({ label: "TLA+", content: formal.tlaPlus });
        subtabs.push({ label: "Lean 4", content: formal.lean4 });
        subtabs.push({ label: "Z3 SMT-LIB2", content: formal.smtLib });
        extraViews.formal = { label: "Formal Proofs", subtabs };
      }

      if (opts.runTests) {
        const tr = runTestsInBrowser(src);
        const testLines = tr.results.map((r) => `${r.passed ? "PASS" : "FAIL"}  ${r.name}${r.error ? ` -- ${r.error}` : ""}`);
        extraViews.tests = {
          label: `Tests (${tr.passed}/${tr.results.length})`,
          content: testLines.join("\n") || "No inline test blocks found.",
        };
      }

      const wasmKb = compiledIsFlowCell(curCompiled, cell)
        ? "multi-machine flow"
        : `${(curCompiled.wasmBytes / 1024).toFixed(1)} KB .wasm`;
      const caps = (curCompiled.manifest.capabilities || []).join(", ") || "pure";
      statusChip.textContent = "OK";
      statusChip.className = "nb-chip nb-chip-ok";
      metaChip.style.display = "inline-flex";
      metaChip.textContent = `${curCompiled.compileMs.toFixed(1)}ms | ${wasmKb} | caps: ${caps}`;
      inBadge.className = "nb-in-badge ok";
      outBadge.className = "nb-out-badge ok";

      completedCells.add(cell.id);
      saveCompleted();
      updateProgressUI();
      renderOutTabs();

      if (opts.verify && extraViews.formal) showTab("formal");
      else if (opts.runTests && extraViews.tests) showTab("tests");
      else showTab("console");
    } catch (e) {
      statusChip.textContent = "Error";
      statusChip.className = "nb-chip nb-chip-err";
      inBadge.className = "nb-in-badge err";
      outBadge.className = "nb-out-badge err";
      consoleEl.textContent = "";
      eventsEl.style.display = "none";
      viewsEl.style.display = "none";
      renderOutTabs();
      showTab("console");
      showError(e && e.message ? e.message : String(e));
    }
  }

  card.querySelector('[data-role="run"]').addEventListener("click", () => runCell());
  card.querySelector('[data-role="reset"]').addEventListener("click", () => {
    editor.value = cell.source;
    syncHighlight();
    runCell();
  });
  const verifyBtn = card.querySelector('[data-role="verify"]');
  if (verifyBtn) verifyBtn.addEventListener("click", () => runCell({ verify: true }));
  const testsBtn = card.querySelector('[data-role="tests"]');
  if (testsBtn) testsBtn.addEventListener("click", () => runCell({ runTests: true }));

  return { card, runCell, focusEditor: () => editor.focus() };
}

function renderIntroCharts(corpus) {
  const s = corpus?.summary ?? {
    count: 226,
    totalOgSloc: 38836,
    totalStSloc: 18207,
    slocPct: "-53.1",
    ccPct: "-23.8",
    beatV8: 214,
    medRatio: "2.94",
    maxLlvmRatio: "52.08",
    avgWasmKb: "8.5",
    avgNativeKb: "65.9",
  };

  // Compute live per-language stats from corpus libraries
  const langOrder = ["Python", "JavaScript", "TypeScript", "Rust", "Go", "C"];
  const langStats = langOrder.map((lang) => {
    const libs = (corpus?.libraries ?? []).filter((l) => l.og_lang === lang);
    const ratios = libs
      .filter((l) => l.og_us > 0 && l.llvm_us > 0)
      .map((l) => l.og_us / l.llvm_us)
      .sort((a, b) => a - b);
    const med = ratios.length > 0 ? ratios[Math.floor(ratios.length / 2)] : 0;
    const beat = ratios.filter((r) => r >= 1).length;
    const ogSloc = libs.reduce((acc, l) => acc + (l.og_sloc || 0), 0);
    const stSloc = libs.reduce((acc, l) => acc + (l.st_sloc || 0), 0);
    const slocPct = ogSloc > 0 ? Math.round(((stSloc - ogSloc) / ogSloc) * 1000) / 10 : 0;
    return { lang, count: libs.length, med, beat, ogSloc, stSloc, slocPct };
  });

  // Fallback defaults if fetch hasn't populated libraries
  const fallbackLangs = {
    Python: { count: 4, med: 37.82, beat: 4, ogSloc: 180, stSloc: 251, slocPct: 39.4 },
    JavaScript: { count: 198, med: 3.07, beat: 192, ogSloc: 34490, stSloc: 15922, slocPct: -53.8 },
    TypeScript: { count: 11, med: 2.39, beat: 11, ogSloc: 3464, stSloc: 1414, slocPct: -59.2 },
    Rust: { count: 4, med: 1.59, beat: 4, ogSloc: 124, stSloc: 152, slocPct: 22.6 },
    Go: { count: 5, med: 1.08, beat: 3, ogSloc: 428, stSloc: 273, slocPct: -36.2 },
    C: { count: 4, med: 0.82, beat: 0, ogSloc: 150, stSloc: 195, slocPct: 30.0 },
  };
  const resolvedLangs = langStats.map((x) => (x.count > 0 ? x : { lang: x.lang, ...fallbackLangs[x.lang] }));

  // Chart 1: Log-scale Median Speedup (Verin LLVM Native vs Original) across 6 languages
  const maxLog = Math.log10(60);
  const minLog = Math.log10(0.5);
  const logToPct = (v) => Math.max(4, Math.min(100, ((Math.log10(Math.max(0.5, v)) - minLog) / (maxLog - minLog)) * 100));
  const parityX = 110 + (logToPct(1.0) / 100) * 320;
  const speedBarsSvg = resolvedLangs
    .map((d, i) => {
      const y = 18 + i * 38;
      const w = (logToPct(d.med) / 100) * 320;
      const fill = d.med >= 1.0 ? "#10b981" : "#f59e0b";
      return `
        <text x="102" y="${y + 16}" text-anchor="end" class="nb-svg-lbl">${escHtml(d.lang)} (${d.count})</text>
        <rect x="110" y="${y}" width="320" height="24" rx="5" class="nb-svg-track" />
        <rect x="110" y="${y}" width="${w.toFixed(1)}" height="24" rx="5" fill="${fill}" opacity="0.88" />
        <text x="${(118 + w).toFixed(1)}" y="${y + 16}" class="nb-svg-val" fill="${d.med >= 1.0 ? "#34d399" : "#fbbf24"}">${d.med.toFixed(2)}x (${d.beat}/${d.count})</text>
      `;
    })
    .join("");

  const chart1Svg = `
    <svg viewBox="0 0 540 264" width="100%" role="img" aria-label="Median LLVM Native speedup vs original implementation across 6 languages">
      <line x1="${parityX.toFixed(1)}" y1="8" x2="${parityX.toFixed(1)}" y2="246" stroke="#64748b" stroke-dasharray="4 3" stroke-width="1.2" />
      <text x="${parityX.toFixed(1)}" y="259" text-anchor="middle" class="nb-svg-axis">1.0x parity</text>
      ${speedBarsSvg}
    </svg>
  `;

  // Chart 2: Standout Real-World Benchmarks (pick representative winners across languages)
  const wantedSlugs = [
    "p-limit",
    "py-shlex-split",
    "ulid-codec",
    "jwt-lite",
    "cron-schedule",
    "go-filepath-clean",
    "rs-crc32c-castagnoli",
    "gobreaker",
  ];
  const libMap = new Map((corpus?.libraries ?? []).map((l) => [l.slug || l.name, l]));
  const fallbackStandouts = [
    { name: "p-limit", og_lang: "JS", og_sloc: 108, st_sloc: 62, og_us: 1.5728, llvm_us: 0.0302, wasm_bytes: 5222 },
    { name: "py-shlex-split", og_lang: "Python", og_sloc: 45, st_sloc: 74, og_us: 15.0777, llvm_us: 0.2993, wasm_bytes: 11162 },
    { name: "ulid-codec", og_lang: "JS", og_sloc: 170, st_sloc: 79, og_us: 1.2092, llvm_us: 0.0439, wasm_bytes: 12902 },
    { name: "jwt-lite", og_lang: "TS", og_sloc: 84, st_sloc: 58, og_us: 14.88, llvm_us: 0.941, wasm_bytes: 5939 },
    { name: "cron-schedule", og_lang: "TS", og_sloc: 748, st_sloc: 312, og_us: 20.6274, llvm_us: 1.6553, wasm_bytes: 15872 },
    { name: "go-filepath-clean", og_lang: "Go", og_sloc: 32, st_sloc: 32, og_us: 0.4991, llvm_us: 0.1932, wasm_bytes: 10035 },
    { name: "rs-crc32c-castagnoli", og_lang: "Rust", og_sloc: 14, st_sloc: 8, og_us: 0.0979, llvm_us: 0.0412, wasm_bytes: 8909 },
    { name: "gobreaker", og_lang: "Go", og_sloc: 266, st_sloc: 114, og_us: 0.0408, llvm_us: 0.0242, wasm_bytes: 7168 },
  ];
  const standouts = wantedSlugs.map((slug, idx) => {
    const found = libMap.get(slug) ?? fallbackStandouts[idx];
    const ratio = found.og_us > 0 && found.llvm_us > 0 ? found.og_us / found.llvm_us : 1;
    const shortLang = { JavaScript: "JS", TypeScript: "TS", Python: "Py", Go: "Go", Rust: "Rust", C: "C" }[found.og_lang] ?? found.og_lang;
    return {
      name: found.name,
      lang: shortLang,
      ratio,
      slocText: `${found.og_sloc}->${found.st_sloc} SLOC`,
      wasmKb: ((found.wasm_bytes || 0) / 1024).toFixed(1),
    };
  });

  const standoutBarsSvg = standouts
    .map((d, i) => {
      const y = 14 + i * 32;
      const w = (logToPct(d.ratio) / 100) * 245;
      return `
        <text x="158" y="${y + 15}" text-anchor="end" class="nb-svg-lbl">${escHtml(d.name)} [${escHtml(d.lang)}]</text>
        <rect x="166" y="${y}" width="245" height="21" rx="4" class="nb-svg-track" />
        <rect x="166" y="${y}" width="${w.toFixed(1)}" height="21" rx="4" fill="#0ea5e9" opacity="0.88" />
        <text x="${(173 + w).toFixed(1)}" y="${y + 15}" class="nb-svg-val" fill="#7dd3fc">${d.ratio.toFixed(1)}x &middot; ${d.slocText}</text>
      `;
    })
    .join("");

  const chart2Svg = `
    <svg viewBox="0 0 560 278" width="100%" role="img" aria-label="Standout benchmark speedups across real open-source ports">
      ${standoutBarsSvg}
    </svg>
  `;

  // Chart 3: Total Code Compression + AI Agent Code-Mode Savings
  const slocRatio = Number(s.totalStSloc) / Math.max(1, Number(s.totalOgSloc));
  const chart3Svg = `
    <svg viewBox="0 0 520 190" width="100%" role="img" aria-label="Code compression and AI agent token and USD savings">
      <text x="0" y="16" class="nb-svg-sect">1. Total Codebase Size (${s.count} OSS Ports)</text>
      <text x="115" y="42" text-anchor="end" class="nb-svg-lbl">Original (${s.count})</text>
      <rect x="124" y="27" width="300" height="20" rx="4" fill="#475569" />
      <text x="432" y="42" class="nb-svg-val" fill="#cbd5e1">${Number(s.totalOgSloc).toLocaleString()} SLOC</text>
      <text x="115" y="70" text-anchor="end" class="nb-svg-lbl">Verin</text>
      <rect x="124" y="55" width="${(300 * slocRatio).toFixed(1)}" height="20" rx="4" fill="#10b981" />
      <text x="${(132 + 300 * slocRatio).toFixed(1)}" y="70" class="nb-svg-val" fill="#34d399">${Number(s.totalStSloc).toLocaleString()} SLOC (${s.slocPct}%)</text>

      <text x="0" y="110" class="nb-svg-sect">2. AI Agent Eval (Claude Code Native Shell vs Verin Code-Mode)</text>
      <text x="115" y="136" text-anchor="end" class="nb-svg-lbl">Context Tokens</text>
      <rect x="124" y="121" width="300" height="18" rx="4" fill="#475569" opacity="0.55" />
      <rect x="124" y="121" width="98.7" height="18" rx="4" fill="#2dd4bf" />
      <text x="230" y="135" class="nb-svg-val" fill="#5eead4">-67.1% tokens (p=0.0024)</text>

      <text x="115" y="164" text-anchor="end" class="nb-svg-lbl">Real Billed USD</text>
      <rect x="124" y="149" width="300" height="18" rx="4" fill="#475569" opacity="0.55" />
      <rect x="124" y="149" width="168.3" height="18" rx="4" fill="#38bdf8" />
      <text x="300" y="163" class="nb-svg-val" fill="#7dd3fc">-43.9% USD &middot; 100% accuracy</text>
    </svg>
  `;

  return { s, chart1Svg, chart2Svg, chart3Svg };
}

function renderIntroChapter(navTo) {
  chapterHostEl.innerHTML = "";

  const wrap = document.createElement("div");
  wrap.className = "nb-intro";

  const draw = (corpus) => {
    const { s, chart1Svg, chart2Svg, chart3Svg } = renderIntroCharts(corpus);
    wrap.innerHTML = `
      <section class="nb-intro-hero">
        <div class="nb-ch-kicker">Interactive Verin Notebook &middot; Chapter 0 of ${TUTORIAL_CHAPTERS.length - 1}</div>
        <h1>Welcome to Verin</h1>
        <p class="nb-intro-lead">
          <strong>Verin</strong> is a small, formally verifiable, capability-sandboxed programming language designed for
          <strong>AI agents to write reliably</strong> and <strong>humans to audit in seconds</strong>.
          One zero-dependency source file compiles to tiny sandboxed <strong>WebAssembly</strong>,
          <strong>Full-LTO LLVM Native</strong> binaries, and <strong>formally verified GPU shaders</strong> (WebGPU WGSL, CUDA NVPTX, ROCm AMDGPU).
        </p>
        <div class="nb-ch-actions">
          <button type="button" class="btn btn-primary" id="nb-start-ch1">Start Chapter 1: Hello, World &rarr;</button>
          <a class="btn" href="/playground">Open Playground</a>
          <a class="btn btn-ghost" href="/corpus">Full ${s.count}-Port Corpus</a>
          <a class="btn btn-ghost" href="/evals">Agent Evals</a>
        </div>

        <div class="nb-kpi-grid">
          <div class="nb-kpi">
            <div class="nb-kpi-val" style="color:var(--ok)">${s.slocPct}%</div>
            <div class="nb-kpi-lbl">Less code across ${s.count} real OSS ports (${Number(s.totalOgSloc).toLocaleString()} &rarr; ${Number(s.totalStSloc).toLocaleString()} SLOC)</div>
          </div>
          <div class="nb-kpi">
            <div class="nb-kpi-val" style="color:#38bdf8">${s.beatV8}/${s.count}</div>
            <div class="nb-kpi-lbl">Faster than OG in LLVM Native (${s.medRatio}x median, up to ${s.maxLlvmRatio}x)</div>
          </div>
          <div class="nb-kpi">
            <div class="nb-kpi-val" style="color:#a78bfa">${s.avgWasmKb} KB</div>
            <div class="nb-kpi-lbl">Avg sandboxed .wasm (${s.avgNativeKb} KB native, 0 npm deps)</div>
          </div>
          <div class="nb-kpi">
            <div class="nb-kpi-val" style="color:#2dd4bf">-67.1%</div>
            <div class="nb-kpi-lbl">Context tokens vs native Claude Code (-43.9% USD, 100% pass)</div>
          </div>
        </div>
      </section>

      <section class="nb-intro-card">
        <div class="nb-ch-kicker">The Skeptic's Question</div>
        <h2>Why Another Programming Language?</h2>
        <p class="nb-intro-p">
          You don't need another syntax for writing for-loops. You need a language that doesn't fall apart when
          automation touches real systems, waits hours for human approval, runs untrusted AI-generated scripts, or needs
          hardware speed without giving up safety. Here is what breaks in general-purpose code, and what Verin enforces by construction:
        </p>
        <div class="nb-why-grid">
          <div class="nb-why-item">
            <div class="nb-why-bad">Today: Ambient permissions &amp; prompt-based trust</div>
            <div class="nb-why-good">Verin: Capability manifests &amp; one-way (monotonic) budgets</div>
            <p>Every file declares exact capabilities (<code>use fs</code>, <code>use pty</code>, <code>use gpu</code>) baked into the binary manifest and bounded by strictly <strong>monotonic</strong> <code>policy</code> limits (meaning permissions and budgets move in one direction only: nested blocks can tighten limits further, never widen them back up).</p>
          </div>
          <div class="nb-why-item">
            <div class="nb-why-bad">Today: Brittle history replay on long-running workflows</div>
            <div class="nb-why-good">Verin: Inspectable JSON-snapshot durability</div>
            <p>Explicit statecharts pause cleanly as tiny JSON snapshots across crashes or 24h waits, with atomic <code>transact</code> + LIFO <code>unwind</code> rollback on failure.</p>
          </div>
          <div class="nb-why-item">
            <div class="nb-why-bad">Today: Bloated code &amp; regex spaghetti</div>
            <div class="nb-why-good">Verin: Half the code, declarative wire codecs &amp; parsers</div>
            <p>Data pipelines (<code>|</code>), pattern <code>match</code>, binary <code>frame</code>s, EBNF <code>grammar</code>s, and single-source stdlib cut real libraries by <strong>${s.slocPct}% SLOC</strong> and <strong>${s.ccPct}%</strong> complexity.</p>
          </div>
          <div class="nb-why-item">
            <div class="nb-why-bad">Today: Praying tests catch races &amp; state bugs</div>
            <div class="nb-why-good">Verin: Built-in BFS, Lean 4 / TLA+ / Z3 &amp; GPU proofs</div>
            <p>Verify <code>invariant</code> and <code>eventually</code> directly on compiled <code>.wasm</code>, prove <code>parallel for</code> race-freedom, and statically prove GPU kernels free of bounds bugs and warp deadlocks.</p>
          </div>
        </div>
      </section>

      <section class="nb-intro-card">
        <div class="nb-ch-kicker">What Makes Verin Different</div>
        <h2>Verin's 6 Superpowers</h2>
        <div class="nb-super-grid">
          <button type="button" class="nb-super-card" data-jump="code-mode">
            <span class="nb-super-num">01</span>
            <strong>Code Mode &amp; Capability Sandbox</strong>
            <span>Start with 1-line scripts, <code>pty.writeln</code>, <code>|</code> pipelines, and read-only <code>under policy</code> sandboxes.</span>
            <em>Explore Ch 1 &amp; Ch 3 &rarr;</em>
          </button>
          <button type="button" class="nb-super-card" data-jump="protocols-parsers">
            <span class="nb-super-num">02</span>
            <strong>Zero-Dep Stdlib, Frames &amp; Grammars</strong>
            <span>Pure-Verin SHA-256, BLAKE3, AES-256-GCM, CIDR, CSV/JSON, binary <code>frame</code> codecs, and EBNF <code>grammar</code>s.</span>
            <em>Explore Ch 2 &amp; Ch 4 &rarr;</em>
          </button>
          <button type="button" class="nb-super-card" data-jump="light-oop-generics">
            <span class="nb-super-num">03</span>
            <strong>Light-OOP, Payload Enums &amp; Generics [T]</strong>
            <span>Clean <code>object</code> encapsulation, algebraic sum types with exhaustive <code>match</code>, and zero-cost bracket-free <code>[T]</code> generics.</span>
            <em>Explore Ch 5 &rarr;</em>
          </button>
          <button type="button" class="nb-super-card" data-jump="statecharts-formal">
            <span class="nb-super-num">04</span>
            <strong>Durable Statecharts &amp; Formal Proofs</strong>
            <span>Interactive states, timers, <code>transact</code>/<code>unwind</code> rollback, built-in BFS model checking, and Lean 4 / TLA+ / Z3 export.</span>
            <em>Explore Ch 6 &rarr;</em>
          </button>
          <button type="button" class="nb-super-card" data-jump="actors-flows-concurrency">
            <span class="nb-super-num">05</span>
            <strong>Actors, Flows &amp; Race-Free Concurrency</strong>
            <span><code>A &gt;&gt; B &gt;&gt; C</code> multi-machine flows, <code>place { cpu/pool/gpu }</code>, deterministic <code>priority</code>, and race-free <code>parallel for</code>.</span>
            <em>Explore Ch 7 &rarr;</em>
          </button>
          <button type="button" class="nb-super-card" data-jump="simd-gpu-linalg">
            <span class="nb-super-num">06</span>
            <strong>Portable SIMD &amp; Verified GPU Kernels</strong>
            <span>Multi-versioned AVX2/NEON SIMD, <code>comptime</code> tables, verified <code>kernel fn</code> (WGSL/NVPTX/AMDGPU), kernel fusion &amp; <code>linalg.*</code>.</span>
            <em>Explore Ch 8 &rarr;</em>
          </button>
        </div>
      </section>

      <section class="nb-intro-card">
        <div class="nb-ch-kicker">Measured, Honest Data</div>
        <h2>Speed, Footprint &amp; Code Compression</h2>
        <p class="nb-intro-p">
          Every chart below is generated live from our <strong>${s.count}-library open-source benchmark corpus</strong>
          (comparing original JS, TS, Python, Go, Rust, and C libraries against Verin compiled to LLVM Native with fuel metering, bounds safety, and sandboxing still enabled).
        </p>

        <div class="nb-charts-grid">
          <div class="nb-chart-box">
            <div class="nb-chart-title">Median LLVM Native Speedup vs Original (log scale)</div>
            <div class="nb-chart-sub">Beats OG on ${s.beatV8}/${s.count} ports overall; within ~18% of hand-written unsafe C while keeping safety checks on.</div>
            ${chart1Svg}
          </div>
          <div class="nb-chart-box">
            <div class="nb-chart-title">Standout Real-World Ports (Speedup &amp; SLOC)</div>
            <div class="nb-chart-sub">Single-source Verin ports compiled to Full-LTO LLVM Native vs upstream libraries.</div>
            ${chart2Svg}
          </div>
        </div>

        <div class="nb-chart-box" style="margin-top:1rem">
          <div class="nb-chart-title">Codebase Compression &amp; Real AI Agent Evals</div>
          <div class="nb-chart-sub">Shorter, flat code means less human review surface and dramatically fewer LLM context tokens. <a href="/evals">Read full Agent Evals &rarr;</a> &middot; <a href="/corpus">Browse all ${s.count} ports &rarr;</a></div>
          ${chart3Svg}
        </div>
      </section>

      <section class="nb-intro-card nb-howto">
        <div class="nb-ch-kicker">How This Notebook Works</div>
        <h2>Everything Runs Locally in Your Browser Tab</h2>
        <p class="nb-intro-p">
          Over the next <strong>${TUTORIAL_CHAPTERS.length - 1} hands-on chapters (${totalCells} interactive cells)</strong>, you will start from <code>Hello, world!</code>
          and progressively build up to stdlib pipelines, sandboxed CLI tools, binary protocols, Light-OOP &amp; generics,
          verified statecharts, multi-machine flows, SIMD, and verified GPU kernels. Every cell compiles real <code>.verin</code> to
          <code>.wasm</code> right inside your browser with zero server round-trips (and locally compiles to standalone Full-LTO LLVM native binaries and verified GPU shaders from the exact same source). Press <code>Ctrl+Enter</code> to run any cell,
          <code>Shift+Enter</code> to run and advance, or click <strong>Open in Playground</strong> to go deeper.
        </p>
        <div class="nb-ch-actions">
          <button type="button" class="btn btn-primary" id="nb-start-ch1-bot">Begin Chapter 1: Hello, World &rarr;</button>
        </div>
      </section>
    `;

    wrap.querySelector("#nb-start-ch1")?.addEventListener("click", () => navTo(1));
    wrap.querySelector("#nb-start-ch1-bot")?.addEventListener("click", () => navTo(1));
    wrap.querySelectorAll("[data-jump]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const targetId = btn.getAttribute("data-jump");
        const targetIdx = TUTORIAL_CHAPTERS.findIndex((c) => c.id === targetId);
        if (targetIdx >= 0) navTo(targetIdx);
      });
    });
  };

  draw(corpusDataCache);
  chapterHostEl.appendChild(wrap);
  if (!corpusDataCache) {
    loadCorpusData().then((data) => {
      if (data && TUTORIAL_CHAPTERS[activeChapterIdx]?.isIntro) draw(data);
    });
  }
}

function renderChapter() {
  if (!chapterHostEl) return;
  const ch = TUTORIAL_CHAPTERS[activeChapterIdx];
  const navTo = (idx) => {
    activeChapterIdx = idx;
    try {
      history.replaceState(null, "", "#" + TUTORIAL_CHAPTERS[idx].id);
    } catch {}
    renderChapter();
    renderToc();
    window.scrollTo({ top: 0, behavior: "smooth" });
  };

  if (ch.isIntro) {
    renderIntroChapter(navTo);
    return;
  }

  chapterHostEl.innerHTML = "";

  const header = document.createElement("div");
  header.className = "nb-ch-header";
  header.innerHTML = `
    <div class="nb-ch-kicker">Chapter ${ch.num} of ${TUTORIAL_CHAPTERS.length - 1} &middot; ${escHtml(ch.badge)}</div>
    <h1>${escHtml(ch.title)}</h1>
    <p class="nb-ch-summary">${renderProse(ch.summary)}</p>
    <div class="nb-ch-actions">
      <button type="button" class="btn btn-sm btn-primary" id="nb-run-all">&#9654; Run All Cells in Chapter</button>
      ${activeChapterIdx > 0 ? `<button type="button" class="btn btn-sm" id="nb-prev-top">&larr; Prev Chapter</button>` : ""}
      ${activeChapterIdx < TUTORIAL_CHAPTERS.length - 1 ? `<button type="button" class="btn btn-sm" id="nb-next-top">Next Chapter &rarr;</button>` : ""}
    </div>
  `;
  chapterHostEl.appendChild(header);

  if (Array.isArray(ch.concepts) && ch.concepts.length > 0) {
    const primer = document.createElement("section");
    primer.className = "nb-primer";
    primer.innerHTML = `
      <div class="nb-primer-hdr">
        <div class="nb-ch-kicker">Before You Dive In &middot; Concept Primer</div>
        <h2>Key Ideas for Chapter ${ch.num}</h2>
      </div>
      <div class="nb-concept-list">
        ${ch.concepts
          .map(
            (c) => `
          <article class="nb-concept-card">
            <div class="nb-concept-top">
              <h3>${escHtml(c.term)}</h3>
              ${c.tag ? `<span class="nb-chip">${escHtml(c.tag)}</span>` : ""}
            </div>
            <div class="nb-concept-grid">
              <div class="nb-concept-block">
                <div class="nb-concept-lbl">What it is</div>
                <p>${renderProse(c.what)}</p>
              </div>
              <div class="nb-concept-block">
                <div class="nb-concept-lbl">Why it matters</div>
                <p>${renderProse(c.why)}</p>
              </div>
              <div class="nb-concept-block">
                <div class="nb-concept-lbl">How it works</div>
                <p>${renderProse(c.how)}</p>
              </div>
              <div class="nb-concept-block nb-concept-wow">
                <div class="nb-concept-lbl">The WOW in Verin</div>
                <p>${renderProse(c.wow)}</p>
              </div>
            </div>
          </article>
        `,
          )
          .join("")}
      </div>
    `;
    chapterHostEl.appendChild(primer);
  }

  const cellHandles = [];
  const onFocusNext = (nextIdx) => {
    if (cellHandles[nextIdx]) {
      cellHandles[nextIdx].focusEditor();
      cellHandles[nextIdx].card.scrollIntoView({ behavior: "smooth", block: "center" });
    }
  };

  ch.cells.forEach((cell, i) => {
    const handle = createNotebookCell(cell, i, onFocusNext);
    cellHandles.push(handle);
    chapterHostEl.appendChild(handle.card);
  });

  // Auto-run the very first cell of Chapter 1 ("Hello, world!") so newcomers see live output immediately.
  if (ch.id === "code-mode" && cellHandles[0]) {
    cellHandles[0].runCell();
  }

  document.getElementById("nb-run-all")?.addEventListener("click", () => {
    for (const h of cellHandles) h.runCell();
  });

  document.getElementById("nb-prev-top")?.addEventListener("click", () => navTo(activeChapterIdx - 1));
  document.getElementById("nb-next-top")?.addEventListener("click", () => navTo(activeChapterIdx + 1));

  // Bottom chapter footer nav
  const footer = document.createElement("div");
  footer.className = "nb-ch-footer";
  const prevCh = TUTORIAL_CHAPTERS[activeChapterIdx - 1];
  const nextCh = TUTORIAL_CHAPTERS[activeChapterIdx + 1];
  footer.innerHTML = `
    <div>${prevCh ? `<button type="button" class="btn" id="nb-prev-bot">&larr; ${prevCh.isIntro ? "Intro: Welcome to Verin" : `Ch ${prevCh.num}: ${escHtml(prevCh.title)}`}</button>` : ""}</div>
    <div>${nextCh ? `<button type="button" class="btn btn-primary" id="nb-next-bot">Next: Ch ${nextCh.num}: ${escHtml(nextCh.title)} &rarr;</button>` : `<a class="btn btn-primary" href="/playground">Open Full Playground &rarr;</a>`}</div>
  `;
  chapterHostEl.appendChild(footer);
  document.getElementById("nb-prev-bot")?.addEventListener("click", () => navTo(activeChapterIdx - 1));
  document.getElementById("nb-next-bot")?.addEventListener("click", () => navTo(activeChapterIdx + 1));
}

// Resolve optional hash `#chapter-id` or `#cell-id`
const hash = (location.hash || "").replace(/^#/, "");
if (hash) {
  const chIdx = TUTORIAL_CHAPTERS.findIndex(
    (ch) => ch.id === hash || ch.cells.some((c) => c.id === hash),
  );
  if (chIdx >= 0) activeChapterIdx = chIdx;
}

updateProgressUI();
renderChapter();
