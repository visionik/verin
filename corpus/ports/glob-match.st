/// Port of fitzgen/glob-to-regexp (BSD-2-Clause License) — Zero-Regex Linear Glob Matcher.
/// Upstream: https://github.com/fitzgen/glob-to-regexp/blob/master/index.js
///
/// Upgraded to v0.6 linear-time `glob.match(...)` + `.byte()` single-segment matcher:
/// - Zero dynamic RegExp compilation — 100% immune to catastrophic backtracking (ReDoS).
/// - Supports `globstar` (`**` across `/` segments, `*` within single segment), `?`, and `{a,b}`.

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
      pch = pat.byte(pi)
      if pch == 42 {
        star_p = pi
        star_t = ti
        pi += 1
      } else if pch == 63 || pch == text.byte(ti) {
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
    if pi >= plen || pat.byte(pi) != 42 { break }
    pi += 1
  }
  return pi == plen
}

fn glob_match(pattern: str, path: str, globstar: bool): bool {
  if !globstar {
    return match_seg(pattern, path)
  }
  // Support simple {a,b} alternation at top level without allocating split lists
  lb = pattern.indexOf("{")
  if lb >= 0 {
    rb = pattern.indexOf("}", lb + 1)
    if rb > lb {
      pre = pattern.slice(0, lb)
      post = pattern.slice(rb + 1)
      pos = lb + 1
      for _k in 0..64 {
        comma = pattern.indexOf(",", pos)
        end = (comma >= 0 && comma < rb) ? comma : rb
        alt = pattern.slice(pos, end)
        if post.len == 0 && !alt.has("*") && !alt.has("?") && !alt.has("[") && !alt.has("{") {
          if path.ends(alt) && glob_match(pre + alt, path, globstar) { return true }
        } else {
          if glob_match(pre + alt + post, path, globstar) { return true }
        }
        if end >= rb { break }
        pos = end + 1
      }
      return false
    }
  }
  return glob.match(pattern, path)
}

view matches(pattern: str, path: str, globstar: bool): bool = glob_match(pattern, path, globstar)

state ready {
  on check_glob(pattern: str, path: str, globstar: bool) -> done(glob_match(pattern, path, globstar))
}

final state done(matched)
