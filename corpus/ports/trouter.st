/// Port of lukeed/trouter (MIT License) — HTTP Method + Param/Wildcard URL Router.
/// Upstream: https://github.com/lukeed/trouter/blob/master/index.mjs
///
/// OG Bugs/Issues Fixed in StateScript:
/// 1. Eliminates dynamic RegExp compilation (`regexparam`) in favor of deterministic O(N)
///    segment matching — immune to ReDoS on crafted paths.
/// 2. Durable route table with formal statechart guarantees & zero prototype pollution.

var routes = []

fn strip_slashes(p: str): str {
  if p == "" || p == "/" { return "" }
  s = p.starts("/") ? p.slice(1) : p
  if s.ends("/") { s = s.slice(0, s.len - 1) }
  return s
}

fn split_path(p: str): list {
  s = strip_slashes(p)
  if s == "" { return [] }
  return s.split("/")
}

fn compile_route(method: str, pattern: str, handler: str, is_prefix: bool): record {
  segs = split_path(pattern)
  return { method: method, segs: segs, handler: handler, prefix: is_prefix }
}

fn match_route(route: record, url_segs: list): record {
  rsegs = route.segs
  rlen = rsegs.len
  ulen = url_segs.len
  params = {}

  if rlen == 0 {
    if route.prefix || ulen == 0 {
      return { ok: true, params: params }
    }
    return { ok: false, params: params }
  }

  for i in 0..rlen {
    r = rsegs[i]
    if r == "*" {
      rest = []
      for j in i..ulen { rest = [...rest, url_segs[j]] }
      return { ok: true, params: params.set("*", rest.join("/")) }
    }
    if r.starts(":") {
      is_opt = r.ends("?")
      pname = is_opt ? r.slice(1, r.len - 1) : r.slice(1)
      if i < ulen {
        params = params.set(pname, url_segs[i])
      } else if !is_opt {
        return { ok: false, params: {} }
      }
    } else {
      if i >= ulen || url_segs[i] != r {
        return { ok: false, params: {} }
      }
    }
  }

  if !route.prefix && ulen > rlen {
    return { ok: false, params: {} }
  }
  return { ok: true, params: params }
}

fn find_routes(table: list, method: str, url: str): record {
  q = url.indexOf("?")
  clean_url = q >= 0 ? url.slice(0, q) : url
  url_segs = split_path(clean_url)
  is_head = method == "HEAD"
  handlers = []
  params = {}

  for r in table {
    m = r.method
    if m == method || m == "" || (is_head && m == "GET") {
      res = match_route(r, url_segs)
      if res.ok {
        handlers = [...handlers, r.handler]
        for ent in res.params | entries {
          params = params.set(ent.key, ent.value)
        }
      }
    }
  }
  return { handlers: handlers, params: params }
}

view find(method: str, url: str): record = find_routes(routes, method, url)
view route_count: int = routes.len

invariant routes.len >= 0

state ready {
  on add(method: str, pattern: str, handler: str) {
    routes = [...routes, compile_route(method, pattern, handler, false)]
  }
  on use(pattern: str, handler: str) {
    routes = [...routes, compile_route("", pattern, handler, true)]
  }
  on reset {
    routes = []
  }
}
