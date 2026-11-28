// Tiny POSIX path shim for browser execution of StateScript compiler & VFS.
export function isAbsolute(p) {
  return String(p || "").startsWith("/");
}

export function join(...parts) {
  const joined = parts.filter(Boolean).join("/").replace(/\/+/g, "/");
  const abs = joined.startsWith("/");
  const stack = [];
  for (const seg of joined.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (stack.length > 0 && stack[stack.length - 1] !== "..") stack.pop();
      else if (!abs) stack.push("..");
    } else {
      stack.push(seg);
    }
  }
  return (abs ? "/" : "") + stack.join("/") || (abs ? "/" : ".");
}

export function resolve(...parts) {
  let acc = "/workspace";
  for (const p of parts) {
    if (!p) continue;
    acc = p.startsWith("/") ? join(p) : join(acc, p);
  }
  return acc;
}

export function relative(from, to) {
  const f = resolve(from).split("/").filter(Boolean);
  const t = resolve(to).split("/").filter(Boolean);
  let i = 0;
  while (i < f.length && i < t.length && f[i] === t[i]) i++;
  return [...Array(f.length - i).fill(".."), ...t.slice(i)].join("/") || ".";
}

export function dirname(p) {
  const s = String(p || "").replace(/\/+$/, "");
  const idx = s.lastIndexOf("/");
  if (idx < 0) return ".";
  return idx === 0 ? "/" : s.slice(0, idx);
}

export function basename(p, ext) {
  const s = String(p || "").replace(/\/+$/, "");
  const base = s.slice(s.lastIndexOf("/") + 1);
  return ext && base.endsWith(ext) ? base.slice(0, -ext.length) : base;
}

export function extname(p) {
  const base = basename(p);
  const idx = base.lastIndexOf(".");
  return idx > 0 ? base.slice(idx) : "";
}
