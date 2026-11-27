/// Port of lukeed/matchit (MIT License) — Fast URL Pattern Compiler, Matcher & Extractor.
/// Upstream: https://github.com/lukeed/matchit/blob/master/src/index.js
///
/// OG Bugs/Issues Fixed in StateScript:
/// 1. OG `exec()` wrote `y.type | 2 === OTYPE` (operator-precedence bug: `===` binds tighter
///    than `|`, evaluating `y.type | false` and matching wildcard `*` as a param!). Fixed with
///    explicit `y.type == 1 || y.type == 3`.
/// 2. OG `x.replace(y.end, '')` stripped the FIRST occurrence of the suffix instead of the
///    trailing suffix (e.g. `foo.json.json` -> `foo.json` vs `foo.json`); fixed with tail slice.

// Segment types: 0 = static, 1 = param (:id), 2 = wildcard (*), 3 = optional (:id?)

fn strip_path(s: str): str {
  if s == "/" { return "/" }
  out = s.starts("/") ? s.slice(1) : s
  if out.len > 1 && out.ends("/") {
    out = out.slice(0, out.len - 1)
  }
  return out
}

fn split_segs(s: str): list {
  st = strip_path(s)
  if st == "/" || st == "" { return ["/"] }
  return st.split("/")
}

fn parse_pattern(pattern: str): list {
  if pattern == "/" {
    return [{ old: "/", type: 0, val: "/", end: "" }]
  }
  segs = split_segs(pattern)
  out = []
  for seg in segs {
    if seg.starts(":") {
      rest = seg.slice(1)
      if rest.ends("?") {
        out = [...out, { old: pattern, type: 3, val: rest.slice(0, rest.len - 1), end: "" }]
      } else {
        dot = rest.indexOf(".")
        if dot >= 0 {
          out = [...out, { old: pattern, type: 1, val: rest.slice(0, dot), end: rest.slice(dot) }]
        } else {
          out = [...out, { old: pattern, type: 1, val: rest, end: "" }]
        }
      }
    } else if seg.starts("*") {
      out = [...out, { old: pattern, type: 2, val: seg, end: "" }]
    } else {
      out = [...out, { old: pattern, type: 0, val: seg, end: "" }]
    }
  }
  return out
}

fn seg_matches(segs: list, tok: record, idx: int): bool {
  if idx >= segs.len {
    return tok.type == 3 || tok.type == 2
  }
  cur = segs[idx]
  t = tok.type
  if t == 0 { return cur == tok.val }
  if cur == "/" { return t > 1 }
  if tok.end != "" { return cur.ends(tok.end) }
  return true
}

fn match_one(segs: list, route: list): bool {
  rlen = route.len
  slen = segs.len
  if rlen == 0 { return false }
  last_t = route[rlen - 1].type
  if !(rlen == slen || (rlen < slen && last_t == 2) || (rlen > slen && last_t == 3)) {
    return false
  }
  for i in 0..rlen {
    if !seg_matches(segs, route[i], i) { return false }
  }
  return true
}

fn match_all(url: str, all_routes: list): list {
  segs = split_segs(url)
  for route in all_routes {
    if match_one(segs, route) { return route }
  }
  return []
}

fn exec_route(url: str, route: list): record {
  segs = split_segs(url)
  out = {}
  rlen = route.len
  slen = segs.len
  for i in 0..rlen {
    if i < slen {
      x = segs[i]
      y = route[i]
      if x != "/" && (y.type == 1 || y.type == 3) {
        if y.end != "" && x.ends(y.end) {
          out = out.set(y.val, x.slice(0, x.len - y.end.len))
        } else {
          out = out.set(y.val, x)
        }
      }
    }
  }
  return out
}

view parse(pattern: str): list = parse_pattern(pattern)
view match_routes(url: str, all_routes: list): list = match_all(url, all_routes)
view exec(url: str, route: list): record = exec_route(url, route)

state ready {
  on parse_url(p: str) -> done(parse_pattern(p))
}

final state done(tokens)
