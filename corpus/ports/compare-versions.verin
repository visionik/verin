/// Port of omichelsen/compare-versions (MIT License) — Flexible SemVer Version Comparator.
/// Upstream: https://github.com/omichelsen/compare-versions/blob/main/src/compareVersions.ts
///
/// Zero-RegExp flexible SemVer / dotted version comparator & operator evaluator:
/// - Handles optional prefixes (`v`, `=`, `^`, `~`), variable-length dotted numeric parts
///   (`1`, `1.2`, `1.2.3`, `1.2.3.4`), wildcards (`*`, `x`, `X`), prerelease identifiers
///   (`1.0.0-alpha.1 < 1.0.0-alpha.2 < 1.0.0-beta < 1.0.0`), and ignores `+build` metadata.
/// - Supports `compare(v1, v2)` (-1/0/1) and `satisfies_op(v1, op, v2)` (`>`, `>=`, `<`, `<=`, `=`).

fn is_all_digits(s: str): bool {
  if s == "" { return false }
  for i in 0..s.len {
    c = s.slice(i, i + 1)
    if c < "0" || c > "9" { return false }
  }
  return true
}

fn parse_ver(raw: str): record {
  s = raw.trim()
  // Strip leading prefix chars v/V/^/~/</>/=
  i = 0
  for _k in 0..s.len {
    if i >= s.len { break }
    c = s.slice(i, i + 1)
    if c == "v" || c == "V" || c == "^" || c == "~" || c == "<" || c == ">" || c == "=" {
      i += 1
    } else {
      break
    }
  }
  s = s.slice(i, s.len)
  plus = s.indexOf("+")
  if plus >= 0 { s = s.slice(0, plus) }
  dash = s.indexOf("-")
  main_str = dash >= 0 ? s.slice(0, dash) : s
  pre_str = dash >= 0 ? s.slice(dash + 1, s.len) : ""
  if main_str == "" { return { ok: false, segs: [], pre: [] } }
  segs = main_str.split(".")
  pre = pre_str == "" ? [] : pre_str.split(".")
  return { ok: true, segs: segs, pre: pre }
}

fn cmp_atom(a: str, b: str): int {
  if a == "*" || a == "x" || a == "X" || b == "*" || b == "x" || b == "X" { return 0 }
  a_num = is_all_digits(a)
  b_num = is_all_digits(b)
  if a_num && b_num {
    ai = int(a)
    bi = int(b)
    if ai > bi { return 1 }
    if ai < bi { return -1 }
    return 0
  }
  if a > b { return 1 }
  if a < b { return -1 }
  return 0
}

fn cmp_lists(a: list, b: list): int {
  n = a.len > b.len ? a.len : b.len
  for i in 0..n {
    sa = i < a.len ? str(a[i]) : "0"
    sb = i < b.len ? str(b[i]) : "0"
    r = cmp_atom(sa, sb)
    if r != 0 { return r }
  }
  return 0
}

fn cmp_versions(v1: str, v2: str): int {
  p1 = parse_ver(v1)
  p2 = parse_ver(v2)
  if !p1.ok || !p2.ok { return 0 }
  r = cmp_lists(p1.segs, p2.segs)
  if r != 0 { return r }
  has1 = p1.pre.len > 0
  has2 = p2.pre.len > 0
  if has1 && has2 { return cmp_lists(p1.pre, p2.pre) }
  if has1 { return -1 }
  if has2 { return 1 }
  return 0
}

fn eval_op(v1: str, op: str, v2: str): bool {
  c = cmp_versions(v1, v2)
  return match op {
    ">" => c > 0,
    ">=" => c >= 0,
    "<" => c < 0,
    "<=" => c <= 0,
    "=" => c == 0,
    "==" => c == 0,
    _ => false,
  }
}

view compare(v1: str, v2: str): int = cmp_versions(v1, v2)
view satisfies_op(v1: str, op: str, v2: str): bool = eval_op(v1, op, v2)

state ready {
  on check(v1: str, v2: str) -> done(cmp_versions(v1, v2))
}

final state done(cmp)
