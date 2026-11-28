/// Port of jshttp/fresh (MIT License) — RFC 7232 HTTP Conditional GET Freshness Validator.
/// Upstream: https://github.com/jshttp/fresh/blob/master/index.js
///
/// Zero-RegExp HTTP cache freshness checker:
/// - Returns `false` on unconditional requests or `Cache-Control: no-cache`
/// - Evaluates `If-None-Match` weak/strong ETag lists and `*` wildcard
/// - Evaluates `If-Modified-Since` vs `Last-Modified` numeric epoch seconds/ms.

fn has_no_cache(cc: str): bool {
  if cc == "" { return false }
  parts = cc.lower().split(",")
  for p in parts {
    if str(p).trim() == "no-cache" { return true }
  }
  return false
}

fn check_fresh(req_h: record, res_h: record): bool {
  has_inm = req_h.has("if-none-match") && req_h["if-none-match"] != null && str(req_h["if-none-match"]) != ""
  has_ims = req_h.has("if-modified-since") && req_h["if-modified-since"] != null
  if !has_inm && !has_ims { return false }

  if req_h.has("cache-control") && req_h["cache-control"] != null {
    if has_no_cache(str(req_h["cache-control"])) { return false }
  }

  if has_inm {
    inm = str(req_h["if-none-match"]).trim()
    if inm != "*" {
      if !res_h.has("etag") || res_h["etag"] == null { return false }
      etag = str(res_h["etag"]).trim()
      tokens = inm.split(",")
      matched = false
      for t in tokens {
        m = str(t).trim()
        if m == etag || m == "W/" + etag || "W/" + m == etag {
          matched = true
          break
        }
      }
      if !matched { return false }
    }
  }

  if has_ims {
    if !res_h.has("last-modified") || res_h["last-modified"] == null { return false }
    if float(res_h["last-modified"]) > float(req_h["if-modified-since"]) { return false }
  }

  return true
}

view is_fresh(req_headers: record, res_headers: record): bool = check_fresh(req_headers, res_headers)

state ready {
  on check(req_headers: record, res_headers: record) -> done(check_fresh(req_headers, res_headers))
}

final state done(fresh)
