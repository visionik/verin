/// Port of Starcounter-Jack/JSON-Patch (MIT License) — RFC 6902 Atomic JSON Patch.
/// Upstream: https://github.com/Starcounter-Jack/JSON-Patch/blob/master/src/core.ts
///
/// Implements all 6 RFC 6902 operations (`add`, `remove`, `replace`, `move`, `copy`, `test`):
/// - Pure functional copy-on-write execution: if ANY operation fails (e.g. `test` mismatch or
///   missing path), the original document is returned untouched (atomic all-or-nothing!).
/// - Rejects `__proto__`/`constructor`/`prototype` pointer tokens everywhere.

fn is_unsafe(k: str): bool {
  return k == "__proto__" || k == "constructor" || k == "prototype"
}

fn is_uint(s: str): bool {
  return s.matches("^(0|[1-9][0-9]*)$")
}

fn parse_ptr(ptr: str): list {
  if ptr == "" { return [] }
  if !ptr.starts("/") { return [] }
  parts = ptr.slice(1).split("/")
  out = []
  for p in parts {
    out = [...out, p.replace("~1", "/").replace("~0", "~")]
  }
  return out
}

fn ptr_get(doc, toks: list, idx: int): record {
  if idx >= toks.len { return { ok: true, value: doc } }
  if doc == null { return { ok: false, value: null } }
  t = toks[idx]
  if is_unsafe(t) { return { ok: false, value: null } }
  if is_uint(t) && json.encode(doc).starts("[") {
    n = int(t)
    if n < 0 || n >= doc.len { return { ok: false, value: null } }
    return ptr_get(doc[n], toks, idx + 1)
  }
  if doc.has(t) { return ptr_get(doc[t], toks, idx + 1) }
  return { ok: false, value: null }
}

fn ptr_add(doc, toks: list, idx: int, val): record {
  if idx >= toks.len { return { ok: true, doc: val } }
  t = toks[idx]
  if is_unsafe(t) { return { ok: false, error: "unsafe key" } }
  is_last = idx + 1 == toks.len

  if json.encode(doc).starts("[") {
    if is_last {
      if t == "-" { return { ok: true, doc: [...doc, val] } }
      if !is_uint(t) { return { ok: false, error: "invalid array index" } }
      pos = int(t)
      if pos < 0 || pos > doc.len { return { ok: false, error: "array index out of bounds" } }
      out = []
      for i in 0..pos { out = [...out, doc[i]] }
      out = [...out, val]
      for i in pos..doc.len { out = [...out, doc[i]] }
      return { ok: true, doc: out }
    }
    if !is_uint(t) { return { ok: false, error: "invalid array index" } }
    pos = int(t)
    if pos < 0 || pos >= doc.len { return { ok: false, error: "array index out of bounds" } }
    sub = ptr_add(doc[pos], toks, idx + 1, val)
    if !sub.ok { return sub }
    out = []
    for i in 0..doc.len { out = [...out, i == pos ? sub.doc : doc[i]] }
    return { ok: true, doc: out }
  }

  if doc == null { return { ok: false, error: "cannot traverse null" } }
  if is_last { return { ok: true, doc: doc.set(t, val) } }
  if !doc.has(t) { return { ok: false, error: "missing parent path: " + t } }
  sub = ptr_add(doc[t], toks, idx + 1, val)
  if !sub.ok { return sub }
  return { ok: true, doc: doc.set(t, sub.doc) }
}

fn ptr_remove(doc, toks: list, idx: int): record {
  if doc == null || idx >= toks.len { return { ok: false, error: "invalid remove path" } }
  t = toks[idx]
  if is_unsafe(t) { return { ok: false, error: "unsafe key" } }
  is_last = idx + 1 == toks.len

  if json.encode(doc).starts("[") {
    if !is_uint(t) { return { ok: false, error: "invalid array index" } }
    pos = int(t)
    if pos < 0 || pos >= doc.len { return { ok: false, error: "array index out of bounds" } }
    if is_last {
      out = []
      for i in 0..doc.len {
        if i != pos { out = [...out, doc[i]] }
      }
      return { ok: true, doc: out, removed: doc[pos] }
    }
    sub = ptr_remove(doc[pos], toks, idx + 1)
    if !sub.ok { return sub }
    out = []
    for i in 0..doc.len { out = [...out, i == pos ? sub.doc : doc[i]] }
    return { ok: true, doc: out, removed: sub.removed }
  }

  if !doc.has(t) { return { ok: false, error: "missing key: " + t } }
  if is_last {
    return { ok: true, doc: doc.del(t), removed: doc[t] }
  }
  sub = ptr_remove(doc[t], toks, idx + 1)
  if !sub.ok { return sub }
  return { ok: true, doc: doc.set(t, sub.doc), removed: sub.removed }
}

fn apply_one(doc, op: record): record {
  kind = str(op.op ?? "")
  path = str(op.path ?? "")
  if path != "" && !path.starts("/") { return { ok: false, error: "invalid pointer" } }
  toks = parse_ptr(path)

  if kind == "add" {
    return ptr_add(doc, toks, 0, op.value)
  }
  if kind == "remove" {
    return ptr_remove(doc, toks, 0)
  }
  if kind == "replace" {
    chk = ptr_get(doc, toks, 0)
    if !chk.ok { return { ok: false, error: "replace target missing" } }
    rem = ptr_remove(doc, toks, 0)
    if !rem.ok { return rem }
    return ptr_add(rem.doc, toks, 0, op.value)
  }
  if kind == "move" {
    from_p = str(op.from ?? "")
    ftoks = parse_ptr(from_p)
    rem = ptr_remove(doc, ftoks, 0)
    if !rem.ok { return rem }
    return ptr_add(rem.doc, toks, 0, rem.removed)
  }
  if kind == "copy" {
    from_p = str(op.from ?? "")
    g = ptr_get(doc, parse_ptr(from_p), 0)
    if !g.ok { return { ok: false, error: "copy source missing" } }
    return ptr_add(doc, toks, 0, g.value)
  }
  if kind == "test" {
    g = ptr_get(doc, toks, 0)
    if !g.ok { return { ok: false, error: "test path missing" } }
    if json.encode(g.value) != json.encode(op.value) {
      return { ok: false, error: "test assertion failed" }
    }
    return { ok: true, doc: doc }
  }
  return { ok: false, error: "unknown op: " + kind }
}

fn apply_patch(doc, patch: list): record {
  cur = doc
  for op in patch {
    res = apply_one(cur, op)
    if !res.ok {
      // Atomic rollback: return original doc unchanged!
      return { ok: false, doc: doc, error: res.error }
    }
    cur = res.doc
  }
  return { ok: true, doc: cur }
}

view apply(doc, patch: list): record = apply_patch(doc, patch)

state ready {
  on patch_doc(doc, patch: list) -> done(apply_patch(doc, patch))
}

final state done(patched)
