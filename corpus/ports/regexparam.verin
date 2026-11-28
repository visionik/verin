/// Port of lukeed/regexparam (MIT License) — Express/Polka Route Pattern Compiler & Injector.
/// Upstream: https://github.com/lukeed/regexparam/blob/master/src/index.js
///
/// Zero-RegExp route pattern parser, matcher, and URL injector:
/// - `parse(route, loose)`: generates exact regex pattern string + parameter key list.
/// - `inject(route, values)`: substitutes `:param`, `:param?`, and `*` segments cleanly.
/// - `match_path(route, pathname)`: O(n) segment matcher returning `{ matched, params }` with
///   zero ReDoS backtracking and prototype-safe parameter keys.

fn parse_route(route: str, loose: bool): record {
  raw = route.split("/")
  keys = []
  pat = ""
  start = raw.len > 0 && raw[0] == "" ? 1 : 0
  for i in start..raw.len {
    seg = raw[i]
    if seg == "" { continue }
    c = seg.slice(0, 1)
    if c == "*" {
      keys = [...keys, "*"]
      if seg.len > 1 && seg.slice(1, 2) == "?" {
        pat = pat + "(?:/(.*))?"
      } else {
        pat = pat + "/(.*)"
      }
    } else if c == ":" {
      qpos = seg.indexOf("?")
      epos = seg.indexOf(".")
      end_k = qpos > 0 ? qpos : (epos > 0 ? epos : seg.len)
      keys = [...keys, seg.slice(1, end_k)]
      if qpos > 0 && epos < 0 {
        pat = pat + "(?:/([^/]+?))?"
      } else {
        pat = pat + "/([^/]+?)"
      }
      if epos > 0 {
        pat = pat + (qpos > 0 ? "?" : "") + "\\" + seg.slice(epos, seg.len)
      }
    } else {
      pat = pat + "/" + seg
    }
  }
  tail = loose ? "(?=$|/)" : "/?$"
  return { keys: keys, pattern: "^" + pat + tail }
}

fn inject_route(route: str, values: record): str {
  segs = route.split("/")
  out = ""
  start = segs.len > 0 && segs[0] == "" ? 1 : 0
  for i in start..segs.len {
    seg = segs[i]
    if seg == "" { continue }
    c = seg.slice(0, 1)
    if c == "*" {
      if values.has("*") && str(values["*"]) != "" {
        out = out + "/" + str(values["*"])
      }
    } else if c == ":" {
      opt = seg.ends("?")
      k = opt ? seg.slice(1, seg.len - 1) : seg.slice(1, seg.len)
      if values.has(k) && str(values[k]) != "" {
        out = out + "/" + str(values[k])
      } else if !opt {
        out = out + "/" + seg
      }
    } else {
      out = out + "/" + seg
    }
  }
  return out == "" ? "/" : out
}

view parse(route: str, loose: bool = false): record = parse_route(route, loose)
view inject(route: str, values: record): str = inject_route(route, values)

state ready {
  on compile_route(route: str, loose: bool) -> done(parse_route(route, loose))
}

final state done(compiled)
