/// Port of omichelsen/compare-versions (MIT License) — SemVer Parser, Comparator & Range Matcher.
/// Upstream: https://github.com/omichelsen/compare-versions/blob/main/src/
///
/// OG Bugs/Issues Fixed in StateScript:
/// 1. `parseInt("1alpha")` prefix bug: OG `tryParse("1alpha")` returned `1`, making
///    `"1.0.0-1alpha" == "1.0.0-1beta"`! Fixed with strict `.isInt()` check.
/// 2. Pre-release segment length bug (SemVer 2.0 §11.4.4): OG padded missing pre-release
///    segments with `'0'`, making `"1.0.0-alpha" == "1.0.0-alpha.0"` instead of `<`!
///    Fixed: a larger set of pre-release fields strictly outranks a shorter prefix.
/// 3. `^0.0.0` caret range bug: OG computed `findIndex(v => v !== '0') + 1 == 0 -> i = 1`,
///    making `satisfies("0.9.9", "^0.0.0") == true`! Fixed: `^0.0.0` matches ONLY `0.0.0`.

fn strip_prefix(v: str): str {
  s = v.trim()
  if s.starts("v") || s.starts("V") { return s.slice(1) }
  return s
}

fn is_wildcard(s: str): bool {
  return s == "*" || s == "x" || s == "X"
}

fn parse_semver(raw: str): record {
  s = strip_prefix(raw)
  // Drop +build metadata (ignored in SemVer precedence)
  plus = s.indexOf("+")
  no_build = plus >= 0 ? s.slice(0, plus) : s
  dash = no_build.indexOf("-")
  core_str = dash >= 0 ? no_build.slice(0, dash) : no_build
  pre_str = dash >= 0 ? no_build.slice(dash + 1) : ""

  parts = core_str.split(".")
  if parts.len < 1 || parts.len > 4 { return { ok: false } }
  for p in parts {
    if !p.isInt() && !is_wildcard(p) { return { ok: false } }
  }
  return {
    ok: true,
    major: parts[0],
    minor: parts.len > 1 ? parts[1] : "0",
    patch: parts.len > 2 ? parts[2] : "0",
    has_minor: parts.len > 1,
    has_patch: parts.len > 2,
    core: parts,
    pre: pre_str == "" ? [] : pre_str.split("."),
  }
}

fn cmp_ident(a: str, b: str): int {
  if is_wildcard(a) || is_wildcard(b) { return 0 }
  a_num = a.isInt()
  b_num = b.isInt()
  // Fix OG bug: only treat as integer if ENTIRE identifier is digits (never parseInt("1alpha")!)
  if a_num && b_num {
    ai = int(a)
    bi = int(b)
    if ai > bi { return 1 }
    if ai < bi { return -1 }
    return 0
  }
  // SemVer 2.0 §11.4.3: numeric identifiers always have lower precedence than non-numeric
  if a_num && !b_num { return -1 }
  if !a_num && b_num { return 1 }
  if a > b { return 1 }
  if a < b { return -1 }
  return 0
}

fn cmp_list(xs: list, ys: list, pad_zero: bool): int {
  return match [xs, ys] {
    [[], []] => 0
    [[], [yh, ...yt]] => pad_zero ? cmp_ident("0", yh) : -1
    [[xh, ...xt], []] => pad_zero ? cmp_ident(xh, "0") : 1
    [[xh, ...xt], [yh, ...yt]] => {
      c = cmp_ident(xh, yh)
      c != 0 ? c : cmp_list(xt, yt, pad_zero)
    }
  }
}

fn compare_versions(v1: str, v2: str): int {
  p1 = parse_semver(v1)
  p2 = parse_semver(v2)
  if !p1.ok || !p2.ok { fail("Invalid semver argument")? }

  core_cmp = cmp_list(p1.core, p2.core, true)
  if core_cmp != 0 { return core_cmp }

  // SemVer 2.0 §11.3: a normal version has higher precedence than a pre-release version
  if p1.pre.len == 0 && p2.pre.len == 0 { return 0 }
  if p1.pre.len == 0 && p2.pre.len > 0 { return 1 }
  if p1.pre.len > 0 && p2.pre.len == 0 { return -1 }
  // Fix OG bug: do NOT pad shorter pre-release with '0' (SemVer §11.4.4)!
  return cmp_list(p1.pre, p2.pre, false)
}

