/// Port of hughsk/flat (BSD-3-Clause License) — Nested JSON Flattener & Unflattener.
/// Upstream: https://github.com/hughsk/flat/blob/master/index.js
///
/// Pure recursive JSON flattener & prototype-safe unflattener:
/// - `flatten(obj, delim)`: collapses arbitrarily nested records & lists into delimited dot-keys.
/// - `unflatten(flat, delim)`: reconstructs nested record hierarchy while rejecting
///   `__proto__`, `constructor`, and `prototype` at every path segment!
/// - Enforces `max_depth = 32` to prevent stack-overflow DoS on adversarial inputs.

fn is_safe_key(k: str): bool {
  return k != "" && k != "__proto__" && k != "constructor" && k != "prototype"
}

fn flatten_into(v, prefix: str, delim: str, out: record, depth: int): record {
  res = out
  if depth > 32 || v == null {
    return prefix == "" ? res : res.set(prefix, v)
  }
  enc = json.encode(v)
  if enc.starts("{") {
    ks = v.keys()
    if ks.len == 0 {
      return prefix == "" ? res : res.set(prefix, v)
    }
    for k in ks {
      ks_str = str(k)
      nk = prefix == "" ? ks_str : prefix + delim + ks_str
      res = flatten_into(v[ks_str], nk, delim, res, depth + 1)
    }
    return res
  }
  if enc.starts("[") {
    if v.len == 0 {
      return prefix == "" ? res : res.set(prefix, v)
    }
    for i in 0..v.len {
      nk = prefix == "" ? str(i) : prefix + delim + str(i)
      res = flatten_into(v[i], nk, delim, res, depth + 1)
    }
    return res
  }
  return prefix == "" ? res : res.set(prefix, v)
}

fn set_path_rec(obj: record, segs: list, idx: int, val): record {
  k = str(segs[idx])
  if !is_safe_key(k) { return obj }
  if idx == segs.len - 1 { return obj.set(k, val) }
  child = obj.has(k) && obj[k] != null && json.encode(obj[k]).starts("{") ? obj[k] : {}
  return obj.set(k, set_path_rec(child, segs, idx + 1, val))
}

fn unflatten_obj(flat: record, delim: str): record {
  out = {}
  for k in flat.keys() {
    ks = str(k)
    segs = ks.split(delim)
    safe = true
    for s in segs {
      if !is_safe_key(str(s)) { safe = false; break }
    }
    if safe && segs.len > 0 {
      out = set_path_rec(out, segs, 0, flat[ks])
    }
  }
  return out
}

view flatten(obj, delim: str = "."): record = flatten_into(obj, "", delim, {}, 0)
view unflatten(flat: record, delim: str = "."): record = unflatten_obj(flat, delim)

state ready {
  on run_flatten(obj) -> done(flatten_into(obj, "", ".", {}, 0))
}

final state done(flattened)
