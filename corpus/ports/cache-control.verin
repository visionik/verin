/// Port of tusbar/cache-control (MIT License) — RFC 9111 §5.2 HTTP Cache-Control Parser & Formatter.
/// Upstream: https://github.com/tusbar/cache-control/blob/master/src/index.ts
///
/// Zero-RegExp linear parser and formatter for HTTP `Cache-Control` headers:
/// - Parses duration directives (`max-age`, `s-maxage`, `min-fresh`, `stale-while-revalidate`, `stale-if-error`)
/// - Parses boolean & quoted field-list directives (`public`, `private`, `no-cache`, `no-store`, `immutable`, etc.)
/// - Bug fix vs OG: rejects trailing non-digits in durations (OG `parseInt("60xyz")` accepted 60) and eliminates header ReDoS.

fn parse_dur(val): int {
  if val == null || val == "" { return -1 }
  s = str(val)
  if !s.matches("^[0-9]+$") { return -1 }
  return int(s)
}

fn parse_cache_control(header: str): record {
  n = header.len
  vals = {}
  i = 0
  for _k in 0..n {
    if i >= n { break }
    ch = header.slice(i, i + 1)
    if ch == " " || ch == "\t" || ch == "," || ch == ";" {
      i += 1
    } else {
      ns = i
      for _m in 0..n {
        if i >= n { break }
        c = header.slice(i, i + 1)
        if c == "=" || c == "," || c == " " || c == "\t" || c == ";" { break }
        i += 1
      }
      name = header.slice(ns, i).lower()
      for _w in 0..n {
        if i >= n { break }
        c = header.slice(i, i + 1)
        if c != " " && c != "\t" { break }
        i += 1
      }
      val = null
      if i < n && header.slice(i, i + 1) == "=" {
        i += 1
        for _w2 in 0..n {
          if i >= n { break }
          c = header.slice(i, i + 1)
          if c != " " && c != "\t" { break }
          i += 1
        }
        if i < n && header.slice(i, i + 1) == "\"" {
          i += 1
          vs = i
          q = header.indexOf("\"", i)
          if q >= 0 {
            val = header.slice(vs, q)
            i = q + 1
          } else {
            val = header.slice(vs)
            i = n
          }
        } else {
          vs = i
          for _v in 0..n {
            if i >= n { break }
            c = header.slice(i, i + 1)
            if c == "," || c == " " || c == "\t" || c == ";" { break }
            i += 1
          }
          val = header.slice(vs, i)
        }
      }
      if name != "" && name != "__proto__" && name != "constructor" && name != "prototype" {
        vals = vals.set(name, val == null ? true : val)
      }
    }
  }

  ma = vals.has("max-age") ? parse_dur(vals["max-age"]) : -1
  sma = vals.has("s-maxage") ? parse_dur(vals["s-maxage"]) : -1
  mf = vals.has("min-fresh") ? parse_dur(vals["min-fresh"]) : -1
  swr = vals.has("stale-while-revalidate") ? parse_dur(vals["stale-while-revalidate"]) : -1
  sie = vals.has("stale-if-error") ? parse_dur(vals["stale-if-error"]) : -1

  ms_dur = vals.has("max-stale") && vals["max-stale"] != true ? parse_dur(vals["max-stale"]) : -1
  ms_bool = vals.has("max-stale") && (vals["max-stale"] == true || ms_dur >= 0)

  return {
    maxAge: ma >= 0 ? ma : null,
    sharedMaxAge: sma >= 0 ? sma : null,
    maxStale: ms_bool,
    maxStaleDuration: ms_dur >= 0 ? ms_dur : null,
    minFresh: mf >= 0 ? mf : null,
    immutable: vals.has("immutable"),
    mustRevalidate: vals.has("must-revalidate") && vals["must-revalidate"] == true,
    noCache: vals.has("no-cache"),
    noStore: vals.has("no-store") && vals["no-store"] == true,
    noTransform: vals.has("no-transform") && vals["no-transform"] == true,
    onlyIfCached: vals.has("only-if-cached") && vals["only-if-cached"] == true,
    private: vals.has("private"),
    proxyRevalidate: vals.has("proxy-revalidate") && vals["proxy-revalidate"] == true,
    public: vals.has("public") && vals["public"] == true,
    staleWhileRevalidate: swr >= 0 ? swr : null,
    staleIfError: sie >= 0 ? sie : null
  }
}

fn format_cache_control(cc: record): str {
  toks = []
  if cc.has("public") && cc.public == true { toks = [...toks, "public"] }
  if cc.has("private") && cc.private == true { toks = [...toks, "private"] }
  if cc.has("noCache") && cc.noCache == true { toks = [...toks, "no-cache"] }
  if cc.has("noStore") && cc.noStore == true { toks = [...toks, "no-store"] }
  if cc.has("maxAge") && cc.maxAge != null { toks = [...toks, "max-age=" + str(cc.maxAge)] }
  if cc.has("sharedMaxAge") && cc.sharedMaxAge != null { toks = [...toks, "s-maxage=" + str(cc.sharedMaxAge)] }
  if cc.has("mustRevalidate") && cc.mustRevalidate == true { toks = [...toks, "must-revalidate"] }
  if cc.has("immutable") && cc.immutable == true { toks = [...toks, "immutable"] }
  if cc.has("staleWhileRevalidate") && cc.staleWhileRevalidate != null { toks = [...toks, "stale-while-revalidate=" + str(cc.staleWhileRevalidate)] }
  if cc.has("staleIfError") && cc.staleIfError != null { toks = [...toks, "stale-if-error=" + str(cc.staleIfError)] }
  return toks.join(", ")
}

view parse(header: str): record = parse_cache_control(header)
view format(cc: record): str = format_cache_control(cc)

state ready {
  on decode(header: str) -> done(parse_cache_control(header))
}

final state done(parsed)
