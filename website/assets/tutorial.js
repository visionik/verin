// Interactive Jupyter-Notebook-Style Verin Tutorial
// Runs 100% client-side in WebAssembly via /engine/browser-entry.js!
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
    const doneInCh = ch.cells.filter((c) => completedCells.has(c.id)).length;
    const allDone = doneInCh === ch.cells.length;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "nb-toc-item" + (idx === activeChapterIdx ? " active" : "") + (allDone ? " done" : "");
    btn.innerHTML = `
      <span class="nb-toc-num">${allDone ? "&#10003;" : ch.num}</span>
      <span class="nb-toc-meta">
        <span class="nb-toc-title">${escHtml(ch.title)}</span>
        <span class="nb-toc-sub">${escHtml(ch.badge)} &middot; ${doneInCh}/${ch.cells.length} cells</span>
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
          const eb = document.createElement("button");
          eb.type = "button";
          eb.className = "pg-ev-btn";
          eb.textContent = ev.name;
          eb.addEventListener("click", () => {
            try {
              live.step({ name: ev.name, args: [] });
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
        curSession = createBrowserSession(curCompiled);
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

function renderChapter() {
  if (!chapterHostEl) return;
  const ch = TUTORIAL_CHAPTERS[activeChapterIdx];
  chapterHostEl.innerHTML = "";

  const header = document.createElement("div");
  header.className = "nb-ch-header";
  header.innerHTML = `
    <div class="nb-ch-kicker">Chapter ${ch.num} of ${TUTORIAL_CHAPTERS.length} &middot; ${escHtml(ch.badge)}</div>
    <h1>${escHtml(ch.title)}</h1>
    <p class="nb-ch-summary">${renderProse(ch.summary)}</p>
    <div class="nb-ch-actions">
      <button type="button" class="btn btn-sm btn-primary" id="nb-run-all">&#9654; Run All Cells in Chapter</button>
      ${activeChapterIdx > 0 ? `<button type="button" class="btn btn-sm" id="nb-prev-top">&larr; Prev Chapter</button>` : ""}
      ${activeChapterIdx < TUTORIAL_CHAPTERS.length - 1 ? `<button type="button" class="btn btn-sm" id="nb-next-top">Next Chapter &rarr;</button>` : ""}
    </div>
  `;
  chapterHostEl.appendChild(header);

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

  // Auto-run the very first cell of Chapter 1 ("Hello, world!") so newcomers see live output immediately!
  if (activeChapterIdx === 0 && cellHandles[0]) {
    cellHandles[0].runCell();
  }

  document.getElementById("nb-run-all")?.addEventListener("click", () => {
    for (const h of cellHandles) h.runCell();
  });

  const navTo = (idx) => {
    activeChapterIdx = idx;
    try {
      history.replaceState(null, "", "#" + TUTORIAL_CHAPTERS[idx].id);
    } catch {}
    renderChapter();
    renderToc();
    window.scrollTo({ top: 0, behavior: "smooth" });
  };
  document.getElementById("nb-prev-top")?.addEventListener("click", () => navTo(activeChapterIdx - 1));
  document.getElementById("nb-next-top")?.addEventListener("click", () => navTo(activeChapterIdx + 1));

  // Bottom chapter footer nav
  const footer = document.createElement("div");
  footer.className = "nb-ch-footer";
  const prevCh = TUTORIAL_CHAPTERS[activeChapterIdx - 1];
  const nextCh = TUTORIAL_CHAPTERS[activeChapterIdx + 1];
  footer.innerHTML = `
    <div>${prevCh ? `<button type="button" class="btn" id="nb-prev-bot">&larr; Ch ${prevCh.num}: ${escHtml(prevCh.title)}</button>` : ""}</div>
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
