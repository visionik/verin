// Client-side searchable Documentation Portal backed by /docs-data.json
// Includes lazy Mermaid v11 SVG diagram rendering with automatic Light/Dark theme re-rendering.
(async function () {
  const navEl = document.getElementById("docs-nav");
  const contentEl = document.getElementById("docs-content");
  const searchEl = document.getElementById("docs-search");
  if (!navEl || !contentEl) return;

  const data = await fetch("/docs-data.json").then((r) => r.json());
  const docs = data.docs;
  function detectInitialDoc() {
    const hashId = (location.hash || "").replace(/^#/, "");
    if (hashId && docs.some((d) => d.id === hashId)) return hashId;
    const p = location.pathname.replace(/\/+$/, "");
    if (p === "/faq") return "faq";
    if (p.startsWith("/docs/")) {
      const id = p.slice(6);
      if (docs.some((d) => d.id === id)) return id;
    }
    const preId = contentEl.getAttribute("data-initial-doc");
    if (preId && docs.some((d) => d.id === preId)) return preId;
    return docs[0]?.id;
  }
  let activeId = detectInitialDoc();

  const groups = new Map();
  for (const d of docs) {
    if (!groups.has(d.group)) groups.set(d.group, []);
    groups.get(d.group).push(d);
  }

  let mermaidPromise = null;
  let mermaidCounter = 0;

  function loadMermaid() {
    if (!mermaidPromise) {
      mermaidPromise = import("https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.esm.min.mjs")
        .then((mod) => mod.default || mod)
        .catch(() => null);
    }
    return mermaidPromise;
  }

  async function renderMermaids() {
    const nodes = Array.from(contentEl.querySelectorAll(".mermaid[data-mermaid]"));
    if (nodes.length === 0) return;

    const mermaid = await loadMermaid();
    const isDark = document.documentElement.getAttribute("data-theme") === "dark";

    if (!mermaid) {
      // Offline / CDN-blocked fallback: display clean code block instead of broken text
      for (const node of nodes) {
        const src = node.getAttribute("data-mermaid") || "";
        node.innerHTML = `<pre class="mermaid-src-fallback"><code>${esc(src)}</code></pre>`;
      }
      return;
    }

    mermaid.initialize({
      startOnLoad: false,
      securityLevel: "loose",
      theme: isDark ? "dark" : "neutral",
      fontFamily: "ui-sans-serif, -apple-system, BlinkMacSystemFont, 'Segoe UI', Inter, sans-serif",
    });

    for (const node of nodes) {
      const src = node.getAttribute("data-mermaid") || "";
      if (!src.trim()) continue;
      try {
        const id = `ss-mmd-${++mermaidCounter}`;
        const { svg } = await mermaid.render(id, src);
        node.innerHTML = svg;
      } catch {
        node.innerHTML = `<pre class="mermaid-src-fallback"><code>${esc(src)}</code></pre>`;
      }
    }
  }

  function renderNav(filter = "") {
    const q = filter.trim().toLowerCase();
    let html = "";
    for (const [grp, items] of groups.entries()) {
      const matched = items.filter((d) => {
        if (!q) return true;
        return d.title.toLowerCase().includes(q) || d.plainText.toLowerCase().includes(q);
      });
      if (matched.length === 0) continue;
      html += `<div class="docs-group-title">${esc(grp)}</div>`;
      for (const d of matched) {
        const cls = d.id === activeId ? "docs-nav-btn active" : "docs-nav-btn";
        html += `<button class="${cls}" data-doc="${esc(d.id)}">${esc(d.title)}</button>`;
      }
    }
    navEl.innerHTML = html || `<p style="color:var(--ink-soft);font-size:0.86rem">No matching docs.</p>`;
    navEl.querySelectorAll(".docs-nav-btn").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.preventDefault();
        activeId = btn.getAttribute("data-doc");
        const targetUrl = activeId === "faq" ? "/faq" : `/docs/${activeId}`;
        history.pushState({ docId: activeId }, "", targetUrl);
        renderNav(searchEl ? searchEl.value : "");
        renderDoc();
        window.scrollTo({ top: 0, behavior: "smooth" });
      });
    });
  }

  function renderDoc() {
    const doc = docs.find((d) => d.id === activeId) || docs[0];
    if (!doc) return;
    const navDocs = document.getElementById("nav-docs");
    const navFaq = document.getElementById("nav-faq");
    if (navDocs && navFaq) {
      navDocs.classList.toggle("active", doc.id !== "faq");
      navFaq.classList.toggle("active", doc.id === "faq");
    }
    contentEl.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:0.5rem;margin-bottom:0.75rem">
        <span class="pill">${esc(doc.group)}</span>
        <a href="https://github.com/visionik/verin/blob/main/docs/${esc(doc.file)}" target="_blank" rel="noopener" style="font-family:var(--font-mono);font-size:0.78rem;color:var(--ink-soft)">docs/${esc(doc.file)} ↗</a>
      </div>
      ${doc.html}
    `;
    // Add "Open in Playground →" buttons on Verin code blocks
    contentEl.querySelectorAll("pre code").forEach((codeEl) => {
      const cls = codeEl.className || "";
      const txt = codeEl.textContent || "";
      if (cls.includes("lang-verin") || cls.includes("lang-statescript") || /\b(state |protocol |policy |invariant |on )/.test(txt)) {
        const pre = codeEl.parentElement;
        if (!pre) return;
        const bar = document.createElement("div");
        bar.style.cssText = "display:flex;justify-content:flex-end;gap:0.4rem;margin-bottom:0.4rem;";
        const tryBtn = document.createElement("a");
        tryBtn.className = "btn btn-sm";
        tryBtn.style.cssText = "font-size:0.74rem;padding:0.2rem 0.55rem;";
        tryBtn.textContent = "Open in Playground →";
        tryBtn.href = "/playground#code=" + encodeURIComponent(btoa(unescape(encodeURIComponent(txt))));
        bar.appendChild(tryBtn);
        pre.parentElement?.insertBefore(bar, pre);
      }
    });
    renderMermaids();
  }

  if (searchEl) {
    searchEl.addEventListener("input", () => renderNav(searchEl.value));
  }
  window.addEventListener("hashchange", () => {
    const id = (location.hash || "").replace(/^#/, "");
    if (docs.some((d) => d.id === id)) {
      activeId = id;
      renderNav(searchEl ? searchEl.value : "");
      renderDoc();
    }
  });
  window.addEventListener("popstate", () => {
    activeId = detectInitialDoc();
    renderNav(searchEl ? searchEl.value : "");
    renderDoc();
  });
  window.addEventListener("ss-theme-change", () => renderMermaids());

  renderNav();
  renderDoc();

  function esc(s) {
    return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }
})();
