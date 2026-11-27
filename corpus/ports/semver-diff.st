/// Port of `semver-diff` (MIT License — sindresorhus/semver-diff).
/// Classifies the SemVer bump type between two versions (`major`, `premajor`,
/// `minor`, `preminor`, `patch`, `prepatch`, `prerelease`, `build`, or `null` if a >= b).
/// Zero dependencies (replaces OG's entire `semver` dependency tree) & O(N) single-pass parser.

fn parse_ver(raw: str): record {
  s = raw.trim()
  if s.starts("v") || s.starts("V") || s.starts("=") {
    s = s.slice(1)
  }
  build = ""
  plus = s.indexOf("+")
  if plus >= 0 {
    build = s.slice(plus + 1)
    s = s.slice(0, plus)
  }
  pre = ""
  dash = s.indexOf("-")
  if dash >= 0 {
    pre = s.slice(dash + 1)
    s = s.slice(0, dash)
  }
  d1 = s.indexOf(".")
  if d1 < 0 { return { ok: false } }
  d2 = s.indexOf(".", d1 + 1)
  if d2 < 0 { return { ok: false } }
  maj_s = s.slice(0, d1)
  min_s = s.slice(d1 + 1, d2)
  pat_s = s.slice(d2 + 1)
  if !maj_s.isInt() || !min_s.isInt() || !pat_s.isInt() { return { ok: false } }
  return {
    ok: true,
    major: int(maj_s),
    minor: int(min_s),
    patch: int(pat_s),
    pre: pre,
    build: build
  }
}

fn cmp_id(a: str, b: str): int {
  ai = a.isInt()
  bi = b.isInt()
  if ai && bi {
    an = int(a)
    bn = int(b)
    if an < bn { return -1 }
    if an > bn { return 1 }
    return 0
  }
  if ai && !bi { return -1 }
  if !ai && bi { return 1 }
  if a < b { return -1 }
  if a > b { return 1 }
  return 0
}

fn cmp_dot_ids(a: str, b: str): int {
  if a == b { return 0 }
  if a == "" { return -1 }
  if b == "" { return 1 }
  pa = a.split(".")
  pb = b.split(".")
  lim = pa.len < pb.len ? pa.len : pb.len
  for i in 0..lim {
    c = cmp_id(pa[i], pb[i])
    if c != 0 { return c }
  }
  if pa.len < pb.len { return -1 }
  if pa.len > pb.len { return 1 }
  return 0
}

fn cmp_ver(a: record, b: record): int {
  if a.major != b.major { return a.major < b.major ? -1 : 1 }
  if a.minor != b.minor { return a.minor < b.minor ? -1 : 1 }
  if a.patch != b.patch { return a.patch < b.patch ? -1 : 1 }
  if a.pre != b.pre {
    if a.pre == "" { return 1 }
    if b.pre == "" { return -1 }
    return cmp_dot_ids(a.pre, b.pre)
  }
  return 0
}

fn semver_diff(ver_a: str, ver_b: str): any {
  a = parse_ver(ver_a)
  b = parse_ver(ver_b)
  if !a.ok || !b.ok { return null }
  c = cmp_ver(a, b)
  if c > 0 { return null }
  if c == 0 {
    bc = cmp_dot_ids(a.build, b.build)
    if bc >= 0 { return null }
    return "build"
  }
  has_pre = a.pre != "" || b.pre != ""
  prefix = b.pre != "" ? "pre" : ""
  if a.major != b.major { return prefix + "major" }
  if a.minor != b.minor { return prefix + "minor" }
  if a.patch != b.patch { return prefix + "patch" }
  if has_pre {
    if b.pre != "" { return "prerelease" }
    if b.patch != 0 { return "patch" }
    if b.minor != 0 { return "minor" }
    return "major"
  }
  return "build"
}

view diff(a: str, b: str): any = semver_diff(a, b)

state ready {
  on compare(a: str, b: str) -> done(semver_diff(a, b))
}

final state done(bump)
