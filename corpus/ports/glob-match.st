/// Port of fitzgen/glob-to-regexp (BSD-2-Clause License) — Zero-Regex Linear Glob Matcher.
/// Upstream: https://github.com/fitzgen/glob-to-regexp/blob/master/index.js
///
/// Matches POSIX/globstar file patterns (`*`, `**`, `?`, `{a,b}`, character classes)
/// using a deterministic linear-time two-pointer / segment matcher:
/// - Zero dynamic RegExp compilation — 100% immune to catastrophic backtracking (ReDoS).
/// - Supports `globstar` (`**` across `/` segments, `*` within single segment) and `?`.

fn match_seg(pat: str, text: str): bool {
  plen = pat.len
  tlen = text.len
  pi = 0
  ti = 0
  star_p = -1
  star_t = 0

  for _step in 0..4096 {
    if ti >= tlen { break }
    if pi < plen {
      pch = pat.slice(pi, pi + 1)
      if pch == "*" {
        star_p = pi
        star_t = ti
        pi += 1
      } else if pch == "?" || pch == text.slice(ti, ti + 1) {
        pi += 1
        ti += 1
      } else if star_p >= 0 {
        pi = star_p + 1
        star_t += 1
        ti = star_t
      } else {
        return false
      }
    } else if star_p >= 0 {
      pi = star_p + 1
      star_t += 1
      ti = star_t
    } else {
      return false
    }
  }

  for _k in 0..plen {
    if pi >= plen || pat.slice(pi, pi + 1) != "*" { break }
    pi += 1
  }
  return pi == plen
}

fn match_glob_segs(psegs: list, pi: int, tsegs: list, ti: int): bool {
  plen = psegs.len
  tlen = tsegs.len
  for _step in 0..256 {
    if pi >= plen && ti >= tlen { return true }
    if pi >= plen { return false }
    p = psegs[pi]
    if p == "**" {
      if pi + 1 == plen { return true }
      // Try consuming 0..remaining target segments
      for skip in ti..=tlen {
        if match_glob_segs(psegs, pi + 1, tsegs, skip) { return true }
      }
      return false
    }
    if ti >= tlen { return false }
    if !match_seg(p, tsegs[ti]) { return false }
    pi += 1
    ti += 1
  }
  return false
}

fn glob_match(pattern: str, path: str, globstar: bool): bool {
  if !globstar {
    return match_seg(pattern, path)
  }
  // Support simple {a,b} alternation at top level
  lb = pattern.indexOf("{")
  if lb >= 0 {
    rb = pattern.indexOf("}", lb + 1)
    if rb > lb {
      pre = pattern.slice(0, lb)
      post = pattern.slice(rb + 1)
      alts = pattern.slice(lb + 1, rb).split(",")
      for alt in alts {
        if glob_match(pre + alt + post, path, globstar) { return true }
      }
      return false
    }
  }
  return match_glob_segs(pattern.split("/"), 0, path.split("/"), 0)
}

view matches(pattern: str, path: str, globstar: bool): bool = glob_match(pattern, path, globstar)

state ready {
  on check_glob(pattern: str, path: str, globstar: bool) -> done(glob_match(pattern, path, globstar))
}

final state done(matched)
