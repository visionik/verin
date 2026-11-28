// Client-side searchable Documentation Portal backed by /docs-data.json
(async function () {
  const navEl = document.getElementById("docs-nav");
  const contentEl = document.getElementById("docs-content");
  const searchEl = document.getElementById("docs-search");
  if (!navEl || !contentEl) return;

  const data = await fetch("/docs-data.json").then((r) => r.json());
  const docs = data.docs;
  let activeId = (location.hash || "").replace(/^#/, "") || docs[0]?.id;
  if (!docs.some((d) => d.id === activeId)) activeId = docs[0]?.id;

  const groups = new Map();
  for (const d of docs) {
    if (!groups.has(d.group)) groups.set(d.group, []);
    groups.get(d.group).push(d);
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
      btn.addEventListener("click", () => {
        activeId = btn.getAttribute("data-doc");
        history.replaceState(null, "", "#" + activeId);
        renderNav(searchEl ? searchEl.value : "");
        renderDoc();
        window.scrollTo({ top: 0, behavior: "smooth" });
      });
    });
  }

  function renderDoc() {
    const doc = docs.find((d) => d.id === activeId) || docs[0];
    if (!doc) return;
    contentEl.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:0.5rem;margin-bottom:0.75rem">
        <span class="pill">${esc(doc.group)}</span>
        <span style="font-family:var(--font-mono);font-size:0.78rem;color:var(--ink-soft)">docs/${esc(doc.file)}</span>
      </div>
      ${doc.html}
    `;
    // Add "Try in Playground" buttons on StateScript code blocks
    contentEl.querySelectorAll("pre code").forEach((codeEl) => {
      const cls = codeEl.className || "";
      const txt = codeEl.textContent || "";
      if (cls.includes("lang-st") || cls.includes("lang-statescript") || /\b(state |protocol |policy |invariant |on )/.test(txt)) {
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

  renderNav();
  renderDoc();

  function esc(s) {
    return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }
})();
