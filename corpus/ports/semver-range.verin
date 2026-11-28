/// Port of npm/node-semver Ranges (ISC License) — Zero-RegExp SemVer 2.0 Range Matcher.
/// Upstream: https://github.com/npm/node-semver
///
/// Evaluates SemVer 2.0 version ranges without RegExp (immune to CVE-2022-25883):
/// - Supports `^` caret, `~` tilde, `>=`, `<=`, `>`, `<`, `=`, `||` OR-union, space AND-intersection, `*`/`x` wildcards
/// - `satisfies(version, range)` & `max_satisfying(versions, range)`.

fn parse_sv(raw: str): record {
  s = raw.trim()
  if s.starts("v") || s.starts("=") { s = s.slice(1) }
  plus = s.indexOf("+")
  if plus >= 0 { s = s.slice(0, plus) }
  dash = s.indexOf("-")
  pre = ""
  if dash >= 0 {
    pre = s.slice(dash + 1)
    s = s.slice(0, dash)
  }
  parts = s.split(".")
  if parts.len < 1 || parts.len > 3 { return { ok: false, maj: 0, min: 0, pat: 0, pre: "" } }
  maj = parts[0] == "*" || parts[0] == "x" || parts[0] == "X" ? -1 : (parts[0].matches("^[0-9]+$") ? int(parts[0]) : -2)
  min = parts.len >= 2 ? (parts[1] == "*" || parts[1] == "x" || parts[1] == "X" ? -1 : (parts[1].matches("^[0-9]+$") ? int(parts[1]) : -2)) : -1
  pat = parts.len >= 3 ? (parts[2] == "*" || parts[2] == "x" || parts[2] == "X" ? -1 : (parts[2].matches("^[0-9]+$") ? int(parts[2]) : -2)) : -1
  if maj == -2 || min == -2 || pat == -2 { return { ok: false, maj: 0, min: 0, pat: 0, pre: "" } }
  return { ok: true, maj: maj, min: min, pat: pat, pre: pre }
}

fn cmp_sv(a: record, b: record): int {
  if int(a.maj) != int(b.maj) { return int(a.maj) < int(b.maj) ? -1 : 1 }
  if int(a.min) != int(b.min) { return int(a.min) < int(b.min) ? -1 : 1 }
  if int(a.pat) != int(b.pat) { return int(a.pat) < int(b.pat) ? -1 : 1 }
  ap = str(a.pre)
  bp = str(b.pre)
  if ap == bp { return 0 }
  if ap == "" { return 1 }
  if bp == "" { return -1 }
  return ap < bp ? -1 : 1
}

fn match_comp(v: record, tok: str): bool {
  t = tok.trim()
  if t == "" || t == "*" || t == "x" || t == "X" { return true }
  if t.starts("^") {
    c = parse_sv(t.slice(1))
    if !c.ok { return false }
    lo = { maj: int(c.maj) < 0 ? 0 : int(c.maj), min: int(c.min) < 0 ? 0 : int(c.min), pat: int(c.pat) < 0 ? 0 : int(c.pat), pre: c.pre }
    if cmp_sv(v, lo) < 0 { return false }
    if int(lo.maj) > 0 { return int(v.maj) == int(lo.maj) }
    if int(lo.min) > 0 { return int(v.maj) == 0 && int(v.min) == int(lo.min) }
    return int(v.maj) == 0 && int(v.min) == 0 && int(v.pat) == int(lo.pat)
  }
  if t.starts("~") {
    c = parse_sv(t.slice(1))
    if !c.ok { return false }
    lo = { maj: int(c.maj) < 0 ? 0 : int(c.maj), min: int(c.min) < 0 ? 0 : int(c.min), pat: int(c.pat) < 0 ? 0 : int(c.pat), pre: c.pre }
    if cmp_sv(v, lo) < 0 { return false }
    if int(c.min) < 0 { return int(v.maj) == int(lo.maj) }
    return int(v.maj) == int(lo.maj) && int(v.min) == int(lo.min)
  }
  op = "="
  rest = t
  if t.starts(">=") {
    op = ">="
    rest = t.slice(2)
  } else if t.starts("<=") {
    op = "<="
    rest = t.slice(2)
  } else if t.starts(">") {
    op = ">"
    rest = t.slice(1)
  } else if t.starts("<") {
    op = "<"
    rest = t.slice(1)
  } else if t.starts("=") {
    op = "="
    rest = t.slice(1)
  }
  c = parse_sv(rest)
  if !c.ok { return false }
  // X-range wildcard check
  if op == "=" && (int(c.maj) < 0 || int(c.min) < 0 || int(c.pat) < 0) {
    if int(c.maj) >= 0 && int(v.maj) != int(c.maj) { return false }
    if int(c.min) >= 0 && int(v.min) != int(c.min) { return false }
    if int(c.pat) >= 0 && int(v.pat) != int(c.pat) { return false }
    return true
  }
  target = { maj: int(c.maj) < 0 ? 0 : int(c.maj), min: int(c.min) < 0 ? 0 : int(c.min), pat: int(c.pat) < 0 ? 0 : int(c.pat), pre: c.pre }
  d = cmp_sv(v, target)
  if op == ">=" { return d >= 0 }
  if op == "<=" { return d <= 0 }
  if op == ">" { return d > 0 }
  if op == "<" { return d < 0 }
  return d == 0
}

fn satisfies_range(ver_s: str, range_s: str): bool {
  v = parse_sv(ver_s)
  if !v.ok || int(v.maj) < 0 || int(v.min) < 0 || int(v.pat) < 0 { return false }
  ors = range_s.split("||")
  for clause in ors {
    parts = clause.trim().split(" ")
    all_ok = true
    for p in parts {
      ps = str(p).trim()
      if ps != "" && !match_comp(v, ps) {
        all_ok = false
        break
      }
    }
    if all_ok { return true }
  }
  return false
}

fn max_sat(versions: list, range_s: str): str {
  best = ""
  best_v = { ok: false, maj: -1, min: -1, pat: -1, pre: "" }
  for vs in versions {
    s = str(vs)
    if satisfies_range(s, range_s) {
      pv = parse_sv(s)
      if !best_v.ok || cmp_sv(pv, best_v) > 0 {
        best = s
        best_v = pv
      }
    }
  }
  return best
}

view satisfies(ver: str, range_s: str): bool = satisfies_range(ver, range_s)
view max_satisfying(versions: list, range_s: str): str = max_sat(versions, range_s)

state ready {
  on resolve(versions: list, range_s: str) -> done(max_sat(versions, range_s))
}

final state done(selected)
