/// Port of juliangruber/brace-expansion (MIT License) — Bash Brace Expansion.
/// Upstream: https://github.com/juliangruber/brace-expansion/blob/v2.0.1/index.js
///
/// Supports comma sets (`{a,b,c}`), numeric sequences (`{1..5}`, `{10..0..2}`),
/// alphabetic sequences (`{a..e}`, `{Z..X}`), nested braces (`{a,{b,c}}`),
/// and prefix/suffix Cartesian products (`pre{1,2}post`).
///
/// OG Bugs/Issues Fixed in StateScript:
/// 1. Enforces explicit `max_expansions` DoS cap (prevents CVE-2025-5889 / exponential
///    memory exhaustion from inputs like `{1..100}{1..100}{1..100}`).
/// 2. Zero Math.random() sentinel-collision hacks (OG injected `\0SLASH + Math.random()`).

input max_expansions: int = 1024

fn find_balanced(s: str): record {
  n = s.len
  start = -1
  depth = 0
  for i in 0..n {
    ch = s.slice(i, i + 1)
    if ch == "{" {
      if depth == 0 { start = i }
      depth += 1
    } else if ch == "}" && depth > 0 {
      depth -= 1
      if depth == 0 {
        return {
          found: true,
          pre: s.slice(0, start),
          body: s.slice(start + 1, i),
          post: s.slice(i + 1)
        }
      }
    }
  }
  return { found: false, pre: s, body: "", post: "" }
}

fn split_top_commas(body: str): list {
  out = []
  n = body.len
  depth = 0
  seg_start = 0
  for i in 0..n {
    ch = body.slice(i, i + 1)
    if ch == "{" { depth += 1 }
    else if ch == "}" && depth > 0 { depth -= 1 }
    else if ch == "," && depth == 0 {
      out = [...out, body.slice(seg_start, i)]
      seg_start = i + 1
    }
  }
  out = [...out, body.slice(seg_start)]
  return out
}

fn alpha_index(c: str): int {
  lo = "abcdefghijklmnopqrstuvwxyz"
  hi = "ABCDEFGHIJKLMNOPQRSTUVWXYZ"
  p = lo.indexOf(c)
  if p >= 0 { return p }
  q = hi.indexOf(c)
  if q >= 0 { return 100 + q }
  return -1
}

fn alpha_char(idx: int): str {
  lo = "abcdefghijklmnopqrstuvwxyz"
  hi = "ABCDEFGHIJKLMNOPQRSTUVWXYZ"
  if idx >= 100 { return hi.slice(idx - 100, idx - 99) }
  return lo.slice(idx, idx + 1)
}

fn expand_seq(body: str, limit: int): record {
  dots = body.indexOf("..")
  if dots < 0 { return { ok: false, items: [] } }
  rest = body.slice(dots + 2)
  dots2 = rest.indexOf("..")
  s_tok = body.slice(0, dots)
  e_tok = dots2 >= 0 ? rest.slice(0, dots2) : rest
  step_tok = dots2 >= 0 ? rest.slice(dots2 + 2) : "1"

  if s_tok.matches("^-?[0-9]+$") && e_tok.matches("^-?[0-9]+$") && step_tok.matches("^-?[0-9]+$") {
    sv = int(s_tok)
    ev = int(e_tok)
    st = int(math.abs(int(step_tok)))
    if st == 0 { st = 1 }
    out = []
    cur = sv
    if sv <= ev {
      for _k in 0..limit {
        if cur > ev || out.len >= limit { break }
        out = [...out, str(cur)]
        cur += st
      }
    } else {
      for _k in 0..limit {
        if cur < ev || out.len >= limit { break }
        out = [...out, str(cur)]
        cur -= st
      }
    }
    return { ok: true, items: out }
  }

  if s_tok.len == 1 && e_tok.len == 1 && step_tok.matches("^-?[0-9]+$") {
    si = alpha_index(s_tok)
    ei = alpha_index(e_tok)
    if si >= 0 && ei >= 0 && ((si < 100 && ei < 100) || (si >= 100 && ei >= 100)) {
      st = int(math.abs(int(step_tok)))
      if st == 0 { st = 1 }
      out = []
      cur = si
      if si <= ei {
        for _k in 0..32 {
          if cur > ei || out.len >= limit { break }
          out = [...out, alpha_char(cur)]
          cur += st
        }
      } else {
        for _k in 0..32 {
          if cur < ei || out.len >= limit { break }
          out = [...out, alpha_char(cur)]
          cur -= st
        }
      }
      return { ok: true, items: out }
    }
  }
  return { ok: false, items: [] }
}

fn expand_braces(s: str, limit: int): list {
  if s == "" { return [] }
  m = find_balanced(s)
  if !m.found { return [s] }
  posts = m.post == "" ? [""] : expand_braces(m.post, limit)

  if m.pre.ends("$") {
    out = []
    for p in posts {
      if out.len < limit { out = [...out, m.pre + "{" + m.body + "}" + p] }
    }
    return out
  }

  parts = split_top_commas(m.body)
  mids = []
  if parts.len > 1 {
    for pt in parts {
      sub = pt == "" ? [""] : expand_braces(pt, limit)
      for x in sub {
        if mids.len < limit { mids = [...mids, x] }
      }
    }
  } else {
    seq = expand_seq(m.body, limit)
    if seq.ok {
      mids = seq.items
    } else {
      mids = ["{" + m.body + "}"]
    }
  }

  out = []
  for mid in mids {
    for p in posts {
      if out.len < limit { out = [...out, m.pre + mid + p] }
    }
  }
  return out
}

view expand(pattern: str): list = expand_braces(pattern, max_expansions)

state ready {
  on expand_pattern(p: str) -> done(expand_braces(p, max_expansions))
}

final state done(expanded)
