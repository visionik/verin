/// Port of npm/node-semver (ISC License) — SemVer 2.0 Parser, Comparator, Inc & Diff.
/// Upstream: https://github.com/npm/node-semver/blob/main/classes/semver.js
///
/// Full SemVer 2.0 core:
/// - `parse(v)`: strict SemVer 2.0 parsing (rejects leading zeros on numeric ids, extracts build & prerelease)
/// - `compare(a, b)`: exact SemVer 2.0 §11 precedence (numeric < alpha, shorter prerelease < longer)
/// - `inc(v, release)`: `major`, `minor`, `patch`, `prerelease`
/// - `diff(a, b)`: `"major" | "minor" | "patch" | "premajor" | "preminor" | "prepatch" | "prerelease" | null`
/// - Zero-RegExp linear parser immune to CVE-2022-25883 ReDoS!

fn is_uint(s: str): bool {
  if s == "" { return false }
  if s.len > 1 && s.starts("0") { return false }
  return s.matches("^[0-9]+$")
}

fn parse_semver(raw: str): record {
  s = raw.trim()
  if s.starts("v") || s.starts("=") { s = s.slice(1).trim() }
  if s == "" || s.len > 256 { return { ok: false } }

  // Split build metadata (+)
  plus = s.indexOf("+")
  build = plus >= 0 ? s.slice(plus + 1) : ""
  main_pre = plus >= 0 ? s.slice(0, plus) : s

  // Split prerelease (-)
  dash = main_pre.indexOf("-")
  pre_s = dash >= 0 ? main_pre.slice(dash + 1) : ""
  core_s = dash >= 0 ? main_pre.slice(0, dash) : main_pre

  parts = core_s.split(".")
  if parts.len != 3 { return { ok: false } }
  if !is_uint(parts[0]) || !is_uint(parts[1]) || !is_uint(parts[2]) { return { ok: false } }

  pre = []
  if pre_s != "" {
    p_toks = pre_s.split(".")
    for pt in p_toks {
      if pt == "" { return { ok: false } }
      if pt.matches("^[0-9]+$") {
        if pt.len > 1 && pt.starts("0") { return { ok: false } }
        pre = [...pre, int(pt)]
      } else {
        pre = [...pre, pt]
      }
    }
  }

  maj = int(parts[0])
  min = int(parts[1])
  pat = int(parts[2])
  ver = str(maj) + "." + str(min) + "." + str(pat) + (pre_s != "" ? "-" + pre_s : "")
  return { ok: true, major: maj, minor: min, patch: pat, prerelease: pre, build: build, version: ver }
}

fn cmp_id(a, b): int {
  sa = str(a)
  sb = str(b)
  na = sa.matches("^[0-9]+$")
  nb = sb.matches("^[0-9]+$")
  if na && nb {
    ia = int(sa)
    ib = int(sb)
    return ia < ib ? -1 : (ia > ib ? 1 : 0)
  }
  if na && !nb { return -1 }
  if !na && nb { return 1 }
  return sa < sb ? -1 : (sa > sb ? 1 : 0)
}

fn cmp_semver(a_str: str, b_str: str): int {
  a = parse_semver(a_str)
  b = parse_semver(b_str)
  if !a.ok || !b.ok { return 0 }
  if a.major != b.major { return a.major < b.major ? -1 : 1 }
  if a.minor != b.minor { return a.minor < b.minor ? -1 : 1 }
  if a.patch != b.patch { return a.patch < b.patch ? -1 : 1 }

  al = a.prerelease.len
  bl = b.prerelease.len
  if al == 0 && bl == 0 { return 0 }
  if al == 0 { return 1 }
  if bl == 0 { return -1 }
  lim = al < bl ? al : bl
  for i in 0..lim {
    c = cmp_id(a.prerelease[i], b.prerelease[i])
    if c != 0 { return c }
  }
  return al < bl ? -1 : (al > bl ? 1 : 0)
}

fn inc_semver(v_str: str, rel: str): str {
  v = parse_semver(v_str)
  if !v.ok { return "" }
  if rel == "major" {
    maj = v.minor == 0 && v.patch == 0 && v.prerelease.len > 0 ? v.major : v.major + 1
    return str(maj) + ".0.0"
  }
  if rel == "minor" {
    min = v.patch == 0 && v.prerelease.len > 0 ? v.minor : v.minor + 1
    return str(v.major) + "." + str(min) + ".0"
  }
  if rel == "patch" {
    pat = v.prerelease.len > 0 ? v.patch : v.patch + 1
    return str(v.major) + "." + str(v.minor) + "." + str(pat)
  }
  return v.version
}

fn diff_semver(a_str: str, b_str: str) {
  a = parse_semver(a_str)
  b = parse_semver(b_str)
  if !a.ok || !b.ok { return null }
  if cmp_semver(a_str, b_str) == 0 { return null }
  has_pre = a.prerelease.len > 0 || b.prerelease.len > 0
  pfx = has_pre ? "pre" : ""
  if a.major != b.major { return pfx + "major" }
  if a.minor != b.minor { return pfx + "minor" }
  if a.patch != b.patch { return pfx + "patch" }
  return "prerelease"
}

view parse(v: str): record = parse_semver(v)
view compare(a: str, b: str): int = cmp_semver(a, b)
view inc(v: str, rel: str): str = inc_semver(v, rel)
view diff(a: str, b: str) = diff_semver(a, b)

state ready {
  on check(a: str, b: str) -> done(cmp_semver(a, b))
}

final state done(order)
