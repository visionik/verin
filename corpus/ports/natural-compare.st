/// Port of litejs/natural-compare-lite (MIT License) — Natural Alphanumeric Comparator.
/// Upstream: https://github.com/litejs/natural-compare-lite/blob/master/index.js
///
/// Pure natural alphanumeric comparator (`"file2.txt" < "file10.txt"`, `"v1.2" < "v1.10"`):
/// - Compares embedded multi-digit numeric runs by integer magnitude rather than ASCII order.
/// - Zero external regexes or global `String.alphabet` mutation; includes `sort_natural(list)`.

fn is_dig(c: str): bool {
  return c >= "0" && c <= "9"
}

fn nat_cmp(a: str, b: str): int {
  if a == b { return 0 }
  na = a.len
  nb = b.len
  ia = 0
  ib = 0
  max_it = na + nb + 1
  for _k in 0..max_it {
    if ia >= na && ib >= nb { return 0 }
    if ia >= na { return -1 }
    if ib >= nb { return 1 }
    ca = a.slice(ia, ia + 1)
    cb = b.slice(ib, ib + 1)
    if is_dig(ca) && is_dig(cb) {
      sa = ia
      for _da in 0..na {
        if ia >= na || !is_dig(a.slice(ia, ia + 1)) { break }
        ia += 1
      }
      sb = ib
      for _db in 0..nb {
        if ib >= nb || !is_dig(b.slice(ib, ib + 1)) { break }
        ib += 1
      }
      va = int(a.slice(sa, ia))
      vb = int(b.slice(sb, ib))
      if va < vb { return -1 }
      if va > vb { return 1 }
      continue
    }
    if ca < cb { return -1 }
    if ca > cb { return 1 }
    ia += 1
    ib += 1
  }
  return 0
}

fn sort_natural(xs: list): list {
  out = []
  for x in xs {
    s = str(x)
    inserted = false
    next = []
    for cur in out {
      if !inserted && nat_cmp(s, str(cur)) < 0 {
        next = [...next, s]
        inserted = true
      }
      next = [...next, cur]
    }
    if !inserted { next = [...next, s] }
    out = next
  }
  return out
}

view compare(a: str, b: str): int = nat_cmp(a, b)
view sort(xs: list): list = sort_natural(xs)

state ready {
  on cmp(a: str, b: str) -> done(nat_cmp(a, b))
}

final state done(order)
