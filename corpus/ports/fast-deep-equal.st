/// Port of epoberezkin/fast-deep-equal (MIT License) — Structural Deep Equality Comparator.
/// Upstream: https://github.com/epoberezkin/fast-deep-equal/blob/master/index.js
///
/// Pure recursive structural equality comparator for arbitrary nested JSON values:
/// - Handles primitives (null, bool, number, string), nested lists (ordered element-wise),
///   and nested records (key-order independent!).
/// - Enforces `max_depth = 32` guard to prevent adversarial stack-overflow DoS.

fn deep_eq(a, b, depth: int): bool {
  if depth > 32 { return false }
  if a == b { return true }
  if a == null || b == null { return false }
  ea = json.encode(a)
  eb = json.encode(b)
  if ea == eb { return true }
  // Lists: order-sensitive element-by-element recursion
  if ea.starts("[") && eb.starts("[") {
    if a.len != b.len { return false }
    for i in 0..a.len {
      if !deep_eq(a[i], b[i], depth + 1) { return false }
    }
    return true
  }
  // Records: order-independent key/value recursion
  if ea.starts("{") && eb.starts("{") {
    ka = a.keys()
    kb = b.keys()
    if ka.len != kb.len { return false }
    for k in ka {
      ks = str(k)
      if !b.has(ks) { return false }
      if !deep_eq(a[ks], b[ks], depth + 1) { return false }
    }
    return true
  }
  return false
}

view equal(a, b): bool = deep_eq(a, b, 0)

state ready {
  on compare(a, b) -> done(deep_eq(a, b, 0))
}

final state done(is_equal)