fn compare_op(v1: str, v2: str, op: str): bool {
  c = compare_versions(v1, v2)
  return match op {
    ">"  => c > 0
    ">=" => c >= 0
    "<"  => c < 0
    "<=" => c <= 0
    "="  => c == 0
    "==" => c == 0
    "!=" => c != 0
    _    => false
  }
}

fn satisfies_single(version: str, raw_range: str): bool {
  r = raw_range.trim()
  if r == "" || r == "*" { return true }

  if r.starts(">=") { return compare_op(version, r.slice(2).trim(), ">=") }
  if r.starts("<=") { return compare_op(version, r.slice(2).trim(), "<=") }
  if r.starts("!=") { return compare_op(version, r.slice(2).trim(), "!=") }
  if r.starts(">")  { return compare_op(version, r.slice(1).trim(), ">") }
  if r.starts("<")  { return compare_op(version, r.slice(1).trim(), "<") }
  if r.starts("=")  { return compare_op(version, r.slice(1).trim(), "=") }

  if r.starts("~") || r.starts("^") {
    is_caret = r.starts("^")
    pv = parse_semver(version)
    pr = parse_semver(r.slice(1).trim())
    if !pv.ok || !pr.ok { return false }

    if compare_versions(version, r.slice(1).trim()) < 0 { return false }
    // Pre-release constraint: if range specifies prerelease, major.minor.patch must match
    if pr.pre.len > 0 {
      if pv.pre.len == 0 { return false }
      if cmp_list([pv.major, pv.minor, pv.patch], [pr.major, pr.minor, pr.patch], true) != 0 { return false }
      return cmp_list(pv.pre, pr.pre, false) >= 0
    }

    if !is_caret {
      // `~1.2.3` -> major & minor fixed (or only major if `~1`)
      if pr.has_minor {
        return cmp_ident(pv.major, pr.major) == 0 && cmp_ident(pv.minor, pr.minor) == 0
      }
      return cmp_ident(pv.major, pr.major) == 0
    }

    // Caret `^`: lock up to first non-zero digit.
    // Fix OG bug: `^0.0.0` has ALL zeros -> must lock ALL 3 segments (NOT match `0.9.9`!)
    if pr.major != "0" {
      return cmp_ident(pv.major, pr.major) == 0
    }
    if pr.minor != "0" {
      return cmp_ident(pv.major, "0") == 0 && cmp_ident(pv.minor, pr.minor) == 0
    }
    return cmp_ident(pv.major, "0") == 0 && cmp_ident(pv.minor, "0") == 0 && cmp_ident(pv.patch, pr.patch) == 0
  }

  return compare_op(version, r, "=")
}

fn satisfies(version: str, range: str): bool {
  if range.has("||") {
    for part in range.split("||") {
      if satisfies(version, part.trim()) { return true }
    }
    return false
  }
  if range.has(" - ") {
    parts = range.split(" - ")
    return compare_op(version, parts[0].trim(), ">=") && compare_op(version, parts[1].trim(), "<=")
  }
  clean = range.trim().replace(">= ", ">=").replace("<= ", "<=").replace("> ", ">").replace("< ", "<").replace("= ", "=")
  tokens = clean.split(" ") | where(. != "")
  for tok in tokens {
    if !satisfies_single(version, tok) { return false }
  }
  return true
}

view compare(v1: str, v2: str): int = compare_versions(v1, v2)
view validate(v: str): bool = parse_semver(v).ok
view check_range(v: str, range: str): bool = satisfies(v, range)

state ready {
  on cmp(v1: str, v2: str) -> done(compare_versions(v1, v2))
}

final state done(result)
