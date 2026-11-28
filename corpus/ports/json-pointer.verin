/// Port of manuelstofer/json-pointer (MIT License) — RFC 6901 JSON Pointer.
/// Upstream: https://github.com/manuelstofer/json-pointer/blob/master/index.js
///
/// OG Bugs/Issues Fixed in StateScript:
/// 1. Prototype pollution on FINAL path segment: OG `set()` only checked `__proto__`,
///    `constructor`, `prototype` on intermediate tokens, allowing `set(obj, "/__proto__", ...)`!
///    Fixed to reject unsafe keys at EVERY segment including the leaf.
/// 2. Pure immutable functional `set`/`remove` never mutates caller snapshots in-place.

fn is_unsafe_key(k: str): bool {
  return k == "__proto__" || k == "constructor" || k == "prototype"
}

fn escape_tok(tok: str): str {
  return tok.replace("~", "~0").replace("/", "~1")
}

fn unescape_tok(tok: str): str {
  return tok.replace("~1", "/").replace("~0", "~")
}

fn parse_ptr(ptr: str): list {
  if ptr == "" { return [] }
  if !ptr.starts("/") { return [] }
  raw = ptr.slice(1).split("/")
  out = []
  for seg in raw {
    out = [...out, unescape_tok(seg)]
  }
  return out
}

fn compile_ptr(tokens: list): str {
  if tokens.len == 0 { return "" }
  out = []
  for tok in tokens {
    out = [...out, escape_tok(str(tok))]
  }
  return "/" + out.join("/")
}

fn is_uint(s: str): bool {
  return s.matches("^(0|[1-9][0-9]*)$")
}

fn get_at(doc, tokens: list, idx: int): record {
  if idx >= tokens.len { return { ok: true, value: doc } }
  if doc == null { return { ok: false, value: null } }
  tok = tokens[idx]
  if is_unsafe_key(tok) { return { ok: false, value: null } }

  // Check list index or record key
  if is_uint(tok) && json.encode(doc).starts("[") {
    n = int(tok)
    if n < 0 || n >= doc.len { return { ok: false, value: null } }
    return get_at(doc[n], tokens, idx + 1)
  }
  if doc.has(tok) {
    return get_at(doc[tok], tokens, idx + 1)
  }
  return { ok: false, value: null }
}

fn set_at(doc, tokens: list, idx: int, val) {
  tok = tokens[idx]
  if is_unsafe_key(tok) { return doc }
  is_last = idx + 1 == tokens.len

  if is_last {
    if json.encode(doc).starts("[") {
      if tok == "-" { return [...doc, val] }
      if is_uint(tok) {
        pos = int(tok)
        out = []
        for i in 0..doc.len {
          out = [...out, i == pos ? val : doc[i]]
        }
        if pos >= doc.len { out = [...out, val] }
        return out
      }
      return doc
    }
    base = doc == null ? {} : doc
    return base.set(tok, val)
  }

  nxt = tokens[idx + 1]
  if json.encode(doc).starts("[") && is_uint(tok) {
    pos = int(tok)
    child = pos < doc.len ? doc[pos] : (is_uint(nxt) || nxt == "-" ? [] : {})
    updated = set_at(child, tokens, idx + 1, val)
    out = []
    for i in 0..doc.len {
      out = [...out, i == pos ? updated : doc[i]]
    }
    return out
  }

  base = doc == null ? {} : doc
  child = base.has(tok) ? base[tok] : (is_uint(nxt) || nxt == "-" ? [] : {})
  return base.set(tok, set_at(child, tokens, idx + 1, val))
}

fn ptr_get(doc, ptr: str): record {
  if ptr != "" && !ptr.starts("/") { return { ok: false, value: null } }
  return get_at(doc, parse_ptr(ptr), 0)
}

fn ptr_has(doc, ptr: str): bool {
  return ptr_get(doc, ptr).ok
}

fn ptr_set(doc, ptr: str, val) {
  if ptr == "" || !ptr.starts("/") { return doc }
  tokens = parse_ptr(ptr)
  if tokens.len == 0 { return doc }
  return set_at(doc, tokens, 0, val)
}

view parse(ptr: str): list = parse_ptr(ptr)
view compile(tokens: list): str = compile_ptr(tokens)
view get(doc, ptr: str): record = ptr_get(doc, ptr)
view has(doc, ptr: str): bool = ptr_has(doc, ptr)
view set(doc, ptr: str, val) = ptr_set(doc, ptr, val)

state ready {
  on query(doc, ptr: str) -> done(ptr_get(doc, ptr))
}

final state done(result)
